import { ExecutionContext, ForbiddenException, NotFoundException, UnauthorizedException } from '@nestjs/common';
import * as jwt from 'jsonwebtoken';
import { TenantApiGuard, ResolvedApiContext } from './guards/tenant-api.guard';
import { AppAuthService } from '../app-auth/app-auth.service';
import { ApiGatewayService } from './api-gateway.service';
import { RealtimeService } from '../realtime/realtime.service';
import { ProjectConnectionManager } from '../database-studio/project-connection.manager';
import {
  ensureProjectDataPlaneSchema,
  clearProjectSchemaInitCache,
} from '../projects/provisioning/project-schema.initializer';

/**
 * Security & Isolation Test Suite covering the Multi-Tenant Threat Matrix:
 * - Cross-tenant header spoofing (X-Tenant-ID) blocked server-side
 * - Anonymous key cannot inject tenant context or bypass RLS
 * - Invalid / revoked API keys & logged-out sessions rejected
 * - REST CRUD enforces PostgreSQL session context (`SET LOCAL ROLE` + `set_config`)
 * - RLS policy violations (42501) map to 403 Forbidden; hidden rows return 404 (no leakage)
 * - Internal schemas (`auth`, `pg_catalog`) blocked for non-service-role requests
 * - Realtime WebSocket channels reject cross-tenant / cross-project subscriptions & broadcasts
 * - Pooled transactions never leak `SET LOCAL` state or fall back on query errors
 */
