/**
 * SQL editor integration tests against a real, disposable PostgreSQL server.
 *
 *   docker run -d --name sqled-it-pg -e POSTGRES_PASSWORD=postgres -p 55433:5432 postgres:16-alpine
 *   SQL_EDITOR_TEST_ADMIN_URL=postgresql://postgres:postgres@127.0.0.1:55433/postgres \
 *     npm run test:integration -w apps/api
 *   docker rm -f sqled-it-pg
 *
 * SQL_EDITOR_TEST_ADMIN_URL must be a superuser on a throwaway LOCAL server (non-local hosts
 * are refused). The test creates a platform role and database (standing in for the control
 * plane) plus three projects provisioned by the real DatabaseProvisionerService, and drops
 * them afterwards. Skipped when the variable is not set. Never point it at production.
 */
import { HttpException, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Client } from 'pg';
import { DatabaseProvisionerService, ProvisionResult } from '../../projects/provisioning/database-provisioner.service';
import { ProjectConnectionManager, ProjectDbCredentials } from '../project-connection.manager';
import { SqlEditorService } from './sql-editor.service';
import { SqlEditorExecutionResult, SqlEditorRoleMode, SqlEditorTarget } from './sql-editor.types';

const ADMIN_URL = process.env.SQL_EDITOR_TEST_ADMIN_URL;
const describeWithDatabase = ADMIN_URL ? describe : describe.skip;

const STATEMENT_TIMEOUT_MS = 1500;
const LOCK_TIMEOUT_MS = 500;

function urlFor(base: string, overrides: { user?: string; password?: string; database?: string }): string {
  const url = new URL(base);
  if (overrides.user) url.username = overrides.user;
  if (overrides.password) url.password = overrides.password;
  if (overrides.database) url.pathname = `/${overrides.database}`;
  return url.toString();
}

