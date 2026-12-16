import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import cookieParser from 'cookie-parser';
import type { AddressInfo } from 'net';
import { AuthController } from './auth.controller';
import { AuthService } from './auth.service';
import { HttpExceptionFilter } from '../common/filters/http-exception.filter';
import { GITHUB_LOGIN_MESSAGES, GITHUB_MOCK_CODE, GithubLoginError } from './github-oauth';

// Real HTTP round trips: the first request to a fresh Nest app can exceed Jest's 5 s default
// while several test files run in parallel.
jest.setTimeout(20_000);

/**
 * H1 over real HTTP: the GitHub sign-in routes with the real controller,
 * cookie parsing and redirects; only AuthService is mocked.
 */
describe('GitHub sign-in routes over HTTP', () => {
  const ENV_KEYS = ['NODE_ENV', 'API_URL', 'DASHBOARD_URL', 'GITHUB_CLIENT_ID', 'GITHUB_CLIENT_SECRET', 'GITHUB_OAUTH_MOCK'] as const;
  const savedEnv: Record<string, string | undefined> = {};
  const DASHBOARD = 'http://dash.example.test';
  const authService = {
    handleGitHubCallback: jest.fn(),
    validateSession: jest.fn().mockResolvedValue(null),
  };
  let app: INestApplication;
  let base: string;

  const setEnv = (env: Partial<Record<(typeof ENV_KEYS)[number], string>>) => {
    for (const k of ENV_KEYS) delete process.env[k];
    Object.assign(process.env, { DASHBOARD_URL: DASHBOARD }, env);
  };
  const realMode = (apiUrl = 'http://api.example.test') =>
    setEnv({ NODE_ENV: 'production', API_URL: apiUrl, GITHUB_CLIENT_ID: 'cid', GITHUB_CLIENT_SECRET: 'secret' });

  beforeAll(async () => {
    for (const k of ENV_KEYS) savedEnv[k] = process.env[k];
    const moduleRef = await Test.createTestingModule({
      controllers: [AuthController],
      providers: [{ provide: AuthService, useValue: authService }],
    }).compile();
    app = moduleRef.createNestApplication({ logger: false });
    app.use(cookieParser());
    app.setGlobalPrefix('api/v1');
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));
    app.useGlobalFilters(new HttpExceptionFilter());
    await app.listen(0, '127.0.0.1');
    base = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}/api/v1/auth`;
  });

  afterAll(async () => {
    await app?.close();
    for (const k of ENV_KEYS) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
  });

  beforeEach(() => {
    authService.handleGitHubCallback.mockReset();
    authService.handleGitHubCallback.mockResolvedValue({
      token: 'a'.repeat(64),
      expiresAt: new Date(Date.now() + 3600_000),
      user: { id: 'u1' },
    });
  });

  async function get(path: string, cookie?: string) {
    const res = await fetch(`${base}${path}`, {
      redirect: 'manual',
      headers: cookie ? { cookie } : {},
    });
    const cookies = res.headers.getSetCookie();
    return {
      status: res.status,
      location: res.headers.get('location') ?? '',
      cookies,
      cookie: (name: string) => cookies.find((c) => c.startsWith(`${name}=`)),
    };
  }

  /** Starts a sign-in and returns the state the browser would carry back. */
  async function start() {
    const r = await get('/github');
    const stateCookie = r.cookie('skynode_oauth_state')!;
    const value = stateCookie.split(';')[0]!.split('=')[1]!;
    return { value, cookieHeader: `skynode_oauth_state=${value}` };
  }

  const loginError = (failure: keyof typeof GITHUB_LOGIN_MESSAGES) =>
    `${DASHBOARD}/login?error=${encodeURIComponent(GITHUB_LOGIN_MESSAGES[failure])}`;

  describe('GET /auth/github', () => {
    it('refuses when GitHub is not configured — no mock, no state (production today)', async () => {
      setEnv({ NODE_ENV: 'production', API_URL: 'https://api.example.test' });
      const r = await get('/github');
      expect(r.status).toBe(302);
      expect(r.location).toBe(loginError('not_configured'));
      expect(r.location).not.toContain('mock');
      expect(r.cookie('skynode_oauth_state')).toBeUndefined();
    });

    it('ignores the mock flag outside local development', async () => {
      setEnv({ NODE_ENV: 'production', GITHUB_OAUTH_MOCK: 'true' });
      const r = await get('/github');
      expect(r.location).toBe(loginError('not_configured'));
    });

    it('redirects to GitHub with a state that matches a short-lived, HttpOnly, Lax cookie', async () => {
      realMode();
      const r = await get('/github');
      expect(r.status).toBe(302);
      const url = new URL(r.location);
      expect(`${url.origin}${url.pathname}`).toBe('https://github.com/login/oauth/authorize');
      expect(url.searchParams.get('client_id')).toBe('cid');
      expect(url.searchParams.get('redirect_uri')).toBe('http://api.example.test/api/v1/auth/github/callback');
      expect(url.searchParams.get('scope')).toBe('user:email');
      const state = url.searchParams.get('state')!;
      expect(state).toMatch(/^[A-Za-z0-9_-]{43}$/);

      const c = r.cookie('skynode_oauth_state')!;
      expect(c.startsWith(`skynode_oauth_state=${state};`)).toBe(true);
      expect(c).toMatch(/HttpOnly/i);
      expect(c).toMatch(/SameSite=Lax/i);
      expect(c).toMatch(/Path=\/api\/v1\/auth\/github(;|$)/);
      expect(c).toMatch(/Max-Age=600/);
    });

    it('marks the state cookie Secure when the API is served over https', async () => {
      realMode('https://api.example.test');
      expect((await get('/github')).cookie('skynode_oauth_state')).toMatch(/Secure/);
    });

    it('issues a fresh state every time', async () => {
      realMode();
      const a = await start();
      const b = await start();
      expect(a.value).not.toBe(b.value);
    });

    it('uses the mock only in explicitly configured local development, still with a state', async () => {
      setEnv({ NODE_ENV: 'development', GITHUB_OAUTH_MOCK: 'true', API_URL: 'http://localhost:4000' });
      const r = await get('/github');
      const url = new URL(r.location);
      expect(`${url.origin}${url.pathname}`).toBe('http://localhost:4000/api/v1/auth/github/callback');
      expect(url.searchParams.get('code')).toBe(GITHUB_MOCK_CODE);
      expect(r.cookie('skynode_oauth_state')!.startsWith(`skynode_oauth_state=${url.searchParams.get('state')};`)).toBe(true);
    });
  });

  describe('GET /auth/github/callback', () => {
    beforeEach(() => realMode());

    it('signs in when the state matches, then clears the state cookie', async () => {
      const s = await start();
      const r = await get(`/github/callback?code=gh_code_1&state=${s.value}`, s.cookieHeader);
      expect(r.status).toBe(302);
      expect(r.location).toBe(`${DASHBOARD}/projects`);
      expect(authService.handleGitHubCallback).toHaveBeenCalledWith('gh_code_1', expect.any(String), expect.any(String));
      expect(r.cookie('skynode_session')).toMatch(/HttpOnly/i);
      expect(r.cookie('skynode_oauth_state')).toMatch(/Expires=Thu, 01 Jan 1970/);
    });

    it.each([
      ['the old attack URL (mock code, no state)', `?code=${GITHUB_MOCK_CODE}`, false],
      ['no state cookie', '?code=c&state=STATE', false],
      ['no state parameter', '?code=c', true],
      ['a different state', '?code=c&state=' + 'Z'.repeat(43), true],
      ['a repeated state parameter', '?code=c&state=STATE&state=STATE', true],
    ])('refuses %s without calling the service', async (_label, query, sendCookie) => {
      const s = await start();
      const r = await get(`/github/callback${query.replace(/STATE/g, s.value)}`, sendCookie ? s.cookieHeader : undefined);
      expect(r.status).toBe(302);
      expect(r.location).toBe(loginError('state'));
      expect(r.cookie('skynode_session')).toBeUndefined();
      expect(r.cookie('skynode_oauth_state')).toMatch(/Expires=Thu, 01 Jan 1970/);
      expect(authService.handleGitHubCallback).not.toHaveBeenCalled();
    });

    it('reports a cancelled authorization without calling the service', async () => {
      const s = await start();
      const r = await get(`/github/callback?error=access_denied&state=${s.value}`, s.cookieHeader);
      expect(r.location).toBe(loginError('denied'));
      expect(authService.handleGitHubCallback).not.toHaveBeenCalled();
    });

    it.each([
      ['missing', ''],
      ['with spaces', '&code=a%20b'],
      ['too long', `&code=${'a'.repeat(300)}`],
    ])('refuses a code that is %s', async (_label, codePart) => {
      const s = await start();
      const r = await get(`/github/callback?state=${s.value}${codePart}`, s.cookieHeader);
      expect(r.location).toBe(loginError('state'));
      expect(authService.handleGitHubCallback).not.toHaveBeenCalled();
    });

    it('shows the fixed message for a refused identity, with no session', async () => {
      authService.handleGitHubCallback.mockRejectedValue(
        new GithubLoginError('account_exists_unverified', 'detail for the log only'),
      );
      const s = await start();
      const r = await get(`/github/callback?code=c&state=${s.value}`, s.cookieHeader);
      expect(r.location).toBe(loginError('account_exists_unverified'));
      expect(r.location).not.toContain('detail');
      expect(r.cookie('skynode_session')).toBeUndefined();
    });

    it('never reflects internal error text to the browser', async () => {
      authService.handleGitHubCallback.mockRejectedValue(new Error('db password=hunter2 at 10.0.0.5'));
      const s = await start();
      const r = await get(`/github/callback?code=c&state=${s.value}`, s.cookieHeader);
      expect(r.location).toBe(loginError('upstream'));
      expect(decodeURIComponent(r.location)).not.toMatch(/hunter2|10\.0\.0\.5|password/);
    });
  });
});
