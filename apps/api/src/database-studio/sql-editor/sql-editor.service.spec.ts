import { BadRequestException, HttpException, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ProjectConnectionManager, ProjectDbCredentials } from '../project-connection.manager';
import { CappedSimpleQuery } from './capped-query';
import { SqlEditorService } from './sql-editor.service';
import { SqlEditorTarget } from './sql-editor.types';

type Driver = (query: CappedSimpleQuery, client: FakeClient) => void;

/** Minimal stand-in for pg.Client that drives CappedSimpleQuery handlers. */
class FakeClient {
  readonly statements: string[] = [];
  readonly submitted: CappedSimpleQuery[] = [];
  txStatus: string | null = 'I';
  currentRole = 'proj_abc_admin';
  failOn: Array<[string, Error]> = [];
  driver: Driver = (q) => {
    q.handleCommandComplete({ text: 'SELECT 1' });
    q.handleReadyForQuery();
  };
  onStatement?: (sql: string) => void;
  private readonly listeners = new Map<string, Set<(...args: any[]) => void>>();

  on(event: string, fn: (...args: any[]) => void) {
    if (!this.listeners.has(event)) this.listeners.set(event, new Set());
    this.listeners.get(event)!.add(fn);
    return this;
  }
  off(event: string, fn: (...args: any[]) => void) {
    this.listeners.get(event)?.delete(fn);
    return this;
  }
  emit(event: string, ...args: any[]) {
    this.listeners.get(event)?.forEach((fn) => fn(...args));
  }
  getTransactionStatus() {
    return this.txStatus;
  }
  query(arg: any, _params?: unknown[]): any {
    if (arg && typeof arg.submit === 'function') {
      this.submitted.push(arg);
      setImmediate(() => this.driver(arg, this));
      return arg;
    }
    const sql = String(arg);
    this.statements.push(sql);
    this.onStatement?.(sql);
    const failure = this.failOn.find(([needle]) => sql.includes(needle));
    if (failure) return Promise.reject(failure[1]);
    const setRole = /^SET ROLE "(.+)"$/.exec(sql);
    if (setRole) this.currentRole = setRole[1]!;
    if (sql.startsWith('SELECT current_user')) return Promise.resolve({ rows: [{ role: this.currentRole }] });
    return Promise.resolve({ rows: [] });
  }
}

const pgError = (code: string, message: string, extra: Record<string, unknown> = {}) =>
  Object.assign(new Error(message), { code, severity: 'ERROR', ...extra });

const credentials: ProjectDbCredentials = {
  host: 'localhost',
  port: 5432,
  database: 'skynode_proj_abc',
  user: 'proj_abc_admin',
  password: 'secret',
};
const target: SqlEditorTarget = { credentials, projectRef: 'abc' };

const session = (client: FakeClient) => ({
  client,
  backendPid: 4242,
  sessionUser: 'proj_abc_admin',
  close: jest.fn().mockResolvedValue(undefined),
  destroy: jest.fn(),
});

