/**
 * Phase 1 (C1) project isolation tests against a real, disposable PostgreSQL server.
 *
 *   docker run -d --name p1sec-it-pg -e POSTGRES_PASSWORD=postgres -p 127.0.0.1:55434:5432 postgres:16-alpine
 *   SQL_EDITOR_TEST_ADMIN_URL=postgresql://postgres:postgres@127.0.0.1:55434/postgres \
 *     npm run test:integration -w apps/api
 *
 * SQL_EDITOR_TEST_ADMIN_URL must be a superuser on a throwaway LOCAL server (non-local hosts are
 * refused). Creates its own platform roles/databases and projects, and drops them afterwards.
 * Skipped when the variable is not set. Never point it at production.
 *
 * Covers: provisioning verification and cleanup (with and without CREATEDB/CREATEROLE), no
 * fallback to the platform database, unusable/unreachable credentials, privileged sessions,
 * restricted-role failures, cross-project CONNECT, and the manual privilege-hardening script.
 */
import { HttpException, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { spawnSync } from 'child_process';
import * as path from 'path';
import { Client } from 'pg';
import { DatabaseProvisionerService, ProvisionResult } from '../projects/provisioning/database-provisioner.service';
import { ProjectConnectionManager, ProjectDbCredentials } from './project-connection.manager';

const ADMIN_URL = process.env.SQL_EDITOR_TEST_ADMIN_URL;
const describeWithDatabase = ADMIN_URL ? describe : describe.skip;
const HARDENING_SCRIPT = path.resolve(__dirname, '../../scripts/security/phase1-harden-privileges.mjs');

function urlFor(base: string, overrides: { user?: string; password?: string; database?: string }): string {
  const url = new URL(base);
  if (overrides.user) url.username = overrides.user;
  if (overrides.password) url.password = overrides.password;
  if (overrides.database) url.pathname = `/${overrides.database}`;
  return url.toString();
}

function configFor(env: Record<string, string>): ConfigService {
  return { get: (key: string, fallback?: unknown) => env[key] ?? fallback } as unknown as ConfigService;
}

const credsOf = (p: ProvisionResult): ProjectDbCredentials => ({
  host: p.dbHost,
  port: p.dbPort,
  database: p.dbName,
  user: p.dbUser,
  password: p.dbPasswordPlain,
});

/** Logs in with a fresh connection; returns 'ok' or the PostgreSQL error code. */
async function tryConnect(url: string, sql = 'SELECT 1'): Promise<{ result: 'ok' | string; rows?: any[] }> {
  // Generous timeout: these tests check permissions, not connection speed (Docker Desktop's port
  // forwarding occasionally takes several seconds to accept a connection).
  const client = new Client({ connectionString: url, connectionTimeoutMillis: 15000 });
  client.on('error', () => {});
  try {
    await client.connect();
  } catch (err: any) {
    return { result: err.code ?? err.message };
  }
  try {
    const { rows } = await client.query(sql);
    return { result: 'ok', rows };
  } catch (err: any) {
    return { result: err.code ?? err.message };
  } finally {
    await client.end().catch(() => {});
  }
}

function runHardening(step: string, env: Record<string, string>, apply: boolean) {
  const result = spawnSync(process.execPath, [HARDENING_SCRIPT, step, ...(apply ? ['--apply'] : [])], {
    env: { ...process.env, DATABASE_URL: '', PROVISIONER_DATABASE_URL: '', ...env },
    encoding: 'utf8',
    timeout: 60_000,
  });
  return { status: result.status, out: `${result.stdout}${result.stderr}` };
}

async function errorOf(promise: Promise<unknown>): Promise<HttpException> {
  try {
    await promise;
  } catch (err) {
    return err as HttpException;
  }
  throw new Error('Expected the call to fail');
}

describeWithDatabase('Project isolation against PostgreSQL (Phase 1, C1)', () => {
  const runId = Date.now().toString(36);
  const pw = (name: string) => `pw_${name}_${runId}`;
  // B-like: the platform role can create databases and roles (dedicated project databases).
  const platformB = `it_plat_b_${runId}`;
  // A-like: it cannot (the old code fell back to the platform database).
  const platformA = `it_plat_a_${runId}`;
  // Can create roles but not databases: provisioning fails half-way.
  const platformC = `it_plat_c_${runId}`;
  const superRef = `s${runId}`;
  const createRoleRef = `c${runId}`;

  let admin: Client;
  let urlB: string;
  let urlA: string;
  let urlC: string;
  let provisionerB: DatabaseProvisionerService;
  let manager: ProjectConnectionManager;
  const projects: ProvisionResult[] = [];
  let P1: ProvisionResult;
  let P2: ProvisionResult;
  let P3: ProvisionResult;
  const provisioners: DatabaseProvisionerService[] = [];
  /** Refs used by the provisioning-failure tests (dropped in afterAll if anything was left). */
  const extraRefs: string[] = [];

  const roleUrl = (p: ProvisionResult, database = p.dbName) =>
    urlFor(ADMIN_URL!, { user: p.dbUser, password: p.dbPasswordPlain, database });

  beforeAll(async () => {
    const host = new URL(ADMIN_URL!).hostname;
    if (!['127.0.0.1', 'localhost', '::1', '[::1]'].includes(host)) {
      throw new Error(`Refusing to run integration tests against non-local host ${host}`);
    }
    admin = new Client({ connectionString: ADMIN_URL });
    await admin.connect();

    for (const [role, attrs] of [
      [platformB, 'CREATEDB CREATEROLE'],
      [platformA, 'NOCREATEDB NOCREATEROLE'],
      [platformC, 'NOCREATEDB CREATEROLE'],
    ] as const) {
      await admin.query(`CREATE ROLE ${role} LOGIN ${attrs} PASSWORD '${pw(role)}'`);
      await admin.query(`CREATE DATABASE ${role} OWNER ${role}`);
    }
    urlB = urlFor(ADMIN_URL!, { user: platformB, password: pw(platformB), database: platformB });
    urlA = urlFor(ADMIN_URL!, { user: platformA, password: pw(platformA), database: platformA });
    urlC = urlFor(ADMIN_URL!, { user: platformC, password: pw(platformC), database: platformC });

    const platform = new Client({ connectionString: urlB });
    await platform.connect();
    await platform.query(`
      CREATE TABLE platform_users (id serial PRIMARY KEY, email text);
      INSERT INTO platform_users (email) VALUES ('sentinel@platform.test');
      CREATE TABLE sessions (id serial PRIMARY KEY, token text);
      INSERT INTO sessions (token) VALUES ('platform-session-token');
    `);
    await platform.end();

    const configB = configFor({ DATABASE_URL: urlB, PROVISIONER_DATABASE_URL: urlB });
    provisionerB = new DatabaseProvisionerService(configB);
    provisioners.push(provisionerB);
    for (let i = 0; i < 3; i++) {
      projects.push(await provisionerB.provision(provisionerB.generateProjectRef()));
    }
    [P1, P2, P3] = projects as [ProvisionResult, ProvisionResult, ProvisionResult];
    manager = new ProjectConnectionManager(configB);
  }, 180_000); // provisions three real databases

  afterAll(async () => {
    await manager?.onModuleDestroy();
    for (const p of provisioners) await (p as any).provisionerPool?.end().catch(() => {});
    if (!admin) return;
    const refs = [...projects.map((p) => p.ref), ...extraRefs, superRef, createRoleRef];
    for (const ref of refs) {
      await admin.query(`DROP DATABASE IF EXISTS "skynode_proj_${ref}" WITH (FORCE)`).catch(() => {});
    }
    for (const role of [platformB, platformA, platformC]) {
      await admin.query(`DROP DATABASE IF EXISTS ${role} WITH (FORCE)`).catch(() => {});
    }
    for (const ref of refs) {
      for (const suffix of ['admin', 'authenticated', 'anon']) {
        await admin.query(`DROP ROLE IF EXISTS "proj_${ref}_${suffix}"`).catch(() => {});
      }
    }
    for (const role of [platformB, platformA, platformC]) {
      await admin.query(`DROP ROLE IF EXISTS ${role}`).catch(() => {});
    }
    await admin.end();
  });

  describe('provisioning', () => {
    it('creates a database owned by the project role, closed to other roles, and returns working credentials', async () => {
      const { rows } = await admin.query(
        `SELECT pg_get_userbyid(datdba) AS owner, datacl::text AS acl FROM pg_database WHERE datname = $1`,
        [P1.dbName],
      );
      expect(rows[0].owner).toBe(P1.dbUser);
      expect(rows[0].acl).not.toMatch(/(^|[{,])=[a-zA-Z]*c/); // PUBLIC has no CONNECT
      const role = await admin.query('SELECT rolsuper, rolcreaterole, rolcreatedb FROM pg_roles WHERE rolname = $1', [
        P1.dbUser,
      ]);
      expect(role.rows[0]).toEqual({ rolsuper: false, rolcreaterole: false, rolcreatedb: false });
      await expect(provisionerB.verifyProjectDatabase(credsOf(P1), P1.ref)).resolves.toBeUndefined();
    });

    it('fails with 503 and leaves nothing behind when the platform role cannot create roles or databases', async () => {
      const provisionerA = new DatabaseProvisionerService(configFor({ DATABASE_URL: urlA, PROVISIONER_DATABASE_URL: urlA }));
      provisioners.push(provisionerA);
      const ref = provisionerA.generateProjectRef();
      extraRefs.push(ref);

      const err = await errorOf(provisionerA.provision(ref));
      expect(err).toBeInstanceOf(ServiceUnavailableException);
      expect(err.getResponse()).toMatchObject({ error: 'PROJECT_PROVISIONING_FAILED' });
      const left = await admin.query(
        `SELECT (SELECT count(*) FROM pg_roles WHERE rolname LIKE $1)::int AS roles,
                (SELECT count(*) FROM pg_database WHERE datname = $2)::int AS dbs`,
        [`proj\\_${ref}\\_%`, `skynode_proj_${ref}`],
      );
      expect(left.rows[0]).toEqual({ roles: 0, dbs: 0 });
    });

    it('removes the roles it created when it can create roles but not the database', async () => {
      const provisionerC = new DatabaseProvisionerService(configFor({ DATABASE_URL: urlC, PROVISIONER_DATABASE_URL: urlC }));
      provisioners.push(provisionerC);
      const ref = provisionerC.generateProjectRef();
      extraRefs.push(ref);

      await expect(provisionerC.provision(ref)).rejects.toBeInstanceOf(ServiceUnavailableException);
      const left = await admin.query(`SELECT rolname FROM pg_roles WHERE rolname LIKE $1`, [`proj\\_${ref}\\_%`]);
      expect(left.rows).toEqual([]);
    });
  });

  describe('no fallback to the platform database', () => {
    it('refuses a project whose database does not exist (old shared mode) without running anything', async () => {
      const work = jest.fn(async (c: any) => (await c.query('SELECT email FROM platform_users')).rows);
      const shared: ProjectDbCredentials = {
        ...credsOf(P1),
        database: 'skynode_proj_doesnotexist',
        user: 'proj_doesnotexist_admin',
      };
      const err = await errorOf(manager.withClient(shared, work));
      expect(err).toBeInstanceOf(ServiceUnavailableException);
      expect(err.getResponse()).toMatchObject({ error: 'PROJECT_DATABASE_UNAVAILABLE' });
      await expect(manager.withTenantTransaction(shared, 'doesnotexist', { apiRole: 'service_role' }, work)).rejects.toBeInstanceOf(
        ServiceUnavailableException,
      );
      expect(work).not.toHaveBeenCalled();
    });

    it('refuses wrong or undecryptable stored passwords', async () => {
      const work = jest.fn();
      await expect(manager.withClient({ ...credsOf(P2), password: 'wrong' }, work)).rejects.toBeInstanceOf(
        ServiceUnavailableException,
      );
      await expect(manager.withClient({ ...credsOf(P2), password: '' }, work)).rejects.toBeInstanceOf(
        ServiceUnavailableException,
      );
      expect(work).not.toHaveBeenCalled();
    });

    it('refuses valid platform credentials outright', async () => {
      const platformCreds: ProjectDbCredentials = { ...credsOf(P1), database: platformB, user: platformB, password: pw(platformB) };
      const work = jest.fn();
      await expect(manager.withClient(platformCreds, work)).rejects.toBeInstanceOf(ServiceUnavailableException);
      expect(work).not.toHaveBeenCalled();
    });

    it("refuses a project role pointed at another project's database", async () => {
      await expect(
        manager.withClient({ ...credsOf(P1), database: P2.dbName }, jest.fn()),
      ).rejects.toBeInstanceOf(ServiceUnavailableException);
    });

    it.each([
      ['a superuser', 'SUPERUSER', superRef],
      ['a role that can create roles', 'CREATEROLE', createRoleRef],
    ])('refuses a project login that turns out to be %s', async (_label, attr, ref) => {
      const role = `proj_${ref}_admin`;
      const db = `skynode_proj_${ref}`;
      await admin.query(`CREATE ROLE "${role}" LOGIN ${attr} PASSWORD 'x_${ref}'`);
      await admin.query(`CREATE DATABASE "${db}" OWNER "${role}"`);
      try {
        const work = jest.fn();
        await expect(
          manager.withClient({ ...credsOf(P1), database: db, user: role, password: `x_${ref}` }, work),
        ).rejects.toBeInstanceOf(ServiceUnavailableException);
        expect(work).not.toHaveBeenCalled();
      } finally {
        await admin.query(`DROP DATABASE IF EXISTS "${db}" WITH (FORCE)`);
        await admin.query(`DROP ROLE IF EXISTS "${role}"`);
      }
    });

    it('serves a healthy project from its own database as its own roles', async () => {
      const who = (c: any) => c.query('SELECT current_database() AS db, current_user AS usr').then((r: any) => r.rows[0]);
      await expect(manager.withTenantTransaction(credsOf(P1), P1.ref, { apiRole: 'anon' }, who)).resolves.toEqual({
        db: P1.dbName,
        usr: `proj_${P1.ref}_anon`,
      });
      await expect(
        manager.withTenantTransaction(credsOf(P1), P1.ref, { apiRole: 'authenticated', userId: 'u1' }, who),
      ).resolves.toEqual({ db: P1.dbName, usr: `proj_${P1.ref}_authenticated` });
      await expect(manager.withTenantTransaction(credsOf(P1), P1.ref, { apiRole: 'service_role' }, who)).resolves.toEqual({
        db: P1.dbName,
        usr: P1.dbUser,
      });
      await expect(
        manager.withClient(credsOf(P1), (c) => c.query('SELECT * FROM platform_users')),
      ).rejects.toMatchObject({ code: '42P01' });
    });
  });

  describe('statement timeout for API requests', () => {
    it('applies a transaction-local statement_timeout for every API role and cancels longer statements', async () => {
      const setting = (c: any) => c.query("SELECT current_setting('statement_timeout') AS t").then((r: any) => r.rows[0].t);
      for (const apiRole of ['anon', 'authenticated', 'service_role'] as const) {
        await expect(
          manager.withTenantTransaction(credsOf(P1), P1.ref, { apiRole, userId: 'u1' }, setting),
        ).resolves.toBe('15s');
      }
      // transaction-local: the pooled connection is back to the server default afterwards
      await expect(manager.withClient(credsOf(P1), setting)).resolves.toBe('0');

      const previous = process.env.TENANT_STATEMENT_TIMEOUT_MS;
      process.env.TENANT_STATEMENT_TIMEOUT_MS = '1000';
      try {
        const started = Date.now();
        await expect(
          manager.withTenantTransaction(credsOf(P1), P1.ref, { apiRole: 'anon' }, (c) => c.query('SELECT pg_sleep(5)')),
        ).rejects.toMatchObject({ code: '57014' });
        expect(Date.now() - started).toBeLessThan(4000);
      } finally {
        if (previous === undefined) delete process.env.TENANT_STATEMENT_TIMEOUT_MS;
        else process.env.TENANT_STATEMENT_TIMEOUT_MS = previous;
      }
    });
  });

  describe('restricted roles', () => {
    it('refuses anon requests (503) instead of running them as the owner when the anon role cannot be applied', async () => {
      // Remove the project admin's membership in the anon roles (project and cluster-wide, if any).
      const { rows } = await admin.query(
        `SELECT r.rolname AS role, g.rolname AS grantor
           FROM pg_auth_members m
           JOIN pg_roles r ON r.oid = m.roleid
           JOIN pg_roles g ON g.oid = m.grantor
          WHERE m.member = (SELECT oid FROM pg_roles WHERE rolname = $1)
            AND r.rolname IN ($2, 'anon')`,
        [P3.dbUser, `proj_${P3.ref}_anon`],
      );
      expect(rows.length).toBeGreaterThan(0);
      for (const r of rows) {
        await admin.query(`REVOKE "${r.role}" FROM "${P3.dbUser}" GRANTED BY "${r.grantor}"`);
      }

      const work = jest.fn(async (c: any) => (await c.query('SELECT current_user AS usr')).rows[0]);
      const err = await errorOf(manager.withTenantTransaction(credsOf(P3), P3.ref, { apiRole: 'anon' }, work));
      expect(err).toBeInstanceOf(ServiceUnavailableException);
      expect(work).not.toHaveBeenCalled();

      // Other roles keep working, and provisioning-style verification now fails.
      await expect(
        manager.withTenantTransaction(credsOf(P3), P3.ref, { apiRole: 'authenticated', userId: 'u1' }, work),
      ).resolves.toEqual({ usr: `proj_${P3.ref}_authenticated` });
      await expect(manager.withTenantTransaction(credsOf(P3), P3.ref, { apiRole: 'service_role' }, work)).resolves.toEqual({
        usr: P3.dbUser,
      });
      await expect(provisionerB.verifyProjectDatabase(credsOf(P3), P3.ref)).rejects.toBeInstanceOf(
        ServiceUnavailableException,
      );
    });
  });

  describe('cross-project database access', () => {
    it("blocks one project's role from connecting to another project's database", async () => {
      expect((await tryConnect(roleUrl(P1))).result).toBe('ok');
      expect((await tryConnect(roleUrl(P1, P2.dbName))).result).toBe('42501');
      expect((await tryConnect(roleUrl(P2, P1.dbName))).result).toBe('42501');
    });
  });

  describe('manual hardening script (run by an operator, never by the API)', () => {
    it('control-plane: dry run changes nothing; --apply removes project-role access to platform tables', async () => {
      // Recreate what the removed fallback left behind: project-role grants on platform tables and a
      // SECURITY DEFINER function, in the platform database (which still allows PUBLIC CONNECT).
      const platform = new Client({ connectionString: urlB });
      await platform.connect();
      await platform.query(`
        GRANT SELECT, INSERT, UPDATE, DELETE ON platform_users, sessions TO "proj_${P1.ref}_authenticated";
        CREATE FUNCTION public.count_sessions() RETURNS bigint LANGUAGE sql SECURITY DEFINER
          AS 'SELECT count(*) FROM public.sessions';
      `);
      await platform.end();

      // The vulnerability, end to end: project 1's own login reads platform data.
      const readUsers = () => tryConnect(roleUrl(P1, platformB), 'SELECT email FROM platform_users');
      const callFn = () => tryConnect(roleUrl(P1, platformB), 'SELECT public.count_sessions() AS n');
      expect(await readUsers()).toEqual({ result: 'ok', rows: [{ email: 'sentinel@platform.test' }] });
      expect((await callFn()).result).toBe('ok');

      const dry = runHardening('control-plane', { DATABASE_URL: urlB }, false);
      expect(dry.status).toBe(0);
      expect(dry.out).toContain('DRY RUN');
      expect(dry.out).toContain(`revoked proj_${P1.ref}_authenticated on public.platform_users`);
      expect(dry.out).not.toContain(pw(platformB));
      expect((await readUsers()).result).toBe('ok'); // rolled back

      const applied = runHardening('control-plane', { DATABASE_URL: urlB }, true);
      expect(applied.status).toBe(0);
      expect(applied.out).toContain('Committed.');
      expect((await readUsers()).result).toBe('42501');
      expect((await callFn()).result).toBe('42501');
      expect((await tryConnect(urlB, 'SELECT count(*)::int AS n FROM platform_users')).rows).toEqual([{ n: 1 }]);

      const again = runHardening('control-plane', { DATABASE_URL: urlB }, true);
      expect(again.status).toBe(0);
      expect(again.out).toContain('revoked 0 relation, 0 routine and 0 schema grant(s); 0 relation grant(s) remain');
    });

    it('project-databases: dry run changes nothing; --apply closes legacy project databases to other roles', async () => {
      // A project database created by an older build still allows PUBLIC CONNECT.
      await admin.query(`GRANT CONNECT, TEMPORARY ON DATABASE "${P2.dbName}" TO PUBLIC`);
      expect((await tryConnect(roleUrl(P1, P2.dbName))).result).toBe('ok');

      const dry = runHardening('project-databases', { PROVISIONER_DATABASE_URL: urlB }, false);
      expect(dry.status).toBe(0);
      expect(dry.out).toContain(`restricted ${P2.dbName} to its own role`);
      expect((await tryConnect(roleUrl(P1, P2.dbName))).result).toBe('ok'); // rolled back

      const applied = runHardening('project-databases', { PROVISIONER_DATABASE_URL: urlB }, true);
      expect(applied.status).toBe(0);
      expect((await tryConnect(roleUrl(P1, P2.dbName))).result).toBe('42501');
      expect((await tryConnect(roleUrl(P2))).result).toBe('ok');
      expect((await tryConnect(urlFor(urlB, { database: P2.dbName }))).result).toBe('ok');
      await expect(manager.withClient(credsOf(P2), (c) => c.query('SELECT 1'))).resolves.toBeDefined();
    });

    it('project-databases: reports databases the connecting role cannot change and exits 1, but fixes the rest', async () => {
      const foreignRef = `f${runId}`;
      extraRefs.push(foreignRef);
      await admin.query(`CREATE ROLE "proj_${foreignRef}_admin" LOGIN PASSWORD 'x_${foreignRef}'`);
      await admin.query(`CREATE DATABASE "skynode_proj_${foreignRef}" OWNER "proj_${foreignRef}_admin"`);
      await admin.query(`GRANT CONNECT, TEMPORARY ON DATABASE "${P3.dbName}" TO PUBLIC`);

      const applied = runHardening('project-databases', { PROVISIONER_DATABASE_URL: urlB }, true);
      expect(applied.status).toBe(1);
      expect(applied.out).toContain(`FAILED to restrict skynode_proj_${foreignRef}`);
      expect(applied.out).toContain(`restricted ${P3.dbName} to its own role`);
      expect((await tryConnect(roleUrl(P1, P3.dbName))).result).toBe('42501');
    });

    it('refuses to run without a connection string and never takes one from the command line', () => {
      const result = runHardening('control-plane', {}, false);
      expect(result.status).toBe(2);
      expect(result.out).toContain('Set DATABASE_URL');
    });
  });
});
