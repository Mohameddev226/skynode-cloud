import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import cookieParser from 'cookie-parser';
import type { AddressInfo } from 'net';
import { HttpExceptionFilter } from '../filters/http-exception.filter';
import { AuthService } from '../../auth/auth.service';
import { PrismaService } from '../../prisma/prisma.service';
import { AppAuthService } from '../../app-auth/app-auth.service';
import { AppAuthExtensionsService } from '../../app-auth/app-auth-extensions.service';
import { AppAuthAdminController } from '../../app-auth/app-auth-admin.controller';
import { StorageService } from '../../storage/storage.service';
import { StorageController } from '../../storage/storage.controller';

/**
 * C2 — project ownership, over real HTTP.
 *
 * Two platform accounts (Alice, Bob), each with their own project. The real
 * controllers, AuthGuard, ProjectOwnerGuard, ValidationPipe and exception filter
 * run behind a real HTTP server; only the services behind them are mocks, so the
 * test sees exactly which project every request would have touched.
 */

const ALICE = 'a1a1a1a1-0000-4000-8000-000000000001';
const BOB = 'b2b2b2b2-0000-4000-8000-000000000002';
const SESSIONS: Record<string, { userId: string; email: string; role: string }> = {
  'tok-alice': { userId: ALICE, email: 'alice@example.test', role: 'MEMBER' },
  'tok-bob': { userId: BOB, email: 'bob@example.test', role: 'MEMBER' },
};

const aliceProject = { id: 'aaaaaaaa-1111-4000-8000-000000000001', ref: 'palice000001', slug: 'alice-app', ownerId: ALICE, status: 'ACTIVE' };
const aliceSecond = { id: 'aaaaaaaa-1111-4000-8000-000000000002', ref: 'palice000002', slug: 'alice-second', ownerId: ALICE, status: 'ACTIVE' };
const aliceDeleted = { id: 'aaaaaaaa-1111-4000-8000-000000000009', ref: 'palice000009', slug: 'alice-old', ownerId: ALICE, status: 'DELETED' };
const bobProject = { id: 'bbbbbbbb-2222-4000-8000-000000000001', ref: 'pbob00000001', slug: 'bob-app', ownerId: BOB, status: 'ACTIVE' };
// Bob named a second project after Alice's ref, so its slug is Alice's ref.
const bobSquatter = { id: 'bbbbbbbb-2222-4000-8000-000000000002', ref: 'pbob00000002', slug: 'palice000001', ownerId: BOB, status: 'ACTIVE' };
const PROJECTS = [aliceProject, aliceSecond, aliceDeleted, bobProject, bobSquatter];

function matches(row: Record<string, unknown>, where: Record<string, any>): boolean {
  return Object.entries(where).every(([key, cond]) => {
    if (key === 'OR') return (cond as Record<string, any>[]).some((c) => matches(row, c));
    if (cond && typeof cond === 'object' && 'not' in cond) return row[key] !== cond.not;
    return row[key] === cond;
  });
}

const prismaMock = {
  project: {
    findMany: jest.fn(async ({ where, take }: { where: Record<string, any>; take?: number }) =>
      PROJECTS.filter((p) => matches(p, where))
        .slice(0, take ?? PROJECTS.length)
        .map(({ id, ref, slug, status }) => ({ id, ref, slug, status })),
    ),
  },
};

const appAuth = {
  getStats: jest.fn().mockResolvedValue({ totalUsers: 0 }),
  register: jest.fn().mockResolvedValue({ user: { id: 'u-new' } }),
  listUsers: jest.fn().mockResolvedValue({ users: [], total: 0 }),
  banUser: jest.fn().mockResolvedValue(undefined),
  deleteUser: jest.fn().mockResolvedValue(undefined),
};
const ext = {
  adminResetUserMfa: jest.fn().mockResolvedValue(undefined),
  listAdminProviders: jest.fn().mockResolvedValue([]),
  upsertProvider: jest.fn().mockResolvedValue({ provider: 'github' }),
  disableProvider: jest.fn().mockResolvedValue({ provider: 'github' }),
  adminListSessions: jest.fn().mockResolvedValue([]),
  adminRevokeSession: jest.fn().mockResolvedValue(undefined),
};
const storage = {
  getStats: jest.fn().mockResolvedValue({ totalFiles: 0 }),
  listBuckets: jest.fn().mockResolvedValue([]),
  createBucket: jest.fn().mockResolvedValue({ name: 'b' }),
  deleteBucket: jest.fn().mockResolvedValue(undefined),
  listFiles: jest.fn().mockResolvedValue([]),
  getUploadUrl: jest.fn().mockResolvedValue({ uploadUrl: 'u' }),
  getDownloadUrl: jest.fn().mockResolvedValue({ downloadUrl: 'd' }),
  deleteFile: jest.fn().mockResolvedValue(undefined),
};

