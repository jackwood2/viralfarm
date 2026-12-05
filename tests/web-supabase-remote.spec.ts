// The web app against the REAL Supabase project (skipped unless SUPABASE_REMOTE_TESTS=1): the built app (next start) and
// the worker in --dry mode (scripted model, stand-in voice and renderer: nothing is spent) on the real database, signing
// in through the real Supabase Auth. Throwaway users vf-web-remote-*@example.com are made CONFIRMED through the Auth
// admin API (so no email is ever sent) and deleted afterwards with every row they caused; a run that died is swept at
// the start of the next.
//
// Also REQ-PROD-41's emailed links on the real Auth: a recovery link is made with the admin API's generate_link (no email
// is sent) and played through the app's /auth/callback: once (the reset), again (refused), and after a newer link
// replaced it (refused). A link that EXPIRES is not played: the project's link lifetime (an hour unless changed in
// the dashboard) is too long for a test.
//
// Run (loads only the SUPABASE_* lines of .env):
//   (set -a; . <(grep '^SUPABASE_' .env); set +a; SUPABASE_REMOTE_TESTS=1 npx vitest run tests/web-supabase-remote.spec.ts)
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import pg from 'pg';
import { chromium, type Browser, type Page } from 'playwright-core';
import { createHash } from 'node:crypto';
import { balance, purchaseCredits } from '../lib/credits';
import { SupabaseProjectStore } from '../lib/projects';
import { ensureBuilt, pageFetch, ROOT, SETTINGS, WEB } from './helpers/web-app';
import { remoteSsl, remoteTlsEnv } from './helpers/remote-db';

const ON = process.env.SUPABASE_REMOTE_TESTS === '1';
const PREFIX = 'vf-web-remote-';

const cfg = () => ({
  url: (process.env.SUPABASE_URL ?? '').replace(/\/+$/, ''),
  publishable: process.env.SUPABASE_ANON_KEY ?? '',
  secret: process.env.SUPABASE_SERVICE_ROLE_KEY ?? '',
  db: process.env.SUPABASE_DB_URL ?? '',
});

/** Anything naming the project, or a key, replaced by <project> in what a failure prints. */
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

let owner: pg.Pool; // `postgres`: only to read back and to clean up (as tests/supabase-remote.spec.ts does)

/** Every row the test users' creators caused, in one owner transaction (the tables refuse DELETE by trigger). */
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
      `delete from public.container_runs where creator_id = any($1)`,
      `delete from public.render_slot_claims where creator_id = any($1)`,
      `delete from public.payments_creator_claims where creator_id = any($1)`,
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

/** Both processes use this throwaway private bucket (PROJECT_STORE=supabase), removed at the end with its objects. */
const BUCKET = `vf-test-web-${randomBytes(4).toString('hex')}`;
let bucketMade = false;

async function removeBucket(): Promise<void> {
  if (!bucketMade) return;
  const store = new SupabaseProjectStore({ url: cfg().url, secretKey: cfg().secret, bucket: BUCKET });
  for (;;) {
    const names = await store.listAll('');
    if (!names.length) break;
    await store.deleteMany(names);
  }
  const r = await fetch(`${cfg().url}/storage/v1/bucket/${BUCKET}`, { method: 'DELETE', headers: { authorization: `Bearer ${cfg().secret}`, apikey: cfg().secret } });
  if (!r.ok) throw new Error(`could not remove the test bucket: HTTP ${r.status}`);
  bucketMade = false;
}

let app: ChildProcess | null = null;
let worker: ChildProcess | null = null;
let browser: Browser | null = null;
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

async function signIn(page: Page, email: string, password: string): Promise<void> {
  await page.goto('/sign-in');
  await page.getByLabel('Email', { exact: true }).fill(email);
  await page.getByLabel('Password', { exact: true }).fill(password);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await page.waitForURL(`${appUrl}/`, { timeout: 30_000 });
}