describe('Universal Multi-Tenant Security & Isolation Suite', () => {
  const JWT_SECRET = 'test-jwt-secret';
  const PROJECT_REF = 'p12345678901';
  const TENANT_A_ID = '11111111-1111-1111-1111-111111111111';
  const TENANT_B_ID = '22222222-2222-2222-2222-222222222222';
  const USER_A_ID = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
  const SESSION_A_ID = '5e551011-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

  const creds = {
    host: 'localhost',
    port: 5432,
    database: `skynode_proj_${PROJECT_REF}`,
    user: `proj_${PROJECT_REF}_admin`,
    password: 'db-password',
  };

  function signUserJwt(claims: Record<string, unknown>, secretSuffix = PROJECT_REF) {
    return jwt.sign(claims, `${JWT_SECRET}:${secretSuffix}`, {
      expiresIn: 3600,
      issuer: `skynode:${secretSuffix}`,
      algorithm: 'HS256',
    });
  }

  function createMockExecutionContext(req: Record<string, any>): ExecutionContext {
    return {
      switchToHttp: () => ({
        getRequest: () => req,
      }),
    } as unknown as ExecutionContext;
  }

  describe('1. TenantApiGuard (Zero-Trust Context Validation)', () => {
    let guard: TenantApiGuard;
    let mockClient: { query: jest.Mock };
    let mockProjectsService: { validateApiKey: jest.Mock; findOne: jest.Mock };
    let mockAppAuthService: { resolveProject: jest.Mock; verifyToken: jest.Mock; verifyAccessToken: jest.Mock };
    let mockAuthService: { validateSession: jest.Mock };

    beforeEach(() => {
      mockClient = { query: jest.fn() };
      const connManager = {
        withClient: jest.fn((_c: any, fn: any) => fn(mockClient)),
      } as unknown as ProjectConnectionManager;

      mockProjectsService = {
        validateApiKey: jest.fn(),
        findOne: jest.fn(),
      };
      mockAppAuthService = {
        resolveProject: jest.fn().mockResolvedValue({
          id: 'proj-id-1',
          ref: PROJECT_REF,
          slug: 'petromanage',
          creds,
        }),
        verifyToken: jest.fn((token: string, ref: string) => {
          try {
            return jwt.verify(token, `${JWT_SECRET}:${ref}`, { issuer: `skynode:${ref}` });
          } catch {
            throw new UnauthorizedException('Invalid or expired token');
          }
        }),
        // The real access-token rules, on top of the mocked signature check above.
        verifyAccessToken: jest.fn(function (this: unknown, token: string, ref: string) {
          return AppAuthService.prototype.verifyAccessToken.call(mockAppAuthService, token, ref);
        }),
      };
      mockAuthService = {
        validateSession: jest.fn(),
      };

      guard = new TenantApiGuard(
        mockAuthService as any,
        mockProjectsService as any,
        mockAppAuthService as any,
        connManager,
      );
    });

    it('rejects unauthenticated requests lacking apikey, Bearer JWT, or session', async () => {
      const ctx = createMockExecutionContext({
        params: { identifier: PROJECT_REF },
        headers: {},
        query: {},
        cookies: {},
      });

      await expect(guard.canActivate(ctx)).rejects.toThrow(UnauthorizedException);
    });

    it('rejects revoked or forged API keys', async () => {
      mockProjectsService.validateApiKey.mockResolvedValue(null);
      const ctx = createMockExecutionContext({
        params: { identifier: PROJECT_REF },
        headers: { apikey: 'sky_anon_fake_key' },
        query: {},
      });

      await expect(guard.canActivate(ctx)).rejects.toThrow(UnauthorizedException);
    });

    it('strictly ignores X-Tenant-ID spoofing when using Anon Key alone', async () => {
      mockProjectsService.validateApiKey.mockResolvedValue({
        projectId: 'proj-id-1',
        ref: PROJECT_REF,
        role: 'anon',
      });

      const req: any = {
        params: { identifier: PROJECT_REF },
        headers: {
          apikey: 'sky_anon_valid',
          'x-tenant-id': TENANT_B_ID,
        },
        query: {},
      };

      const allowed = await guard.canActivate(createMockExecutionContext(req));
      expect(allowed).toBe(true);
      expect(req.apiContext.apiRole).toBe('anon');
      expect(req.apiContext.tenantId).toBeNull();
      expect(req.apiContext.userId).toBeNull();
    });

    it('blocks Tenant A user attempting to spoof X-Tenant-ID header to Tenant B', async () => {
      mockProjectsService.validateApiKey.mockResolvedValue({
        projectId: 'proj-id-1',
        ref: PROJECT_REF,
        role: 'anon',
      });
      const token = signUserJwt({ sub: USER_A_ID, tenant_id: TENANT_A_ID, sid: SESSION_A_ID });

      // Simulate ensureSchema + auth.users + auth.sessions + empty membership for Tenant B
      mockClient.query
        .mockImplementation(async (sql: string) => {
          if (sql.includes('FROM auth.users')) return { rows: [{ is_banned: false }] };
          if (sql.includes('FROM auth.sessions'))
            return { rows: [{ refresh_token_expires_at: new Date(Date.now() + 60000) }] };
          if (sql.includes('FROM auth.tenant_users')) return { rows: [] };
          return { rows: [] };
        });

      const req: any = {
        params: { identifier: PROJECT_REF },
        headers: {
          apikey: 'sky_anon_valid',
          authorization: `Bearer ${token}`,
          'x-tenant-id': TENANT_B_ID,
        },
        query: {},
      };

      await expect(guard.canActivate(createMockExecutionContext(req))).rejects.toThrow(
        ForbiddenException,
      );
    });

    it('blocks requests targeting a SUSPENDED tenant even if user has valid JWT', async () => {
      const token = signUserJwt({ sub: USER_A_ID, tenant_id: TENANT_A_ID, sid: SESSION_A_ID });

      mockClient.query.mockImplementation(async (sql: string) => {
        if (sql.includes('FROM auth.users')) return { rows: [{ is_banned: false }] };
        if (sql.includes('FROM auth.sessions'))
          return { rows: [{ refresh_token_expires_at: new Date(Date.now() + 60000) }] };
        if (sql.includes('FROM auth.tenant_users')) {
          return {
            rows: [
              {
                tenant_id: TENANT_A_ID,
                tenant_slug: 'shell',
                tenant_status: 'SUSPENDED',
                membership_status: 'ACTIVE',
                role_id: 'r1',
                role_name: 'owner',
                permissions: ['*:*'],
              },
            ],
          };
        }
        return { rows: [] };
      });

      const req: any = {
        params: { identifier: PROJECT_REF },
        headers: { authorization: `Bearer ${token}` },
        query: {},
      };

      await expect(guard.canActivate(createMockExecutionContext(req))).rejects.toThrow(
        ForbiddenException,
      );
    });

    describe('only live ACCESS tokens reach the data plane (Stage 5)', () => {
      const liveSessionDb = async (sql: string) => {
        if (sql.includes('FROM auth.users')) return { rows: [{ is_banned: false }] };
        if (sql.includes('FROM auth.sessions')) return { rows: [{ refresh_token_expires_at: new Date(Date.now() + 60000) }] };
        return { rows: [] };
      };
      const restRequest = (token: string): any => ({
        params: { identifier: PROJECT_REF },
        headers: { authorization: `Bearer ${token}` },
        query: {},
      });

      it.each([
        ['an MFA-challenge token (issued before the second factor)', { sub: USER_A_ID, type: 'mfa_challenge' }],
        ['a refresh-type JWT', { sub: USER_A_ID, sid: SESSION_A_ID, type: 'refresh' }],
        ['a token without a session id', { sub: USER_A_ID }],
        ['a token with an unknown type', { sub: USER_A_ID, sid: SESSION_A_ID, type: 'admin' }],
        ['a token whose sub is not a user id', { sub: 'service', sid: SESSION_A_ID }],
      ])('refuses %s', async (_label, claims) => {
        mockClient.query.mockImplementation(liveSessionDb);
        await expect(guard.canActivate(createMockExecutionContext(restRequest(signUserJwt(claims))))).rejects.toThrow(
          UnauthorizedException,
        );
        expect(mockClient.query).not.toHaveBeenCalled();
      });

      it('refuses an access token whose session was logged out or revoked', async () => {
        mockClient.query.mockImplementation(async (sql: string) =>
          sql.includes('FROM auth.sessions') ? { rows: [] } : liveSessionDb(sql),
        );
        const token = signUserJwt({ type: 'access', sub: USER_A_ID, sid: SESSION_A_ID });
        await expect(guard.canActivate(createMockExecutionContext(restRequest(token)))).rejects.toThrow(
          UnauthorizedException,
        );
      });

      it.each([
        ['current access tokens (type "access")', { type: 'access', sub: USER_A_ID, sid: SESSION_A_ID }],
        ['access tokens minted before the type claim existed', { sub: USER_A_ID, sid: SESSION_A_ID }],
      ])('accepts %s with a live session', async (_label, claims) => {
        mockClient.query.mockImplementation(liveSessionDb);
        await expect(guard.canActivate(createMockExecutionContext(restRequest(signUserJwt(claims))))).resolves.toBe(true);
      });
    });

    it('rejects JWT signed for another project (cross-project isolation)', async () => {
      const otherProjectToken = signUserJwt({ sub: USER_A_ID }, 'p99999999999');

      const req: any = {
        params: { identifier: PROJECT_REF },
        headers: { authorization: `Bearer ${otherProjectToken}` },
        query: {},
      };

      await expect(guard.canActivate(createMockExecutionContext(req))).rejects.toThrow(
        UnauthorizedException,
      );
    });

    it.each(['service_role', 'anon'] as const)(
      'refuses a valid %s key that belongs to a different project than the URL resolved to',
      async (role) => {
        // e.g. a look-alike project whose slug equals this project's ref
        mockProjectsService.validateApiKey.mockResolvedValue({
          projectId: 'attacker-proj-id',
          ref: 'pattacker001',
          role,
        });
        const req: any = { params: { identifier: PROJECT_REF }, headers: { apikey: 'sky_x' }, query: {} };

        await expect(guard.canActivate(createMockExecutionContext(req))).rejects.toThrow(
          UnauthorizedException,
        );
        expect(req.apiContext).toBeUndefined();
      },
    );

    it("refuses a platform session that owns only a look-alike project, not this one", async () => {
      mockAuthService.validateSession.mockResolvedValue({ userId: 'attacker-user' });
      // owner-scoped lookup finds the attacker's own project whose slug equals this ref
      mockProjectsService.findOne.mockResolvedValue({ id: 'attacker-proj-id', ref: 'pattacker001' });
      const req: any = {
        params: { identifier: PROJECT_REF },
        headers: {},
        query: {},
        cookies: { skynode_session: 'attacker-session' },
      };

      await expect(guard.canActivate(createMockExecutionContext(req))).rejects.toThrow(NotFoundException);
      expect(req.apiContext).toBeUndefined();
    });

    it('lets the owning platform session in as service_role (Studio API explorer)', async () => {
      mockAuthService.validateSession.mockResolvedValue({ userId: 'owner-user' });
      mockProjectsService.findOne.mockResolvedValue({ id: 'proj-id-1', ref: PROJECT_REF });
      const req: any = {
        params: { identifier: PROJECT_REF },
        headers: {},
        query: {},
        cookies: { skynode_session: 'owner-session' },
      };

      await expect(guard.canActivate(createMockExecutionContext(req))).resolves.toBe(true);
      expect(req.apiContext).toMatchObject({ projectId: 'proj-id-1', apiRole: 'service_role' });
      expect(mockProjectsService.findOne).toHaveBeenCalledWith(PROJECT_REF, 'owner-user');
    });
  });

  describe('2. ApiGatewayService & ProjectConnectionManager (PostgreSQL RLS & Role Switching)', () => {
    /**
     * Answers the connection manager's own checks like a healthy project database: the session
     * identity check on a new pool's first connection, and the role in effect after SET LOCAL ROLE.
     */
    function managerCheckAnswer(sql: string) {
      if (sql.includes('pg_backend_pid()')) {
        return { rows: [{ db: creds.database, usr: creds.user, pid: 1, is_super: false, can_create_roles: false }] };
      }
      if (sql.trim().startsWith('SELECT current_user')) {
        return { rows: [{ usr: `proj_${PROJECT_REF}_authenticated` }] };
      }
      return null;
    }

    it('executes queries in transaction with set_config claims and SET LOCAL ROLE authenticated', async () => {
      const executedQueries: string[] = [];
      const mockPgClient = {
        query: jest.fn(async (sql: string) => {
          executedQueries.push(sql.trim());
          const check = managerCheckAnswer(sql);
          if (check) return check;
          if (sql.includes('count(*)')) return { rows: [{ total: 1 }] };
          if (sql.includes('SELECT')) return { rows: [{ id: 'sale-1', tenant_id: TENANT_A_ID }] };
          return { rows: [] };
        }),
        release: jest.fn(),
      };

      const connManager = new ProjectConnectionManager({ get: jest.fn() } as any);
      jest.spyOn(connManager as any, 'getPool').mockReturnValue({
        connect: jest.fn().mockResolvedValue(mockPgClient),
      } as any);

      const realtime = new RealtimeService();
      const apiGateway = new ApiGatewayService(connManager, realtime);

      const ctx: ResolvedApiContext = {
        projectId: 'proj-1',
        projectRef: PROJECT_REF,
        creds,
        apiRole: 'authenticated',
        userId: USER_A_ID,
        tenantId: TENANT_A_ID,
        tenantRole: 'owner',
      };

      const res = await apiGateway.getRows(ctx, 'public', 'fuel_sales', {});

      expect(res.data).toHaveLength(1);
      expect(executedQueries[0]).toContain('pg_backend_pid()'); // identity verified before first use
      const begin = executedQueries.indexOf('BEGIN');
      expect(begin).toBe(1);
      expect(executedQueries[begin + 1]).toContain("set_config('request.jwt.claim.tenant_id'");
      expect(executedQueries).toContain(`SET LOCAL ROLE "proj_${PROJECT_REF}_authenticated"`);
      expect(executedQueries[executedQueries.length - 1]).toBe('COMMIT');
      expect(mockPgClient.release).toHaveBeenCalledTimes(1);
    });

    it('blocks non-service-role callers from directly querying internal auth schema via REST', async () => {
      const connManager = {} as ProjectConnectionManager;
      const apiGateway = new ApiGatewayService(connManager, new RealtimeService());

      const ctx: ResolvedApiContext = {
        projectId: 'proj-1',
        projectRef: PROJECT_REF,
        creds,
        apiRole: 'authenticated',
        userId: USER_A_ID,
        tenantId: TENANT_A_ID,
      };

      await expect(apiGateway.getRows(ctx, 'auth', 'users', {})).rejects.toThrow(
        ForbiddenException,
      );
      await expect(apiGateway.getRows(ctx, 'pg_catalog', 'pg_roles', {})).rejects.toThrow(
        ForbiddenException,
      );
    });

    it('maps PostgreSQL RLS violation (42501) on cross-tenant INSERT to ForbiddenException and rolls back', async () => {
      const executedQueries: string[] = [];
      const mockPgClient = {
        query: jest.fn(async (sql: string) => {
          executedQueries.push(sql.trim());
          const check = managerCheckAnswer(sql);
          if (check) return check;
          if (sql.includes('INSERT INTO')) {
            const pgErr: any = new Error('new row violates row-level security policy for table "fuel_sales"');
            pgErr.code = '42501';
            throw pgErr;
          }
          return { rows: [] };
        }),
        release: jest.fn(),
      };

      const connManager = new ProjectConnectionManager({ get: jest.fn() } as any);
      jest.spyOn(connManager as any, 'getPool').mockReturnValue({
        connect: jest.fn().mockResolvedValue(mockPgClient),
      } as any);

      const apiGateway = new ApiGatewayService(connManager, new RealtimeService());
      const ctx: ResolvedApiContext = {
        projectId: 'proj-1',
        projectRef: PROJECT_REF,
        creds,
        apiRole: 'authenticated',
        userId: USER_A_ID,
        tenantId: TENANT_A_ID,
      };

      await expect(
        apiGateway.insertRow(ctx, 'public', 'fuel_sales', { tenant_id: TENANT_B_ID, amount: 50 }),
      ).rejects.toThrow(ForbiddenException);
      expect(executedQueries).toContain('ROLLBACK');
    });

    it('throws NotFoundException and suppresses realtime broadcast when DELETE matches 0 rows due to RLS', async () => {
      const mockPgClient = {
        query: jest.fn(async (sql: string) => managerCheckAnswer(sql) ?? { rows: [] }),
        release: jest.fn(),
      };

      const connManager = new ProjectConnectionManager({ get: jest.fn() } as any);
      jest.spyOn(connManager as any, 'getPool').mockReturnValue({
        connect: jest.fn().mockResolvedValue(mockPgClient),
      } as any);

      const realtime = new RealtimeService();
      const broadcastSpy = jest.spyOn(realtime, 'broadcast');
      const apiGateway = new ApiGatewayService(connManager, realtime);

      const ctx: ResolvedApiContext = {
        projectId: 'proj-1',
        projectRef: PROJECT_REF,
        creds,
        apiRole: 'authenticated',
        userId: USER_A_ID,
        tenantId: TENANT_A_ID,
      };

      await expect(
        apiGateway.deleteRow(ctx, 'public', 'fuel_sales', 'tenant-b-record-id'),
      ).rejects.toThrow(NotFoundException);
      expect(broadcastSpy).not.toHaveBeenCalled();
    });
  });

  describe('3. RealtimeService (Tenant-Partitioned WebSockets)', () => {
    function createFakeWs() {
      return {
        readyState: 1, // WebSocket.OPEN
        send: jest.fn(),
      } as any;
    }

    it('rejects subscriptions from unauthenticated clients and cross-tenant channels', () => {
      const realtime = new RealtimeService();
      const anonSocket = createFakeWs();
      const tenantASocket = createFakeWs();

      realtime.registerClient(anonSocket);
      realtime.subscribe(anonSocket, `project:${PROJECT_REF}:table:fuel_sales`);
      expect(anonSocket.send).toHaveBeenCalledWith(expect.stringContaining('Unauthorized'));

      realtime.registerClient(tenantASocket, {
        authenticated: true,
        projectRef: PROJECT_REF,
        apiRole: 'authenticated',
        userId: USER_A_ID,
        tenantId: TENANT_A_ID,
      });

      // Attempt subscribing to Tenant B channel
      realtime.subscribe(tenantASocket, `project:${PROJECT_REF}:tenant:${TENANT_B_ID}:table:fuel_sales`);
      expect(tenantASocket.send).toHaveBeenCalledWith(expect.stringContaining('Unauthorized'));

      // Attempt subscribing to another project
      realtime.subscribe(tenantASocket, `project:pother123456:table:fuel_sales`);
      expect(tenantASocket.send).toHaveBeenCalledWith(expect.stringContaining('Unauthorized'));
    });

    it('delivers Tenant A events strictly to Tenant A and never leaks to Tenant B or Anon', () => {
      const realtime = new RealtimeService();
      const wsA = createFakeWs();
      const wsB = createFakeWs();
      const wsAnon = createFakeWs();

      realtime.registerClient(wsA, {
        authenticated: true,
        projectRef: PROJECT_REF,
        apiRole: 'authenticated',
        userId: USER_A_ID,
        tenantId: TENANT_A_ID,
      });
      realtime.registerClient(wsB, {
        authenticated: true,
        projectRef: PROJECT_REF,
        apiRole: 'authenticated',
        userId: 'user-b',
        tenantId: TENANT_B_ID,
      });
      realtime.registerClient(wsAnon, {
        authenticated: true,
        projectRef: PROJECT_REF,
        apiRole: 'anon',
        userId: null,
        tenantId: null,
      });

      // Even if all subscribe to legacy project-level table channel
      realtime.subscribe(wsA, `project:${PROJECT_REF}:table:fuel_sales`);
      realtime.subscribe(wsB, `project:${PROJECT_REF}:table:fuel_sales`);
      realtime.subscribe(wsAnon, `project:${PROJECT_REF}:table:fuel_sales`);

      wsA.send.mockClear();
      wsB.send.mockClear();
      wsAnon.send.mockClear();

      realtime.broadcast({
        project: PROJECT_REF,
        tenantId: TENANT_A_ID,
        schema: 'public',
        table: 'fuel_sales',
        eventType: 'INSERT',
        record: { id: 'sale-100', tenant_id: TENANT_A_ID, total: 99 },
      });

      expect(wsA.send).toHaveBeenCalledTimes(1);
      expect(wsB.send).not.toHaveBeenCalled();
      expect(wsAnon.send).not.toHaveBeenCalled();
    });
  });

  describe('4. Schema Init Concurrency & Connection Fallback Resilience', () => {
    it('coalesces parallel ensureProjectDataPlaneSchema calls and skips repeated hot-path DDL', async () => {
      clearProjectSchemaInitCache('pconcurrent1');
      const ddlCalls: string[] = [];
      const mockSchemaClient = {
        query: jest.fn(async (sql: string) => {
          ddlCalls.push(sql.trim().split('\n')[0] || '');
          // Simulate slow PostgreSQL DDL so parallel calls overlap cleanly
          await new Promise((r) => setTimeout(r, 15));
          return { rows: [] };
        }) as any,
      };

      // Launch two concurrent calls (mirrors auth/admin/users + auth/admin/stats in parallel)
      await Promise.all([
        ensureProjectDataPlaneSchema(mockSchemaClient, { ref: 'pconcurrent1' }),
        ensureProjectDataPlaneSchema(mockSchemaClient, { ref: 'pconcurrent1' }),
      ]);

      const initCallCount = ddlCalls.length;
      expect(ddlCalls[0]).toContain('pg_advisory_lock');
      expect(ddlCalls[ddlCalls.length - 1]).toContain('pg_advisory_unlock');

      // Subsequent call hits verified cache -> zero extra DDL queries
      await ensureProjectDataPlaneSchema(mockSchemaClient, { ref: 'pconcurrent1' });
      expect(ddlCalls.length).toBe(initCallCount);
      clearProjectSchemaInitCache('pconcurrent1');
    });

    it('refuses (503) when a project DB is unreachable, never falls back, and fails fast while it stays down', async () => {
      const connManager = new ProjectConnectionManager({ get: jest.fn() } as any);
      expect((connManager as any).defaultPool).toBeUndefined();

      const projectConnectSpy = jest
        .fn()
        .mockRejectedValue(new Error('database "skynode_proj_missing" does not exist'));
      jest.spyOn(connManager as any, 'getPool').mockReturnValue({
        connect: projectConnectSpy,
        end: jest.fn().mockResolvedValue(undefined),
      } as any);
      const work = jest.fn();

      // Call 1: tries the project pool, fails, refuses the request
      await expect(connManager.withClient(creds, work)).rejects.toMatchObject({
        status: 503,
        response: { error: 'PROJECT_DATABASE_UNAVAILABLE' },
      });
      expect(projectConnectSpy).toHaveBeenCalledTimes(1);

      // Call 2 (within the short back-off): refused again without another connection attempt
      await expect(connManager.withClient(creds, work)).rejects.toMatchObject({ status: 503 });
      expect(projectConnectSpy).toHaveBeenCalledTimes(1);
      expect(work).not.toHaveBeenCalled();
    });
  });
});
