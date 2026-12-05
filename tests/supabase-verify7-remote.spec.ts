// Verifier, web-and-fixes pass (2026-12-05, docs/verification/web-and-fixes-2026-12-05.md, fork C): on the REAL Supabase
// project, does EVERY statement the web server and the worker send run as service_role (lib/db's servicePool, 7c6ab58),
// never as the pooler's login `postgres` (the owner)? SKIPPED unless SUPABASE_REMOTE_TESTS=1.
//
// How it is seen: Postgres' own statement statistics (pg_stat_statements, enabled on Supabase) are kept per statement AND
// per the role it ran as (after `set local role`, that role). The test takes the statistics, then runs the built web app
// and the worker (--dry: scripted model, stand-in voice and renderer, nothing spent) and drives the app over HTTP as a
// throwaway creator (sign-in, account row, balance, projects, a plan, a video, its signed link, a stop, a remake), with
// nothing else of ours touching the database meanwhile (the test's own set-up goes through lib/db's servicePool too), and
// takes them again. Any statement on one of our tables whose count grew under a role other than service_role is named.
// (The scheduler's entry point is proved locally, under a login that can do nothing itself:
// tests/ops-verify7-scheduler-role.spec.ts; run here it would act on the project's real rows.)
//
// Throwaway users vf-v7c-remote-*@example.com are made CONFIRMED through the Auth admin API and deleted afterwards with
// every row they caused; a run that died is swept at the start of the next. The projects' files go to a local folder.
// Nothing names the project: errors are scrubbed to <project>.
//
// Run (loads only the SUPABASE_* lines of .env):
//   (set -a; . <(grep '^SUPABASE_' .env); set +a; SUPABASE_REMOTE_TESTS=1 npx vitest run tests/supabase-verify7-remote.spec.ts)
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import pg from 'pg';
import { purchaseCredits } from '../lib/credits';
import { servicePool } from '../lib/db';
import { ensureBuilt, ROOT, SETTINGS, WEB } from './helpers/web-app';

const ON = process.env.SUPABASE_REMOTE_TESTS === '1';
const PREFIX = 'vf-v7c-remote-';

const cfg = () => ({
  url: (process.env.SUPABASE_URL ?? '').replace(/\/+$/, ''),
  publishable: process.env.SUPABASE_ANON_KEY ?? '',
  secret: process.env.SUPABASE_SERVICE_ROLE_KEY ?? '',
  db: process.env.SUPABASE_DB_URL ?? '',
});

function scrub(s: string): string {
  const c = cfg();
  const words = new Set<string>([c.publishable, c.secret]);
  for (const u of [c.url, c.db]) {
    try {
      const p = new URL(u);
      words.add(p.hostname);
      if (p.password) { words.add(p.password); words.add(decodeURIComponent(p.password)); }
      if (p.username) words.add(p.username);
      for (const part of [...p.hostname.split('.'), ...p.username.split('.')]) if (/^[a-z0-9]{16,}$/.test(part)) words.add(part);
    } catch { /* not a URL */ }
  }
  let out = s;
  for (const w of [...words].filter((w) => w.length >= 6).sort((a, b) => b.length - a.length)) out = out.split(w).join('<project>');
  return out;
}

async function admin(pathname: string, init: { method?: string; body?: unknown } = {}): Promise<{ status: number; body: any }> {
  const c = cfg();
  const r = await fetch(c.url + pathname, {
    method: init.method ?? 'GET',
    headers: { apikey: c.secret, authorization: `Bearer ${c.secret}`, 'content-type': 'application/json' },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  });
  const t = await r.text();
  let body: any = t;
  try { body = t ? JSON.parse(t) : null; } catch { /* not JSON */ }
  return { status: r.status, body };
}

async function testUsers(): Promise<{ id: string; email: string }[]> {
  const out: { id: string; email: string }[] = [];
  for (let page = 1; page < 50; page++) {
    const r = await admin(`/auth/v1/admin/users?page=${page}&per_page=200`);
    if (r.status !== 200) throw new Error(`listing users failed: HTTP ${r.status}`);
    const users: { id: string; email?: string }[] = r.body?.users ?? [];
    for (const u of users) if (u.email?.startsWith(PREFIX) && u.email.endsWith('@example.com')) out.push({ id: u.id, email: u.email });
    if (users.length < 200) break;
  }
  return out;
}

