#!/usr/bin/env node
/**
 * Phase 1 security remediation: one-off database privilege hardening, run MANUALLY by an operator.
 * The API never runs this by itself.
 *
 * Two steps; each runs in one transaction and is a DRY RUN unless --apply is given (the dry run
 * makes the changes, prints each one, then rolls everything back). Both are idempotent and change
 * privileges only, never data.
 *
 *   control-plane       Connect to the platform (control-plane) database as its owner. Revokes every
 *                       privilege held there by the roles the platform creates for projects (anon,
 *                       authenticated, service_role, supabase_admin, proj_*), and PUBLIC EXECUTE on
 *                       SECURITY DEFINER routines outside the system schemas. Older builds granted
 *                       these while running project queries on the platform database (the removed
 *                       fallback), which let project roles read platform tables.
 *
 *   project-databases   Connect as the provisioning role (or a superuser). Revokes CONNECT and
 *                       TEMPORARY from PUBLIC on every skynode_proj_* database, after granting CONNECT
 *                       to that project's admin role and to the connecting role, so one project's role
 *                       can no longer connect to another project's database.
 *
 * Usage (from the repository root):
 *   node apps/api/scripts/security/phase1-harden-privileges.mjs control-plane      [--apply] [--url-env NAME]
 *   node apps/api/scripts/security/phase1-harden-privileges.mjs project-databases  [--apply] [--url-env NAME]
 *   node apps/api/scripts/security/phase1-harden-privileges.mjs print-sql
 *
 * The connection string is read from an environment variable, never from the command line
 * (control-plane: DATABASE_URL; project-databases: PROVISIONER_DATABASE_URL, else DATABASE_URL;
 * --url-env picks another variable). It is never printed. Exit code: 0 ok, 1 failure, 2 usage.
 *
 * To undo the project-databases step for one database:
 *   GRANT CONNECT, TEMPORARY ON DATABASE "skynode_proj_<ref>" TO PUBLIC;
 */
import pg from 'pg';
import { pathToFileURL } from 'url';

