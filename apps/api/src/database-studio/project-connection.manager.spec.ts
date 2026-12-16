import { ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as net from 'net';
import { Client } from 'pg';
import {
  DEFAULT_TENANT_STATEMENT_TIMEOUT_MS,
  PROJECT_DATABASE_UNAVAILABLE,
  ProjectConnectionManager,
  ProjectDbCredentials,
  tenantStatementTimeoutMs,
} from './project-connection.manager';

// Nothing listens on port 1, so connections are refused without touching a real database.
const env: Record<string, string> = {
  DATABASE_URL: 'postgresql://platform_user:pw@127.0.0.1:1/platform_db',
};
const project: ProjectDbCredentials = {
  host: '127.0.0.1',
  port: 1,
  database: 'skynode_proj_abc',
  user: 'proj_abc_admin',
  password: 'secret',
};

const unusableCredentials: Array<[string, Partial<ProjectDbCredentials>]> = [
  ['an empty password (stored password could not be decrypted)', { password: '' }],
  ['the platform database', { database: 'platform_db' }],
  ['the platform role', { user: 'platform_user' }],
  ["another project's database", { database: 'skynode_proj_other' }],
  ["another project's role", { user: 'proj_other_admin' }],
];

function newManager(): ProjectConnectionManager {
  return new ProjectConnectionManager({ get: (key: string) => env[key] } as unknown as ConfigService);
}

/** A fake pg client whose answers are decided per statement. */
function fakeClient(answer: (sql: string) => unknown) {
  const statements: string[] = [];
  const client = {
    statements,
    release: jest.fn(),
    query: jest.fn(async (sql: string) => {
      statements.push(sql.trim());
      const result = answer(sql.trim());
      if (result instanceof Error) throw result;
      return result ?? { rows: [] };
    }),
  };
  return client;
}

const identityRow = (overrides: Record<string, unknown> = {}) => ({
  rows: [{ db: project.database, usr: project.user, pid: 42, is_super: false, can_create_roles: false, ...overrides }],
});

/** Answers like a healthy project database where the given roles can be switched to. */
function healthyAnswers(switchable: string[], extra?: (sql: string) => unknown) {
  let currentRole = project.user;
  return (sql: string) => {
    if (sql.includes('pg_backend_pid()')) return identityRow();
    const setRole = /^SET LOCAL ROLE "([^"]+)"$/.exec(sql);
    if (setRole) {
      if (!switchable.includes(setRole[1]!)) return Object.assign(new Error(`role "${setRole[1]}" does not exist`), { code: '42704' });
      currentRole = setRole[1]!;
      return { rows: [] };
    }
    if (sql.startsWith('SELECT current_user')) return { rows: [{ usr: currentRole }] };
    if (sql === 'ROLLBACK' || sql === 'COMMIT') currentRole = project.user;
    return extra?.(sql);
  };
}

function usePool(manager: ProjectConnectionManager, client: ReturnType<typeof fakeClient>) {
  const pool = { connect: jest.fn().mockResolvedValue(client), end: jest.fn().mockResolvedValue(undefined) };
  // Registers the pool like the real getPool does, so discarding it can be observed.
  const getPool = jest.spyOn(manager as any, 'getPool').mockImplementation((...args: unknown[]) => {
    (manager as any).pools.set(args[1], pool);
    return pool;
  });
  return { pool, getPool };
}