describeWithDatabase('SqlEditorService against PostgreSQL', () => {
  const runId = Date.now().toString(36);
  const platformRole = `sqled_platform_${runId}`;
  const platformDb = `sqled_platform_${runId}`;
  const platformPassword = `platform_pw_${runId}`;

  let admin: Client;
  let provisioner: DatabaseProvisionerService;
  let manager: ProjectConnectionManager;
  let service: SqlEditorService;
  let projects: ProvisionResult[] = [];
  let A: SqlEditorTarget;
  let B: SqlEditorTarget;
  let C: SqlEditorTarget;

  const toTarget = (p: ProvisionResult): SqlEditorTarget => ({
    credentials: {
      host: p.dbHost,
      port: p.dbPort,
      database: p.dbName,
      user: p.dbUser,
      password: p.dbPasswordPlain,
    },
    projectRef: p.ref,
  });

  const run = (target: SqlEditorTarget, sql: string, role: SqlEditorRoleMode = 'owner') =>
    service.execute(target, sql, role);

  const fail = async (target: SqlEditorTarget, sql: string, role: SqlEditorRoleMode = 'owner') => {
    try {
      await service.execute(target, sql, role);
    } catch (err) {
      if (err instanceof HttpException) {
        return { status: err.getStatus(), body: err.getResponse() as any };
      }
      throw err;
    }
    throw new Error(`Expected the script to fail: ${sql}`);
  };

  const first = (result: SqlEditorExecutionResult) => result.results[0]!;

  beforeAll(async () => {
    const host = new URL(ADMIN_URL!).hostname;
    if (!['127.0.0.1', 'localhost', '::1', '[::1]'].includes(host)) {
      throw new Error(`Refusing to run SQL editor integration tests against non-local host ${host}`);
    }

    admin = new Client({ connectionString: ADMIN_URL });
    await admin.connect();

    // Platform (control-plane stand-in): a CREATEDB/CREATEROLE role, like production.
    await admin.query(`CREATE ROLE ${platformRole} LOGIN CREATEDB CREATEROLE PASSWORD '${platformPassword}'`);
    await admin.query(`CREATE DATABASE ${platformDb} OWNER ${platformRole}`);
    const platformUrl = urlFor(ADMIN_URL!, { user: platformRole, password: platformPassword, database: platformDb });
    const platform = new Client({ connectionString: platformUrl });
    await platform.connect();
    await platform.query(
      "CREATE TABLE platform_users (id serial PRIMARY KEY, email text); INSERT INTO platform_users (email) VALUES ('sentinel@platform.test')",
    );
    await platform.end();

    const env: Record<string, string> = {
      DATABASE_URL: platformUrl,
      PROVISIONER_DATABASE_URL: platformUrl,
      SQL_EDITOR_STATEMENT_TIMEOUT_MS: String(STATEMENT_TIMEOUT_MS),
      SQL_EDITOR_LOCK_TIMEOUT_MS: String(LOCK_TIMEOUT_MS),
    };
    const config = { get: (key: string, fallback?: unknown) => env[key] ?? fallback } as unknown as ConfigService;

    provisioner = new DatabaseProvisionerService(config);
    for (let i = 0; i < 3; i++) {
      projects.push(await provisioner.provision(provisioner.generateProjectRef()));
    }
    [A, B, C] = projects.map(toTarget) as [SqlEditorTarget, SqlEditorTarget, SqlEditorTarget];

    manager = new ProjectConnectionManager(config);
    service = new SqlEditorService(manager, config);
  });

  afterAll(async () => {
    await manager?.onModuleDestroy();
    await (provisioner as any)?.provisionerPool?.end().catch(() => {});
    if (!admin) return;
    for (const p of projects) {
      await admin.query(`DROP DATABASE IF EXISTS "${p.dbName}" WITH (FORCE)`).catch(() => {});
      for (const role of [`proj_${p.ref}_admin`, `proj_${p.ref}_authenticated`, `proj_${p.ref}_anon`]) {
        await admin.query(`DROP ROLE IF EXISTS "${role}"`).catch(() => {});
      }
    }
    await admin.query(`DROP DATABASE IF EXISTS ${platformDb} WITH (FORCE)`).catch(() => {});
    await admin.query(`DROP ROLE IF EXISTS ${platformRole}`).catch(() => {});
    await admin.end();
  });

  describe('statements', () => {
    it('CREATE TABLE', async () => {
      const result = await run(
        A,
        `CREATE TABLE public.todos (
           id serial PRIMARY KEY,
           title text NOT NULL,
           done boolean NOT NULL DEFAULT false,
           meta jsonb,
           price numeric(10,2),
           created_at timestamptz NOT NULL DEFAULT now()
         )`,
      );
      expect(result.results).toEqual([
        expect.objectContaining({ command: 'CREATE TABLE', rowCount: null, columns: [], rows: [] }),
      ]);
      expect(result.role).toEqual({ mode: 'owner', name: projects[0]!.dbUser, rlsApplies: false });
    });

    it('INSERT reports affected rows and RETURNING rows', async () => {
      const result = await run(
        A,
        `INSERT INTO todos (title, meta, price) VALUES ('a', '{"x": 1}', 1.5), ('b', NULL, 2), ('c', '[]', NULL)
         RETURNING id, title`,
      );
      expect(first(result)).toMatchObject({
        command: 'INSERT',
        rowCount: 3,
        columns: [
          { name: 'id', type: 'int4' },
          { name: 'title', type: 'text' },
        ],
        rows: [
          [1, 'a'],
          [2, 'b'],
          [3, 'c'],
        ],
      });
    });

    it('SELECT returns column names, data types and typed values', async () => {
      const result = await run(A, 'SELECT id, title, done, meta, price, created_at FROM todos ORDER BY id');
      const select = first(result);
      expect(select.columns.map((c) => `${c.name}:${c.type}`)).toEqual([
        'id:int4',
        'title:text',
        'done:bool',
        'meta:jsonb',
        'price:numeric',
        'created_at:timestamptz',
      ]);
      expect(select.rows[0]).toEqual([1, 'a', false, '{"x": 1}', '1.50', expect.any(String)]);
      expect(select.rows[1]).toEqual([2, 'b', false, null, '2.00', expect.any(String)]);
      // Legacy fields are still returned.
      expect(result.columns).toEqual(['id', 'title', 'done', 'meta', 'price', 'created_at']);
      expect(result.rowCount).toBe(3);
      expect(result.rows[0]).toMatchObject({ id: 1, title: 'a', done: false });
    });

    it('UPDATE and DELETE report affected rows', async () => {
      const result = await run(A, 'UPDATE todos SET done = true WHERE id <= 2; DELETE FROM todos WHERE id = 3;');
      expect(result.results.map((r) => [r.command, r.rowCount])).toEqual([
        ['UPDATE', 2],
        ['DELETE', 1],
      ]);
    });

    it('ALTER TABLE', async () => {
      const result = await run(
        A,
        'ALTER TABLE todos ADD COLUMN priority int NOT NULL DEFAULT 0;\nSELECT id, priority FROM todos ORDER BY id;',
      );
      expect(result.results.map((r) => r.command)).toEqual(['ALTER TABLE', 'SELECT']);
      expect(result.results[1]!.rows).toEqual([
        [1, 0],
        [2, 0],
      ]);
    });

    it('runs several statements and returns a result for each', async () => {
      const sql = [
        '-- setup',
        'CREATE TABLE multi (n int);',
        'INSERT INTO multi SELECT generate_series(1, 5);',
        'SELECT count(*) AS total FROM multi;',
        'SELECT n FROM multi WHERE n > 3 ORDER BY n;',
      ].join('\n');
      const result = await run(A, sql);
      expect(result.statementCount).toBe(4);
      expect(result.results.map((r) => r.command)).toEqual(['CREATE TABLE', 'INSERT', 'SELECT', 'SELECT']);
      expect(result.results[1]!.rowCount).toBe(5);
      expect(result.results[2]!.columns).toEqual([{ name: 'total', dataTypeId: 20, type: 'int8' }]);
      expect(result.results[2]!.rows).toEqual([['5']]); // int8 stays exact text
      expect(result.results[3]!.rows).toEqual([[4], [5]]);
      expect(result.results[3]!.statement).toMatchObject({ index: 3, line: 5, endLine: 5 });
      expect(result.rows).toEqual([{ n: 4 }, { n: 5 }]); // legacy: last result
      expect(result.executionTimeMs).toBeGreaterThanOrEqual(0);
    });

    it('returns notices', async () => {
      const result = await run(
        A,
        "DO $$ BEGIN RAISE NOTICE 'hello from %', 'plpgsql'; END $$; DROP TABLE IF EXISTS not_there;",
      );
      expect(result.notices.map((n) => n.message)).toEqual([
        'hello from plpgsql',
        'table "not_there" does not exist, skipping',
      ]);
    });

    it('caps large results and still reports the real row count', async () => {
      const result = await run(A, 'SELECT g AS n FROM generate_series(1, 12000) g');
      expect(first(result)).toMatchObject({ rowCount: 12000, returnedRows: 12000, truncated: true });
      expect(first(result).rows).toHaveLength(5000);
      expect(result.limits.maxRowsPerResult).toBe(5000);
    });
  });

  describe('errors', () => {
    it('syntax error: nothing runs, and the line and column are reported', async () => {
      const { status, body } = await fail(A, 'CREATE TABLE never_created (id int);\nSELEC 1;');
      expect(status).toBe(400);
      expect(body.error).toBe('SQL_ERROR');
      expect(body.details).toMatchObject({
        code: '42601',
        line: 2,
        column: 1,
        statement: { index: 1, line: 2 },
        executedStatements: 0,
      });
      const check = await run(A, "SELECT to_regclass('public.never_created') IS NULL AS missing");
      expect(first(check).rows).toEqual([[true]]);
    });

    it('runtime error: the script is rolled back and the failing statement is identified', async () => {
      const { body } = await fail(
        A,
        'CREATE TABLE rolled_back (id int);\nINSERT INTO rolled_back VALUES (1);\nSELECT 1/0;',
      );
      expect(body.message).toBe('division by zero');
      expect(body.details).toMatchObject({
        code: '22012',
        executedStatements: 2,
        statement: { index: 2, line: 3 },
        rolledBack: true,
      });
      const check = await run(A, "SELECT to_regclass('public.rolled_back') IS NULL AS missing");
      expect(first(check).rows).toEqual([[true]]);
    });

    it('unknown column: position mapped to line and column', async () => {
      const { body } = await fail(A, 'SELECT id,\n       nope\nFROM todos');
      expect(body.details).toMatchObject({ code: '42703', line: 2, column: 8 });
    });

    it('constraint violations name the table and constraint', async () => {
      const { body } = await fail(A, 'INSERT INTO todos (id, title) VALUES (1, \'dup\')');
      expect(body.details).toMatchObject({ code: '23505', table: 'todos', constraint: 'todos_pkey' });
      expect(body.details.detail).toContain('already exists');
    });

    it('refuses COPY FROM STDIN with a clear message', async () => {
      const { body } = await fail(A, 'COPY todos (title) FROM STDIN');
      expect(body.details.reason).toBe('copy_from_stdin');
      expect(body.message).toMatch(/not supported in the SQL editor/);
    });
  });

  describe('project isolation', () => {
    it("runs on the project's own database as the project's role", async () => {
      const result = await run(A, 'SELECT current_database() AS db, current_user AS usr');
      expect(first(result).rows).toEqual([[projects[0]!.dbName, projects[0]!.dbUser]]);
    });

    it("cannot read another project's tables", async () => {
      await run(B, "CREATE TABLE b_secret (v text); INSERT INTO b_secret VALUES ('b-only');");
      expect((await fail(A, 'SELECT * FROM b_secret')).body.details.code).toBe('42P01');
      expect((await fail(A, `SELECT * FROM ${projects[1]!.dbName}.public.b_secret`)).body.details.code).toBe(
        '0A000',
      );
    });

    it('cannot reach the platform database (no fallback)', async () => {
      expect((await fail(A, 'SELECT * FROM platform_users')).body.details.code).toBe('42P01');
      expect((await fail(A, `SELECT * FROM ${platformDb}.public.platform_users`)).body.details.code).toBe('0A000');
    });

    it('cannot install dblink to open connections to other databases', async () => {
      const { body } = await fail(A, 'CREATE EXTENSION dblink');
      expect(body.details.code).toBe('42501');
    });

    it('returns 503 and runs nothing when the project credentials cannot be used', async () => {
      const creds = A.credentials;
      const attempts: ProjectDbCredentials[] = [
        { ...creds, password: 'wrong-password' },
        { ...creds, password: '' }, // stored password could not be decrypted
        { ...creds, database: 'skynode_proj_doesnotexist', user: 'proj_doesnotexist_admin' }, // shared-mode project
        { ...creds, database: projects[1]!.dbName }, // mismatched database and role
      ];
      for (const credentials of attempts) {
        await expect(run({ credentials, projectRef: A.projectRef }, 'SELECT 1')).rejects.toBeInstanceOf(
          ServiceUnavailableException,
        );
      }
    });

    it('refuses to run against the platform database even with valid credentials', async () => {
      const credentials: ProjectDbCredentials = {
        host: A.credentials.host,
        port: A.credentials.port,
        database: platformDb,
        user: platformRole,
        password: platformPassword,
      };
      await expect(run({ credentials, projectRef: null }, 'SELECT * FROM platform_users')).rejects.toBeInstanceOf(
        ServiceUnavailableException,
      );
    });

    it("metadata lists only the project's own relations", async () => {
      const metadata = await service.getMetadata(A);
      const names = metadata.relations.map((r) => `${r.schema}.${r.name}`);
      expect(names).toEqual(expect.arrayContaining(['public.todos', 'public.multi']));
      expect(names).not.toContain('public.b_secret');
      expect(names).not.toContain('public.platform_users');
      const todos = metadata.relations.find((r) => r.name === 'todos')!;
      expect(todos.columns.map((c) => c.name)).toEqual(['id', 'title', 'done', 'meta', 'price', 'created_at', 'priority']);
      expect(todos.columns[4]).toEqual({ name: 'price', type: 'numeric(10,2)' });
      expect(metadata.schemas[0]).toBe('public');
    });
  });

  describe('permissions', () => {
    it.each([
      ['creating databases', 'CREATE DATABASE sneaky_db'],
      ['creating roles', 'CREATE ROLE sneaky_role'],
      ['reading server files', "SELECT pg_read_file('/etc/passwd')"],
      ['writing server files', "COPY (SELECT 1) TO '/tmp/sqled-should-not-exist.txt'"],
      ["changing another project's role", "ALTER ROLE PLACEHOLDER_B PASSWORD 'hijack'"],
    ])('denies %s', async (_label, sql) => {
      const script = sql.replace('PLACEHOLDER_B', projects[1]!.dbUser);
      expect((await fail(A, script)).body.details.code).toBe('42501');
    });

    it('owner bypasses RLS (and says so); anon sees only rows its policy allows', async () => {
      await run(
        A,
        `CREATE TABLE notes (id int, body text, is_public boolean);
         INSERT INTO notes VALUES (1, 'public note', true), (2, 'private note', false);
         ALTER TABLE notes ENABLE ROW LEVEL SECURITY;
         CREATE POLICY public_read ON notes FOR SELECT USING (is_public);
         GRANT SELECT ON notes TO proj_${A.projectRef}_anon;`,
      );
      const asOwner = await run(A, 'SELECT id FROM notes ORDER BY id');
      expect(first(asOwner).rows).toEqual([[1], [2]]);
      expect(asOwner.role.rlsApplies).toBe(false);

      const asAnon = await run(A, 'SELECT id FROM notes ORDER BY id', 'anon');
      expect(first(asAnon).rows).toEqual([[1]]);
      expect(asAnon.role).toEqual({ mode: 'anon', name: `proj_${A.projectRef}_anon`, rlsApplies: true });
    });

    it('anon is denied tables and actions it has no grant for', async () => {
      await run(
        A,
        `CREATE TABLE private_stuff (v text);
         REVOKE ALL ON private_stuff FROM proj_${A.projectRef}_anon, proj_${A.projectRef}_authenticated;`,
      );
      expect((await fail(A, 'SELECT * FROM private_stuff', 'anon')).body.details.code).toBe('42501');
      expect((await fail(A, "INSERT INTO notes VALUES (3, 'x', true)", 'anon')).body.details.code).toBe('42501');
      expect((await fail(A, 'SELECT * FROM private_stuff', 'authenticated')).body.details.code).toBe('42501');
    });

    it("run as authenticated uses the project's authenticated role", async () => {
      const result = await run(A, 'SELECT current_user AS usr', 'authenticated');
      expect(first(result).rows).toEqual([[`proj_${A.projectRef}_authenticated`]]);
    });
  });

  describe('timeouts and limits', () => {
    it('cancels a statement that exceeds the statement timeout', async () => {
      const started = Date.now();
      const { body } = await fail(A, 'SELECT pg_sleep(10)');
      expect(body.details).toMatchObject({ code: '57014', reason: 'timeout' });
      expect(body.message).toBe('The query ran longer than the 1.5 s limit and was cancelled.');
      expect(Date.now() - started).toBeLessThan(5000);
    });

    it('stops a script that disables statement_timeout (watchdog)', async () => {
      const started = Date.now();
      const { body } = await fail(A, 'SET statement_timeout = 0; SELECT pg_sleep(30);');
      expect(body.details).toMatchObject({ code: '57014', reason: 'timeout' });
      expect(Date.now() - started).toBeLessThan(10_000);
    });

    it('limits the whole script, not just each statement', async () => {
      const started = Date.now();
      const { body } = await fail(
        A,
        'SELECT pg_sleep(1); SELECT pg_sleep(1); SELECT pg_sleep(1); SELECT pg_sleep(1); SELECT pg_sleep(1);',
      );
      expect(body.details).toMatchObject({ reason: 'timeout' });
      expect(Date.now() - started).toBeLessThan(10_000);
    });

    it('leaves no SQL editor query running after a timeout', async () => {
      await new Promise((resolve) => setTimeout(resolve, 500));
      const { rows } = await admin.query(
        `SELECT count(*)::int AS n FROM pg_stat_activity
          WHERE application_name LIKE 'skynode-sql-editor%' AND state = 'active'`,
      );
      expect(rows[0].n).toBe(0);
    });

    it('gives up waiting for a lock instead of hanging', async () => {
      const locker = new Client({ connectionString: urlFor(ADMIN_URL!, { database: projects[0]!.dbName }) });
      await locker.connect();
      try {
        await locker.query('BEGIN');
        await locker.query('LOCK TABLE todos IN ACCESS EXCLUSIVE MODE');
        const { body } = await fail(A, 'SELECT * FROM todos');
        expect(body.details).toMatchObject({ code: '55P03', reason: 'lock_timeout' });
      } finally {
        await locker.query('ROLLBACK').catch(() => {});
        await locker.end();
      }
    });

    it('limits concurrent queries per project without affecting other projects', async () => {
      const slow = [run(A, 'SELECT pg_sleep(0.8)'), run(A, 'SELECT pg_sleep(0.8)')];
      const third = await fail(A, 'SELECT 1');
      expect(third.status).toBe(429);
      await expect(run(B, 'SELECT 1')).resolves.toBeDefined();
      await Promise.all(slow);
      await expect(run(A, 'SELECT 1')).resolves.toBeDefined();
    });
  });

  describe('sessions', () => {
    it('each run starts with a fresh session', async () => {
      await run(A, 'SET statement_timeout = 0; SET search_path = nowhere;');
      const result = await run(A, 'SHOW statement_timeout; SHOW search_path;');
      expect(result.results[0]!.rows).toEqual([[`${STATEMENT_TIMEOUT_MS}ms`]]);
      expect(String(result.results[1]!.rows[0]![0])).toContain('public');
    });

    it('rolls back a transaction left open, and warns', async () => {
      const result = await run(A, "BEGIN; INSERT INTO todos (title) VALUES ('uncommitted');");
      expect(result.warnings.join(' ')).toMatch(/left a transaction open/);
      const check = await run(A, "SELECT count(*) AS n FROM todos WHERE title = 'uncommitted'");
      expect(first(check).rows).toEqual([['0']]);
    });

    it('keeps work the script committed explicitly before an error', async () => {
      const { body } = await fail(
        A,
        "BEGIN; INSERT INTO todos (title) VALUES ('committed'); COMMIT; SELECT 1/0;",
      );
      expect(body.details).toMatchObject({ rolledBack: null, executedStatements: 3 });
      const check = await run(A, "SELECT count(*) AS n FROM todos WHERE title = 'committed'");
      expect(first(check).rows).toEqual([['1']]);
    });

    it('fails closed (503) after the owner changes the project role password from the editor', async () => {
      // Any PostgreSQL role may change its own password. The stored credentials then no longer
      // work; the SQL editor must refuse rather than fall back to the platform database.
      await run(C, "ALTER ROLE CURRENT_USER PASSWORD 'changed-by-owner'");
      await expect(run(C, 'SELECT current_database()')).rejects.toBeInstanceOf(ServiceUnavailableException);
    });
  });
});