export const CONTROL_PLANE_SQL = String.raw`
DO $$
DECLARE
  r record;
  n_rel integer := 0;
  n_fn integer := 0;
  n_schema integer := 0;
  n_left integer;
BEGIN
  FOR r IN
    SELECT DISTINCT ns.nspname, c.relname, c.relkind, g.rolname
      FROM pg_catalog.pg_class c
      JOIN pg_catalog.pg_namespace ns ON ns.oid = c.relnamespace
      CROSS JOIN LATERAL aclexplode(c.relacl) a
      JOIN pg_catalog.pg_roles g ON g.oid = a.grantee
     WHERE c.relacl IS NOT NULL
       AND ns.nspname NOT IN ('pg_catalog', 'information_schema')
       AND ns.nspname NOT LIKE 'pg\_%'
       AND (g.rolname IN ('anon', 'authenticated', 'service_role', 'supabase_admin') OR g.rolname LIKE 'proj\_%')
     ORDER BY 1, 2, 4
  LOOP
    BEGIN
      EXECUTE format('REVOKE ALL ON %s %I.%I FROM %I',
                     CASE WHEN r.relkind = 'S' THEN 'SEQUENCE' ELSE 'TABLE' END,
                     r.nspname, r.relname, r.rolname);
      n_rel := n_rel + 1;
      RAISE NOTICE 'skynode: revoked % on %.%', r.rolname, r.nspname, r.relname;
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'skynode: FAILED to revoke % on %.%: %', r.rolname, r.nspname, r.relname, SQLERRM;
    END;
  END LOOP;

  FOR r IN
    SELECT DISTINCT p.oid::regprocedure::text AS sig, a.grantee, coalesce(g.rolname, 'PUBLIC') AS rolname
      FROM pg_catalog.pg_proc p
      JOIN pg_catalog.pg_namespace ns ON ns.oid = p.pronamespace
      CROSS JOIN LATERAL aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
      LEFT JOIN pg_catalog.pg_roles g ON g.oid = a.grantee
     WHERE ns.nspname NOT IN ('pg_catalog', 'information_schema')
       AND ns.nspname NOT LIKE 'pg\_%'
       AND (g.rolname IN ('anon', 'authenticated', 'service_role', 'supabase_admin')
            OR g.rolname LIKE 'proj\_%'
            OR (a.grantee = 0::oid AND p.prosecdef))
     ORDER BY 1, 3
  LOOP
    BEGIN
      IF r.grantee = 0::oid THEN
        EXECUTE format('REVOKE ALL ON ROUTINE %s FROM PUBLIC', r.sig);
      ELSE
        EXECUTE format('REVOKE ALL ON ROUTINE %s FROM %I', r.sig, r.rolname);
      END IF;
      n_fn := n_fn + 1;
      RAISE NOTICE 'skynode: revoked % on routine %', r.rolname, r.sig;
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'skynode: FAILED to revoke % on routine %: %', r.rolname, r.sig, SQLERRM;
    END;
  END LOOP;

  FOR r IN
    SELECT DISTINCT ns.nspname, g.rolname
      FROM pg_catalog.pg_namespace ns
      CROSS JOIN LATERAL aclexplode(ns.nspacl) a
      JOIN pg_catalog.pg_roles g ON g.oid = a.grantee
     WHERE ns.nspacl IS NOT NULL
       AND ns.nspname NOT IN ('pg_catalog', 'information_schema')
       AND ns.nspname NOT LIKE 'pg\_%'
       AND (g.rolname IN ('anon', 'authenticated', 'service_role', 'supabase_admin') OR g.rolname LIKE 'proj\_%')
     ORDER BY 1, 2
  LOOP
    BEGIN
      EXECUTE format('REVOKE ALL ON SCHEMA %I FROM %I', r.nspname, r.rolname);
      n_schema := n_schema + 1;
      RAISE NOTICE 'skynode: revoked % on schema %', r.rolname, r.nspname;
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'skynode: FAILED to revoke % on schema %: %', r.rolname, r.nspname, SQLERRM;
    END;
  END LOOP;

  -- A REVOKE the connecting role is not entitled to make only warns, so count what is left.
  SELECT count(*) INTO n_left
    FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_namespace ns ON ns.oid = c.relnamespace
    CROSS JOIN LATERAL aclexplode(c.relacl) a
    JOIN pg_catalog.pg_roles g ON g.oid = a.grantee
   WHERE c.relacl IS NOT NULL
     AND ns.nspname NOT IN ('pg_catalog', 'information_schema')
     AND ns.nspname NOT LIKE 'pg\_%'
     AND (g.rolname IN ('anon', 'authenticated', 'service_role', 'supabase_admin') OR g.rolname LIKE 'proj\_%');

  RAISE NOTICE 'skynode: SUMMARY revoked % relation, % routine and % schema grant(s); % relation grant(s) remain',
    n_rel, n_fn, n_schema, n_left;
END
$$;
`;

export const PROJECT_DATABASES_SQL = String.raw`
DO $$
DECLARE
  r record;
  admin_role text;
  n_done integer := 0;
  n_failed integer := 0;
BEGIN
  FOR r IN
    SELECT d.datname, substring(d.datname from '^skynode_proj_([a-z0-9]+)$') AS ref
      FROM pg_catalog.pg_database d
     WHERE d.datname ~ '^skynode_proj_[a-z0-9]+$'
       AND (d.datacl IS NULL
            OR EXISTS (SELECT 1 FROM aclexplode(d.datacl) a
                        WHERE a.grantee = 0::oid AND a.privilege_type IN ('CONNECT', 'TEMPORARY')))
     ORDER BY 1
  LOOP
    BEGIN
      admin_role := 'proj_' || r.ref || '_admin';
      IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = admin_role) THEN
        EXECUTE format('GRANT CONNECT, TEMPORARY ON DATABASE %I TO %I', r.datname, admin_role);
      END IF;
      EXECUTE format('GRANT CONNECT ON DATABASE %I TO CURRENT_USER', r.datname);
      EXECUTE format('REVOKE CONNECT, TEMPORARY ON DATABASE %I FROM PUBLIC', r.datname);

      IF EXISTS (SELECT 1 FROM pg_catalog.pg_database d
                  CROSS JOIN LATERAL aclexplode(d.datacl) a
                  WHERE d.datname = r.datname AND a.grantee = 0::oid
                    AND a.privilege_type IN ('CONNECT', 'TEMPORARY')) THEN
        n_failed := n_failed + 1;
        RAISE NOTICE 'skynode: FAILED to restrict % (the connecting role may not own it)', r.datname;
      ELSE
        n_done := n_done + 1;
        RAISE NOTICE 'skynode: restricted % to its own role', r.datname;
      END IF;
    EXCEPTION WHEN OTHERS THEN
      n_failed := n_failed + 1;
      RAISE NOTICE 'skynode: FAILED to restrict %: %', r.datname, SQLERRM;
    END;
  END LOOP;
  RAISE NOTICE 'skynode: SUMMARY restricted % project database(s); % failed', n_done, n_failed;
END
$$;
`;

