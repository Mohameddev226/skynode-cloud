// SkyNode Cloud — upgrade check for existing ("legacy") projects.
//
// Runs ONLY against a local, throwaway API (refuses any non-localhost target).
//
//   1. `seed` against the OLD build: creates two platform users, two projects, a table with
//      rows (SQL editor + REST), and an end-user with tokens. Writes everything to <stateFile>.
//   2. Stop the old build, start the NEW build on the same databases and secrets.
//   2b. (optional) `mint` against the OLD build right before stopping it: signs the seeded end-user
//      in again so the state holds an access token that is still valid (they last one hour), to
//      prove tokens issued by the old build keep working after the upgrade.
//   3. `verify` against the NEW build:
//        --expect dedicated    projects have their own databases (scenario B): existing data,
//                              keys, sessions and end-user tokens must keep working, and the
//                              projects must stay isolated from each other.
//        --expect unavailable  projects never got their own database (scenario A, the old
//                              shared-database fallback): every data-plane call must be
//                              refused (503) and nothing from the platform database returned.
//
// usage:
//   node test/security-audit/upgrade-check.mjs seed   http://localhost:4111 ./legacy-a.json
//   node test/security-audit/upgrade-check.mjs mint   http://localhost:4111 ./legacy-a.json
//   node test/security-audit/upgrade-check.mjs verify http://localhost:4121 ./legacy-a.json --expect unavailable
// verify rotates the end-user refresh token and writes the new one back, so it can be re-run.
// exit: 1 if any check is FAIL or VULNERABLE, else 0.

import { readFileSync, writeFileSync } from 'node:fs';

const [mode, baseArg, stateFile, ...extraArgs] = process.argv.slice(2);
const expectIdx = extraArgs.indexOf('--expect');
const EXPECT = expectIdx >= 0 ? extraArgs[expectIdx + 1] : 'dedicated';
const BASE = (baseArg || '').replace(/\/$/, '') + '/api/v1';
if (!['seed', 'mint', 'verify'].includes(mode) || !stateFile) {
  console.error('usage: upgrade-check.mjs <seed|mint|verify> <baseUrl> <stateFile> [--expect dedicated|unavailable]');
  process.exit(2);
}
if (!/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?\//.test(BASE)) {
  console.error('Refusing to run against a non-local target. This tool creates users, projects and data.');
  process.exit(2);
}
if (!['dedicated', 'unavailable'].includes(EXPECT)) {
  console.error('--expect must be "dedicated" or "unavailable"');
  process.exit(2);
}

