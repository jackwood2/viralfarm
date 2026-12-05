// Harness for the web app's tests (tests/req-prod-38 ... 41, 73 ... 77, req-tech-91, 92): the BUILT app (web/, `next
// start`) on a throwaway local database (tests/helpers/ledger-db.ts: the Supabase shim and every migration), with
//   - Supabase Auth played by tests/helpers/auth-standin.ts (what it fakes is listed there),
//   - Stripe played by tests/helpers/stripe-standin.ts (only its own fake key can be pointed at it: web/server/payments.ts),
//   - the worker (tools/worker/run-worker.ts) in --dry mode: tools/studio's scripted model and the stand-in voice and
//     renderer, so nothing is spent,
//   - Chrome through playwright-core (the installed Google Chrome, as engine/tools/page.mjs launches it).
// The app and the worker log in to Postgres as a role made for the test that is NOINHERIT and only a member of
// service_role: it can do nothing itself, so every query that works ran after `set role service_role` (REQ-TECH-91).
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright-core';
import { purchaseCredits } from '../../lib/credits';
import { createLedgerTestDb, type LedgerTestDb } from './ledger-db';
import { AuthStandIn, STANDIN_PUBLISHABLE_KEY } from './auth-standin';
import { StripeStandIn, STANDIN_KEY } from './stripe-standin';

export const ROOT = fileURLToPath(new URL('../..', import.meta.url));
export const WEB = path.join(ROOT, 'web');

/** Test values only; none is a product decision (as tools/studio/example.env). */
export const SETTINGS: Record<string, string> = {
  AGENT_MODEL: 'claude-haiku-5-5',
  SCREEN_MODEL: 'claude-haiku-5-5',
  LOW_CREDITS_THRESHOLD: '20',
  AGENT_MAX_TURNS: '40',
  CREDIT_COVERS_USD_MICROS: '500',
  CREDITS_PER_USD: '1000',
  PLAN_MONTHLY_CREDITS: '20000',
  FREE_TIER_CREDITS: '0',
  ROLLOVER_CAP_CREDITS: '5000',
  BOUGHT_CREDITS_MONTHS: '12',
  REFERENCE_MAX_PIXELS: '1000000',
  REFERENCE_MAX_COUNT: '3',
  CODE_MAX_FILES: '50',
  CODE_MAX_FILE_BYTES: '262144',
  CODE_MAX_TOTAL_BYTES: '1048576',
  VOICE_MAX_FILES: '8',
  VOICE_MAX_FILE_BYTES: '20000000',
  VIDEO_MAX_BYTES: '200000000',
  PROJECT_LEASE_MS: '60000',
  MEDIA_LINK_SECONDS: '300',
};

export const PLAN_PRICE = 'price_plan_webtest';
export const PACKS = [{ key: 'small', credits: 5_000, priceCents: 500, currency: 'usd', priceId: 'price_pack_small_webtest' }];
export const WHSEC = 'whsec_webTestSigningSecretOnly';

export const STRIPE_SETTINGS: Record<string, string> = {
  STRIPE_SECRET_KEY: STANDIN_KEY,
  STRIPE_WEBHOOK_SECRET: WHSEC,
  STRIPE_PLAN_PRICE_ID: PLAN_PRICE,
  PLAN_PRICE_CENTS: '1900',
  PLAN_CURRENCY: 'usd',
  CREDIT_PACKS: JSON.stringify(PACKS),
};

/** Builds web/ (next build) unless the build is newer than every source file of web/ and lib/. */
export function ensureBuilt(force = false, extraEnv: Record<string, string> = {}): void {
  const id = path.join(WEB, '.next', 'BUILD_ID');
  if (!force && fs.existsSync(id)) {
    const built = fs.statSync(id).mtimeMs;
    const newer = (dir: string): boolean => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        if (e.name === 'node_modules' || e.name === '.next' || e.name.startsWith('.')) continue;
        const p = path.join(dir, e.name);
        if (e.isDirectory() ? newer(p) : fs.statSync(p).mtimeMs > built) return true;
      }
      return false;
    };
    if (!newer(WEB) && !newer(path.join(ROOT, 'lib'))) return;
  }
  execFileSync(process.execPath, [path.join(WEB, 'node_modules', 'next', 'dist', 'bin', 'next'), 'build'], {
    cwd: WEB, stdio: 'pipe', env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? os.tmpdir(), NEXT_TELEMETRY_DISABLED: '1', ...extraEnv }, timeout: 600_000,
  });
}