interface RouteCase {
  name: string;
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  path: string; // relative to /api/v1/projects/:ref/
  body?: unknown;
  svc: jest.Mock;
  ownerArg?: number; // index of the ownerId argument, if the service takes one
}

const ROUTES: RouteCase[] = [
  { name: 'auth admin stats', method: 'GET', path: 'auth/admin/stats', svc: appAuth.getStats },
  { name: 'auth admin create user', method: 'POST', path: 'auth/admin/users', body: { email: 'new@example.test', password: 'Corr3ct-Horse-Battery' }, svc: appAuth.register },
  { name: 'auth admin list users', method: 'GET', path: 'auth/admin/users?page=1&limit=10', svc: appAuth.listUsers },
  { name: 'auth admin ban user', method: 'PATCH', path: 'auth/admin/users/u1/ban', svc: appAuth.banUser },
  { name: 'auth admin unban user', method: 'PATCH', path: 'auth/admin/users/u1/unban', svc: appAuth.banUser },
  { name: 'auth admin delete user', method: 'DELETE', path: 'auth/admin/users/u1', svc: appAuth.deleteUser },
  { name: 'auth admin reset MFA', method: 'DELETE', path: 'auth/admin/users/u1/mfa', svc: ext.adminResetUserMfa, ownerArg: 1 },
  { name: 'auth admin list providers', method: 'GET', path: 'auth/admin/providers', svc: ext.listAdminProviders, ownerArg: 1 },
  { name: 'auth admin upsert provider', method: 'PUT', path: 'auth/admin/providers/github', body: { enabled: true }, svc: ext.upsertProvider, ownerArg: 1 },
  { name: 'auth admin disable provider', method: 'DELETE', path: 'auth/admin/providers/github', svc: ext.disableProvider, ownerArg: 1 },
  { name: 'auth admin list sessions', method: 'GET', path: 'auth/admin/sessions?userId=u1', svc: ext.adminListSessions, ownerArg: 1 },
  { name: 'auth admin revoke session', method: 'DELETE', path: 'auth/admin/sessions/s1', svc: ext.adminRevokeSession, ownerArg: 1 },
  { name: 'storage stats', method: 'GET', path: 'storage/stats', svc: storage.getStats },
  { name: 'storage list buckets', method: 'GET', path: 'storage/buckets', svc: storage.listBuckets },
  { name: 'storage create bucket', method: 'POST', path: 'storage/buckets', body: { name: 'assets' }, svc: storage.createBucket },
  { name: 'storage delete bucket', method: 'DELETE', path: 'storage/buckets/assets', svc: storage.deleteBucket },
  { name: 'storage list files', method: 'GET', path: 'storage/buckets/assets/files?prefix=a', svc: storage.listFiles },
  { name: 'storage upload url', method: 'POST', path: 'storage/buckets/assets/upload-url', body: { fileName: 'a.png' }, svc: storage.getUploadUrl },
  { name: 'storage download url', method: 'GET', path: 'storage/buckets/assets/download-url?key=a', svc: storage.getDownloadUrl },
  { name: 'storage delete file', method: 'DELETE', path: 'storage/buckets/assets/files?key=a', svc: storage.deleteFile },
];

const allServiceMocks = [...Object.values(appAuth), ...Object.values(ext), ...Object.values(storage)];