describe.skipIf(!ON)('the web app on the real Supabase project', () => {
  beforeAll(async () => {
    const c = cfg();
    if (!c.url || !c.publishable || !c.secret || !c.db) throw new Error('SUPABASE_REMOTE_TESTS=1 needs SUPABASE_URL, SUPABASE_ANON_KEY, SUPABASE_SERVICE_ROLE_KEY, SUPABASE_DB_URL');
    owner = new pg.Pool({ connectionString: c.db, ssl: remoteSsl(c.db), max: 3 });
    owner.on('error', () => {});
    await removeTestUsers(); // a run that died
    ensureBuilt();
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-web-remote-'));
    const storeDir = path.join(tmp, 'store');
    fs.mkdirSync(storeDir);
    const screeningSecret = randomBytes(24).toString('hex');
    const base = { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? tmp, LANG: 'C.UTF-8', ...SETTINGS };
    // PROJECT_STORE=supabase: the app and the worker keep and link the projects' files in the (throwaway) private bucket
    await SupabaseProjectStore.ensurePrivateBucket({ url: c.url, secretKey: c.secret, bucket: BUCKET }, { fileSizeLimit: 50 * 1024 * 1024 });
    bucketMade = true;
    const storeEnv = { PROJECT_STORE: 'supabase', PROJECT_STORE_BUCKET: BUCKET, SUPABASE_URL: c.url, SUPABASE_SERVICE_ROLE_KEY: c.secret, VIDEO_MAX_BYTES: String(50 * 1024 * 1024) };
    worker = spawn(process.execPath, ['--import', 'tsx', path.join(ROOT, 'tools', 'worker', 'run-worker.ts'), '--dry'], {
      cwd: ROOT, env: { ...base, ...storeEnv, DATABASE_URL: c.db, PROJECT_STORE_DIR: storeDir, WORKER_DATA_DIR: path.join(tmp, 'worker'), SCREENING_SECRET: screeningSecret, SCREENING_PORT: '0', WORKER_DB_POOL_MAX: '6', ...remoteTlsEnv() },
    });
    const port = Number((await waitFor(worker, /WORKER READY (\d+)/, 90_000, 'the worker', logs))[1]);
    const free = await new Promise<number>((resolve) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = (s.address() as net.AddressInfo).port; s.close(() => resolve(p)); }); });
    appUrl = `http://localhost:${free}`;
    app = spawn(process.execPath, [path.join(WEB, 'node_modules', 'next', 'dist', 'bin', 'next'), 'start', '-p', String(free), '-H', '127.0.0.1'], {
      cwd: WEB,
      env: {
        ...base, ...storeEnv, NEXT_TELEMETRY_DISABLED: '1', DATABASE_URL: c.db, SUPABASE_URL: c.url, SUPABASE_PUBLISHABLE_KEY: c.publishable, APP_ORIGIN: appUrl,
        PROJECT_STORE_DIR: storeDir, SCREENING_URL: `http://127.0.0.1:${port}`, SCREENING_SECRET: screeningSecret, MEDIA_LINK_SECRET: randomBytes(24).toString('hex'), WEB_DB_POOL_MAX: '4', ...remoteTlsEnv(),
      },
    });
    await waitFor(app, /Ready in|Local:/, 90_000, 'the web app', logs);
    browser = await chromium.launch({ channel: 'chrome', headless: true });
  }, 300_000);

  afterAll(async () => {
    await browser?.close().catch(() => {});
    app?.kill('SIGTERM');
    worker?.kill('SIGTERM');
    await new Promise((r) => setTimeout(r, 1500));
    app?.kill('SIGKILL');
    worker?.kill('SIGKILL');
    try {
      await removeBucket();
      await removeTestUsers();
      const left = await owner.query(`select count(*)::int as n from public.creators where user_id = any($1)`, [made.map((u) => u.id)]);
      expect(left.rows[0].n).toBe(0);
      expect(await testUsers()).toEqual([]);
    } finally {
      await owner?.end();
      if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 180_000);

  it('sign-up answers without revealing the account; sign-in makes the account row once; sign-out ends the session', async () => {
    const a = await makeUser('a');
    const ctx = await browser!.newContext({ baseURL: appUrl });
    const page = await ctx.newPage();
    // Google is not set up on the project: the button says so.
    await page.goto('/sign-in');
    await expect.poll(() => page.getByRole('button', { name: 'Sign in with Google' }).isDisabled()).toBe(true);
    expect(await page.locator('#google-off').textContent()).toContain('not available yet');
    // Sign-up with an email that already has a (confirmed) account: the same answer as a new one, and Supabase sends nothing.
    await page.goto('/sign-up');
    await page.getByLabel('Email', { exact: true }).fill(a.email);
    await page.getByLabel(/^Password/).fill(randomBytes(12).toString('hex'));
    await page.getByRole('button', { name: 'Create account' }).click();
    await page.locator('p[role=status], p[role=alert]').first().waitFor();
    const said = await page.locator('p[role=status], p[role=alert]').first().textContent();
    console.log(`sign-up answer for an existing email: ${scrub(said ?? '')}`);
    expect(scrub(said ?? '')).toMatch(/Check your email|Too many attempts/);
    // Sign in: the creator account is made, with a balance of zero.
    expect((await owner.query(`select count(*)::int as n from public.creators where user_id = $1`, [a.id])).rows[0].n).toBe(0);
    await signIn(page, a.email, a.password);
    const rows = await owner.query(`select id from public.creators where user_id = $1`, [a.id]);
    expect(rows.rows).toHaveLength(1);
    expect(await balance(owner, rows.rows[0].id)).toBe(0);
    expect((await pageFetch(page, '/api/me')).json.balanceText).toBe('0.00');
    // Signing in again reaches the same account.
    await page.getByRole('button', { name: 'Sign out' }).click();
    await page.waitForURL(/\/sign-in/);
    expect((await pageFetch(page, '/api/me')).status).toBe(401);
    await signIn(page, a.email, a.password);
    expect((await owner.query(`select id from public.creators where user_id = $1`, [a.id])).rows).toEqual(rows.rows);
    await ctx.close();
  }, 180_000);

  it('a project is made, sent, worked on by the (dry) worker and listed; another creator cannot reach it; the server runs as service_role', async () => {
    const a = made[0];
    const b = await makeUser('b');
    const creatorA = (await owner.query(`select id from public.creators where user_id = $1`, [a.id])).rows[0].id;
    const give = await purchaseCredits(owner, { creatorId: creatorA, microCredits: 500_000_000, hasPaidPlan: true, verified: true, idempotencyKey: `web-remote-${randomUUID()}` }, { env: SETTINGS });
    expect(give.ok).toBe(true);
    const ctxA = await browser!.newContext({ baseURL: appUrl });
    const pa = await ctxA.newPage();
    await signIn(pa, a.email, a.password);
    await pa.getByLabel('Describe the video').fill('A remote test: a plan for a lighthouse film.');
    await pa.getByLabel('A plan first, to check before the video').check();
    await pa.getByRole('button', { name: 'Start' }).click();
    await pa.waitForURL(/\/projects\/[0-9a-f-]{36}$/, { timeout: 60_000 });
    const projectId = pa.url().split('/').pop()!;
    expect((await owner.query(`select creator_id from public.projects where id = $1`, [projectId])).rows[0].creator_id).toBe(creatorA);
    await expect.poll(() => pa.locator('[data-outcome=intermediate]').count(), { timeout: 90_000 }).toBe(1);
    await pa.goto('/');
    expect(await pa.locator('[data-testid=projects] li').count()).toBe(1);
    expect(await pa.locator('[data-testid=state]').first().textContent()).toBe('Waiting for you');

    const ctxB = await browser!.newContext({ baseURL: appUrl });
    const pb = await ctxB.newPage();
    await signIn(pb, b.email, b.password);
    expect((await pageFetch(pb, `/api/projects/${projectId}`)).status).toBe(404);
    expect((await pageFetch(pb, `/api/projects/${projectId}/send`, { json: { kind: 'notes', text: 'hijack', wants: 'video' } })).status).toBe(404);
    expect((await pageFetch(pb, '/api/projects')).json.projects).toEqual([]);
    expect((await pb.goto(`/projects/${projectId}`))!.status()).toBe(404);
    // A request without our Origin is refused even with B's session.
    const cookie = (await ctxB.cookies(appUrl)).map((c) => `${c.name}=${c.value}`).join('; ');
    expect((await fetch(`${appUrl}/api/projects`, { method: 'POST', headers: { cookie }, body: new FormData() })).status).toBe(403);
    await ctxA.close();
    await ctxB.close();

    // The web server's own pool (web/server/db.ts) on the real pooler: the session is postgres, the role service_role.
    const saved = { ...process.env };
    Object.assign(process.env, { DATABASE_URL: cfg().db, SUPABASE_URL: cfg().url, SUPABASE_PUBLISHABLE_KEY: cfg().publishable, APP_ORIGIN: appUrl, PROJECT_STORE_DIR: tmp, SCREENING_URL: 'http://127.0.0.1:9', SCREENING_SECRET: 'x'.repeat(32), MEDIA_LINK_SECRET: 'y'.repeat(32) });
    try {
      const { pool } = await import('../web/server/db');
      const p = pool();
      const who = await p.query(`select current_user, session_user`);
      expect(who.rows[0]).toEqual({ current_user: 'service_role', session_user: 'postgres' });
      await p.end();
    } finally {
      process.env = saved;
    }
    expect(scrub(logs.join(''))).not.toContain(cfg().secret);
  }, 240_000);

  it('REQ-PROD-41 on the real Auth: a reset link (made by the Auth admin API, no email sent) signs in once and sets the new password; the same link used again, or one replaced by a newer link, is refused plainly', async () => {
    const u = await makeUser('reset');
    // A recovery link exactly as the emailed one would carry it, without sending any email (admin generate_link).
    const link = async () => {
      const r = await admin('/auth/v1/admin/generate_link', { method: 'POST', body: { type: 'recovery', email: u.email } });
      if (r.status !== 200) throw new Error(`generate_link failed: HTTP ${r.status}`);
      const hashed = r.body?.hashed_token ?? r.body?.properties?.hashed_token;
      if (typeof hashed !== 'string' || !hashed) throw new Error('generate_link gave no hashed token');
      return hashed as string;
    };
    const ctx = await browser!.newContext({ baseURL: appUrl });
    const page = await ctx.newPage();

    // A link replaced by a newer one (Auth keeps one recovery token per user): the older one no longer works.
    const older = await link();
    const token = await link();
    const stale = await fetch(`${appUrl}/auth/callback?token_hash=${encodeURIComponent(older)}&type=recovery`, { redirect: 'manual' });
    expect(stale.status).toBe(303);
    const staleTo = new URL(stale.headers.get('location')!, appUrl);
    console.log(`replaced link: ${staleTo.pathname}?${scrub(staleTo.searchParams.toString())}`);
    expect(staleTo.pathname).toBe('/auth/error');
    expect(staleTo.searchParams.get('for')).toBe('reset');

    // The link itself: signed in for the reset, the new password set through the page, then it is the password.
    await page.goto(`/auth/callback?token_hash=${encodeURIComponent(token)}&type=recovery`);
    await page.waitForURL(/\/reset-password$/, { timeout: 30_000 });
    const fresh = `${randomBytes(12).toString('base64url')}A1`;
    await page.getByLabel(/^New password/).fill(fresh);
    await page.getByRole('button', { name: 'Save the new password' }).click();
    await page.waitForURL(`${appUrl}/`, { timeout: 30_000 });
    await page.getByRole('button', { name: 'Sign out' }).click();
    await page.waitForURL(/\/sign-in/);
    // The old password no longer signs in; the new one does.
    const old = await fetch(`${appUrl}/auth/sign-in`, { method: 'POST', headers: { origin: appUrl, 'content-type': 'application/json' }, body: JSON.stringify({ email: u.email, password: u.password }) });
    expect(old.status).toBe(400);
    expect((await old.json()).error).toBe('The email or password is not right.');
    await signIn(page, u.email, fresh);
    u.password = fresh;

    // The same link used again: refused, and the page says so plainly and offers a new link.
    const again = await ctx.newPage();
    await again.goto(`/auth/callback?token_hash=${encodeURIComponent(token)}&type=recovery`);
    await again.waitForURL(/\/auth\/error/, { timeout: 30_000 });
    const code = new URL(again.url()).searchParams.get('code');
    console.log(`reused link: code ${scrub(code ?? '')}`);
    expect(await again.getByRole('alert').first().textContent()).toContain('This link has expired or was already used.');
    expect(await again.getByRole('button', { name: 'Email me a link' }).count()).toBe(1);
    await ctx.close();
    expect(scrub(logs.join(''))).not.toContain(cfg().secret);
  }, 180_000);

  it('PROJECT_STORE=supabase: the worker keeps the video in the private bucket; the page links it through a Supabase signed link, counted for its creator', async () => {
    const a = made[0];
    const creatorA = (await owner.query(`select id from public.creators where user_id = $1`, [a.id])).rows[0].id;
    const projectId = (await owner.query(`select id from public.projects where creator_id = $1`, [creatorA])).rows[0].id;
    const ctx = await browser!.newContext({ baseURL: appUrl });
    const page = await ctx.newPage();
    await signIn(page, a.email, a.password);
    const sent = await pageFetch(page, `/api/projects/${projectId}/send`, { json: { kind: 'notes', text: 'Now the video, please.', wants: 'video' } });
    expect(sent.status).toBe(200);
    await expect.poll(async () => (await owner.query(`select count(*)::int as n from public.project_files where project_id = $1 and kind = 'video' and deleted_at is null`, [projectId])).rows[0].n, { timeout: 120_000 }).toBe(1);
    await expect.poll(async () => (await owner.query(`select status from public.projects where id = $1`, [projectId])).rows[0].status, { timeout: 60_000 }).toBe('awaiting_input');
    const kept = (await owner.query(`select storage_key, sha256, bytes from public.project_files where project_id = $1 and kind = 'video' and deleted_at is null`, [projectId])).rows[0];
    // in the bucket, not in the local folder the processes were also given
    const store = new SupabaseProjectStore({ url: cfg().url, secretKey: cfg().secret, bucket: BUCKET });
    expect(await store.has(kept.storage_key)).toBe(true);
    expect(fs.readdirSync(path.join(tmp, 'store'))).toEqual([]);

    const v = (await pageFetch(page, `/api/projects/${projectId}`)).json.video;
    expect(v.url.startsWith(`${cfg().url}/storage/v1/object/sign/${BUCKET}/`)).toBe(true);
    const ttl = Date.parse(v.expiresAt) - Date.now();
    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(900_000);
    // it plays (a range) and downloads, without our keys or a session: the kept bytes
    const ranged = await fetch(v.url, { headers: { range: 'bytes=0-99' } });
    expect(ranged.status).toBe(206);
    expect((await ranged.arrayBuffer()).byteLength).toBe(100);
    const whole = Buffer.from(await (await fetch(v.url)).arrayBuffer());
    expect(createHash('sha256').update(whole).digest('hex')).toBe(kept.sha256);
    const dl = await fetch(v.downloadUrl);
    expect(dl.status).toBe(200);
    expect(dl.headers.get('content-disposition') ?? '').toMatch(/attachment/);
    await dl.arrayBuffer();
    // counted for its creator (one row per link handed out; the page's polls reuse the link)
    const counted = (await owner.query(`select count(*)::int as n, sum(bytes)::bigint as b from public.project_media_links where creator_id = $1 and project_id = $2`, [creatorA, projectId])).rows[0];
    expect(counted.n).toBeGreaterThanOrEqual(1);
    expect(Number(counted.b)).toBe(Number(kept.bytes) * counted.n);
    // the page itself plays it
    await page.goto(`/projects/${projectId}`);
    const video = page.locator('[data-testid=video] video');
    await expect.poll(() => video.evaluate((el: HTMLVideoElement) => el.readyState), { timeout: 30_000 }).toBeGreaterThanOrEqual(1);
    await ctx.close();
    expect(scrub(logs.join(''))).not.toContain(cfg().secret);
  }, 300_000);
});