describe('ProjectConnectionManager', () => {
  let manager: ProjectConnectionManager;

  beforeEach(() => {
    manager = newManager();
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await manager.onModuleDestroy();
  });

  it('has no platform database pool to fall back to', () => {
    expect((manager as any).defaultPool).toBeUndefined();
    expect((manager as any).hasFallbackPool).toBeUndefined();
  });

  describe('openIsolatedClient', () => {
    it.each(unusableCredentials)('refuses %s without connecting anywhere', async (_label, overrides) => {
      const connect = jest.spyOn(Client.prototype, 'connect');
      await expect(
        manager.openIsolatedClient({ ...project, ...overrides }, { connectTimeoutMs: 1000 }),
      ).rejects.toBeInstanceOf(ServiceUnavailableException);
      expect(connect).not.toHaveBeenCalled();
    });

    it('returns 503 instead of falling back when the project database is unreachable', async () => {
      await expect(manager.openIsolatedClient(project, { connectTimeoutMs: 1000 })).rejects.toBeInstanceOf(
        ServiceUnavailableException,
      );
    });

    it('does not reveal connection details in the error message', async () => {
      const err = await manager.openIsolatedClient(project, { connectTimeoutMs: 1000 }).catch((e: unknown) => e);
      const message = JSON.stringify((err as ServiceUnavailableException).getResponse());
      expect(message).not.toContain('secret');
      expect(message).not.toContain('127.0.0.1');
      expect(message).not.toContain('proj_abc_admin');
    });
  });

  describe('withClient / withTenantTransaction', () => {
    it.each(unusableCredentials)('refuses %s with 503 before creating any pool', async (_label, overrides) => {
      const getPool = jest.spyOn(manager as any, 'getPool');
      const work = jest.fn();
      const err = await manager.withClient({ ...project, ...overrides }, work).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ServiceUnavailableException);
      expect((err as ServiceUnavailableException).getResponse()).toMatchObject({ error: PROJECT_DATABASE_UNAVAILABLE });
      await expect(
        manager.withTenantTransaction({ ...project, ...overrides }, 'abc', { apiRole: 'anon' }, work),
      ).rejects.toBeInstanceOf(ServiceUnavailableException);
      expect(getPool).not.toHaveBeenCalled();
      expect(work).not.toHaveBeenCalled();
    });

    it('returns 503 (no fallback, no details) when the project database refuses connections', async () => {
      const work = jest.fn();
      const err = await manager.withClient(project, work).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ServiceUnavailableException);
      const body = JSON.stringify((err as ServiceUnavailableException).getResponse());
      expect(body).not.toMatch(/secret|127\.0\.0\.1|proj_abc_admin|platform/);
      expect(work).not.toHaveBeenCalled();
    });

    it('fails fast during the back-off and tries the project database again afterwards', async () => {
      const failing = { connect: jest.fn().mockRejectedValue(new Error('connect ECONNREFUSED')), end: jest.fn() };
      jest.spyOn(manager as any, 'getPool').mockReturnValue(failing);
      const now = jest.spyOn(Date, 'now').mockReturnValue(1_000_000);

      await expect(manager.withClient(project, jest.fn())).rejects.toBeInstanceOf(ServiceUnavailableException);
      await expect(manager.withClient(project, jest.fn())).rejects.toBeInstanceOf(ServiceUnavailableException);
      expect(failing.connect).toHaveBeenCalledTimes(1);

      now.mockReturnValue(1_000_000 + 6_000);
      await expect(manager.withClient(project, jest.fn())).rejects.toBeInstanceOf(ServiceUnavailableException);
      expect(failing.connect).toHaveBeenCalledTimes(2);
    });

    it('times out (503) when the database server accepts the connection but never answers', async () => {
      const sockets: net.Socket[] = [];
      const server = net.createServer((socket) => sockets.push(socket)); // never replies
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const port = (server.address() as net.AddressInfo).port;
      try {
        const started = Date.now();
        await expect(manager.withClient({ ...project, port }, jest.fn())).rejects.toBeInstanceOf(
          ServiceUnavailableException,
        );
        const elapsed = Date.now() - started;
        expect(elapsed).toBeGreaterThanOrEqual(3_000);
        expect(elapsed).toBeLessThan(10_000);

        await expect(
          manager.openIsolatedClient({ ...project, port }, { connectTimeoutMs: 500 }),
        ).rejects.toBeInstanceOf(ServiceUnavailableException);
      } finally {
        sockets.forEach((s) => s.destroy());
        await new Promise((resolve) => server.close(resolve));
      }
    }, 20_000);

    it.each([
      ['a different database', { db: 'platform_db' }],
      ['a different role', { usr: 'platform_user' }],
      ['a superuser', { is_super: true }],
      ['a role that can create roles', { can_create_roles: true }],
    ])('refuses (503) a session that turns out to be %s, and discards the pool', async (_label, row) => {
      const client = fakeClient((sql) => (sql.includes('pg_backend_pid()') ? identityRow(row) : undefined));
      const { pool } = usePool(manager, client);
      const work = jest.fn();

      await expect(manager.withClient(project, work)).rejects.toBeInstanceOf(ServiceUnavailableException);
      expect(work).not.toHaveBeenCalled();
      expect(client.release).toHaveBeenCalledWith(true);
      expect(pool.end).toHaveBeenCalled();
    });

    it('verifies the session identity once per pool', async () => {
      const client = fakeClient(healthyAnswers([]));
      usePool(manager, client);
      await manager.withClient(project, (c) => c.query('SELECT 1'));
      await manager.withClient(project, (c) => c.query('SELECT 1'));
      expect(client.statements.filter((s) => s.includes('pg_backend_pid()'))).toHaveLength(1);
    });

    it('runs anon requests as the project anon role', async () => {
      const client = fakeClient(healthyAnswers(['proj_abc_anon'], (sql) => (sql === 'SELECT 1' ? { rows: [{ ok: 1 }] } : undefined)));
      usePool(manager, client);
      const result = await manager.withTenantTransaction(project, 'abc', { apiRole: 'anon' }, (c) => c.query('SELECT 1'));
      expect(result.rows).toEqual([{ ok: 1 }]);
      expect(client.statements).toContain('SET LOCAL ROLE "proj_abc_anon"');
      expect(client.statements[client.statements.length - 1]).toBe('COMMIT');
    });

    it('limits every statement of the transaction with a transaction-local statement_timeout', async () => {
      const client = fakeClient(healthyAnswers(['proj_abc_anon'], (sql) => (sql === 'SELECT 1' ? { rows: [{ ok: 1 }] } : undefined)));
      usePool(manager, client);
      await manager.withTenantTransaction(project, 'abc', { apiRole: 'anon' }, (c) => c.query('SELECT 1'));
      const claims = client.query.mock.calls.find((call: unknown[]) => String(call[0]).includes("set_config('statement_timeout', $6, true)"));
      expect(claims).toBeDefined();
      expect((claims as unknown[])[1]).toEqual(expect.arrayContaining([String(DEFAULT_TENANT_STATEMENT_TIMEOUT_MS)]));
      expect(((claims as unknown[])[1] as unknown[])[5]).toBe(String(DEFAULT_TENANT_STATEMENT_TIMEOUT_MS));
      // set before the role switch and before the request's own statements
      const order = client.statements;
      const timeoutAt = order.findIndex((q) => q.includes('statement_timeout'));
      expect(timeoutAt).toBeGreaterThan(order.indexOf('BEGIN'));
      expect(timeoutAt).toBeLessThan(order.indexOf('SET LOCAL ROLE "proj_abc_anon"'));
      expect(timeoutAt).toBeLessThan(order.indexOf('SELECT 1'));
    });

    it('uses the cluster-wide role when the project role does not exist', async () => {
      const client = fakeClient(healthyAnswers(['authenticated']));
      usePool(manager, client);
      const work = jest.fn().mockResolvedValue('done');
      await expect(
        manager.withTenantTransaction(project, 'abc', { apiRole: 'authenticated', userId: 'u1' }, work),
      ).resolves.toBe('done');
      expect(client.statements).toEqual(
        expect.arrayContaining(['SET LOCAL ROLE "proj_abc_authenticated"', 'SET LOCAL ROLE "authenticated"']),
      );
    });

    it.each(['anon', 'authenticated'] as const)(
      'refuses (503) a %s request when no restricted role can be applied, without running it as the owner',
      async (apiRole) => {
        const client = fakeClient(healthyAnswers([]));
        usePool(manager, client);
        const work = jest.fn();

        const err = await manager.withTenantTransaction(project, 'abc', { apiRole }, work).catch((e: unknown) => e);
        expect(err).toBeInstanceOf(ServiceUnavailableException);
        expect((err as ServiceUnavailableException).getResponse()).toMatchObject({ error: PROJECT_DATABASE_UNAVAILABLE });
        expect(work).not.toHaveBeenCalled();
        expect(client.statements).toContain('ROLLBACK');
        expect(client.statements).not.toContain('COMMIT');
        expect(client.release).toHaveBeenCalled();
      },
    );

    it('refuses (503) when SET LOCAL ROLE reports success but the role did not change', async () => {
      const client = fakeClient((sql) => {
        if (sql.includes('pg_backend_pid()')) return identityRow();
        if (sql.startsWith('SELECT current_user')) return { rows: [{ usr: project.user }] };
        return undefined;
      });
      usePool(manager, client);
      const work = jest.fn();
      await expect(manager.withTenantTransaction(project, 'abc', { apiRole: 'anon' }, work)).rejects.toBeInstanceOf(
        ServiceUnavailableException,
      );
      expect(work).not.toHaveBeenCalled();
    });

    it('runs service_role requests without switching roles', async () => {
      const client = fakeClient(healthyAnswers([]));
      usePool(manager, client);
      await expect(
        manager.withTenantTransaction(project, 'abc', { apiRole: 'service_role' }, async () => 'ok'),
      ).resolves.toBe('ok');
      expect(client.statements.some((s) => s.startsWith('SET LOCAL ROLE'))).toBe(false);
    });

    it('propagates SQL errors from the callback unchanged and keeps the connection', async () => {
      const client = fakeClient(healthyAnswers([], (sql) =>
        sql === 'SELECT boom' ? Object.assign(new Error('column "boom" does not exist'), { code: '42703' }) : undefined,
      ));
      usePool(manager, client);
      await expect(manager.withClient(project, (c) => c.query('SELECT boom'))).rejects.toMatchObject({ code: '42703' });
      expect(client.release).toHaveBeenLastCalledWith(false);
    });
  });
});

describe('tenantStatementTimeoutMs', () => {
  it.each([
    [undefined, 15_000],
    ['', 15_000],
    ['30000', 30_000],
    [' 5000 ', 5_000],
    ['1000', 1_000],
    ['120000', 120_000],
    ['999', 15_000],
    ['120001', 15_000],
    ['0', 15_000],
    ['-5000', 15_000],
    ['10s', 15_000],
    ['1e4', 15_000],
  ])('TENANT_STATEMENT_TIMEOUT_MS=%p gives %p ms', (value, expected) => {
    const env: NodeJS.ProcessEnv = value === undefined ? {} : { TENANT_STATEMENT_TIMEOUT_MS: value };
    expect(tenantStatementTimeoutMs(env)).toBe(expected);
  });
});
