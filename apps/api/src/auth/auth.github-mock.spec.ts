/**
 * Regression tests for the GitHub mock-login hotfix.
 *
 * Build 69e3681 signed anyone in as github.developer@skynode.dev:
 *   - GET /auth/github redirected to the callback with code=mock_github_dev when GITHUB_CLIENT_ID was unset;
 *   - the callback used the mock account for ANY request when the credentials were unset, and for any
 *     code starting with "mock_" even when they were set.
 * These tests pin the fixed behaviour in production mode, development mode and with NODE_ENV unset.
 * They run the real AuthController and AuthService over HTTP; the database and Redis are in-memory
 * mocks, and GitHub is faked: every other non-loopback request fails the test.
 */
import { INestApplication, BadRequestException, ServiceUnavailableException, UnauthorizedException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import cookieParser from 'cookie-parser';
import { readdirSync, readFileSync, statSync } from 'fs';
import { join } from 'path';
import { AuthController } from './auth.controller';
import { AuthService, RETIRED_GITHUB_MOCK_EMAIL, isGithubOAuthConfigured } from './auth.service';
import { PrismaService } from '../prisma/prisma.service';
import { REDIS_CLIENT } from '../redis/redis.module';
import { HttpExceptionFilter } from '../common/filters/http-exception.filter';

const CLIENT_ID = 'test-github-client-id';
const CLIENT_SECRET = 'test-github-client-secret';
const VALID_CODE = 'a1b2c3d4e5f6a7b8c9d0';
const API_URL = 'https://api.example.test';
const DASHBOARD_URL = 'https://dashboard.example.test';
const MOCK_CODES = ['mock_github_dev', 'mock_', 'MOCK_github_dev', 'Mock_anything', ' mock_padded '];
const FUTURE = () => new Date(Date.now() + 3600_000);

const ENV_KEYS = ['NODE_ENV', 'GITHUB_CLIENT_ID', 'GITHUB_CLIENT_SECRET', 'API_URL', 'DASHBOARD_URL'] as const;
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

function setCredentials(id?: string, secret?: string) {
  if (id === undefined) delete process.env.GITHUB_CLIENT_ID;
  else process.env.GITHUB_CLIENT_ID = id;
  if (secret === undefined) delete process.env.GITHUB_CLIENT_SECRET;
  else process.env.GITHUB_CLIENT_SECRET = secret;
}

function expectNoSignIn(res: { status: number; location: string | null; setCookie: string }) {
  expect(res.status).toBe(302);
  expect(res.location).toMatch(new RegExp(`^${DASHBOARD_URL}/login\\?error=`));
  expect(res.setCookie).not.toContain('skynode_session=');
  expect(prisma.platformUser.findUnique).not.toHaveBeenCalled();
  expect(prisma.platformUser.create).not.toHaveBeenCalled();
  expect(prisma.platformUser.update).not.toHaveBeenCalled();
  expect(prisma.session.create).not.toHaveBeenCalled();
  expect(redis.setex).not.toHaveBeenCalled();
}

function existingUser(email: string) {
  return { id: 'user-1', email, name: 'Octo Dev', role: 'MEMBER', avatarUrl: null, lockedUntil: null };
}

beforeAll(() => {
  for (const k of ENV_KEYS) savedEnv[k] = process.env[k];
});
afterAll(() => {
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
});

describe.each([
  ['production', 'production'],
  ['development', 'development'],
  ['NODE_ENV unset', undefined],
])('GitHub sign-in hotfix (%s)', (_label, nodeEnv) => {
  let app: INestApplication;
  let base: string;
  let service: AuthService;

  beforeAll(async () => {
    ({ app, base } = await startApp());
    service = app.get(AuthService);
  });
  afterAll(async () => {
    await app.close();
  });

  beforeEach(() => {
    jest.resetAllMocks();
    if (nodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = nodeEnv;
    process.env.API_URL = API_URL;
    process.env.DASHBOARD_URL = DASHBOARD_URL;
    githubCalls = [];
    githubIdentity = { user: { login: 'octo-dev', name: 'Octo Dev', email: 'octo.dev@example.test', avatar_url: '' }, emails: [] };
    jest.spyOn(global, 'fetch').mockImplementation(fakeFetch as typeof fetch);
    prisma.session.create.mockResolvedValue({});
    redis.setex.mockResolvedValue('OK');
    redis.get.mockResolvedValue(null);
  });
  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('without GitHub credentials (the current production configuration)', () => {
    beforeEach(() => setCredentials(undefined, undefined));

    it('GET /auth/github answers 503 and never redirects to the mock callback', async () => {
      const res = await get(`${base}/auth/github`);
      expect(res.status).toBe(503);
      expect(res.location).toBeNull();
      expect(res.body).toContain('GitHub sign-in is not available');
      expect(res.body).not.toContain('mock_');
      expect(res.setCookie).not.toContain('skynode_session=');
    });

    it('a client id without a secret is not enough (503, no mock)', async () => {
      setCredentials(CLIENT_ID, undefined);
      expect(isGithubOAuthConfigured()).toBe(false);
      const res = await get(`${base}/auth/github`);
      expect(res.status).toBe(503);
      expect(res.location).toBeNull();
    });

    it('whitespace-only credentials count as missing', async () => {
      setCredentials('  ', '\t');
      expect(isGithubOAuthConfigured()).toBe(false);
      expect((await get(`${base}/auth/github`)).status).toBe(503);
    });

    it.each([
      ['code=mock_github_dev', '?code=mock_github_dev'],
      ['an arbitrary code', `?code=${VALID_CODE}`],
      ['no code at all', ''],
    ])('the callback with %s signs nobody in', async (_name, query) => {
      const res = await get(`${base}/auth/github/callback${query}`);
      expectNoSignIn(res);
      expect(decodeURIComponent(res.location ?? '')).toContain('GitHub sign-in is not available');
      expect(githubCalls).toEqual([]);
    });

    it('the service refuses the mock code with 503', async () => {
      await expect(service.handleGitHubCallback('mock_github_dev', '127.0.0.1', 'jest')).rejects.toBeInstanceOf(
        ServiceUnavailableException,
      );
      expect(prisma.session.create).not.toHaveBeenCalled();
      expect(githubCalls).toEqual([]);
    });
  });

  describe('with GitHub credentials configured', () => {
    beforeEach(() => setCredentials(CLIENT_ID, CLIENT_SECRET));

    it('GET /auth/github redirects to GitHub (never to the mock)', async () => {
      const res = await get(`${base}/auth/github`);
      expect(res.status).toBe(302);
      const location = new URL(res.location ?? '');
      expect(location.origin + location.pathname).toBe('https://github.com/login/oauth/authorize');
      expect(location.searchParams.get('client_id')).toBe(CLIENT_ID);
      expect(location.searchParams.get('redirect_uri')).toBe(`${API_URL}/api/v1/auth/github/callback`);
      expect(location.searchParams.get('scope')).toBe('user:email');
      expect(res.location).not.toContain('mock_');
    });

    it.each(MOCK_CODES)('the callback refuses code %j before contacting GitHub', async (code) => {
      const res = await get(`${base}/auth/github/callback?code=${encodeURIComponent(code)}`);
      expectNoSignIn(res);
      expect(decodeURIComponent(res.location ?? '')).toContain('Invalid GitHub authorization code');
      expect(githubCalls).toEqual([]);
    });

    it.each(MOCK_CODES)('the service refuses code %j with 400', async (code) => {
      await expect(service.handleGitHubCallback(code, '127.0.0.1', 'jest')).rejects.toBeInstanceOf(BadRequestException);
      expect(githubCalls).toEqual([]);
    });

    it('a missing or empty code is refused without contacting GitHub', async () => {
      expectNoSignIn(await get(`${base}/auth/github/callback`));
      expectNoSignIn(await get(`${base}/auth/github/callback?code=`));
      await expect(service.handleGitHubCallback(undefined as unknown as string, '127.0.0.1', 'jest')).rejects.toBeInstanceOf(
        BadRequestException,
      );
      expect(githubCalls).toEqual([]);
    });

    it('a code GitHub rejects signs nobody in', async () => {
      const res = await get(`${base}/auth/github/callback?code=not-a-valid-code`);
      expectNoSignIn(res);
      expect(githubCalls).toEqual(['https://github.com/login/oauth/access_token']);
    });

    it('real GitHub sign-in still works for an existing user', async () => {
      const user = existingUser('octo.dev@example.test');
      prisma.platformUser.findUnique.mockResolvedValue(user);
      prisma.platformUser.update.mockResolvedValue(user);

      const res = await get(`${base}/auth/github/callback?code=${VALID_CODE}`);

      expect(res.status).toBe(302);
      expect(res.location).toBe(`${DASHBOARD_URL}/projects`);
      expect(res.setCookie).toMatch(/skynode_session=[0-9a-f]{64};/);
      expect(prisma.platformUser.findUnique).toHaveBeenCalledWith({ where: { email: 'octo.dev@example.test' } });
      expect(prisma.session.create).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ userId: 'user-1' }) }),
      );
      expect(githubCalls).toEqual(['https://github.com/login/oauth/access_token', 'https://api.github.com/user']);
    });

    it('real GitHub sign-in still registers a new user (private email via /user/emails)', async () => {
      githubIdentity = {
        user: { login: 'new-dev', name: 'New Dev', email: null, avatar_url: 'https://avatars.example.test/1' },
        emails: [{ email: 'New.Dev@Example.test', primary: true, verified: true }],
      };
      prisma.platformUser.findUnique.mockResolvedValue(null);
      prisma.platformUser.count.mockResolvedValue(3);
      prisma.platformUser.create.mockImplementation(async ({ data }: any) => ({ id: 'user-2', ...data }));

      const res = await get(`${base}/auth/github/callback?code=${VALID_CODE}`);

      expect(res.status).toBe(302);
      expect(res.location).toBe(`${DASHBOARD_URL}/projects`);
      expect(res.setCookie).toContain('skynode_session=');
      expect(prisma.platformUser.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ email: 'new.dev@example.test', role: 'MEMBER', emailVerified: true }),
        }),
      );
      expect(githubCalls).toEqual([
        'https://github.com/login/oauth/access_token',
        'https://api.github.com/user',
        'https://api.github.com/user/emails',
      ]);
    });

    it.each([
      ['public profile email', { login: 'claimer', email: 'GitHub.Developer@SkyNode.dev' }, []],
      ['private primary email', { login: 'claimer', email: null }, [{ email: RETIRED_GITHUB_MOCK_EMAIL, primary: true, verified: true }]],
    ])('a GitHub identity cannot claim the retired mock account (%s)', async (_name, user, emails) => {
      githubIdentity = { user, emails };
      const res = await get(`${base}/auth/github/callback?code=${VALID_CODE}`);
      expectNoSignIn(res);
      await expect(service.handleGitHubCallback(VALID_CODE, '127.0.0.1', 'jest')).rejects.toBeInstanceOf(UnauthorizedException);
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

describe('no mock code path is left in the API source', () => {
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

  it.each(['mock_github_dev', 'dev simulation', 'local development mode', 'GitHub Developer'])(
    'no non-test source file contains %j',
    (needle) => {
      expect(files.length).toBeGreaterThan(20);
      const hits = files.filter((f) => readFileSync(f, 'utf8').includes(needle));
      expect(hits).toEqual([]);
    },
  );
});