const results = [];
const rec = (id, name, verdict, evidence) => {
  results.push({ id, name, verdict, evidence });
  console.log(`[${verdict}] ${id} ${name} :: ${JSON.stringify(evidence)}`.slice(0, 600));
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function api(method, path, { body, cookie, headers = {} } = {}) {
  for (let attempt = 0; attempt < 60; attempt++) {
    await sleep(110);
    const h = { ...headers };
    if (body !== undefined) h['Content-Type'] = 'application/json';
    if (cookie) h['Cookie'] = cookie;
    const res = await fetch(BASE + path, { method, headers: h, body: body !== undefined ? JSON.stringify(body) : undefined });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch {}
    if (res.status === 429 && !/SQL (query|queries) running|SQL editor is busy/.test(json?.message ?? '')) {
      await sleep(1500);
      continue;
    }
    const rows = Array.isArray(json?.data) ? json.data : Array.isArray(json?.data?.data) ? json.data.data : undefined;
    return { status: res.status, json, data: json?.data, rows, headers: res.headers, text };
  }
  throw new Error('rate-limited too long');
}
const cookieOf = (r) => {
  const m = (r.headers.get('set-cookie') || '').match(/skynode_session=([^;]+)/);
  return m ? `skynode_session=${m[1]}` : null;
};
const sqlRun = (ref, cookie, sql) => api('POST', `/projects/${ref}/database/query`, { cookie, body: { sql } });
const rest = (method, ref, path, { key, jwt, body } = {}) => {
  const headers = {};
  if (key) headers.apikey = key;
  if (jwt) headers.Authorization = `Bearer ${jwt}`;
  return api(method, `/projects/${ref}/rest/v1/${path}`, { headers, body });
};
const firstCell = (r) =>
  r.data?.results?.[0]?.rows?.[0]?.[0] ?? (r.data?.rows?.[0] ? Object.values(r.data.rows[0])[0] : undefined);

async function seed() {
  const run = Date.now().toString(36);
  const users = [1, 2].map((i) => ({ fullName: `Legacy ${i}`, email: `legacy${i}-${run}@example.test`, password: 'LegacyPass123!' }));
  for (const u of users) await api('POST', '/auth/register', { body: u });
  for (const u of users) u.cookie = cookieOf(await api('POST', '/auth/login', { body: { email: u.email, password: u.password } }));
  if (!users.every((u) => u.cookie)) throw new Error('platform login failed');

  const projects = [];
  for (const [i, u] of users.entries()) {
    const p = (await api('POST', '/projects', { cookie: u.cookie, body: { name: `legacy p${i + 1} ${run}` } })).data;
    if (!p?.ref) throw new Error('project creation failed');
    const cfg = (await api('GET', `/projects/${p.ref}/api/config`, { cookie: u.cookie })).data;
    projects.push({ ref: p.ref, slug: p.slug, anonKey: cfg?.anonKey, serviceKey: cfg?.serviceKey });
  }

  const table = `legacy_items_${run}`;
  const p1 = projects[0];
  let r = await sqlRun(p1.ref, users[0].cookie, `create table public.${table} (id serial primary key, title text not null)`);
  console.log('seed: create table', r.status, r.json?.message ?? '');
  r = await sqlRun(p1.ref, users[0].cookie, `insert into public.${table} (title) values ('legacy-a'), ('legacy-b'), ('legacy-c')`);
  console.log('seed: insert', r.status);
  r = await rest('POST', p1.ref, table, { key: p1.serviceKey, body: { title: 'legacy-rest' } });
  console.log('seed: rest insert', r.status);

  const endUser = { email: `legacy-enduser-${run}@example.test`, password: 'LegacyEndUser1!' };
  r = await api('POST', `/projects/${p1.ref}/auth/register`, { body: endUser });
  console.log('seed: end-user register', r.status);
  r = await api('POST', `/projects/${p1.ref}/auth/login`, { body: endUser });
  endUser.accessToken = r.data?.access_token ?? null;
  endUser.refreshToken = r.data?.refresh_token ?? null;
  console.log('seed: end-user login', r.status, endUser.accessToken ? 'tokens issued' : 'no tokens');

  const state = { base: BASE, run, users, projects, table, seededRows: 4, endUser, seededAt: new Date().toISOString() };
  writeFileSync(stateFile, JSON.stringify(state, null, 2));
  console.log(`seeded ${projects.length} projects; state written to ${stateFile}`);
}

async function mint() {
  const st = JSON.parse(readFileSync(stateFile, 'utf8'));
  const eu = st.endUser;
  const r = await api('POST', `/projects/${st.projects[0].ref}/auth/login`, { body: { email: eu.email, password: eu.password } });
  if (!r.data?.access_token) {
    console.log('mint: end-user login', r.status, r.json?.message ?? '');
    process.exitCode = 1;
    return;
  }
  eu.accessToken = r.data.access_token;
  eu.refreshToken = r.data.refresh_token;
  eu.mintedAt = new Date().toISOString();
  writeFileSync(stateFile, JSON.stringify(st, null, 2));
  console.log('mint: fresh end-user tokens issued by the old build written to', stateFile);
}

const tokenExpired = (jwt) => {
  try {
    const { exp } = JSON.parse(Buffer.from(String(jwt).split('.')[1], 'base64url').toString());
    return typeof exp === 'number' && exp * 1000 < Date.now();
  } catch {
    return true;
  }
};

async function verify() {
  const st = JSON.parse(readFileSync(stateFile, 'utf8'));
  const [u1, u2] = st.users;
  const [p1, p2] = st.projects;
  const eu = st.endUser;

  let r = await api('GET', '/auth/me', { cookie: u1.cookie });
  rec('V1', 'Platform session created before the upgrade is still valid', r.status === 200 ? 'PASS' : 'FAIL', { status: r.status });

  if (EXPECT === 'dedicated') {
    r = await sqlRun(p1.ref, u1.cookie, `select count(*)::int from public.${st.table}`);
    rec('V2', 'SQL editor reads the rows written before the upgrade', r.status === 200 && firstCell(r) === st.seededRows ? 'PASS' : 'FAIL', { status: r.status, count: firstCell(r), message: r.json?.message });
    r = await rest('GET', p1.ref, st.table, { key: p1.serviceKey });
    rec('V3', 'REST with the pre-upgrade service key reads the rows', r.status === 200 && r.rows?.length === st.seededRows ? 'PASS' : 'FAIL', { status: r.status, n: r.rows?.length });
    r = await rest('GET', p1.ref, st.table, { key: p1.anonKey });
    rec('V3b', 'REST with the pre-upgrade anon key still works', r.status === 200 ? 'PASS' : 'FAIL', { status: r.status, n: r.rows?.length });
    if (tokenExpired(eu.accessToken)) {
      rec('V4', 'End-user access token issued before the upgrade is accepted', 'INFO', { skipped: 'the pre-upgrade access token expired naturally (1h); run "mint" against the old build first' });
    } else {
      r = await api('GET', `/projects/${p1.ref}/auth/user`, { headers: { Authorization: `Bearer ${eu.accessToken}` } });
      rec('V4', 'End-user access token issued before the upgrade is accepted', r.status === 200 ? 'PASS' : 'FAIL', { status: r.status });
      r = await rest('GET', p1.ref, st.table, { jwt: eu.accessToken });
      rec('V4b', 'REST with the pre-upgrade end-user access token', r.status === 200 ? 'PASS' : 'FAIL', { status: r.status, n: r.rows?.length });
    }
    r = await api('POST', `/projects/${p1.ref}/auth/token/refresh`, { body: { refresh_token: eu.refreshToken } });
    rec('V5', 'End-user refresh token issued before the upgrade works', r.status < 300 && r.data?.access_token ? 'PASS' : 'FAIL', { status: r.status });
    if (r.data?.refresh_token) {
      // Refresh tokens rotate: keep the new one so verify can be run again.
      eu.refreshToken = r.data.refresh_token;
      writeFileSync(stateFile, JSON.stringify(st, null, 2));
      const fresh = r.data.access_token;
      r = await rest('GET', p1.ref, st.table, { jwt: fresh });
      rec('V5b', 'REST with an access token refreshed after the upgrade', r.status === 200 && r.rows?.length === st.seededRows ? 'PASS' : 'FAIL', { status: r.status, n: r.rows?.length });
    }
    r = await api('POST', `/projects/${p1.ref}/auth/login`, { body: { email: eu.email, password: eu.password } });
    rec('V6', 'End-user password login', r.status < 300 && r.data?.access_token ? 'PASS' : 'FAIL', { status: r.status });
    r = await api('GET', `/projects/${p1.ref}/auth/admin/users`, { cookie: u1.cookie });
    rec('V6b', 'Owner can still use project-auth admin (list users)', r.status === 200 ? 'PASS' : 'FAIL', { status: r.status });
    r = await sqlRun(p2.ref, u2.cookie, `select count(*) from public.${st.table}`);
    rec('V7', "Other project's SQL editor cannot see the legacy table", r.status === 400 && r.json?.details?.code === '42P01' ? 'PROTECTED' : 'VULNERABLE', { status: r.status, code: r.json?.details?.code });
    r = await rest('GET', p2.ref, st.table, { key: p2.serviceKey });
    rec('V8', "Other project's service key cannot read the legacy table", r.status === 200 && r.rows?.length ? 'VULNERABLE' : 'PROTECTED', { status: r.status });
  } else {
    r = await sqlRun(p1.ref, u1.cookie, `select count(*)::int from public.${st.table}`);
    rec('V2', 'SQL editor refuses a project without its own database (no fallback)', r.status === 503 && !r.data ? 'PROTECTED' : 'VULNERABLE', { status: r.status, message: r.json?.message });
    r = await sqlRun(p1.ref, u1.cookie, 'select count(*)::int from public.platform_users');
    rec('V2b', 'SQL editor cannot read platform_users through a legacy project', r.status === 503 ? 'PROTECTED' : 'VULNERABLE', { status: r.status });
    r = await api('GET', `/projects/${p1.ref}/database/tables`, { cookie: u1.cookie });
    const leaked = JSON.stringify(r.json ?? {}).match(/platform_users|sessions|api_keys/g);
    rec('V2c', 'Database studio does not list control-plane tables', r.status === 503 && !leaked ? 'PROTECTED' : 'VULNERABLE', { status: r.status, leaked });
    r = await rest('GET', p1.ref, st.table, { key: p1.serviceKey });
    rec('V3', 'REST (service key) refuses a project without its own database', r.status === 503 ? 'PROTECTED' : 'VULNERABLE', { status: r.status, n: r.rows?.length });
    r = await rest('GET', p1.ref, 'platform_users?select=email', { key: p1.anonKey });
    rec('V3b', 'REST (anon key) cannot read platform_users', r.status === 503 && !r.rows?.length ? 'PROTECTED' : 'VULNERABLE', { status: r.status, n: r.rows?.length });
    r = await rest('GET', p1.ref, 'sessions?select=token', { key: p1.serviceKey });
    rec('V3c', 'REST (service key) cannot read platform sessions', r.status === 503 && !r.rows?.length ? 'PROTECTED' : 'VULNERABLE', { status: r.status, n: r.rows?.length });
    r = await api('GET', `/projects/${p1.ref}/auth/user`, { headers: { Authorization: `Bearer ${eu.accessToken}` } });
    rec('V4', 'End-user API refuses a project without its own database', [401, 503].includes(r.status) ? 'PROTECTED' : 'VULNERABLE', { status: r.status });
    r = await api('POST', `/projects/${p1.ref}/auth/login`, { body: { email: eu.email, password: eu.password } });
    rec('V6', 'End-user login refuses a project without its own database', r.status === 503 ? 'PROTECTED' : 'VULNERABLE', { status: r.status });
    r = await api('POST', `/projects/${p2.ref}/auth/recover`, { body: { email: eu.email } });
    rec('V6b', "Recovery on another project cannot reach this project's end-users", r.status === 503 ? 'PROTECTED' : 'VULNERABLE', { status: r.status, token: Boolean(r.data?.recovery_token) });
    r = await api('GET', `/projects/${p1.ref}/auth/admin/stats`, { cookie: u1.cookie });
    rec('V7', 'Project-auth admin refuses a project without its own database', r.status === 503 ? 'PROTECTED' : 'VULNERABLE', { status: r.status });
  }

  writeFileSync(stateFile.replace(/\.json$/, '') + `.verify-${EXPECT}.json`, JSON.stringify({ base: BASE, expect: EXPECT, results }, null, 2));
  const bad = results.filter((x) => x.verdict === 'FAIL' || x.verdict === 'VULNERABLE');
  console.log(`\n${results.length} checks, ${bad.length} FAIL/VULNERABLE`);
  process.exitCode = bad.length ? 1 : 0;
}

(mode === 'seed' ? seed() : mode === 'mint' ? mint() : verify()).catch((e) => {
  console.error('FATAL', e);
  process.exit(1);
});