let owner: pg.Pool; // `postgres`: only for the statistics, and to clean up afterwards
let svc: pg.Pool; // lib/db's servicePool: the test's own set-up, as the back end would do it

/** Every row the test users' creators caused, in one owner transaction (the tables refuse DELETE by trigger). As tests/web-supabase-remote.spec.ts. */
async function removeRows(userIds: string[]): Promise<void> {
  if (!userIds.length) return;
  const c = await owner.connect();
  try {
    await c.query('begin');
    await c.query(`set local lock_timeout = '20s'`);
    const C = (await c.query(`select id from public.creators where user_id = any($1)`, [userIds])).rows.map((r) => r.id);
    if (!C.length) { await c.query('rollback'); return; }
    const { rows: tables } = await c.query(`select c.relname from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'public' and c.relkind = 'r' order by 1`);
    for (const t of tables) await c.query(`alter table public.${pg.escapeIdentifier(t.relname)} disable trigger user`);
    const P = `(select id from public.projects where creator_id = any($1))`;
    for (const sql of [
      `delete from public.alerts where detail->>'projectId' in (select id::text from public.projects where creator_id::text = any($1::text[])) or detail->>'creatorId' = any($1::text[])`,
      `delete from public.project_session_entries where project_id in ${P}`,
      `delete from public.project_sessions where project_id in ${P}`,
      `delete from public.project_commands where project_id in ${P}`,
      `delete from public.project_media_links where project_id in ${P} or creator_id = any($1)`,
      `delete from public.project_stop_requests where project_id in ${P} or creator_id = any($1)`,
      `delete from public.project_files where project_id in ${P}`,
      `delete from public.project_code_versions where project_id in ${P}`,
      `delete from public.project_turns where project_id in ${P} or creator_id = any($1)`,
      `with i as (delete from public.project_inputs where project_id in ${P} or creator_id = any($1) returning 1)
       delete from public.projects where creator_id = any($1)`,
      `delete from public.credit_model_calls where creator_id = any($1)`,
      `delete from public.payments_grants where creator_id = any($1)`,
      `delete from public.payments_events where creator_id = any($1)`,
      `delete from public.payments_subscriptions where creator_id = any($1)`,
      `delete from public.payments_checkouts where creator_id = any($1)`,
      `delete from public.payments_customers where creator_id = any($1)`,
      `delete from public.credit_entries where creator_id = any($1)`,
      `delete from public.credit_accounts where creator_id = any($1)`,
      `delete from public.creators where id = any($1)`,
    ]) {
      await c.query(sql, [C]);
    }
    for (const t of tables) await c.query(`alter table public.${pg.escapeIdentifier(t.relname)} enable trigger user`);
    const off = await c.query(`select count(*)::int as n from pg_trigger t join pg_class c on c.oid = t.tgrelid join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'public' and not t.tgisinternal and t.tgenabled = 'D'`);
    if (off.rows[0].n !== 0) throw new Error('triggers would be left disabled; rolled back');
    await c.query('commit');
  } catch (e) {
    await c.query('rollback').catch(() => {});
    throw e;
  } finally {
    c.release();
  }
}

async function removeTestUsers(): Promise<number> {
  const users = await testUsers();
  await removeRows(users.map((u) => u.id));
  for (const u of users) {
    const r = await admin(`/auth/v1/admin/users/${u.id}`, { method: 'DELETE' });
    if (r.status !== 200) throw new Error(`deleting a test user failed: HTTP ${r.status}`);
  }
  return users.length;
}

function waitFor(child: ChildProcess, re: RegExp, ms: number, what: string, log: string[]): Promise<RegExpMatchArray> {
  return new Promise((resolve, reject) => {
    let buf = '';
    const t = setTimeout(() => reject(new Error(`${what} did not start: ${scrub(buf.slice(-2000))}`)), ms);
    const on = (d: Buffer) => { buf += d.toString(); log.push(d.toString()); const m = buf.match(re); if (m) { clearTimeout(t); resolve(m); } };
    child.stdout?.on('data', on);
    child.stderr?.on('data', on);
    child.once('exit', (code) => { clearTimeout(t); reject(new Error(`${what} exited (${code}): ${scrub(buf.slice(-2000))}`)); });
  });
}

