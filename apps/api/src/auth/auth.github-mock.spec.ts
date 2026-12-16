/**
 * Regression tests for the GitHub mock-login hotfix (855565a), carried into the Phase 1 GitHub sign-in.
 *
 * Build 69e3681 signed anyone in as github.developer@skynode.dev:
 *   - GET /auth/github redirected to the callback with code=mock_github_dev when GITHUB_CLIENT_ID was unset;
 *   - the callback used the mock account for ANY request when the credentials were unset, and for any
 *     code starting with "mock_" even when they were set.
 *
 * In this build GitHub sign-in has three modes (github-oauth.ts): "real" (credentials set), a local mock
 * that ONLY runs with NODE_ENV=development + GITHUB_OAUTH_MOCK=true + a loopback API_URL, and "disabled".
 * These tests pin, in production mode, development mode and with NODE_ENV unset:
 *   - no mock sign-in outside that exact local setup (also when GITHUB_OAUTH_MOCK=true is set);
 *   - "mock_" codes are refused before GitHub is contacted, also when credentials are set;
 *   - no GitHub identity can claim the retired account or the local mock's address;
 *   - sessions of the retired account are refused (Redis and PostgreSQL paths) and kept for investigation;
 *   - real GitHub sign-in keeps working.
 * They run the real AuthController and AuthService over HTTP; the database and Redis are in-memory mocks,
 * and GitHub is faked: every other non-loopback request fails the test.
 */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import cookieParser from 'cookie-parser';
import { readdirSync, readFileSync, statSync } from 'fs';
import { join, relative, sep } from 'path';
import { AuthController } from './auth.controller';
import { AuthService } from './auth.service';
import {
  GITHUB_LOGIN_MESSAGES,
  GITHUB_MOCK_CODE,
  GITHUB_MOCK_EMAIL,
  GITHUB_STATE_COOKIE,
  GithubLoginError,
  RETIRED_GITHUB_MOCK_EMAIL,
  generateOAuthState,
} from './github-oauth';
import { PrismaService } from '../prisma/prisma.service';
import { REDIS_CLIENT } from '../redis/redis.module';
import { HttpExceptionFilter } from '../common/filters/http-exception.filter';

// Real HTTP round trips: the first request to a fresh Nest app can exceed Jest's 5 s default
// while several test files run in parallel.
jest.setTimeout(20_000);

const CLIENT_ID = 'test-github-client-id';
const CLIENT_SECRET = 'test-github-client-secret';
const VALID_CODE = 'a1b2c3d4e5f6a7b8c9d0';
const API_URL = 'https://api.example.test';
const LOOPBACK_API_URL = 'http://localhost:4000';
const DASHBOARD_URL = 'https://dashboard.example.test';
const MOCK_CODES = ['mock_github_dev', 'mock_', 'MOCK_github_dev', 'Mock_anything', ' mock_padded '];
const FUTURE = () => new Date(Date.now() + 3600_000);

const ENV_KEYS = [
  'NODE_ENV',
  'GITHUB_CLIENT_ID',
  'GITHUB_CLIENT_SECRET',
  'GITHUB_OAUTH_MOCK',
  'API_URL',
  'DASHBOARD_URL',
] as const;
const savedEnv: Record<string, string | undefined> = {};

const prisma = {
  platformUser: { findUnique: jest.fn(), create: jest.fn(), update: jest.fn(), count: jest.fn() },
  session: { create: jest.fn(), findUnique: jest.fn(), delete: jest.fn(), deleteMany: jest.fn() },
};
const redis = { get: jest.fn(), setex: jest.fn(), del: jest.fn() };

// ── Fake GitHub ──────────────────────────────────────────────────────────────
const realFetch = global.fetch;
let githubCalls: string[] = [];
let githubIdentity: { user: Record<string, unknown>; emails: Array<Record<string, unknown>> };

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

