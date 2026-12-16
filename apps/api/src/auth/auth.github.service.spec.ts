import { Test } from '@nestjs/testing';
import { AuthService } from './auth.service';
import { PrismaService } from '../prisma/prisma.service';
import { REDIS_CLIENT } from '../redis/redis.module';
import { GITHUB_MOCK_CODE, GITHUB_MOCK_EMAIL, GithubLoginError, RETIRED_GITHUB_MOCK_EMAIL } from './github-oauth';

/**
 * H1 — the GitHub callback: mode comes from configuration only, only verified
 * identities sign in, and existing accounts are linked only when their email is
 * already verified on SkyNode.
 */
describe('AuthService.handleGitHubCallback', () => {
  const ENV_KEYS = ['NODE_ENV', 'API_URL', 'GITHUB_CLIENT_ID', 'GITHUB_CLIENT_SECRET', 'GITHUB_OAUTH_MOCK'] as const;
  const savedEnv: Record<string, string | undefined> = {};
  let service: AuthService;
  let fetchSpy: jest.SpyInstance;

  const prisma = {
    platformUser: { findUnique: jest.fn(), create: jest.fn(), update: jest.fn(), count: jest.fn() },
    session: { create: jest.fn() },
  };
  const redis = { get: jest.fn(), setex: jest.fn(), del: jest.fn() };

  const setEnv = (env: Partial<Record<(typeof ENV_KEYS)[number], string>>) => {
    for (const k of ENV_KEYS) delete process.env[k];
    Object.assign(process.env, env);
  };
  const realMode = () => setEnv({ NODE_ENV: 'production', GITHUB_CLIENT_ID: 'cid', GITHUB_CLIENT_SECRET: 'secret' });

  /** A GitHub that vouches for `email` (verified primary) for any code except "bad". */
  function githubVouchesFor(email: string) {
    fetchSpy.mockImplementation(async (url: string, init: RequestInit = {}) => {
      const ok = (b: unknown) => new Response(JSON.stringify(b), { status: 200 });
      if (url === 'https://github.com/login/oauth/access_token') {
        const { code } = JSON.parse(String(init.body));
        return ok(code === 'good-code' ? { access_token: 'gho_x' } : { error: 'bad_verification_code' });
      }
      if (url === 'https://api.github.com/user') return ok({ id: 77, login: 'real-dev', name: 'Real Dev' });
      if (url === 'https://api.github.com/user/emails') return ok([{ email, primary: true, verified: true }]);
      throw new Error(`unexpected ${url}`);
    });
  }

  const failureOf = (p: Promise<unknown>) =>
    p.then(
      () => 'resolved',
      (e) => (e instanceof GithubLoginError ? e.failure : `other:${e?.message}`),
    );

  beforeAll(() => {
    for (const k of ENV_KEYS) savedEnv[k] = process.env[k];
  });
  afterAll(() => {
    for (const k of ENV_KEYS) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
  });

  beforeEach(async () => {
    jest.resetAllMocks();
    fetchSpy = jest.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      throw new Error('network must not be used');
    });
    prisma.platformUser.count.mockResolvedValue(5);
    prisma.platformUser.create.mockImplementation(async ({ data }: any) => ({ id: 'new-user', ...data }));
    prisma.platformUser.update.mockImplementation(async ({ where, data }: any) => ({
      id: where.id, email: 'x', name: 'n', role: 'MEMBER', avatarUrl: null, ...data,
    }));
    prisma.session.create.mockResolvedValue({});
    const moduleRef = await Test.createTestingModule({
      providers: [
        AuthService,
        { provide: PrismaService, useValue: prisma },
        { provide: REDIS_CLIENT, useValue: redis },
      ],
    }).compile();
    service = moduleRef.get(AuthService);
  });

  afterEach(() => fetchSpy.mockRestore());

  it('refuses when GitHub is not configured (production today), touching nothing', async () => {
    setEnv({ NODE_ENV: 'production' });
    await expect(failureOf(service.handleGitHubCallback(GITHUB_MOCK_CODE, 'ip', 'ua'))).resolves.toBe('not_configured');
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(prisma.platformUser.findUnique).not.toHaveBeenCalled();
    expect(prisma.session.create).not.toHaveBeenCalled();
  });

  it.each([
    ['production, credentials', { NODE_ENV: 'production', GITHUB_CLIENT_ID: 'cid', GITHUB_CLIENT_SECRET: 'secret' }],
    ['production, credentials, mock flag', { NODE_ENV: 'production', GITHUB_CLIENT_ID: 'cid', GITHUB_CLIENT_SECRET: 'secret', GITHUB_OAUTH_MOCK: 'true' }],
    ['development, credentials, public API_URL, mock flag', { NODE_ENV: 'development', API_URL: 'https://api.example.com', GITHUB_CLIENT_ID: 'cid', GITHUB_CLIENT_SECRET: 'secret', GITHUB_OAUTH_MOCK: 'true' }],
  ])('never honours a mock code with real credentials (%s)', async (_label, env) => {
    setEnv(env);
    githubVouchesFor('someone@example.test');
    await expect(failureOf(service.handleGitHubCallback(GITHUB_MOCK_CODE, 'ip', 'ua'))).resolves.toBe('state');
    // Since the hotfix merge (855565a) a "mock_" code is refused before GitHub is contacted.
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(prisma.platformUser.findUnique).not.toHaveBeenCalled();
    expect(prisma.platformUser.create).not.toHaveBeenCalled();
    expect(prisma.session.create).not.toHaveBeenCalled();
  });

  it('creates a new, email-verified account for a verified GitHub identity', async () => {
    realMode();
    githubVouchesFor('new.person@example.test');
    prisma.platformUser.findUnique.mockResolvedValue(null);

    const res = await service.handleGitHubCallback('good-code', 'ip', 'ua');

    expect(prisma.platformUser.findUnique).toHaveBeenCalledWith({ where: { email: 'new.person@example.test' } });
    const data = prisma.platformUser.create.mock.calls[0][0].data;
    expect(data).toMatchObject({ email: 'new.person@example.test', emailVerified: true, name: 'Real Dev' });
    expect(data.passwordHash).toMatch(/^\$argon2id\$/);
    expect(prisma.session.create).toHaveBeenCalledTimes(1);
    expect(res.token).toMatch(/^[0-9a-f]{64}$/);
  });

  it('signs in an existing account whose email is verified', async () => {
    realMode();
    githubVouchesFor('verified@example.test');
    prisma.platformUser.findUnique.mockResolvedValue({
      id: 'u1', email: 'verified@example.test', name: 'V', role: 'MEMBER', avatarUrl: null, emailVerified: true,
    });

    await service.handleGitHubCallback('good-code', 'ip', 'ua');

    expect(prisma.platformUser.create).not.toHaveBeenCalled();
    expect(prisma.platformUser.update).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'u1' } }));
    expect(prisma.platformUser.update.mock.calls[0][0].data).not.toHaveProperty('passwordHash');
    expect(prisma.session.create).toHaveBeenCalledTimes(1);
  });

  it('refuses an existing account whose email was never verified (pre-registration hijack)', async () => {
    realMode();
    githubVouchesFor('victim@example.test');
    // Someone registered the victim's address with a password of their own, unverified.
    prisma.platformUser.findUnique.mockResolvedValue({
      id: 'u2', email: 'victim@example.test', name: 'X', role: 'MEMBER', avatarUrl: null, emailVerified: false,
    });

    await expect(failureOf(service.handleGitHubCallback('good-code', 'ip', 'ua'))).resolves.toBe(
      'account_exists_unverified',
    );
    expect(prisma.platformUser.update).not.toHaveBeenCalled();
    expect(prisma.session.create).not.toHaveBeenCalled();
  });

  it.each([
    ['the retired mock account', RETIRED_GITHUB_MOCK_EMAIL],
    ["the local mock's address", GITHUB_MOCK_EMAIL],
  ])('never lets a real GitHub identity reach %s', async (_label, email) => {
    realMode();
    githubVouchesFor(email);
    await expect(failureOf(service.handleGitHubCallback('good-code', 'ip', 'ua'))).resolves.toBe('blocked_identity');
    expect(prisma.platformUser.findUnique).not.toHaveBeenCalled();
    expect(prisma.session.create).not.toHaveBeenCalled();
  });

  it('handles an account created concurrently by a double-submitted callback', async () => {
    realMode();
    githubVouchesFor('race@example.test');
    prisma.platformUser.findUnique
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ id: 'u3', email: 'race@example.test', name: 'R', role: 'MEMBER', avatarUrl: null, emailVerified: true });
    prisma.platformUser.create.mockRejectedValueOnce(Object.assign(new Error('Unique constraint'), { code: 'P2002' }));

    await service.handleGitHubCallback('good-code', 'ip', 'ua');
    expect(prisma.platformUser.update).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'u3' } }));
    expect(prisma.session.create).toHaveBeenCalledTimes(1);
  });

  describe('local development mock', () => {
    beforeEach(() => setEnv({ NODE_ENV: 'development', GITHUB_OAUTH_MOCK: 'true', API_URL: 'http://localhost:4000' }));

    it('signs in the fixed local developer without contacting GitHub', async () => {
      prisma.platformUser.findUnique.mockResolvedValue(null);
      await service.handleGitHubCallback(GITHUB_MOCK_CODE, 'ip', 'ua');
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(prisma.platformUser.create.mock.calls[0][0].data).toMatchObject({ email: GITHUB_MOCK_EMAIL, emailVerified: true });
      expect(prisma.session.create).toHaveBeenCalledTimes(1);
    });

    it('accepts only the code its own redirect produces', async () => {
      await expect(failureOf(service.handleGitHubCallback('mock_anything_else', 'ip', 'ua'))).resolves.toBe('state');
      expect(prisma.platformUser.findUnique).not.toHaveBeenCalled();
    });
  });
});
