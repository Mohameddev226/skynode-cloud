import { Test } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import {
  ConflictException,
  ForbiddenException,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import * as argon2 from 'argon2';
import { AppAuthService } from './app-auth.service';
import { ProjectConnectionManager } from '../database-studio/project-connection.manager';
import { PrismaService } from '../prisma/prisma.service';

jest.mock('../common/utils/crypto.util', () => ({
  encrypt: jest.fn((s: string) => `enc:${s}`),
  decrypt: jest.fn((_s: string) => 'decrypted-password'),
}));

jest.mock('../projects/provisioning/project-schema.initializer', () => ({
  ensureProjectDataPlaneSchema: jest.fn().mockResolvedValue(undefined),
}));

const mockClient = {
  query: jest.fn(),
};

const mockConnManager = {
  withClient: jest.fn((_creds: any, fn: (client: any) => Promise<any>) => fn(mockClient)),
};

const mockConfig = {
  get: jest.fn((key: string, defaultVal?: string) => {
    if (key === 'JWT_SECRET') return 'test-secret';
    if (key === 'NODE_ENV') return 'test';
    return defaultVal;
  }),
};

const mockPrisma: any = {
  project: {
    findMany: jest.fn().mockResolvedValue([{
      id: 'proj-uuid',
      ownerId: 'owner-uuid',
      ref: 'ptest1234567',
      slug: 'petromanage',
      dbHost: 'localhost',
      dbPort: 5432,
      dbName: 'skynode_proj_ptest1234567',
      dbUser: 'proj_ptest1234567_admin',
      dbPasswordEnc: 'encrypted',
      status: 'ACTIVE',
    }]),
  },
};

describe('AppAuthService (Multi-Tenant Auth)', () => {
  let service: AppAuthService;

  beforeEach(async () => {
    const module = await Test.createTestingModule({
      providers: [
        AppAuthService,
        { provide: ProjectConnectionManager, useValue: mockConnManager },
        { provide: ConfigService, useValue: mockConfig },
        { provide: PrismaService, useValue: mockPrisma },
      ],
    }).compile();

    service = module.get<AppAuthService>(AppAuthService);
    jest.clearAllMocks();
    mockPrisma.project.findMany.mockResolvedValue([{
      id: 'proj-uuid',
      ownerId: 'owner-uuid',
      ref: 'ptest1234567',
      slug: 'petromanage',
      dbHost: 'localhost',
      dbPort: 5432,
      dbName: 'skynode_proj_ptest1234567',
      dbUser: 'proj_ptest1234567_admin',
      dbPasswordEnc: 'encrypted',
      status: 'ACTIVE',
    }]);
  });

  describe('verifyToken', () => {
    it('throws UnauthorizedException on invalid token', () => {
      expect(() => service.verifyToken('bad-token', 'proj-ref')).toThrow(UnauthorizedException);
    });

    it('returns payload with tenant claims for valid token', () => {
      const jwt = require('jsonwebtoken');
      const token = jwt.sign(
        {
          sub: 'user-id',
          email: 'test@test.com',
          tenant_id: 'tenant-a-id',
          tenant_role: 'owner',
        },
        'test-secret:proj-ref',
        { expiresIn: 3600, issuer: 'skynode:proj-ref', algorithm: 'HS256' },
      );
      const payload = service.verifyToken(token, 'proj-ref');
      expect(payload.sub).toBe('user-id');
      expect(payload['tenant_id']).toBe('tenant-a-id');
      expect(payload['tenant_role']).toBe('owner');
    });
  });

  describe('register', () => {
    it('throws ConflictException if email exists', async () => {
      mockClient.query.mockResolvedValueOnce({ rowCount: 1, rows: [{ id: 'existing' }] });

      await expect(service.register('ptest1234567', 'x@x.com', 'password123')).rejects.toThrow(
        ConflictException,
      );
    });

    it('creates user and returns token pair with tenant arrays', async () => {
      const fakeUser = {
        id: 'uuid-1',
        email: 'new@test.com',
        full_name: null,
        email_confirmed_at: new Date(),
        created_at: new Date(),
        updated_at: new Date(),
        last_sign_in_at: null,
        is_banned: false,
      };

      mockClient.query
        .mockResolvedValueOnce({ rowCount: 0, rows: [] }) // check email
        .mockResolvedValueOnce({ rows: [fakeUser] }) // insert user
        .mockResolvedValueOnce({ rowCount: 1 }); // insert session (user_agent, ip)

      const result = await service.register('ptest1234567', 'new@test.com', 'password123');
      expect(result).toHaveProperty('access_token');
      expect(result).toHaveProperty('refresh_token');
      expect(result.user.email).toBe('new@test.com');
      expect(result.active_tenant).toBeNull();
      expect(result.tenants).toEqual([]);

      // Verify session insert includes user_agent and ip columns
      const sessionCall = mockClient.query.mock.calls[2];
      expect(sessionCall[0]).toContain('user_agent');
      expect(sessionCall[0]).toContain('ip');
    });
  });

  describe('login & multi-tenant context', () => {
    it('throws UnauthorizedException for missing user', async () => {
      mockClient.query.mockResolvedValueOnce({ rows: [] });

      await expect(service.login('ptest1234567', 'x@x.com', 'pass')).rejects.toThrow(
        UnauthorizedException,
      );
    });

    it('issues tenant-scoped JWT when user belongs to active tenant', async () => {
      const passwordHash = await argon2.hash('correct-pass', { type: argon2.argon2id });
      const fakeUser = {
        id: 'user-1',
        email: 'owner@shell.com',
        full_name: 'Shell Owner',
        email_confirmed_at: new Date(),
        created_at: new Date(),
        updated_at: new Date(),
        last_sign_in_at: null,
        is_banned: false,
        encrypted_password: passwordHash,
        mfa_enabled: false,
      };

      const membership = {
        tenant_id: 'tenant-shell-id',
        tenant_slug: 'shell',
        tenant_name: 'Shell Oil',
        tenant_status: 'ACTIVE',
        role_id: 'role-owner',
        role_name: 'owner',
        membership_status: 'ACTIVE',
        custom_attributes: {},
        permissions: ['*:*'],
      };

      mockClient.query
        .mockResolvedValueOnce({ rows: [fakeUser] }) // select user (LEFT JOIN user_mfa)
        .mockResolvedValueOnce({ rows: [membership] }) // fetchUserMemberships
        .mockResolvedValueOnce({ rowCount: 1 }) // update last_sign_in_at
        .mockResolvedValueOnce({ rowCount: 1 }); // insert session

      const res = await service.login('petromanage', 'owner@shell.com', 'correct-pass');
      expect((res as any).mfa_required).toBeUndefined();
      expect((res as any).active_tenant?.tenant_id).toBe('tenant-shell-id');
      expect((res as any).tenants).toHaveLength(1);

      const verified = service.verifyToken((res as any).access_token, 'ptest1234567');
      expect(verified['tenant_id']).toBe('tenant-shell-id');
      expect(verified['tenant_role']).toBe('owner');
      expect(verified['permissions']).toEqual(['*:*']);
    });

    it('returns MFA challenge when user has TOTP enabled', async () => {
      const passwordHash = await argon2.hash('correct-pass', { type: argon2.argon2id });
      const fakeUser = {
        id: 'user-mfa',
        email: 'mfa@shell.com',
        full_name: 'MFA User',
        email_confirmed_at: new Date(),
        created_at: new Date(),
        updated_at: new Date(),
        last_sign_in_at: null,
        is_banned: false,
        encrypted_password: passwordHash,
        mfa_enabled: true,
      };

      mockClient.query.mockResolvedValueOnce({ rows: [fakeUser] }); // select user (LEFT JOIN user_mfa)

      const res = await service.login('petromanage', 'mfa@shell.com', 'correct-pass');
      expect((res as any).mfa_required).toBe(true);
      expect((res as any).mfa_token).toBeDefined();
      expect((res as any).factors).toEqual(['totp']);
    });

    it('throws ForbiddenException when logging into an unauthorized tenant', async () => {
      const passwordHash = await argon2.hash('correct-pass', { type: argon2.argon2id });
      mockClient.query
        .mockResolvedValueOnce({
          rows: [
            {
              id: 'user-1',
              email: 'owner@shell.com',
              is_banned: false,
              encrypted_password: passwordHash,
              mfa_enabled: false,
            },
          ],
        })
        .mockResolvedValueOnce({
          rows: [{ tenant_id: 'tenant-shell-id', tenant_slug: 'shell', role_name: 'owner' }],
        });

      await expect(
        service.login('petromanage', 'owner@shell.com', 'correct-pass', 'tenant-total-id'),
      ).rejects.toThrow(ForbiddenException);
    });
  });

  describe('switchTenant', () => {
    it('forbids switching into a tenant the user is NOT a member of', async () => {
      mockClient.query
        .mockResolvedValueOnce({ rows: [{ id: 'user-1', email: 'u@test.com', is_banned: false }] })
        .mockResolvedValueOnce({
          rows: [{ tenant_id: 'tenant-a', tenant_slug: 'tenant-a', role_name: 'member' }],
        });

      await expect(
        service.switchTenant('ptest1234567', 'user-1', 'sess-1', 'tenant-b'),
      ).rejects.toThrow(ForbiddenException);
    });

    it('mints new tenant-scoped token pair when switching to authorized tenant', async () => {
      mockClient.query
        .mockResolvedValueOnce({ rows: [{ id: 'user-1', email: 'u@test.com', is_banned: false }] })
        .mockResolvedValueOnce({
          rows: [
            {
              tenant_id: 'tenant-a',
              tenant_slug: 'tenant-a',
              tenant_name: 'Tenant A',
              tenant_status: 'ACTIVE',
              role_id: 'r1',
              role_name: 'member',
              membership_status: 'ACTIVE',
              custom_attributes: {},
              permissions: ['*:read'],
            },
            {
              tenant_id: 'tenant-b',
              tenant_slug: 'tenant-b',
              tenant_name: 'Tenant B',
              tenant_status: 'ACTIVE',
              role_id: 'r2',
              role_name: 'admin',
              membership_status: 'ACTIVE',
              custom_attributes: {},
              permissions: ['*:*'],
            },
          ],
        })
        .mockResolvedValueOnce({ rowCount: 1, rows: [{ refresh_token: 'rt' }] }); // update session

      const res = await service.switchTenant('petromanage', 'user-1', 'sess-1', 'tenant-b');
      expect(res.active_tenant?.tenant_id).toBe('tenant-b');
      const verified = service.verifyToken(res.access_token, 'ptest1234567');
      expect(verified['tenant_id']).toBe('tenant-b');
      expect(verified['tenant_role']).toBe('admin');
    });
  });

  describe('listUsers & getStats', () => {
    it('returns users array and total', async () => {
      mockClient.query
        .mockResolvedValueOnce({ rows: [] })
        .mockResolvedValueOnce({ rows: [{ count: '0' }] });

      const result = await service.listUsers('ptest1234567', 1, 20);
      expect(result.total).toBe(0);
    });

    it('returns user statistics', async () => {
      mockClient.query.mockResolvedValueOnce({
        rows: [{ total: '15', confirmed: '10', active: '3' }],
      });

      const result = await service.getStats('ptest1234567');
      expect(result).toEqual({
        totalUsers: 15,
        confirmedUsers: 10,
        dailyActiveUsers: 3,
      });
    });

    it('refuses (503) instead of falling back when dbPasswordEnc cannot be decrypted', async () => {
      const { decrypt } = require('../common/utils/crypto.util');
      (decrypt as jest.Mock).mockImplementationOnce(() => {
        throw new Error('Unsupported state or unable to authenticate data');
      });

      await expect(service.resolveProject('petromanage')).rejects.toBeInstanceOf(ServiceUnavailableException);
      // the next call decrypts normally
      await expect(service.resolveProject('petromanage')).resolves.toMatchObject({
        creds: { password: 'decrypted-password' },
      });
    });

    it.each(['PROVISIONING', 'ERROR', 'PAUSED', 'DELETING'])(
      'refuses (503) data-plane access to a %s project',
      async (status) => {
        mockPrisma.project.findMany.mockResolvedValueOnce([{
          id: 'proj-uuid',
          ownerId: 'owner-uuid',
          ref: 'ptest1234567',
          slug: 'petromanage',
          dbHost: 'localhost',
          dbPort: 5432,
          dbName: 'skynode_proj_ptest1234567',
          dbUser: 'proj_ptest1234567_admin',
          dbPasswordEnc: 'encrypted',
          status,
        }]);
        const before = mockConnManager.withClient.mock.calls.length;
        await expect(service.getStats('petromanage')).rejects.toBeInstanceOf(ServiceUnavailableException);
        expect(mockConnManager.withClient.mock.calls.length).toBe(before);
      },
    );
  });

  describe('project resolution (C2: identifier confusion and ownership)', () => {
    const projectRow = (over: Record<string, unknown>) => ({
      id: 'proj-uuid',
      ownerId: 'owner-uuid',
      ref: 'ptest1234567',
      slug: 'petromanage',
      dbHost: 'localhost',
      dbPort: 5432,
      dbName: 'skynode_proj_ptest1234567',
      dbUser: 'proj_ptest1234567_admin',
      dbPasswordEnc: 'encrypted',
      status: 'ACTIVE',
      ...over,
    });
    // An attacker named their project after the victim's ref, so its slug equals that ref.
    const victim = projectRow({});
    const squatter = projectRow({
      id: 'attacker-proj-uuid',
      ownerId: 'attacker-uuid',
      ref: 'pattacker000',
      slug: 'ptest1234567',
      dbName: 'skynode_proj_pattacker000',
      dbUser: 'proj_pattacker000_admin',
    });

    it.each([
      ['squatter row first', [squatter, victim]],
      ['victim row first', [victim, squatter]],
    ])('a ref always resolves to the project with that ref (%s)', async (_label, rows) => {
      mockPrisma.project.findMany.mockResolvedValueOnce(rows);
      const resolved = await service.resolveProject('ptest1234567');
      expect(resolved.ref).toBe('ptest1234567');
      expect(resolved.creds.database).toBe('skynode_proj_ptest1234567');
    });

    it('still resolves a project by its slug when no ref matches', async () => {
      mockPrisma.project.findMany.mockResolvedValueOnce([victim]);
      await expect(service.resolveProject('petromanage')).resolves.toMatchObject({ ref: 'ptest1234567' });
    });

    it('returns 404 when nothing matches, and never queries for absurd identifiers', async () => {
      mockPrisma.project.findMany.mockResolvedValueOnce([]);
      await expect(service.resolveProject('nope')).rejects.toThrow('not found');
      const calls = mockPrisma.project.findMany.mock.calls.length;
      await expect(service.resolveProject('x'.repeat(500))).rejects.toThrow('not found');
      await expect(service.resolveProject('')).rejects.toThrow('not found');
      expect(mockPrisma.project.findMany.mock.calls.length).toBe(calls);
    });

    it('resolveProjectForOwner lets the owner through', async () => {
      mockPrisma.project.findMany.mockResolvedValueOnce([victim]);
      await expect(service.resolveProjectForOwner('ptest1234567', 'owner-uuid')).resolves.toMatchObject({
        ref: 'ptest1234567',
      });
    });

    it('resolveProjectForOwner refuses another user (403) before revealing the project state', async () => {
      // The project is not ACTIVE: a non-owner must get 403, not the 503 that would reveal that.
      mockPrisma.project.findMany.mockResolvedValueOnce([projectRow({ status: 'PAUSED' })]);
      await expect(service.resolveProjectForOwner('ptest1234567', 'someone-else')).rejects.toBeInstanceOf(
        ForbiddenException,
      );
    });

    it.each([undefined, null, ''])('resolveProjectForOwner refuses a missing owner id (%p)', async (ownerId) => {
      mockPrisma.project.findMany.mockResolvedValueOnce([victim]);
      await expect(service.resolveProjectForOwner('ptest1234567', ownerId as any)).rejects.toBeInstanceOf(
        ForbiddenException,
      );
    });

    it('resolveProjectForOwner cannot be steered to a project with a look-alike slug', async () => {
      // The attacker asks for the victim's ref; resolution picks the victim, whom they do not own.
      mockPrisma.project.findMany.mockResolvedValueOnce([squatter, victim]);
      await expect(service.resolveProjectForOwner('ptest1234567', 'attacker-uuid')).rejects.toBeInstanceOf(
        ForbiddenException,
      );
    });
  });

  describe('one-time tokens are never returned outside explicit local development (C3)', () => {
    const env: Record<string, string | undefined> = {};
    let originalGet: ((key: string, defaultVal?: string) => unknown) | undefined;

    beforeEach(() => {
      originalGet = mockConfig.get.getMockImplementation();
      mockConfig.get.mockImplementation((key: string, defaultVal?: string) => {
        if (key === 'JWT_SECRET') return 'test-secret';
        if (key in env) return env[key];
        return defaultVal;
      });
      mockClient.query.mockImplementation(async (sql: string) => {
        if (/FROM auth\.users WHERE LOWER\(email\) = \$1/.test(sql)) return { rows: [{ id: 'u1', email: 'victim@example.com' }] };
        if (/FROM auth\.users WHERE id = \$1/.test(sql)) return { rows: [{ id: 'u1', email: 'victim@example.com' }] };
        return { rows: [], rowCount: 1 };
      });
    });

    afterEach(() => {
      if (originalGet) mockConfig.get.mockImplementation(originalGet as any);
      mockClient.query.mockReset();
      for (const k of Object.keys(env)) delete env[k];
    });

    it.each([
      ['NODE_ENV unset', {}],
      ['NODE_ENV=test', { NODE_ENV: 'test', AUTH_EXPOSE_DEV_TOKENS: 'true', API_URL: 'http://localhost:4000' }],
      ['NODE_ENV=production', { NODE_ENV: 'production', AUTH_EXPOSE_DEV_TOKENS: 'true', API_URL: 'http://localhost:4000' }],
      ['development without AUTH_EXPOSE_DEV_TOKENS', { NODE_ENV: 'development', API_URL: 'http://localhost:4000' }],
      ['development + flag on a public API_URL', { NODE_ENV: 'development', AUTH_EXPOSE_DEV_TOKENS: 'true', API_URL: 'https://api.example.com' }],
    ])('%s: recover and resend-verification return only a message', async (_label, cfg) => {
      Object.assign(env, cfg);

      const recover = await service.requestPasswordReset('ptest1234567', 'Victim@Example.com');
      expect(recover).toEqual({ message: 'If the email exists, password reset instructions were sent.' });

      const resend = await service.resendVerification('ptest1234567', 'u1');
      expect(resend).toEqual({ message: 'Verification email sent' });

      // A token was still issued (for the e-mail) and stored hashed.
      const stored = mockClient.query.mock.calls.find(([sql]) => /SET reset_password_token = \$1/.test(sql));
      expect(stored?.[1]?.[0]).toMatch(/^[a-f0-9]{64}$/);
    });

    it('unknown email gets the same answer as a known one', async () => {
      mockClient.query.mockImplementation(async () => ({ rows: [], rowCount: 0 }));
      await expect(service.requestPasswordReset('ptest1234567', 'nobody@example.com')).resolves.toEqual({
        message: 'If the email exists, password reset instructions were sent.',
      });
      expect(mockClient.query.mock.calls.some(([sql]) => /SET reset_password_token/.test(sql))).toBe(false);
    });

    it('explicit local development (NODE_ENV=development + AUTH_EXPOSE_DEV_TOKENS=true + localhost) returns the tokens; only their hashes are stored', async () => {
      Object.assign(env, { NODE_ENV: 'development', AUTH_EXPOSE_DEV_TOKENS: 'true', API_URL: 'http://localhost:4000' });

      const recover = await service.requestPasswordReset('ptest1234567', 'victim@example.com');
      expect(recover.recovery_token).toEqual(expect.any(String));
      const storedReset = mockClient.query.mock.calls.find(([sql]) => /SET reset_password_token = \$1/.test(sql));
      expect(storedReset?.[1]?.[0]).not.toBe(recover.recovery_token);

      const resend = await service.resendVerification('ptest1234567', 'u1');
      expect(resend.verification_token).toEqual(expect.any(String));
      const storedConfirm = mockClient.query.mock.calls.find(([sql]) => /SET confirmation_token = \$1/.test(sql));
      expect(storedConfirm?.[1]?.[0]).not.toBe(resend.verification_token);
    });
  });
});