function fakeFetch(input: any, init?: any): Promise<Response> {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  const host = new URL(url).hostname;
  if (host === '127.0.0.1' || host === 'localhost') return realFetch(input, init);
  githubCalls.push(url);
  if (url === 'https://github.com/login/oauth/access_token' && init?.method === 'POST') {
    const body = JSON.parse(String(init.body ?? '{}'));
    if (body.client_id !== CLIENT_ID || body.client_secret !== CLIENT_SECRET) {
      return Promise.resolve(json({ error: 'incorrect_client_credentials' }));
    }
    if (body.code !== VALID_CODE) {
      return Promise.resolve(json({ error: 'bad_verification_code', error_description: 'The code passed is incorrect or expired.' }));
    }
    return Promise.resolve(json({ access_token: 'gho_fake_access_token', token_type: 'bearer', scope: 'user:email' }));
  }
  if (url === 'https://api.github.com/user') return Promise.resolve(json(githubIdentity.user));
  if (url === 'https://api.github.com/user/emails') return Promise.resolve(json(githubIdentity.emails));
  return Promise.reject(new Error(`unexpected egress to ${host} in a unit test`));
}

/** A verified, primary GitHub identity (Phase 1 trusts nothing else). */
function githubUser(login: string, email: string) {
  return {
    user: { id: 4242, login, name: 'Octo Dev', avatar_url: 'https://avatars.example.test/1' },
    emails: [{ email, primary: true, verified: true }],
  };
}

// ── Helpers ──────────────────────────────────────────────────────────────────
async function startApp(): Promise<{ app: INestApplication; base: string }> {
  const moduleRef = await Test.createTestingModule({
    controllers: [AuthController],
    providers: [
      AuthService,
      { provide: PrismaService, useValue: prisma },
      { provide: REDIS_CLIENT, useValue: redis },
    ],
  }).compile();
  const app = moduleRef.createNestApplication({ logger: false });
  app.use(cookieParser());
  app.setGlobalPrefix('api/v1'); // same prefix and filter as main.ts
  app.useGlobalFilters(new HttpExceptionFilter());
  await app.listen(0, '127.0.0.1');
  const { port } = app.getHttpServer().address();
  return { app, base: `http://127.0.0.1:${port}/api/v1` };
}

async function get(url: string, cookie?: string) {
  const res = await realFetch(url, { redirect: 'manual', headers: cookie ? { Cookie: cookie } : {} });
  const body = await res.text();
  return {
    status: res.status,
    location: res.headers.get('location'),
    setCookie: res.headers.getSetCookie().join('\n'),
    body,
  };
}

/** Calls the callback the way a browser returning from GitHub does: matching state cookie and parameter. */
async function callback(base: string, code?: string, opts: { state?: boolean } = {}) {
  const query = new URLSearchParams();
  if (code !== undefined) query.set('code', code);
  if (opts.state === false) return get(`${base}/auth/github/callback?${query}`);
  const state = generateOAuthState();
  query.set('state', state);
  return get(`${base}/auth/github/callback?${query}`, `${GITHUB_STATE_COOKIE}=${state}`);
}

function setCredentials(id?: string, secret?: string) {
  if (id === undefined) delete process.env.GITHUB_CLIENT_ID;
  else process.env.GITHUB_CLIENT_ID = id;
  if (secret === undefined) delete process.env.GITHUB_CLIENT_SECRET;
  else process.env.GITHUB_CLIENT_SECRET = secret;
}

function setNodeEnv(value: string | undefined) {
  if (value === undefined) delete process.env.NODE_ENV;
  else process.env.NODE_ENV = value;
}

const errorText = (res: { location: string | null }) =>
  new URL(res.location ?? 'http://invalid/').searchParams.get('error') ?? '';

function expectNoSignIn(res: { status: number; location: string | null; setCookie: string }) {
  expect(res.status).toBe(302);
  expect(res.location?.startsWith(`${DASHBOARD_URL}/login?error=`)).toBe(true);
  expect(res.setCookie).not.toContain('skynode_session=');
  expect(prisma.platformUser.findUnique).not.toHaveBeenCalled();
  expect(prisma.platformUser.create).not.toHaveBeenCalled();
  expect(prisma.platformUser.update).not.toHaveBeenCalled();
  expect(prisma.session.create).not.toHaveBeenCalled();
  expect(redis.setex).not.toHaveBeenCalled();
}

