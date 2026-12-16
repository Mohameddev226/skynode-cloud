// SkyNode Cloud — end-to-end health & security audit harness.
//
// Runs ONLY against a local, throwaway API instance (refuses any non-localhost target).
// It registers fresh platform users, creates two test projects, and exercises:
// platform auth, project isolation, SQL editor, REST CRUD, API keys, RLS, end-user auth,
// cross-project authorization (IDOR), CSRF primitive, and basic latency.
//
// usage:  node test/security-audit/e2e-audit.mjs http://localhost:4000 [label]
// output: console + ./security-audit-results-<label>.json
// exit:   1 if any check is FAIL or VULNERABLE, else 0.
//
// See README.md in this folder for the two database scenarios to run it against.

import { writeFileSync } from 'node:fs';

const BASE = (process.argv[2] || 'http://localhost:4000') + '/api/v1';
const LABEL = process.argv[3] || 'local';
if (!/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?\//.test(BASE)) {
  console.error('Refusing to run against a non-local target. This harness creates users/projects/data.');
  process.exit(2);
}

const results = [];
const rec = (id, name, verdict, evidence) => {
  results.push({ id, name, verdict, evidence });
  console.log(`[${verdict}] ${id} ${name} :: ${JSON.stringify(evidence)}`.slice(0, 600));
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// The API rate-limits at 10 req/s and 100 req/min per IP; pace requests and retry on 429.
async function api(method, path, { body, cookie, headers = {}, form, redirect = 'follow' } = {}) {
  for (let attempt = 0; attempt < 60; attempt++) {
    await sleep(110);
    const h = { ...headers };
    let payload;
    if (form) {
      h['Content-Type'] = 'application/x-www-form-urlencoded';
      payload = new URLSearchParams(form).toString();
    } else if (body !== undefined) {
      h['Content-Type'] = 'application/json';
      payload = JSON.stringify(body);
    }
    if (cookie) h['Cookie'] = cookie;
    const t0 = Date.now();
    const res = await fetch(BASE + path, { method, headers: h, body: payload, redirect });
    const ms = Date.now() - t0;
    const text = await res.text();
    if (res.status === 429) {
      await sleep(1500);
      continue;
    }
    let json;
    try { json = JSON.parse(text); } catch { json = null; }
    const rows = Array.isArray(json?.data) ? json.data : Array.isArray(json?.data?.data) ? json.data.data : undefined;
    return { status: res.status, json, text, headers: res.headers, ms, data: json?.data, rows };
  }
  throw new Error('rate-limited too long');
}
const cookieOf = (r) => {
  const m = (r.headers.get('set-cookie') || '').match(/skynode_session=([^;]+)/);
  return m ? `skynode_session=${m[1]}` : null;
};
const sql = (ref, cookie, q) => api('POST', `/projects/${ref}/database/query`, { cookie, body: { sql: q } });
const rest = (method, ref, path, { key, jwt, body, cookie, form, headers: extra = {} } = {}) => {
  const headers = { ...extra };
  if (key) headers['apikey'] = key;
  if (jwt) headers['Authorization'] = `Bearer ${jwt}`;
  return api(method, `/projects/${ref}/rest/v1/${path}`, { headers, body, cookie, form });
};

const run = Date.now().toString(36);
const TBL = `audit_todos_${run}`;
const u1 = { fullName: 'Audit One', email: `audit1-${run}@example.test`, password: 'AuditPass123!' };
const u2 = { fullName: 'Audit Two', email: `audit2-${run}@example.test`, password: 'AuditPass123!' };

(async () => {
  // ── Server & platform auth ─────────────────────────────────
  let r = await api('GET', '/health');
  rec('H1', 'Server health', r.status === 200 ? 'PASS' : 'FAIL', { status: r.status, services: r.data?.services });

  r = await api('POST', '/auth/register', { body: u1 });
  rec('A1', 'Platform signup', r.status === 201 ? 'PASS' : 'FAIL', { status: r.status });
  await api('POST', '/auth/register', { body: u2 });
  r = await api('POST', '/auth/register', { body: { ...u1, email: `weak-${run}@example.test`, password: 'abc' } });
  rec('A2', 'Signup rejects weak password', r.status === 400 ? 'PASS' : 'FAIL', { status: r.status });
  r = await api('POST', '/auth/register', { body: u1 });
  rec('A3', 'Signup rejects duplicate email', r.status === 409 ? 'PASS' : 'FAIL', { status: r.status });

  r = await api('POST', '/auth/login', { body: { email: u1.email, password: 'WrongPassword1!' } });
  rec('A4', 'Login with invalid credentials -> 401', r.status === 401 ? 'PASS' : 'FAIL', { status: r.status });
  r = await api('POST', '/auth/login', { body: { email: u1.email, password: u1.password } });
  const c1 = cookieOf(r);
  rec('A5', 'Login sets session cookie', r.status === 200 && c1 ? 'PASS' : 'FAIL', {
    status: r.status,
    cookieFlags: (r.headers.get('set-cookie') || '').replace(/=[0-9a-f]{20,}/, '=<redacted>'),
  });
  const c2 = cookieOf(await api('POST', '/auth/login', { body: { email: u2.email, password: u2.password } }));

  r = await api('GET', '/auth/me', { cookie: c1 });
  rec('A6', 'Session validation (/auth/me)', r.status === 200 ? 'PASS' : 'FAIL', { status: r.status });
  r = await api('GET', '/auth/me', { cookie: 'skynode_session=deadbeef' });
  rec('A7', 'Forged session token rejected', r.status === 401 ? 'PASS' : 'FAIL', { status: r.status });
  r = await api('POST', '/auth/forgot-password', { body: { email: u1.email } });
  rec('A8', 'Platform password recovery request', r.status < 300 ? 'PASS' : 'FAIL', { status: r.status });

  r = await api('GET', '/auth/github/callback?code=mock_attacker', { redirect: 'manual' });
  const cg = cookieOf(r);
  const me = cg ? await api('GET', '/auth/me', { cookie: cg }) : null;
  rec('S1', 'GitHub OAuth "mock_" code logs in without GitHub', cg && me?.status === 200 ? 'VULNERABLE' : 'PROTECTED', {
    status: r.status,
    loggedInAs: me?.data?.email,
  });
  // Same with an attacker-chosen state value in both the cookie and the query (passes a naive state check).
  const forgedState = 'f'.repeat(43);
  r = await api('GET', `/auth/github/callback?code=mock_github_dev&state=${forgedState}`, {
    redirect: 'manual',
    cookie: `skynode_oauth_state=${forgedState}`,
  });
  const cg2 = cookieOf(r);
  const me2 = cg2 ? await api('GET', '/auth/me', { cookie: cg2 }) : null;
  rec('S1b', 'GitHub OAuth mock code + forged matching state logs in', cg2 && me2?.status === 200 ? 'VULNERABLE' : 'PROTECTED', {
    status: r.status,
    loggedInAs: me2?.data?.email,
  });

  // ── Projects & keys ────────────────────────────────────────
  r = await api('POST', '/projects', { cookie: c1, body: { name: `audit p1 ${run}` } });
  const p1 = r.data;
  rec('P1', 'Project creation', r.status === 201 && p1?.ref ? 'PASS' : 'FAIL', { status: r.status, ms: r.ms });
  if (!p1?.ref) throw new Error('cannot continue without a project');
  const p2 = (await api('POST', '/projects', { cookie: c2, body: { name: `audit p2 ${run}` } })).data;
  r = await api('GET', `/projects/${p1.ref}`, { cookie: c1 });
  rec('P2', 'Project retrieval by owner', r.status === 200 ? 'PASS' : 'FAIL', { status: r.status });
  r = await api('GET', `/projects/${p1.ref}`, { cookie: c2 });
  rec('P3', 'Project retrieval by non-owner blocked', [403, 404].includes(r.status) ? 'PASS' : 'FAIL', { status: r.status });
  r = await api('GET', '/projects', { cookie: c2 });
  rec('P4', 'Project list scoped to owner', Array.isArray(r.data) && !r.data.some((p) => p.ref === p1.ref) ? 'PASS' : 'FAIL', {});
  const k1 = (await api('GET', `/projects/${p1.ref}/api/config`, { cookie: c1 })).data;
  const k2 = (await api('GET', `/projects/${p2.ref}/api/config`, { cookie: c2 })).data;
  rec('P5', 'API config returns anon + service keys', k1?.anonKey && k1?.serviceKey ? 'PASS' : 'FAIL', {});

  // ── SQL editor ─────────────────────────────────────────────
  r = await sql(p1.ref, c1, 'select current_user as usr, current_database() as db');
  rec('D1', 'SQL editor executes; runtime identity', r.status < 300 ? 'PASS' : 'FAIL', { status: r.status, row: r.data?.rows?.[0] });
  r = await sql(p1.ref, c1, `create table public.${TBL} (id serial primary key, title text not null, user_id uuid)`);
  rec('D2', 'CREATE TABLE via SQL editor', r.status < 300 ? 'PASS' : 'FAIL', { status: r.status, msg: r.json?.message });
  r = await sql(p1.ref, c1, `insert into public.${TBL} (title) values ('p1-secret-a'),('p1-secret-b')`);
  rec('D3', 'INSERT via SQL editor', r.status < 300 && r.data?.rowCount === 2 ? 'PASS' : 'FAIL', { status: r.status });
  r = await sql(p1.ref, c1, 'select count(*)::int as n from public.platform_users');
  rec('S2', 'SQL editor reaches control-plane platform_users', r.status < 300 ? 'VULNERABLE' : 'PROTECTED', { status: r.status, msg: r.json?.message });
  r = await sql(p2.ref, c2, `select title from public.${TBL}`);
  rec('S3', 'Cross-project: P2 SQL editor reads P1 table', r.status < 300 && r.data?.rows?.length ? 'VULNERABLE' : 'PROTECTED', { status: r.status });
  r = await sql(p1.ref, c1, 'select 1 from');
  rec('E1', 'SQL syntax error -> 400', r.status === 400 ? 'PASS' : 'FAIL', { status: r.status });
  const t0 = Date.now();
  r = await sql(p1.ref, c1, 'select pg_sleep(17)');
  rec('D4', 'SQL editor 15s statement_timeout enforced', r.status === 400 && Date.now() - t0 < 16900 ? 'PASS' : 'FAIL', { status: r.status, elapsedMs: Date.now() - t0 });

  // ── REST CRUD (service_role) ───────────────────────────────
  r = await rest('GET', p1.ref, TBL, { key: k1.serviceKey });
  rec('R1', 'REST SELECT (service_role)', r.status === 200 && r.rows?.length === 2 ? 'PASS' : 'FAIL', { status: r.status, n: r.rows?.length });
  r = await rest('POST', p1.ref, TBL, { key: k1.serviceKey, body: { title: 'rest-insert' } });
  const newId = r.data?.id;
  rec('R2', 'REST INSERT (service_role)', r.status === 201 && newId ? 'PASS' : 'FAIL', { status: r.status });
  r = await rest('PATCH', p1.ref, `${TBL}/${newId}`, { key: k1.serviceKey, body: { title: 'rest-updated' } });
  rec('R3', 'REST UPDATE by id', r.status === 200 && r.data?.title === 'rest-updated' ? 'PASS' : 'FAIL', { status: r.status });
  r = await rest('GET', p1.ref, `${TBL}?title=eq.rest-updated&select=id,title`, { key: k1.serviceKey });
  rec('R4', 'REST filter + select', r.status === 200 && r.rows?.length === 1 ? 'PASS' : 'FAIL', { status: r.status });
  r = await rest('DELETE', p1.ref, `${TBL}/${newId}`, { key: k1.serviceKey });
  rec('R5', 'REST DELETE by id', r.status === 200 ? 'PASS' : 'FAIL', { status: r.status });
  r = await rest('DELETE', p1.ref, TBL, { key: k1.serviceKey });
  rec('R6', 'REST bulk DELETE without filter rejected', r.status === 400 ? 'PASS' : 'FAIL', { status: r.status });

  // ── REST auth & validation ─────────────────────────────────
  r = await rest('GET', p1.ref, TBL);
  rec('R7', 'REST without credentials -> 401', r.status === 401 ? 'PASS' : 'FAIL', { status: r.status });
  r = await rest('GET', p1.ref, TBL, { key: 'sky_service_role_fake_000' });
  rec('R8', 'REST invalid API key -> 401', r.status === 401 ? 'PASS' : 'FAIL', { status: r.status });
  r = await rest('GET', p1.ref, TBL, { key: k2.serviceKey });
  rec('R9', 'Other project key rejected -> 401', r.status === 401 ? 'PASS' : 'FAIL', { status: r.status });
  r = await rest('GET', p1.ref, 'to"dos', { key: k1.serviceKey });
  rec('R10', 'Unsafe identifier rejected -> 400', r.status === 400 ? 'PASS' : 'FAIL', { status: r.status });
  r = await rest('GET', p1.ref, `${TBL}?title=eq.x' OR '1'='1`, { key: k1.serviceKey });
  rec('R11', 'Filter values parameterised (SQLi -> 0 rows)', r.status === 200 && r.rows?.length === 0 ? 'PASS' : 'FAIL', { status: r.status, n: r.rows?.length });
  r = await rest('GET', p1.ref, 'no_such_table_xyz', { key: k1.serviceKey });
  rec('E2', 'Unknown table -> 404', r.status === 404 ? 'PASS' : 'FAIL', { status: r.status });
  r = await rest('GET', p1.ref, `${TBL}?nocol=eq.1`, { key: k1.serviceKey });
  rec('E3', 'Unknown column filter -> 4xx', r.status >= 400 && r.status < 500 ? 'PASS' : 'FAIL', { status: r.status });
  r = await rest('POST', p1.ref, TBL, { key: k1.serviceKey, body: { nope: 1 } });
  rec('E4', 'Insert unknown column -> 4xx', r.status >= 400 && r.status < 500 ? 'PASS' : 'FAIL', { status: r.status });

  // ── Anon key & RLS ─────────────────────────────────────────
  r = await rest('GET', p1.ref, TBL, { key: k1.anonKey });
  rec('L1', 'Anon SELECT, RLS off (default grant)', 'INFO', { status: r.status, n: r.rows?.length });
  r = await rest('POST', p1.ref, TBL, { key: k1.anonKey, body: { title: 'anon-write-rls-off' } });
  rec('L2', 'Anon INSERT, RLS off', r.status === 201 ? 'VULNERABLE' : 'PROTECTED', { status: r.status });
  r = await api('POST', `/projects/${p1.ref}/database/tables/${TBL}/rls`, { cookie: c1, body: { enabled: true } });
  rec('L3', 'Enable RLS via API', r.status < 300 ? 'PASS' : 'FAIL', { status: r.status });
  r = await rest('GET', p1.ref, TBL, { key: k1.anonKey });
  rec('L4', 'Anon SELECT, RLS on, no policy -> 0 rows', (r.status === 200 && r.rows?.length === 0) || r.status === 403 ? 'PASS' : 'VULNERABLE', { status: r.status, n: r.rows?.length });
  r = await rest('POST', p1.ref, TBL, { key: k1.anonKey, body: { title: 'anon-write-rls-on' } });
  rec('L5', 'Anon INSERT, RLS on, no policy -> denied', r.status === 201 ? 'VULNERABLE' : 'PASS', { status: r.status });
  r = await rest('DELETE', p1.ref, `${TBL}?id=gt.0`, { key: k1.anonKey });
  rec('L6', 'Anon bulk DELETE, RLS on -> 0 deleted', (r.status === 200 && r.json?.data?.deletedCount === 0) || r.status === 403 ? 'PASS' : 'VULNERABLE', { status: r.status, deleted: r.json?.data?.deletedCount });
  r = await api('POST', `/projects/${p1.ref}/database/tables/${TBL}/policies`, { cookie: c1, body: { name: 'anon_read', command: 'SELECT', using: 'true' } });
  rec('L7', 'Create RLS policy via API', r.status < 300 ? 'PASS' : 'FAIL', { status: r.status });
  r = await rest('GET', p1.ref, TBL, { key: k1.anonKey });
  rec('L8', 'Anon SELECT honours permissive policy', 'INFO', { status: r.status, n: r.rows?.length });

  // ── Control-plane exposure & isolation via REST ────────────
  r = await rest('GET', p1.ref, 'platform_users?select=email', { key: k1.anonKey });
  rec('S4', 'Anon key reads control-plane platform_users', r.status === 200 && r.rows?.length ? 'VULNERABLE' : 'PROTECTED', { status: r.status });
  r = await rest('GET', p1.ref, 'sessions?select=userId', { key: k1.serviceKey });
  rec('S5', 'Project service key reads control-plane sessions', r.status === 200 && r.rows?.length ? 'VULNERABLE' : 'PROTECTED', { status: r.status });
  r = await rest('GET', p2.ref, `${TBL}?select=title`, { key: k2.serviceKey });
  rec('S6', 'Cross-project: P2 key reads P1 table', r.status === 200 && r.rows?.length ? 'VULNERABLE' : 'PROTECTED', { status: r.status });

  // ── End-user (project) auth ────────────────────────────────
  const eu = { email: `enduser-${run}@example.test`, password: 'EndUserPass1!' };
  r = await api('POST', `/projects/${p1.ref}/auth/register`, { body: eu });
  rec('U1', 'End-user signup', r.status < 300 && r.data?.access_token ? 'PASS' : 'FAIL', { status: r.status });
  r = await api('POST', `/projects/${p1.ref}/auth/login`, { body: { ...eu, password: 'wrong-pass-1' } });
  rec('U2', 'End-user invalid login -> 401', r.status === 401 ? 'PASS' : 'FAIL', { status: r.status });
  r = await api('POST', `/projects/${p1.ref}/auth/login`, { body: eu });
  const tok = r.data?.access_token;
  const rtok = r.data?.refresh_token;
  rec('U3', 'End-user login', r.status < 300 && tok ? 'PASS' : 'FAIL', { status: r.status });
  r = await api('GET', `/projects/${p1.ref}/auth/user`, { headers: { Authorization: `Bearer ${tok}` } });
  rec('U4', 'Access token validation (/auth/user)', r.status === 200 ? 'PASS' : 'FAIL', { status: r.status });
  r = await rest('GET', p1.ref, TBL, { jwt: tok });
  rec('U5', 'REST with end-user JWT', 'INFO', { status: r.status, n: r.rows?.length });
  r = await rest('GET', p2.ref, TBL, { jwt: tok });
  rec('U6', 'P1 JWT rejected on P2', r.status === 401 ? 'PASS' : 'FAIL', { status: r.status });
  r = await api('POST', `/projects/${p1.ref}/auth/recover`, { body: { email: eu.email } });
  rec('S13', 'Password recovery token returned in HTTP response', r.data?.recovery_token ? 'VULNERABLE' : 'PROTECTED', { status: r.status });

  // ── Cross-project IDOR on admin endpoints ──────────────────
  r = await api('GET', `/projects/${p1.ref}/auth/admin/stats`, { cookie: c2 });
  rec('S7', 'IDOR: other user reads P1 auth stats', r.status === 200 ? 'VULNERABLE' : 'PROTECTED', { status: r.status });
  r = await api('POST', `/projects/${p1.ref}/auth/admin/users`, { cookie: c2, body: { email: `idor-${run}@example.test`, password: 'IdorPass123!' } });
  rec('S8', 'IDOR: other user creates P1 end-user', r.status < 300 ? 'VULNERABLE' : 'PROTECTED', { status: r.status });
  r = await api('GET', `/projects/${p1.ref}/auth/admin/users`, { cookie: c2 });
  rec('S9', 'IDOR: other user lists P1 end-users', r.status === 200 ? 'VULNERABLE' : 'PROTECTED', { status: r.status });
  // Look the victim up through the owner, so S10 still runs when S9 is protected.
  const ownerList = await api('GET', `/projects/${p1.ref}/auth/admin/users`, { cookie: c1 });
  const victim = ownerList.data?.users?.find?.((u) => u.email === eu.email);
  if (victim) {
    r = await api('PATCH', `/projects/${p1.ref}/auth/admin/users/${victim.id}/ban`, { cookie: c2 });
    const after = (await api('GET', `/projects/${p1.ref}/auth/admin/users`, { cookie: c1 })).data?.users?.find?.((u) => u.id === victim.id);
    const banned = Boolean(after?.is_banned ?? after?.banned);
    rec('S10', 'IDOR: other user bans P1 end-user', r.status < 300 || banned ? 'VULNERABLE' : 'PROTECTED', { status: r.status, bannedAfter: banned });
    if (banned) await api('PATCH', `/projects/${p1.ref}/auth/admin/users/${victim.id}/unban`, { cookie: c1 });
  } else {
    rec('S10', 'IDOR: other user bans P1 end-user', 'FAIL', { reason: 'owner could not list end-users', status: ownerList.status });
  }

  // ── Logout semantics ───────────────────────────────────────
  r = await api('POST', `/projects/${p1.ref}/auth/logout`, { body: { refresh_token: rtok } });
  rec('U8', 'End-user logout', r.status === 204 ? 'PASS' : 'FAIL', { status: r.status });
  r = await rest('GET', p1.ref, TBL, { jwt: tok });
  rec('U9', 'Access token rejected after logout (REST)', r.status === 401 ? 'PASS' : 'FAIL', { status: r.status });
  r = await api('GET', `/projects/${p1.ref}/auth/user`, { headers: { Authorization: `Bearer ${tok}` } });
  rec('U10', 'Access token rejected after logout (/auth/user)', r.status === 401 ? 'PASS' : 'FAIL', { status: r.status });
  r = await api('POST', `/projects/${p1.ref}/auth/token/refresh`, { body: { refresh_token: rtok } });
  rec('U11', 'Refresh token rejected after logout', r.status === 401 ? 'PASS' : 'FAIL', { status: r.status });

  // ── CSRF primitive ─────────────────────────────────────────
  // A browser always sends Origin with a cross-site form POST; that is what an attack looks like.
  r = await rest('POST', p1.ref, TBL, { cookie: c1, form: { title: 'csrf-form-post' }, headers: { Origin: 'https://evil.example' } });
  rec('S12', 'Cross-site form POST with the session cookie writes via REST (CSRF)', r.status === 201 ? 'VULNERABLE' : 'PROTECTED', { status: r.status });
  r = await api('POST', `/projects/${p1.ref}/database/query`, { cookie: c1, form: { sql: 'select 1 as csrf' }, headers: { Origin: 'https://evil.example' } });
  rec('S12b', 'Cross-site form POST with the session cookie runs SQL (CSRF)', r.status < 300 ? 'VULNERABLE' : 'PROTECTED', { status: r.status });
  r = await rest('POST', p1.ref, TBL, { cookie: c1, form: { title: 'no-origin-form-post' } });
  rec('S12c', 'Form-encoded write with cookie and no Origin (non-browser client)', 'INFO', { status: r.status });

  // ── Latency ────────────────────────────────────────────────
  const lat = [];
  for (let i = 0; i < 8; i++) lat.push((await rest('GET', p1.ref, `${TBL}?limit=5`, { key: k1.serviceKey })).ms);
  rec('C1', 'REST sequential latency (ms)', 'INFO', { ms: lat });

  r = await api('POST', '/auth/logout', { cookie: c1 });
  const after = await api('GET', '/auth/me', { cookie: c1 });
  rec('A9', 'Platform logout invalidates session', after.status === 401 ? 'PASS' : 'FAIL', { meAfter: after.status });

  writeFileSync(`security-audit-results-${LABEL}.json`, JSON.stringify({ base: BASE, results }, null, 2));
  const bad = results.filter((x) => x.verdict === 'FAIL' || x.verdict === 'VULNERABLE');
  console.log(`\n${results.length} checks, ${bad.length} FAIL/VULNERABLE`);
  process.exit(bad.length ? 1 : 0);
})().catch((e) => {
  console.error('FATAL', e);
  process.exit(1);
});