const STEPS = {
  'control-plane': { sql: CONTROL_PLANE_SQL, defaultEnv: ['DATABASE_URL'] },
  'project-databases': { sql: PROJECT_DATABASES_SQL, defaultEnv: ['PROVISIONER_DATABASE_URL', 'DATABASE_URL'] },
};

function usage(message) {
  if (message) console.error(message);
  console.error(
    'Usage: phase1-harden-privileges.mjs <control-plane|project-databases> [--apply] [--url-env NAME]\n' +
      '       phase1-harden-privileges.mjs print-sql',
  );
  process.exit(2);
}

async function main() {
  const [step, ...args] = process.argv.slice(2);
  if (step === 'print-sql') {
    console.log('-- control-plane (run in the platform database as its owner)');
    console.log(CONTROL_PLANE_SQL);
    console.log('-- project-databases (run as the provisioning role or a superuser)');
    console.log(PROJECT_DATABASES_SQL);
    return;
  }
  const config = STEPS[step];
  if (!config) usage(`Unknown step: ${step ?? '(none)'}`);

  let apply = false;
  let urlEnv = null;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--apply') apply = true;
    else if (args[i] === '--url-env') urlEnv = args[++i];
    else usage(`Unknown option: ${args[i]}`);
  }
  const envNames = urlEnv ? [urlEnv] : config.defaultEnv;
  const envName = envNames.find((name) => process.env[name]);
  if (!envName) usage(`Set ${envNames.join(' or ')} to the connection string.`);
  const connectionString = process.env[envName];

  let target;
  try {
    const parsed = new URL(connectionString);
    target = `database "${decodeURIComponent(parsed.pathname.slice(1))}" on ${parsed.hostname}`;
  } catch {
    usage(`${envName} is not a valid connection URL.`);
  }
  const ssl = /render\.com|sslmode=require/.test(connectionString) ? { rejectUnauthorized: false } : undefined;

  console.log(`${apply ? 'APPLYING' : 'DRY RUN (nothing will be changed)'}: ${step} on ${target} (from ${envName})`);
  const client = new pg.Client({ connectionString, ssl, application_name: 'skynode-phase1-hardening' });
  const notices = [];
  client.on('notice', (msg) => {
    const text = msg.message ?? '';
    if (text.startsWith('skynode:')) {
      notices.push(text);
      console.log(`  ${text.slice('skynode:'.length).trim()}`);
    }
  });
  await client.connect();
  try {
    const { rows } = await client.query('SELECT current_user AS usr, current_database() AS db');
    console.log(`  connected as role ${rows[0].usr}`);
    await client.query('BEGIN');
    await client.query(config.sql);
    if (apply) {
      await client.query('COMMIT');
      console.log('Committed.');
    } else {
      await client.query('ROLLBACK');
      console.log('Rolled back: this was a dry run. Re-run with --apply to make these changes.');
    }
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    await client.end().catch(() => {});
  }
  if (notices.some((n) => n.includes('FAILED'))) {
    console.error('Some changes failed; see FAILED lines above.');
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(`Failed: ${err.message}`);
    process.exit(1);
  });
}