/** pg_stat_statements for this database: calls per (role, statement). */
async function statements(): Promise<Map<string, { role: string; calls: number; query: string }>> {
  const { rows } = await owner.query(
    `select r.rolname as role, s.queryid::text as id, s.calls::bigint as calls, left(s.query, 400) as query
       from extensions.pg_stat_statements s join pg_roles r on r.oid = s.userid
      where s.dbid = (select oid from pg_database where datname = current_database())`,
  );
  const m = new Map<string, { role: string; calls: number; query: string }>();
  for (const r of rows) m.set(`${r.role}|${r.id}`, { role: r.role, calls: Number(r.calls), query: r.query });
  return m;
}

const OURS = /\b(?:public\.)?(?:projects|project_[a-z_]+|credit_[a-z_]+|creators|alerts|alert_delivery_attempts|payments_[a-z_]+|ops_task_runs|jobs|job_[a-z_]+|channels|budget_caps|cap_periods)\b/i;

let app: ChildProcess | null = null;
let worker: ChildProcess | null = null;
let appUrl = '';
let tmp = '';
const logs: string[] = [];
const made: { id: string; email: string; password: string }[] = [];

async function makeUser(tag: string): Promise<{ id: string; email: string; password: string }> {
  const email = `${PREFIX}${randomUUID().slice(0, 8)}-${tag}@example.com`;
  const password = randomBytes(18).toString('base64url');
  const r = await admin('/auth/v1/admin/users', { method: 'POST', body: { email, password, email_confirm: true } });
  if (r.status !== 200 || !r.body?.id) throw new Error(`creating a test user failed: HTTP ${r.status}`);
  const u = { id: r.body.id as string, email, password };
  made.push(u);
  return u;
}

/** A tiny cookie jar over fetch, with our Origin on every request (as the app's own pages send). */
function client() {
  const jar = new Map<string, string>();
  return async (p: string, init: { method?: string; json?: unknown; form?: FormData } = {}) => {
    const headers: Record<string, string> = { origin: appUrl, cookie: [...jar].map(([k, v]) => `${k}=${v}`).join('; ') };
    let body: BodyInit | undefined;
    if (init.json !== undefined) { headers['content-type'] = 'application/json'; body = JSON.stringify(init.json); }
    if (init.form) body = init.form;
    const r = await fetch(appUrl + p, { method: init.method ?? (body ? 'POST' : 'GET'), headers, body, redirect: 'manual' });
    for (const c of r.headers.getSetCookie()) {
      const [kv] = c.split(';');
      const i = kv.indexOf('=');
      const k = kv.slice(0, i), v = kv.slice(i + 1);
      if (/max-age=0\b/i.test(c) || v === '') jar.delete(k); else jar.set(k, v);
    }
    const text = await r.text();
    let json: any = null;
    try { json = JSON.parse(text); } catch { /* not JSON */ }
    return { status: r.status, json, text };
  };
}

describe.skipIf(!ON)('lib/db\'s servicePool through the TRANSACTION pooler (port 6543)', () => {
  it('every statement runs as service_role under load, and no plain client of the pooler ever sees a role set by the pool', async () => {
    const u = new URL(cfg().db);
    u.port = '6543';
    const pool = servicePool(u.toString(), { max: 6 });
    const plain = new pg.Pool({ connectionString: u.toString(), ssl: { rejectUnauthorized: false }, max: 6 });
    pool.on('error', () => {});
    plain.on('error', () => {});
    try {
      const [mine, theirs] = await Promise.all([
        Promise.all(Array.from({ length: 120 }, (_, i) => pool.query(`select current_user as u, $1::int as i`, [i]))),
        Promise.all(Array.from({ length: 120 }, () => plain.query(`select current_user as u, current_setting('role') as r`))),
      ]);
      const roles = new Set(mine.map((r) => r.rows[0].u));
      const seen = new Set(theirs.map((r) => `${r.rows[0].u}/${r.rows[0].r}`));
      console.log('transaction pooler:', JSON.stringify({ pool: [...roles], plainClients: [...seen].map((x) => scrub(x)) }));
      expect([...roles]).toEqual(['service_role']);
      for (const x of seen) expect(x.endsWith('/none'), x).toBe(true);
      // a caller transaction through the transaction pooler
      const c = await pool.connect();
      try {
        await c.query('begin');
        expect((await c.query(`select current_user as u`)).rows[0].u).toBe('service_role');
        await c.query('commit');
      } finally {
        c.release();
      }
    } finally {
      await pool.end().catch(() => {});
      await plain.end().catch(() => {});
    }
  }, 120_000);
});