function waitForLine(child: ChildProcess, re: RegExp, ms: number, what: string): Promise<RegExpMatchArray> {
  return new Promise((resolve, reject) => {
    let buf = '';
    const t = setTimeout(() => reject(new Error(`${what} did not start in ${ms} ms:\n${buf.slice(-3000)}`)), ms);
    const on = (d: Buffer) => {
      buf += d.toString();
      const m = buf.match(re);
      if (m) { clearTimeout(t); resolve(m); }
    };
    child.stdout?.on('data', on);
    child.stderr?.on('data', on);
    child.once('exit', (code) => { clearTimeout(t); reject(new Error(`${what} exited (${code}):\n${buf.slice(-3000)}`)); });
  });
}

export interface WebApp {
  url: string;
  db: LedgerTestDb;
  /** The login role the app and the worker use (NOINHERIT, member of service_role only). */
  appRole: string;
  appDbUrl: string;
  auth: AuthStandIn;
  stripe: StripeStandIn;
  storeDir: string;
  env: Record<string, string>;
  browser: Browser;
  appLog: string[];
  workerLog: string[];
  context(): Promise<BrowserContext>;
  /** A confirmed user made in the stand-in, signed in through the sign-in page. Returns the page and ids. */
  signedIn(email?: string, password?: string): Promise<{ page: Page; context: BrowserContext; userId: string; creatorId: string; email: string; password: string }>;
  creatorIdOf(userId: string): Promise<string | null>;
  give(creatorId: string, credits: number): Promise<void>;
  /** Stops and starts the worker (to hold work queued, for one). */
  stopWorker(): Promise<void>;
  startWorker(): Promise<void>;
  close(): Promise<void>;
}

export interface WebAppOptions {
  worker?: 'dry' | 'none';
  env?: Record<string, string>;
  /** Skip the build check (a test that built the app itself). */
  noBuild?: boolean;
}