/** GET /auth/github must not start a mock sign-in: no callback redirect, no mock code, no cookies. */
function expectNotConfiguredRedirect(res: { status: number; location: string | null; setCookie: string }) {
  expect(res.status).toBe(302);
  expect(res.location?.startsWith(`${DASHBOARD_URL}/login?error=`)).toBe(true);
  expect(errorText(res)).toBe(GITHUB_LOGIN_MESSAGES.not_configured);
  expect(res.location).not.toContain('callback');
  expect(res.location).not.toContain('mock_');
  expect(res.setCookie).not.toContain('skynode_session=');
  expect(res.setCookie).not.toContain(`${GITHUB_STATE_COOKIE}=`);
}

async function expectGithubLoginError(promise: Promise<unknown>, failure: string) {
  const err = await promise.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(GithubLoginError);
  expect((err as GithubLoginError).failure).toBe(failure);
}

function existingUser(email: string) {
  return { id: 'user-1', email, name: 'Octo Dev', role: 'MEMBER', avatarUrl: null, lockedUntil: null, emailVerified: true };
}

let app: INestApplication;
let base: string;
let service: AuthService;

beforeAll(async () => {
  for (const k of ENV_KEYS) savedEnv[k] = process.env[k];
  ({ app, base } = await startApp());
  service = app.get(AuthService);
  await get(`${base}/auth/github`); // warm-up: the first request to a fresh app is slow
});
afterAll(async () => {
  await app.close();
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
});

beforeEach(() => {
  jest.resetAllMocks();
  delete process.env.GITHUB_OAUTH_MOCK;
  process.env.API_URL = API_URL;
  process.env.DASHBOARD_URL = DASHBOARD_URL;
  githubCalls = [];
  githubIdentity = githubUser('octo-dev', 'octo.dev@example.test');
  jest.spyOn(global, 'fetch').mockImplementation(fakeFetch as typeof fetch);
  prisma.session.create.mockResolvedValue({});
  redis.setex.mockResolvedValue('OK');
  redis.get.mockResolvedValue(null);
});
afterEach(() => {
  jest.restoreAllMocks();
});

