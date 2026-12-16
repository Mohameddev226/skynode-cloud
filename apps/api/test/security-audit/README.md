# Security & health audit harness

`e2e-audit.mjs` drives a **local, throwaway** SkyNode API end to end: platform auth, project
creation, SQL editor, REST CRUD, API keys, RLS, end-user auth, cross-project isolation, IDOR,
and a CSRF primitive. It refuses to run against any non-localhost URL, because it creates
users, projects and rows.

Each check is reported as `PASS`, `FAIL`, `VULNERABLE`, `PROTECTED` or `INFO`. The process
exits with status 1 if any check is `FAIL` or `VULNERABLE`, so after the security fixes land it
can be used as a regression gate.

## Run it against both database scenarios

Production behaviour depends on what the main database user is allowed to do. Run both.

```bash
docker run -d --name skn-audit-pg -e POSTGRES_PASSWORD=auditsuper -p 55432:5432 postgres:16-alpine
docker run -d --name skn-audit-redis -p 56379:6379 redis:7-alpine
docker exec -i skn-audit-pg psql -U postgres <<'SQL'
-- A: managed-host style owner, cannot create databases/roles  -> shared-DB fallback path
CREATE ROLE ownera LOGIN PASSWORD 'ownera' NOSUPERUSER NOCREATEDB NOCREATEROLE;
CREATE DATABASE ctl_a OWNER ownera;
-- B: owner with CREATEDB + CREATEROLE                         -> dedicated per-project DBs
CREATE ROLE ownerb LOGIN PASSWORD 'ownerb' NOSUPERUSER CREATEDB CREATEROLE;
CREATE DATABASE ctl_b OWNER ownerb;
SQL

cd apps/api && npm run build
for s in a b; do DATABASE_URL=postgresql://owner$s:owner$s@localhost:55432/ctl_$s npx prisma db push --skip-generate; done

# start one API per scenario (example for A; use b / 4102 for B)
DATABASE_URL=postgresql://ownera:ownera@localhost:55432/ctl_a \
PROVISIONER_DATABASE_URL=postgresql://ownera:ownera@localhost:55432/ctl_a \
DB_HOST=localhost DB_PORT=55432 REDIS_URL=redis://localhost:56379 \
JWT_SECRET=test-jwt ENCRYPTION_KEY=$(printf 'a%.0s' {1..64}) APP_PORT=4101 NODE_ENV=test \
node dist/main.js

node test/security-audit/e2e-audit.mjs http://localhost:4101 A
node test/security-audit/e2e-audit.mjs http://localhost:4102 B
```

Clean up with `docker rm -f skn-audit-pg skn-audit-redis`.

### Expected results after the Phase 1 security fixes

- **B (dedicated databases):** every check is `PASS`, `PROTECTED` or `INFO`, except `E3`/`E4`
  (an unknown REST column returns 500 instead of 4xx; a known error-mapping issue, not a security one).
- **A (no CREATEDB/CREATEROLE):** `P1 Project creation` returns **503** and the run stops there.
  This is intended: a project is never created, or marked `ACTIVE`, without its own database,
  and nothing falls back to the platform database. Check that the run's users own no project rows.

## Upgrade check for projects created by an older build

`upgrade-check.mjs` checks that existing projects survive an upgrade (see the header of the file):

```bash
node test/security-audit/upgrade-check.mjs seed   http://localhost:<old>  ./legacy-b.json   # old build
node test/security-audit/upgrade-check.mjs mint   http://localhost:<old>  ./legacy-b.json   # old build, just before stopping it
node test/security-audit/upgrade-check.mjs verify http://localhost:<new>  ./legacy-b.json --expect dedicated
node test/security-audit/upgrade-check.mjs verify http://localhost:<new>  ./legacy-a.json --expect unavailable
```

Use the same `JWT_SECRET` and `ENCRYPTION_KEY` for both builds. Give each scenario its own
PostgreSQL server (or never clone a control-plane database inside the same server): project
database names are global to the server, so a cloned control plane can provision databases that
the original's projects then resolve to.