export async function startWebApp(label: string, o: WebAppOptions = {}): Promise<WebApp> {
  if (!o.noBuild) ensureBuilt();
  const db = await createLedgerTestDb(label, { poolSize: 6 });
  const appRole = `vf_web_${label.replace(/[^a-z0-9]/gi, '').toLowerCase()}_${randomBytes(4).toString('hex')}`;
  const pw = randomBytes(12).toString('hex');
  const dbName = new URL(db.url).pathname.slice(1);
  await db.pool.query(`create role ${appRole} login noinherit password '${pw}'`);
  await db.pool.query(`grant service_role to ${appRole}`);
  await db.pool.query(`grant connect on database ${dbName} to ${appRole}`);
  const u = new URL(db.url);
  u.username = appRole;
  u.password = pw;
  const appDbUrl = u.toString();

  const auth = new AuthStandIn();
  await auth.start();
  const stripe = new StripeStandIn();
  await stripe.start();
  stripe.addPrice({ id: PLAN_PRICE, unit_amount: 1900, currency: 'usd', recurring: true });
  for (const p of PACKS) stripe.addPrice({ id: p.priceId, unit_amount: p.priceCents, currency: p.currency, recurring: false });

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), `vf-web-${label}-`));
  const storeDir = path.join(tmp, 'store');
  fs.mkdirSync(storeDir);
  const screeningSecret = randomBytes(24).toString('hex');
  const base = { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? tmp, LANG: 'C.UTF-8' };
  const shared = { ...SETTINGS, ...STRIPE_SETTINGS, ...(o.env ?? {}) };

  const appLog: string[] = [];
  const workerLog: string[] = [];
  let worker: ChildProcess | null = null;
  let screeningPort = 0;
  const workerEnv = { ...base, ...shared, DATABASE_URL: appDbUrl, PROJECT_STORE_DIR: storeDir, WORKER_DATA_DIR: path.join(tmp, 'worker'), SCREENING_SECRET: screeningSecret, SCREENING_PORT: '0' };
  const startWorker = async () => {
    const child = spawn(process.execPath, ['--import', 'tsx', path.join(ROOT, 'tools', 'worker', 'run-worker.ts'), '--dry'], { cwd: ROOT, env: { ...workerEnv, SCREENING_PORT: String(screeningPort) } });
    child.stdout?.on('data', (d) => workerLog.push(d.toString()));
    child.stderr?.on('data', (d) => workerLog.push(d.toString()));
    const m = await waitForLine(child, /WORKER READY (\d+)/, 60_000, 'the worker');
    screeningPort = Number(m[1]);
    worker = child;
  };
  const stopWorker = async () => {
    const w = worker;
    worker = null;
    if (!w || w.exitCode !== null) return;
    await new Promise<void>((r) => { w.once('exit', () => r()); w.kill('SIGTERM'); setTimeout(() => { w.kill('SIGKILL'); }, 8000); });
  };
  if (o.worker !== 'none') await startWorker();
  else screeningPort = 9; // nothing listens: screening fails, as when the worker is down

  const port = 0;
  const env: Record<string, string> = {
    ...base, ...shared,
    NEXT_TELEMETRY_DISABLED: '1',
    DATABASE_URL: appDbUrl,
    SUPABASE_URL: auth.url,
    SUPABASE_PUBLISHABLE_KEY: STANDIN_PUBLISHABLE_KEY,
    PROJECT_STORE_DIR: storeDir,
    SCREENING_URL: `http://127.0.0.1:${screeningPort}`,
    SCREENING_SECRET: screeningSecret,
    MEDIA_LINK_SECRET: randomBytes(24).toString('hex'),
    VF_TEST_STRIPE_API_BASE: stripe.url,
  };
  // The app's port must be known before it starts (APP_ORIGIN): take a free one.
  const free = await new Promise<number>((resolve) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => { const p = (s.address() as net.AddressInfo).port; s.close(() => resolve(p)); });
  });
  env.APP_ORIGIN = `http://127.0.0.1:${free}`;
  const app = spawn(process.execPath, [path.join(WEB, 'node_modules', 'next', 'dist', 'bin', 'next'), 'start', '-p', String(free || port), '-H', '127.0.0.1'], { cwd: WEB, env });
  app.stdout?.on('data', (d) => appLog.push(d.toString()));
  app.stderr?.on('data', (d) => appLog.push(d.toString()));
  await waitForLine(app, /Ready in|started server|Local:/, 60_000, 'the web app');
  const url = env.APP_ORIGIN;
  for (let i = 0; i < 50; i++) {
    try { await fetch(`${url}/sign-in`); break; } catch { await new Promise((r) => setTimeout(r, 200)); }
  }

  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  const contexts: BrowserContext[] = [];

  const h: WebApp = {
    url, db, appRole, appDbUrl, auth, stripe, storeDir, env, browser, appLog, workerLog,
    async context() {
      const c = await browser.newContext({ baseURL: url });
      contexts.push(c);
      return c;
    },
    async signedIn(email = `creator-${randomBytes(4).toString('hex')}@example.com`, password = `pw-${randomBytes(6).toString('hex')}`) {
      const user = auth.userByEmail(email) ?? auth.createUser(email, password);
      const context = await h.context();
      const page = await context.newPage();
      await page.goto('/sign-in');
      await page.getByLabel('Email', { exact: true }).fill(email);
      await page.getByLabel('Password', { exact: true }).fill(password);
      await page.getByRole('button', { name: 'Sign in', exact: true }).click();
      await page.waitForURL(`${url}/`);
      const creatorId = await h.creatorIdOf(user.id);
      if (!creatorId) throw new Error('no creator row after sign-in');
      return { page, context, userId: user.id, creatorId, email, password };
    },
    async creatorIdOf(userId) {
      const r = await db.pool.query(`select id from public.creators where user_id = $1`, [userId]);
      return r.rows[0]?.id ?? null;
    },
    async give(creatorId, credits) {
      const r = await purchaseCredits(db.pool, { creatorId, microCredits: credits * 1_000_000, hasPaidPlan: true, verified: true, idempotencyKey: `webtest-${randomBytes(8).toString('hex')}` }, { env: SETTINGS });
      if (!r.ok) throw new Error(`credits not given: ${r.reason}`);
    },
    stopWorker,
    startWorker,
    async close() {
      for (const c of contexts) await c.close().catch(() => {});
      await browser.close().catch(() => {});
      app.kill('SIGTERM');
      await stopWorker();
      await new Promise((r) => setTimeout(r, 300));
      app.kill('SIGKILL');
      await auth.stop();
      await stripe.stop();
      await db.drop();
      const admin = new pg.Client({ connectionString: process.env.DATABASE_URL });
      await admin.connect();
      try { await admin.query(`drop role if exists ${appRole}`); } finally { await admin.end(); }
      fs.rmSync(tmp, { recursive: true, force: true });
    },
  };
  return h;
}