describe.each([
  ['production', 'production'],
  ['development', 'development'],
  ['NODE_ENV unset', undefined],
])('GitHub sign-in hotfix (%s)', (_label, nodeEnv) => {
  beforeEach(() => setNodeEnv(nodeEnv));

  describe('without GitHub credentials (the production configuration since the hotfix)', () => {
    beforeEach(() => setCredentials(undefined, undefined));

    it('GET /auth/github never starts a mock sign-in: it sends the browser back to the login page', async () => {
      expectNotConfiguredRedirect(await get(`${base}/auth/github`));
    });

    it('GITHUB_OAUTH_MOCK=true does not enable the mock on a non-loopback API_URL', async () => {
      process.env.GITHUB_OAUTH_MOCK = 'true';
      expectNotConfiguredRedirect(await get(`${base}/auth/github`));
    });

    it('a client id without a secret is not enough', async () => {
      setCredentials(CLIENT_ID, undefined);
      expectNotConfiguredRedirect(await get(`${base}/auth/github`));
    });

    it('whitespace-only credentials count as missing', async () => {
      setCredentials('  ', '\t');
      expectNotConfiguredRedirect(await get(`${base}/auth/github`));
    });

    it.each([
      ['code=mock_github_dev', 'mock_github_dev'],
      ['an arbitrary code', VALID_CODE],
      ['no code at all', undefined],
    ])('the callback with %s signs nobody in', async (_name, code) => {
      const res = await callback(base, code);
      expectNoSignIn(res);
      expect(errorText(res)).toBe(code === undefined ? GITHUB_LOGIN_MESSAGES.state : GITHUB_LOGIN_MESSAGES.not_configured);
      expect(githubCalls).toEqual([]);
    });

    it('the service refuses the mock code (not configured)', async () => {
      await expectGithubLoginError(service.handleGitHubCallback('mock_github_dev', '127.0.0.1', 'jest'), 'not_configured');
      expect(prisma.session.create).not.toHaveBeenCalled();
      expect(githubCalls).toEqual([]);
    });
  });

  describe('with GitHub credentials configured', () => {
    beforeEach(() => setCredentials(CLIENT_ID, CLIENT_SECRET));

    it('GET /auth/github redirects to GitHub (never to the mock), with a CSRF state cookie', async () => {
      process.env.GITHUB_OAUTH_MOCK = 'true'; // ignored outside local development
      const res = await get(`${base}/auth/github`);
      expect(res.status).toBe(302);
      const location = new URL(res.location ?? '');
      expect(location.origin + location.pathname).toBe('https://github.com/login/oauth/authorize');
      expect(location.searchParams.get('client_id')).toBe(CLIENT_ID);
      expect(location.searchParams.get('redirect_uri')).toBe(`${API_URL}/api/v1/auth/github/callback`);
      expect(location.searchParams.get('scope')).toBe('user:email');
      expect(location.searchParams.get('state')).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(res.location).not.toContain('mock_');
      expect(res.setCookie).toContain(`${GITHUB_STATE_COOKIE}=${location.searchParams.get('state')}`);
      expect(res.setCookie).not.toContain('skynode_session=');
    });

    it.each(MOCK_CODES)('the callback refuses code %j before contacting GitHub', async (code) => {
      const res = await callback(base, code);
      expectNoSignIn(res);
      expect(errorText(res)).toBe(GITHUB_LOGIN_MESSAGES.state);
      expect(githubCalls).toEqual([]);
    });

    it.each(MOCK_CODES)('the service refuses code %j before contacting GitHub', async (code) => {
      await expectGithubLoginError(service.handleGitHubCallback(code, '127.0.0.1', 'jest'), 'state');
      expect(githubCalls).toEqual([]);
    });

    it('a missing or empty code is refused without contacting GitHub', async () => {
      expectNoSignIn(await callback(base, undefined));
      expectNoSignIn(await callback(base, ''));
      await expectGithubLoginError(
        service.handleGitHubCallback(undefined as unknown as string, '127.0.0.1', 'jest'),
        'state',
      );
      expect(githubCalls).toEqual([]);
    });

    it('a valid code without the matching state cookie is refused without contacting GitHub', async () => {
      expectNoSignIn(await callback(base, VALID_CODE, { state: false }));
      expect(githubCalls).toEqual([]);
    });

    it('a code GitHub rejects signs nobody in', async () => {
      const res = await callback(base, 'not-a-valid-code');
      expectNoSignIn(res);
      expect(githubCalls).toEqual(['https://github.com/login/oauth/access_token']);
    });

    it('real GitHub sign-in still works for an existing user', async () => {
      const user = existingUser('octo.dev@example.test');
      prisma.platformUser.findUnique.mockResolvedValue(user);
      prisma.platformUser.update.mockResolvedValue(user);

      const res = await callback(base, VALID_CODE);

      expect(res.status).toBe(302);
      expect(res.location).toBe(`${DASHBOARD_URL}/projects`);
      expect(res.setCookie).toMatch(/skynode_session=[0-9a-f]{64};/);
      expect(prisma.platformUser.findUnique).toHaveBeenCalledWith({ where: { email: 'octo.dev@example.test' } });
      expect(prisma.session.create).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ userId: 'user-1' }) }),
      );
      expect(githubCalls).toEqual([
        'https://github.com/login/oauth/access_token',
        'https://api.github.com/user',
        'https://api.github.com/user/emails',
      ]);
    });

    it('real GitHub sign-in still registers a new user', async () => {
      githubIdentity = githubUser('new-dev', 'New.Dev@Example.test');
      prisma.platformUser.findUnique.mockResolvedValue(null);
      prisma.platformUser.count.mockResolvedValue(3);
      prisma.platformUser.create.mockImplementation(async ({ data }: any) => ({ id: 'user-2', ...data }));

      const res = await callback(base, VALID_CODE);

      expect(res.status).toBe(302);
      expect(res.location).toBe(`${DASHBOARD_URL}/projects`);
      expect(res.setCookie).toContain('skynode_session=');
      expect(prisma.platformUser.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ email: 'new.dev@example.test', role: 'MEMBER', emailVerified: true }),
        }),
      );
    });

    it.each([
      ['the retired mock account', RETIRED_GITHUB_MOCK_EMAIL],
      ['the retired mock account, other letter case', 'GitHub.Developer@SkyNode.dev'],
      ["the local mock's address", GITHUB_MOCK_EMAIL],
    ])('a GitHub identity cannot claim %s', async (_name, email) => {
      githubIdentity = githubUser('claimer', email);
      const res = await callback(base, VALID_CODE);
      expectNoSignIn(res);
      expect(errorText(res)).toBe(GITHUB_LOGIN_MESSAGES.blocked_identity);
      await expectGithubLoginError(service.handleGitHubCallback(VALID_CODE, '127.0.0.1', 'jest'), 'blocked_identity');
      expect(prisma.session.create).not.toHaveBeenCalled();
    });
  });

  describe('existing sessions of the retired mock account', () => {
    beforeEach(() => setCredentials(undefined, undefined));

    it('a session cached in Redis is refused (and nothing is deleted)', async () => {
      redis.get.mockResolvedValue(
        JSON.stringify({ userId: 'mock-user', email: RETIRED_GITHUB_MOCK_EMAIL, role: 'ADMIN', expiresAt: FUTURE().toISOString() }),
      );
      const res = await get(`${base}/auth/me`, 'skynode_session=old-mock-session-token');
      expect(res.status).toBe(401);
      expect(await service.validateSession('old-mock-session-token')).toBeNull();
      expect(redis.del).not.toHaveBeenCalled();
      expect(prisma.session.findUnique).not.toHaveBeenCalled();
      expect(prisma.platformUser.findUnique).not.toHaveBeenCalled();
    });

    it('a session stored only in PostgreSQL is refused, kept and not re-cached', async () => {
      prisma.session.findUnique.mockResolvedValue({
        id: 'session-1',
        token: 'old-mock-session-token',
        expiresAt: FUTURE(),
        user: { id: 'mock-user', email: 'GitHub.Developer@skynode.dev', role: 'MEMBER', name: 'GitHub Developer', avatarUrl: null },
      });
      const res = await get(`${base}/auth/me`, 'skynode_session=old-mock-session-token');
      expect(res.status).toBe(401);
      expect(await service.validateSession('old-mock-session-token')).toBeNull();
      expect(prisma.session.delete).not.toHaveBeenCalled();
      expect(prisma.session.deleteMany).not.toHaveBeenCalled();
      expect(redis.setex).not.toHaveBeenCalled();
    });

    it('sessions of other users keep working (cached and stored)', async () => {
      const profile = {
        id: 'user-1', email: 'octo.dev@example.test', name: 'Octo Dev', role: 'MEMBER', avatarUrl: null,
        emailVerified: true, mfaEnabled: false, lastLoginAt: null, createdAt: new Date(),
      };
      prisma.platformUser.findUnique.mockResolvedValue(profile);

      redis.get.mockResolvedValue(
        JSON.stringify({ userId: 'user-1', email: 'octo.dev@example.test', role: 'MEMBER', expiresAt: FUTURE().toISOString() }),
      );
      const cached = await get(`${base}/auth/me`, 'skynode_session=good-token');
      expect(cached.status).toBe(200);
      expect(cached.body).toContain('octo.dev@example.test');

      redis.get.mockResolvedValue(null);
      prisma.session.findUnique.mockResolvedValue({
        id: 'session-2', token: 'good-token', expiresAt: FUTURE(),
        user: { id: 'user-1', email: 'octo.dev@example.test', role: 'MEMBER', name: 'Octo Dev', avatarUrl: null },
      });
      const stored = await get(`${base}/auth/me`, 'skynode_session=good-token');
      expect(stored.status).toBe(200);
      expect(redis.setex).toHaveBeenCalled(); // re-cached as before
    });
  });
});