describe('C2 project ownership over HTTP (two accounts, two projects)', () => {
  let app: INestApplication;
  let base: string;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [AppAuthAdminController, StorageController],
      providers: [
        { provide: AuthService, useValue: { validateSession: async (t: string) => SESSIONS[t] ?? null } },
        { provide: PrismaService, useValue: prismaMock },
        { provide: AppAuthService, useValue: appAuth },
        { provide: AppAuthExtensionsService, useValue: ext },
        { provide: StorageService, useValue: storage },
      ],
    }).compile();

    app = moduleRef.createNestApplication({ logger: false });
    app.use(cookieParser());
    app.setGlobalPrefix('api/v1');
    app.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        forbidNonWhitelisted: true,
        transform: true,
        transformOptions: { enableImplicitConversion: true },
      }),
    );
    app.useGlobalFilters(new HttpExceptionFilter());
    await app.listen(0, '127.0.0.1');
    base = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}/api/v1/projects`;
  });

  afterAll(async () => {
    await app?.close();
  });

  beforeEach(() => {
    allServiceMocks.forEach((m) => m.mockClear());
    prismaMock.project.findMany.mockClear();
  });

  async function call(route: RouteCase, identifier: string, token?: string) {
    const headers: Record<string, string> = {};
    if (token) headers['cookie'] = `skynode_session=${token}`;
    if (route.body !== undefined) headers['content-type'] = 'application/json';
    const res = await fetch(`${base}/${encodeURIComponent(identifier)}/${route.path}`, {
      method: route.method,
      headers,
      body: route.body !== undefined ? JSON.stringify(route.body) : undefined,
    });
    const text = await res.text();
    let json: any = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      /* not JSON */
    }
    return { status: res.status, json };
  }

  const expectNoServiceCalls = () => allServiceMocks.forEach((m) => expect(m).not.toHaveBeenCalled());

  it('covers all 12 project-auth admin routes and all 8 storage routes', () => {
    expect(ROUTES.filter((r) => r.path.startsWith('auth/admin'))).toHaveLength(12);
    expect(ROUTES.filter((r) => r.path.startsWith('storage/'))).toHaveLength(8);
  });

  describe.each(ROUTES.map((r) => [r.name, r] as const))('%s', (_name, route) => {
    it('rejects requests without a valid platform session (401), touching nothing', async () => {
      expect((await call(route, aliceProject.ref)).status).toBe(401);
      expect((await call(route, aliceProject.ref, 'tok-forged')).status).toBe(401);
      expectNoServiceCalls();
      expect(prismaMock.project.findMany).not.toHaveBeenCalled();
    });

    it.each([
      ['ref', aliceSecond.ref],
      ['slug', aliceSecond.slug],
      ['id', aliceSecond.id],
      ['slug', aliceProject.slug],
      ['id', aliceProject.id],
    ])("refuses Bob on Alice's project by %s (%s) with a 404 that reveals nothing", async (_kind, identifier) => {
      const res = await call(route, identifier, 'tok-bob');
      expect(res.status).toBe(404);
      expect(res.json?.message).toBe('Project not found');
      expectNoServiceCalls();
    });

    it("refuses Alice on Bob's project (404), touching nothing", async () => {
      const res = await call(route, bobProject.ref, 'tok-alice');
      expect(res.status).toBe(404);
      expectNoServiceCalls();
    });

    it.each([
      ['ref', aliceProject.ref],
      ['slug', aliceProject.slug],
      ['id', aliceProject.id],
    ])('lets Alice manage her own project by %s, acting on its canonical ref', async (_kind, identifier) => {
      const res = await call(route, identifier, 'tok-alice');
      expect(res.status).toBeGreaterThanOrEqual(200);
      expect(res.status).toBeLessThan(300);
      expect(route.svc).toHaveBeenCalledTimes(1);
      expect(route.svc.mock.calls[0][0]).toBe(aliceProject.ref);
      if (route.ownerArg !== undefined) expect(route.svc.mock.calls[0][route.ownerArg]).toBe(ALICE);
    });

    it("sends Bob's request for Alice's ref (his own look-alike slug) to Bob's project only", async () => {
      const res = await call(route, aliceProject.ref, 'tok-bob');
      expect(res.status).toBeGreaterThanOrEqual(200);
      expect(res.status).toBeLessThan(300);
      expect(route.svc).toHaveBeenCalledTimes(1);
      expect(route.svc.mock.calls[0][0]).toBe(bobSquatter.ref);
      allServiceMocks.forEach((m) =>
        m.mock.calls.forEach((args) => expect(args[0]).not.toBe(aliceProject.ref)),
      );
    });

    it("refuses Alice's deleted project (404)", async () => {
      expect((await call(route, aliceDeleted.ref, 'tok-alice')).status).toBe(404);
      expectNoServiceCalls();
    });
  });
});