describe('SqlEditorService', () => {
  let client: FakeClient;
  let manager: { openIsolatedClient: jest.Mock; withClient: jest.Mock };
  let opened: Array<ReturnType<typeof session>>;
  let env: Record<string, string>;

  const createService = () =>
    new SqlEditorService(
      manager as unknown as ProjectConnectionManager,
      { get: (key: string) => env[key] } as unknown as ConfigService,
    );

  beforeEach(() => {
    env = {};
    client = new FakeClient();
    opened = [];
    manager = {
      openIsolatedClient: jest.fn(async () => {
        const s = session(client);
        opened.push(s);
        return s;
      }),
      withClient: jest.fn(),
    };
  });

  it('runs the script on an isolated connection and returns one result per statement', async () => {
    client.driver = (q) => {
      q.handleRowDescription({
        fields: [
          { name: 'id', dataTypeID: 23 },
          { name: 'name', dataTypeID: 25 },
        ],
      });
      q.handleDataRow({ fields: ['1', 'a'] });
      q.handleCommandComplete({ text: 'SELECT 1' });
      q.handleCommandComplete({ text: 'INSERT 0 2' });
      q.handleReadyForQuery();
    };
    const sql = "SELECT id, name FROM t;\nINSERT INTO t (name) VALUES ('b'), ('c');";

    const result = await createService().execute(target, sql);

    expect(manager.openIsolatedClient).toHaveBeenCalledWith(credentials, expect.any(Object));
    expect(manager.withClient).not.toHaveBeenCalled(); // never the pooled / fallback path
    expect(client.submitted[0]!.text).toBe(sql); // sent exactly as written
    expect(client.statements[0]).toContain('SET statement_timeout = 15000');
    expect(client.statements[0]).toContain('SET lock_timeout = 5000');

    expect(result.statementCount).toBe(2);
    expect(result.results).toHaveLength(2);
    expect(result.results[0]).toMatchObject({
      index: 0,
      command: 'SELECT',
      rowCount: 1,
      columns: [
        { name: 'id', dataTypeId: 23, type: 'int4' },
        { name: 'name', dataTypeId: 25, type: 'text' },
      ],
      rows: [[1, 'a']],
      truncated: false,
      statement: { index: 0, line: 1, endLine: 1 },
    });
    expect(result.results[1]).toMatchObject({ command: 'INSERT', rowCount: 2, columns: [], statement: { line: 2 } });
    // Legacy fields describe the last statement that returned rows.
    expect(result.columns).toEqual(['id', 'name']);
    expect(result.rows).toEqual([{ id: 1, name: 'a' }]);
    expect(result.rowCount).toBe(1);
    expect(result.role).toEqual({ mode: 'owner', name: 'proj_abc_admin', rlsApplies: false });
    expect(opened[0]!.close).toHaveBeenCalled();
  });

  it('propagates 503 when the project database is unavailable, and runs nothing', async () => {
    manager.openIsolatedClient.mockRejectedValue(new ServiceUnavailableException('unavailable'));
    await expect(createService().execute(target, 'SELECT 1')).rejects.toBeInstanceOf(ServiceUnavailableException);
    expect(client.submitted).toHaveLength(0);
    expect(manager.withClient).not.toHaveBeenCalled();
  });

  it('rejects empty SQL', async () => {
    await expect(createService().execute(target, '   ')).rejects.toBeInstanceOf(BadRequestException);
  });

  it('does not connect for a script that only has comments', async () => {
    const result = await createService().execute(target, '-- nothing here\n/* or here */');
    expect(manager.openIsolatedClient).not.toHaveBeenCalled();
    expect(result.results).toEqual([]);
    expect(result.warnings[0]).toMatch(/only contains comments/);
  });

  it("switches to the project's anon role and sets request claims", async () => {
    const result = await createService().execute(target, 'SELECT 1', 'anon');
    expect(client.statements).toContain('SET ROLE "proj_abc_anon"');
    expect(client.statements.some((s) => s.includes("set_config('request.jwt.claim.role'"))).toBe(true);
    expect(result.role).toEqual({ mode: 'anon', name: 'proj_abc_anon', rlsApplies: true });
  });

  it('fails closed when the role switch fails: nothing runs', async () => {
    client.failOn = [['SET ROLE', pgError('42704', 'role does not exist')]];
    const err = await createService()
      .execute(target, 'SELECT * FROM secrets', 'authenticated')
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(BadRequestException);
    expect((err as HttpException).getResponse()).toMatchObject({ error: 'ROLE_SWITCH_FAILED' });
    expect(client.statements).toEqual(
      expect.arrayContaining(['SET ROLE "proj_abc_authenticated"', 'SET ROLE "authenticated"']),
    );
    expect(client.submitted).toHaveLength(0);
    expect(opened[0]!.close).toHaveBeenCalled();
  });

  it('maps an SQL error to the failing statement, line and column', async () => {
    const sql = 'CREATE TABLE t (id int);\nSELECT * FROM nope;';
    const position = sql.indexOf('nope') + 1;
    client.driver = (q) => {
      q.handleCommandComplete({ text: 'CREATE TABLE' });
      q.handleError(
        pgError('42P01', 'relation "nope" does not exist', { position: String(position), hint: undefined }),
      );
    };

    const err = (await createService().execute(target, sql).catch((e: unknown) => e)) as HttpException;
    expect(err).toBeInstanceOf(BadRequestException);
    const body = err.getResponse() as any;
    expect(body.message).toBe('relation "nope" does not exist');
    expect(body.details).toMatchObject({
      code: '42P01',
      position,
      line: 2,
      column: 15,
      statement: { index: 1, line: 2 },
      executedStatements: 1,
      rolledBack: true,
    });
  });

  it('reports that earlier work may have been kept when the script used COMMIT', async () => {
    client.driver = (q) => {
      q.handleCommandComplete({ text: 'BEGIN' });
      q.handleCommandComplete({ text: 'INSERT 0 1' });
      q.handleCommandComplete({ text: 'COMMIT' });
      q.handleError(pgError('22012', 'division by zero'));
    };
    const err = (await createService()
      .execute(target, 'BEGIN; INSERT INTO t VALUES (1); COMMIT; SELECT 1/0;')
      .catch((e: unknown) => e)) as HttpException;
    expect((err.getResponse() as any).details).toMatchObject({
      rolledBack: null,
      executedStatements: 3,
      statement: { index: 3 },
    });
  });

  it('explains statement timeouts', async () => {
    client.driver = (q) => q.handleError(pgError('57014', 'canceling statement due to statement timeout'));
    const err = (await createService()
      .execute(target, 'SELECT pg_sleep(60)')
      .catch((e: unknown) => e)) as HttpException;
    const body = err.getResponse() as any;
    expect(body.message).toBe('The query ran longer than the 15 s limit and was cancelled.');
    expect(body.details).toMatchObject({ code: '57014', reason: 'timeout' });
  });

  it('warns when the script leaves a transaction open', async () => {
    client.driver = (q, c) => {
      q.handleCommandComplete({ text: 'BEGIN' });
      c.txStatus = 'T';
      q.handleReadyForQuery();
    };
    const result = await createService().execute(target, 'BEGIN');
    expect(result.warnings.join(' ')).toMatch(/left a transaction open/);
  });

  it('captures notices raised by the script', async () => {
    client.driver = (q, c) => {
      c.emit('notice', { severity: 'NOTICE', message: 'table "x" does not exist, skipping', code: '00000' });
      q.handleCommandComplete({ text: 'DROP TABLE' });
      q.handleReadyForQuery();
    };
    const result = await createService().execute(target, 'DROP TABLE IF EXISTS x');
    expect(result.notices).toEqual([
      { severity: 'NOTICE', message: 'table "x" does not exist, skipping', code: '00000' },
    ]);
  });

  it('limits concurrent runs per project and frees the slot afterwards', async () => {
    const pending: CappedSimpleQuery[] = [];
    client.driver = (q) => pending.push(q);
    const service = createService();

    const first = service.execute(target, 'SELECT 1');
    const second = service.execute(target, 'SELECT 2');
    const third = await service.execute(target, 'SELECT 3').catch((e: unknown) => e);
    expect(third).toBeInstanceOf(HttpException);
    expect((third as HttpException).getStatus()).toBe(429);

    // Another project is not affected by this project's limit.
    const other = service.execute(
      { credentials: { ...credentials, database: 'skynode_proj_other' }, projectRef: 'other' },
      'SELECT 4',
    );

    await new Promise((resolve) => setTimeout(resolve, 20));
    for (const q of pending) {
      q.handleCommandComplete({ text: 'SELECT 1' });
      q.handleReadyForQuery();
    }
    await Promise.all([first, second, other]);

    client.driver = (q) => {
      q.handleCommandComplete({ text: 'SELECT 1' });
      q.handleReadyForQuery();
    };
    await expect(service.execute(target, 'SELECT 5')).resolves.toBeDefined();
  });

  it('cancels a script that runs past the limit from a second connection', async () => {
    env.SQL_EDITOR_STATEMENT_TIMEOUT_MS = '1000';
    let running: CappedSimpleQuery | null = null;
    client.driver = (q) => {
      running = q; // never finishes on its own (e.g. the script disabled statement_timeout)
    };
    const control = new FakeClient();
    control.onStatement = (sql) => {
      if (sql.includes('pg_cancel_backend') && running) {
        running.handleError(pgError('57014', 'canceling statement due to user request'));
      }
    };
    manager.openIsolatedClient
      .mockImplementationOnce(async () => {
        const s = session(client);
        opened.push(s);
        return s;
      })
      .mockImplementationOnce(async () => {
        const s = session(control);
        opened.push(s);
        return s;
      });

    const err = (await createService()
      .execute(target, 'SET statement_timeout = 0; SELECT pg_sleep(600)')
      .catch((e: unknown) => e)) as HttpException;

    expect(control.statements.some((s) => s.includes('pg_catalog.pg_cancel_backend'))).toBe(true);
    expect((err.getResponse() as any).details).toMatchObject({ code: '57014', reason: 'timeout' });
    expect(opened.every((s) => s.close.mock.calls.length > 0)).toBe(true);
  }, 10_000);
});