describe('the local-development mock runs ONLY with NODE_ENV=development + GITHUB_OAUTH_MOCK=true + a loopback API_URL', () => {
  beforeEach(() => setCredentials(undefined, undefined));

  it.each([
    ['production, loopback API_URL', 'production', LOOPBACK_API_URL, 'true'],
    ['NODE_ENV unset, loopback API_URL', undefined, LOOPBACK_API_URL, 'true'],
    ['NODE_ENV=test, loopback API_URL', 'test', LOOPBACK_API_URL, 'true'],
    ['development, public API_URL', 'development', API_URL, 'true'],
    ['development, loopback API_URL, flag "1"', 'development', LOOPBACK_API_URL, '1'],
    ['development, loopback API_URL, no flag', 'development', LOOPBACK_API_URL, undefined],
  ])('no mock: %s', async (_name, nodeEnv, apiUrl, flag) => {
    setNodeEnv(nodeEnv);
    process.env.API_URL = apiUrl;
    if (flag === undefined) delete process.env.GITHUB_OAUTH_MOCK;
    else process.env.GITHUB_OAUTH_MOCK = flag;

    expectNotConfiguredRedirect(await get(`${base}/auth/github`));
    const res = await callback(base, GITHUB_MOCK_CODE);
    expectNoSignIn(res);
    expect(errorText(res)).toBe(GITHUB_LOGIN_MESSAGES.not_configured);
  });

  it('in that exact setup it signs in the local mock address, never the retired account', async () => {
    setNodeEnv('development');
    process.env.API_URL = LOOPBACK_API_URL;
    process.env.GITHUB_OAUTH_MOCK = 'true';
    prisma.platformUser.findUnique.mockResolvedValue(null);
    prisma.platformUser.count.mockResolvedValue(1);
    prisma.platformUser.create.mockImplementation(async ({ data }: any) => ({ id: 'local-mock', role: 'MEMBER', ...data }));

    const start = await get(`${base}/auth/github`);
    expect(start.status).toBe(302);
    const location = new URL(start.location ?? '');
    expect(location.origin + location.pathname).toBe(`${LOOPBACK_API_URL}/api/v1/auth/github/callback`);
    expect(location.searchParams.get('code')).toBe(GITHUB_MOCK_CODE);
    const state = location.searchParams.get('state') ?? '';
    expect(start.setCookie).toContain(`${GITHUB_STATE_COOKIE}=${state}`);

    const done = await get(
      `${base}/auth/github/callback?${new URLSearchParams({ code: GITHUB_MOCK_CODE, state })}`,
      `${GITHUB_STATE_COOKIE}=${state}`,
    );
    expect(done.status).toBe(302);
    expect(done.location).toBe(`${DASHBOARD_URL}/projects`);
    expect(done.setCookie).toContain('skynode_session=');
    expect(prisma.platformUser.findUnique).toHaveBeenCalledWith({ where: { email: GITHUB_MOCK_EMAIL } });
    expect(prisma.platformUser.create.mock.calls[0][0].data.email).toBe(GITHUB_MOCK_EMAIL);
    expect(GITHUB_MOCK_EMAIL).not.toBe(RETIRED_GITHUB_MOCK_EMAIL);
    expect(githubCalls).toEqual([]);

    // The local mock's session is a normal session: it is not caught by the retired-account refusal.
    redis.get.mockResolvedValue(
      JSON.stringify({ userId: 'local-mock', email: GITHUB_MOCK_EMAIL, role: 'MEMBER', expiresAt: FUTURE().toISOString() }),
    );
    expect(await service.validateSession('local-mock-session')).toMatchObject({ email: GITHUB_MOCK_EMAIL });
  });
});

describe('source checks', () => {
  const srcRoot = join(__dirname, '..');
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      if (statSync(p).isDirectory()) walk(p);
      else if (p.endsWith('.ts') && !p.endsWith('.spec.ts')) files.push(p);
    }
  };
  walk(srcRoot);
  const rel = (f: string) => relative(srcRoot, f).split(sep).join('/');
  const filesContaining = (needle: string) => files.filter((f) => readFileSync(f, 'utf8').includes(needle)).map(rel);

  it.each(['dev simulation', 'local development mode', 'GitHub Developer'])(
    'the 69e3681 mock code (%j) is gone from every non-test source file',
    (needle) => {
      expect(files.length).toBeGreaterThan(20);
      expect(filesContaining(needle)).toEqual([]);
    },
  );

  it.each(['mock_github_dev', 'github.developer@skynode.dev'])(
    '%j is defined only in auth/github-oauth.ts (the single, gated definition)',
    (needle) => {
      expect(filesContaining(needle)).toEqual(['auth/github-oauth.ts']);
    },
  );
});