describe.skipIf(!ON)('every statement of the web server and the worker on the real project runs as service_role', () => {
  beforeAll(async () => {
    const c = cfg();
    if (!c.url || !c.publishable || !c.secret || !c.db) throw new Error('SUPABASE_REMOTE_TESTS=1 needs SUPABASE_URL, SUPABASE_ANON_KEY, SUPABASE_SERVICE_ROLE_KEY, SUPABASE_DB_URL');
    owner = new pg.Pool({ connectionString: c.db, ssl: { rejectUnauthorized: false }, max: 2 });
    owner.on('error', () => {});
    svc = servicePool(c.db, { max: 2 });
    svc.on('error', () => {});
    await removeTestUsers();
    ensureBuilt();
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-v7c-remote-'));
    const storeDir = path.join(tmp, 'store');
    fs.mkdirSync(storeDir);
    const screeningSecret = randomBytes(24).toString('hex');
    const base = { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? tmp, LANG: 'C.UTF-8', ...SETTINGS, MEDIA_LINK_SECONDS: '60' };
    worker = spawn(process.execPath, ['--import', 'tsx', path.join(ROOT, 'tools', 'worker', 'run-worker.ts'), '--dry'], {
      cwd: ROOT, env: { ...base, PROJECT_STORE: 'local', DATABASE_URL: c.db, PROJECT_STORE_DIR: storeDir, WORKER_DATA_DIR: path.join(tmp, 'worker'), SCREENING_SECRET: screeningSecret, SCREENING_PORT: '0', WORKER_DB_POOL_MAX: '4' },
    });
    const port = Number((await waitFor(worker, /WORKER READY (\d+)/, 90_000, 'the worker', logs))[1]);
    const free = await new Promise<number>((resolve) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = (s.address() as net.AddressInfo).port; s.close(() => resolve(p)); }); });
    appUrl = `http://localhost:${free}`;
    app = spawn(process.execPath, [path.join(WEB, 'node_modules', 'next', 'dist', 'bin', 'next'), 'start', '-p', String(free), '-H', '127.0.0.1'], {
      cwd: WEB,
      env: {
        ...base, PROJECT_STORE: 'local', NEXT_TELEMETRY_DISABLED: '1', DATABASE_URL: c.db, SUPABASE_URL: c.url, SUPABASE_PUBLISHABLE_KEY: c.publishable, APP_ORIGIN: appUrl,
        PROJECT_STORE_DIR: storeDir, SCREENING_URL: `http://127.0.0.1:${port}`, SCREENING_SECRET: screeningSecret, MEDIA_LINK_SECRET: randomBytes(24).toString('hex'), WEB_DB_POOL_MAX: '4',
      },
    });
    await waitFor(app, /Ready in|Local:/, 90_000, 'the web app', logs);
  }, 300_000);

  afterAll(async () => {
    app?.kill('SIGTERM');
    worker?.kill('SIGTERM');
    await new Promise((r) => setTimeout(r, 1500));
    app?.kill('SIGKILL');
    worker?.kill('SIGKILL');
    try {
      await removeTestUsers();
      const left = await owner.query(`select count(*)::int as n from public.creators where user_id = any($1)`, [made.map((u) => u.id)]);
      expect(left.rows[0].n).toBe(0);
      expect(await testUsers()).toEqual([]);
    } finally {
      await svc?.end().catch(() => {});
      await owner?.end().catch(() => {});
      if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 180_000);

  it('sign-in, the account row, balance, projects, a plan, a video and its link, a stop, a remake: no statement on our tables ran as anything but service_role', async () => {
    const a = await makeUser('a');
    const b = await makeUser('b');
    const ca = client();
    // A's account and credits before the window (the account row is made by the app's sign-in; credits through lib/db's pool)
    expect((await ca('/auth/sign-in', { json: { email: a.email, password: a.password } })).status).toBe(200);
    const creatorA = (await svc.query(`select id from public.creators where user_id = $1`, [a.id])).rows[0].id;
    expect((await purchaseCredits(svc, { creatorId: creatorA, microCredits: 500_000_000, hasPaidPlan: true, verified: true, idempotencyKey: `v7c-remote-${randomUUID()}` }, { env: SETTINGS })).ok).toBe(true);

    const before = await statements();
    const t0 = Date.now();
    // B signs in for the first time inside the window: the account row and its zero balance (REQ-TECH-92)
    const cb = client();
    expect((await cb('/auth/sign-in', { json: { email: b.email, password: b.password } })).status).toBe(200);
    expect((await cb('/api/me')).status).toBe(200);
    expect((await cb('/api/credits')).status).toBe(200);
    expect((await ca('/api/me')).status).toBe(200);
    expect((await ca('/api/credits')).status).toBe(200);
    const form = new FormData();
    form.set('description', 'A remote role test: a plan for a lighthouse film.');
    form.set('wants', 'plan');
    const created = await ca('/api/projects', { form });
    expect(created.status, scrub(created.text)).toBe(201);
    const id = created.json.projectId as string;
    const wait = async (pred: (j: any) => boolean, ms = 90_000) => {
      const end = Date.now() + ms;
      for (;;) {
        const r = await ca(`/api/projects/${id}`);
        if (r.status === 200 && pred(r.json)) return r.json;
        if (Date.now() > end) throw new Error(`timed out: ${scrub(r.text).slice(0, 400)}`);
        await new Promise((res) => setTimeout(res, 700));
      }
    };
    const working = (j: any) => j.status === 'queued' || j.status === 'running';
    await wait((j) => !working(j));
    expect((await ca(`/api/projects/${id}/send`, { json: { kind: 'notes', text: 'Now the video.', wants: 'video' } })).status).toBe(200);
    // a stop while the work is queued or running (either way requestStop runs)
    const stop = await ca(`/api/projects/${id}/stop`, { json: {} });
    expect([200, 409]).toContain(stop.status);
    await wait((j) => !working(j));
    expect((await ca(`/api/projects/${id}/send`, { json: { kind: 'notes', text: 'The video, please.', wants: 'video' } })).status).toBe(200);
    const done = await wait((j) => !working(j) && !!j.video);
    expect(done.video.url).toBeTruthy();
    const file = await ca(done.video.url);
    expect(file.status).toBe(200);
    // a remake request (refused or queued: either way lib/projects' requestRemake ran on the pool)
    const remake = await ca(`/api/projects/${id}/send`, { json: { kind: 'remake', version: 1 } });
    expect([200, 409]).toContain(remake.status);
    await wait((j) => !working(j));
    expect((await ca('/api/projects')).status).toBe(200);
    // B cannot reach A's project
    expect((await cb(`/api/projects/${id}`)).status).toBe(404);
    // let the worker's idle loop and its resume sweep run a few times
    await new Promise((r) => setTimeout(r, 7000));
    const after = await statements();

    const grew: { role: string; delta: number; query: string }[] = [];
    for (const [k, v] of after) {
      const was = before.get(k)?.calls ?? 0;
      if (v.calls > was) grew.push({ role: v.role, delta: v.calls - was, query: v.query.replace(/\s+/g, ' ') });
    }
    const ours = grew.filter((g) => OURS.test(g.query) && !/pg_stat_statements/.test(g.query));
    const byRole = new Map<string, number>();
    for (const g of ours) byRole.set(g.role, (byRole.get(g.role) ?? 0) + g.delta);
    const notService = ours.filter((g) => g.role !== 'service_role');
    console.log(`window ${Math.round((Date.now() - t0) / 1000)} s; statements on our tables by role:`, JSON.stringify([...byRole]));
    console.log('not as service_role:', JSON.stringify(notService.map((g) => ({ role: g.role, n: g.delta, q: scrub(g.query).slice(0, 160) })).slice(0, 20)));
    expect(byRole.get('service_role') ?? 0).toBeGreaterThan(50);
    expect(notService.map((g) => `${g.role}: ${scrub(g.query).slice(0, 160)}`)).toEqual([]);

    // The measurement sees a statement run as the owner: one read of ours by the owner's own connection shows up.
    const s1 = await statements();
    await owner.query(`select count(*) from public.creators where user_id = $1 and false`, [a.id]);
    const s2 = await statements();
    const seen = [...s2].filter(([k, v]) => v.role === 'postgres' && v.calls > (s1.get(k)?.calls ?? 0) && /public\.creators where user_id = \$1 and/.test(v.query));
    expect(seen.length).toBe(1);
  }, 300_000);
});