/** Polls `fn` until it returns a truthy value or `ms` passes. */
export async function until<T>(fn: () => Promise<T>, ms = 30_000, every = 250): Promise<T> {
  const end = Date.now() + ms;
  let last: T;
  do {
    last = await fn();
    if (last) return last;
    await new Promise((r) => setTimeout(r, every));
  } while (Date.now() < end);
  return last;
}

/** A small PNG (a solid square), well formed. */
export function pngBytes(size = 32): Buffer {
  const out = path.join(os.tmpdir(), `vf-web-png-${randomBytes(4).toString('hex')}.png`);
  execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', `color=c=red:s=${size}x${size}`, '-frames:v', '1', out]);
  const b = fs.readFileSync(out);
  fs.rmSync(out, { force: true });
  return b;
}

/** A request made by the page itself (same origin: the browser adds Origin and the session cookie). */
export async function pageFetch(page: Page, url: string, init: { method?: string; json?: unknown; headers?: Record<string, string> } = {}): Promise<{ status: number; text: string; json: any }> {
  return page.evaluate(async ([u, i]) => {
    const r = await fetch(u as string, {
      method: (i as any).method ?? ((i as any).json !== undefined ? 'POST' : 'GET'),
      headers: { ...((i as any).json !== undefined ? { 'content-type': 'application/json' } : {}), ...((i as any).headers ?? {}) },
      body: (i as any).json !== undefined ? JSON.stringify((i as any).json) : undefined,
      credentials: 'same-origin',
      redirect: 'manual',
    });
    const text = await r.text();
    let json: unknown = null;
    try { json = JSON.parse(text); } catch { /* not JSON */ }
    return { status: r.status, text, json };
  }, [url, init] as const);
}

/** Starts a project through the page's own form route and waits for it to reach `status` (or one of them). */
export async function startProject(page: Page, h: WebApp, o: { text: string; wants: 'plan' | 'video'; pictures?: Buffer[] }): Promise<string> {
  const r = await page.evaluate(async ([text, wants, pics]) => {
    const f = new FormData();
    f.set('description', text as string);
    f.set('wants', wants as string);
    for (const b64 of pics as string[]) {
      const bin = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
      f.append('pictures', new File([bin], 'ref.png', { type: 'image/png' }));
    }
    const res = await fetch('/api/projects', { method: 'POST', body: f, credentials: 'same-origin' });
    return { status: res.status, body: await res.json() };
  }, [o.text, o.wants, (o.pictures ?? []).map((b) => b.toString('base64'))] as const);
  if (r.status !== 201 || !r.body.projectId) throw new Error(`project not started: ${r.status} ${JSON.stringify(r.body)}`);
  void h;
  return r.body.projectId as string;
}

export async function projectStatus(h: WebApp, projectId: string): Promise<string> {
  return (await h.db.pool.query(`select status from public.projects where id = $1`, [projectId])).rows[0]?.status;
}

/** Waits until the project's status is one of `want`. */
export async function waitStatus(h: WebApp, projectId: string, want: string[], ms = 60_000): Promise<string> {
  const s = await until(async () => { const v = await projectStatus(h, projectId); return want.includes(v) ? v : ''; }, ms, 200);
  if (!want.includes(s)) throw new Error(`project ${projectId} is ${await projectStatus(h, projectId)}, not ${want.join('/')}; worker log:\n${h.workerLog.join('').slice(-4000)}`);
  return s;
}
