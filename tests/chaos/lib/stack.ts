// The stack under test, every program a separate process as it would run in production, on this machine, spending
// nothing:
//   web        the BUILT web app (web/, `next start`, its own build folder .next-chaos)
//   worker-a,
//   worker-b   two copies of tools/worker/run-worker.ts in its REAL mode (not --dry): lib/gateway (the billing proxy,
//              inside the worker, as the code has it), the Agent SDK runner, the real voice tool, the renderer
//              (WORKER_RENDERER=standin by default; `sandbox` for the Docker render scenarios)
//   scheduler  tools/ops/run-scheduler.ts
// in front of them: the local Postgres through the suite's TCP proxy (tests/chaos/lib/dbproxy.ts), one listener per
// program, on a database of the run's own; "Supabase" (the auth and storage stand-ins at one address); and stand-ins
// for Anthropic's API (tests/chaos/lib/model-standin.ts), ElevenLabs (voice-standin.ts) and Stripe
// (tests/helpers/stripe-standin.ts). Every Node program is started with tests/chaos/bin/preload.mjs (the network guard
// and the model's address; tools/worker has no setting for the latter).
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { purchaseCredits } from '../../../lib/credits';
import { SupabaseProjectStore } from '../../../lib/projects';
import { createLedgerTestDb, type LedgerTestDb } from '../../helpers/ledger-db';
import { STANDIN_PUBLISHABLE_KEY } from '../../helpers/auth-standin';
import { StripeStandIn } from '../../helpers/stripe-standin';
import { buildIsFresh, ensureBuilt, sourcesHash, SETTINGS, STRIPE_SETTINGS, PLAN_PRICE, PACKS, WEB } from '../../helpers/web-app';
import { DbProxy } from './dbproxy';
import { startModelStandIn, type ModelStandIn } from './model-standin';
import { startVoiceStandIn, type VoiceStandIn } from './voice-standin';
import { startSupabaseStandIn, type SupabaseStandIn } from './supabase-standin';
import { ManagedProc, type ProcEvent } from './proc';
import { startFaultProxy, type FaultProxy } from './faultproxy';

export const ROOT = fileURLToPath(new URL('../../..', import.meta.url));
export const PRELOAD = fileURLToPath(new URL('../bin/preload.mjs', import.meta.url));
/** The web app's build folders of the suite: one per version of its sources, `.next-chaos-<hash>`. */
export const WEB_DIST_PREFIX = '.next-chaos-';

/**
 * Builds the web app for the sources as they are, into its own folder, unless built already. Other agents edit web/
 * while the suite runs: if the sources as they are do not build, the last good build of the suite is served and the run
 * says so (`note`). Old folders beyond the three newest are removed.
 */
export function webBuild(): { dist: string; note: string | null } {
  const lock = path.join(WEB, '.next-chaos-lock');
  for (let i = 0; i < 1200; i++) {
    try { fs.writeFileSync(lock, String(process.pid), { flag: 'wx' }); break; } catch {
      try { const pid = Number(fs.readFileSync(lock, 'utf8')); process.kill(pid, 0); } catch { fs.rmSync(lock, { force: true }); continue; }
      execFileSync('sleep', ['0.5']);
    }
  }
  try {
    const dist = `${WEB_DIST_PREFIX}${sourcesHash().slice(0, 12)}`;
    if (buildIsFresh(dist, {}, { anyEnv: true })) return { dist, note: null };
    try {
      ensureBuilt(false, {}, dist, { anyEnv: true });
      prune(dist);
      return { dist, note: null };
    } catch (e) {
      fs.rmSync(path.join(WEB, dist), { recursive: true, force: true });
      const good = goodBuilds();
      if (!good.length) throw e;
      return { dist: good[0], note: `the web app's sources as they are do not build (${String((e as Error).message).split('\n').find((l) => /error/i.test(l))?.slice(0, 200) ?? 'build failed'}): served the suite's last good build ${good[0]}` };
    }
  } finally {
    fs.rmSync(lock, { force: true });
  }
}

function goodBuilds(): string[] {
  return fs.readdirSync(WEB).filter((d) => d.startsWith(WEB_DIST_PREFIX) && fs.existsSync(path.join(WEB, d, 'BUILD_ID')) && fs.existsSync(path.join(WEB, d, 'vf-build-stamp.json')))
    .sort((a, b) => fs.statSync(path.join(WEB, b, 'BUILD_ID')).mtimeMs - fs.statSync(path.join(WEB, a, 'BUILD_ID')).mtimeMs);
}

function prune(keep: string): void {
  for (const d of goodBuilds().slice(3)) if (d !== keep) fs.rmSync(path.join(WEB, d), { recursive: true, force: true });
}
export const MODEL = 'claude-haiku-5-5';
export const BUCKET = 'chaos-projects';
/** The price of a character of voice in the stack, millionths of a dollar (a test value). */
export const VOICE_PER_CHAR = 100;
/** Every program and container the suite starts is named with this. */
export const PREFIX = 'vfchaos';

export interface StackOptions {
  seed: number;
  label: string;
  workers?: number;
  /** WORKER_RENDERER for the workers. */
  renderer?: 'standin' | 'sandbox';
  /** Extra settings for every program. */
  env?: Record<string, string>;
  /** Programs whose wall clock the suite may move (tests/chaos/bin/preload.mjs, CHAOS_CLOCK_FILE). */
  clockFor?: string[];
  /** How long the supervisor waits before restarting a program that ended by itself. */
  restartAfterMs?: number;
}

export interface Alert { id: number; kind: string; detail: Record<string, unknown>; created_at: Date }

/** Every run this process started (the last test checks that nothing of them is left). */
export const startedRuns: string[] = [];

export class Stack {
  readonly runId: string;
  readonly runDir: string;
  readonly events: ProcEvent[] = [];
  readonly procs = new Map<string, ManagedProc>();
  db!: LedgerTestDb;
  appRole = '';
  appPassword = '';
  dbName = '';
  proxy!: DbProxy;
  model!: ModelStandIn;
  voice!: VoiceStandIn;
  supabase!: SupabaseStandIn;
  stripe!: StripeStandIn;
  /** Stripe as the web app reaches it: through a fault layer. */
  stripeFaults!: FaultProxy;
  alertSink!: http.Server;
  readonly delivered: { at: number; body: unknown }[] = [];
  appOrigin = '';
  screeningSecret = randomBytes(24).toString('hex');
  readonly startedAt = Date.now();
  /** The web build served, and why it is not the current sources' (if so). */
  webDist = '';
  webNote: string | null = null;
  workerNames: string[] = [];
  /** The outcome of a project's last turn that is its normal end: a video, or (docker script) the plan after a draft. */
  normalOutcomes: string[] = ['video'];
  private screeningPorts = new Map<string, number>();

  constructor(readonly o: StackOptions) {
    this.runId = `${PREFIX}-${o.label.replace(/[^a-z0-9]/gi, '').toLowerCase().slice(0, 24)}-${o.seed}-${randomBytes(3).toString('hex')}`;
    this.runDir = path.join(os.tmpdir(), this.runId);
    startedRuns.push(this.runId);
    fs.mkdirSync(path.join(this.runDir, 'logs'), { recursive: true });
  }

  proc(name: string): ManagedProc { const p = this.procs.get(name); if (!p) throw new Error(`no program ${name}`); return p; }
  get workers(): ManagedProc[] { return this.workerNames.map((n) => this.proc(n)); }
  clockFile(name: string): string { return path.join(this.runDir, `clock-${name}`); }

  /** Moves a program's wall clock by `ms` (only for programs named in clockFor). */
  setClock(name: string, ms: number): void { fs.writeFileSync(this.clockFile(name), String(Math.round(ms))); }

  async start(): Promise<void> {
    const built = webBuild();
    this.webDist = built.dist;
    this.webNote = built.note;
    this.db = await createLedgerTestDb(`chaos${this.o.label}`.slice(0, 20), { poolSize: 10 });
    this.dbName = new URL(this.db.url).pathname.slice(1);
    this.appRole = `vfchaos_app_${randomBytes(4).toString('hex')}`;
    this.appPassword = randomBytes(12).toString('hex');
    await this.db.pool.query(`create role ${this.appRole} login noinherit password '${this.appPassword}'`);
    await this.db.pool.query(`grant service_role to ${this.appRole}`);
    await this.db.pool.query(`grant connect on database ${this.dbName} to ${this.appRole}`);
    const admin = new URL(process.env.DATABASE_URL as string);
    this.proxy = new DbProxy({ host: admin.hostname, port: Number(admin.port || 5432) });

    this.model = await startModelStandIn(MODEL);
    if (this.o.renderer === 'sandbox') { this.model.script = 'docker'; this.normalOutcomes = ['intermediate']; }
    this.voice = await startVoiceStandIn();
    this.supabase = await startSupabaseStandIn();
    await SupabaseProjectStore.ensurePrivateBucket({ url: this.supabase.url, secretKey: this.supabase.storage.secret, bucket: BUCKET }, { fileSizeLimit: 52_428_800 });
    this.stripe = new StripeStandIn();
    await this.stripe.start();
    this.stripe.addPrice({ id: PLAN_PRICE, unit_amount: 1900, currency: 'usd', recurring: true });
    for (const p of PACKS) this.stripe.addPrice({ id: p.priceId, unit_amount: p.priceCents, currency: p.currency, recurring: false });
    this.stripeFaults = await startFaultProxy(this.stripe.url);
    this.alertSink = http.createServer((req, res) => {
      let raw = '';
      req.on('data', (c) => (raw += c));
      req.on('end', () => { let body: unknown = raw; try { body = JSON.parse(raw); } catch { /* text */ } this.delivered.push({ at: Date.now(), body }); res.writeHead(200); res.end('{}'); });
    });
    await new Promise<void>((r) => this.alertSink.listen(0, '127.0.0.1', r));

    const n = this.o.workers ?? 2;
    this.workerNames = Array.from({ length: n }, (_, i) => `worker-${String.fromCharCode(97 + i)}`);
    for (const w of this.workerNames) this.screeningPorts.set(w, await freePort());
    for (const name of ['web', 'scheduler', ...this.workerNames]) await this.proxy.listen(name);
    for (const name of this.o.clockFor ?? []) this.setClock(name, 0);

    for (const w of this.workerNames) this.procs.set(w, new ManagedProc(this.workerSpec(w), this.events));
    this.procs.set('scheduler', new ManagedProc(this.schedulerSpec(), this.events));
    const webPort = await freePort();
    this.appOrigin = `http://127.0.0.1:${webPort}`;
    this.procs.set('web', new ManagedProc(this.webSpec(webPort), this.events));
    await Promise.all(this.workerNames.map((w) => this.proc(w).start()));
    await this.proc('scheduler').start();
    await this.proc('web').start();
    for (let i = 0; i < 50; i++) { try { await fetch(`${this.appOrigin}/sign-in`); break; } catch { await sleep(200); } }
  }

  dbUrlFor(name: string): string {
    const u = new URL(this.db.url);
    u.hostname = '127.0.0.1';
    u.port = String(this.proxy.port(name));
    u.username = this.appRole;
    u.password = this.appPassword;
    return u.toString();
  }

  private base(name: string): Record<string, string> {
    const tmp = path.join(this.runDir, 'tmp', name);
    fs.mkdirSync(tmp, { recursive: true });
    return {
      PATH: process.env.PATH ?? '', HOME: path.join(this.runDir, 'home'), LANG: 'C.UTF-8', TMPDIR: tmp,
      CHAOS_RUN: this.runId, CHAOS_PROC: name,
      ...((this.o.clockFor ?? []).includes(name) ? { CHAOS_CLOCK_FILE: this.clockFile(name) } : {}),
    };
  }

  private storeEnv(): Record<string, string> {
    return { PROJECT_STORE: 'supabase', SUPABASE_URL: this.supabase.url, SUPABASE_SERVICE_ROLE_KEY: this.supabase.storage.secret, PROJECT_STORE_BUCKET: BUCKET };
  }

  /** The product settings every program shares (test values, none a product decision). */
  shared(): Record<string, string> {
    return {
      ...SETTINGS, ...STRIPE_SETTINGS,
      PROJECT_LEASE_MS: '8000',
      CREDIT_COVERS_USD_MICROS: SETTINGS.CREDIT_COVERS_USD_MICROS,
      OPEN_MODEL_CALL_ALERT_MINUTES: '1',
      ...(this.o.env ?? {}),
    };
  }

  private workerSpec(name: string) {
    const dataDir = path.join(this.runDir, name);
    fs.mkdirSync(path.join(this.runDir, 'home'), { recursive: true });
    const renderer = this.o.renderer ?? 'standin';
    return {
      name, command: process.execPath,
      args: ['--import', 'tsx', '--import', PRELOAD, path.join(ROOT, 'tools', 'worker', 'run-worker.ts')],
      cwd: ROOT,
      env: {
        ...this.base(name), ...this.shared(), ...this.storeEnv(),
        DATABASE_URL: this.dbUrlFor(name), WORKER_DATA_DIR: dataDir,
        SCREENING_SECRET: this.screeningSecret, SCREENING_PORT: String(this.screeningPorts.get(name)),
        CHAOS_MODEL_URL: this.model.url,
        ANTHROPIC_API_KEY: 'sk-ant-chaos-stand-in-not-a-key-000000000000',
        ELEVENLABS_API_KEY: 'chaos-stand-in-not-a-key', ELEVENLABS_BASE_URL: this.voice.url,
        AGENT_MAX_OUTPUT_TOKENS: '4096',
        VOICE_MODEL: 'chaos-voice-model', VOICE_ID: 'chaos-voice', VOICE_USD_MICROS_PER_CHARACTER: String(VOICE_PER_CHAR),
        VOICE_RETRIES: '1', VOICE_MAX_CHARACTERS: '500', VOICE_REQUEST_TIMEOUT_MS: '20000',
        WORKER_RENDERER: renderer, WORKER_STOP_GRACE_MS: '15000',
        ...(renderer === 'sandbox' ? this.renderEnv() : {}),
        ...(this.o.env ?? {}),
      },
      ready: /WORKER READY (\d+)/, readyMs: 90_000,
      restartAfterMs: this.o.restartAfterMs ?? 2000,
      logFile: path.join(this.runDir, 'logs', `${name}.log`),
    };
  }

  /** The software renderer in Docker, kept small; containers named with the suite's prefix. */
  renderEnv(): Record<string, string> {
    return {
      RENDER_MODE: 'sandbox', RENDER_BLOCK_SECONDS: '10', MIN_VIDEO_SECONDS: '1', MAX_VIDEO_SECONDS: '90',
      JOB_RENDER_CPUS: '4', JOB_RENDER_MEMORY_MB: '4096', RENDER_CONCURRENCY: '2', DRAFT_SCALE: '0.25', DRAFT_FPS: '8', RENDER_USD_MICROS_PER_SECOND: '100', LOOK_MAX_FRAMES: '4',
      RENDER_MAX_CONCURRENT: '2', RENDER_SLOTS: 'database', RENDER_SLOT_LEASE_SECONDS: '30', RENDER_SLOT_POLL_MS: '500',
      RENDER_CARD_LOCK_DIR: path.join(this.runDir, 'cardlocks'), JOB_CONTAINER_PREFIX: `${PREFIX}-${this.runId.slice(-6)}-`,
      WORKER_IMAGE: 'viralfarm-worker:test', JOB_HOST: 'docker',
    };
  }

  private schedulerSpec() {
    return {
      name: 'scheduler', command: process.execPath,
      args: ['--import', 'tsx', '--import', PRELOAD, path.join(ROOT, 'tools', 'ops', 'run-scheduler.ts')],
      cwd: ROOT,
      env: {
        ...this.base('scheduler'), ...this.shared(), ...this.storeEnv(),
        DATABASE_URL: this.dbUrlFor('scheduler'),
        SCHEDULER_POLL_MS: '500', SCHEDULER_STOP_GRACE_MS: '10000',
        ALERT_WEBHOOK_URL: `http://127.0.0.1:${(this.alertSink.address() as net.AddressInfo).port}/alerts`,
        DELIVER_ALERTS_INTERVAL_SECONDS: '2', CHARGE_PENDING_INTERVAL_SECONDS: '5', RAISE_OPEN_MODEL_CALLS_INTERVAL_SECONDS: '5',
        EXPIRE_PURCHASES_INTERVAL_SECONDS: '30', EXPIRE_LEASES_INTERVAL_SECONDS: '10', SWEEP_STALE_JOBS_INTERVAL_SECONDS: '30',
        SWEEP_PROJECT_STRAYS_INTERVAL_SECONDS: '10', PURGE_DELETED_PROJECT_FILES_INTERVAL_SECONDS: '10',
        ALERT_RETRY_BASE_SECONDS: '1', ALERT_RETRY_MAX_SECONDS: '5',
      },
      ready: /scheduler started/, readyMs: 60_000,
      restartAfterMs: this.o.restartAfterMs ?? 2000,
      logFile: path.join(this.runDir, 'logs', 'scheduler.log'),
    };
  }

  private webSpec(port: number) {
    return {
      name: 'web', command: process.execPath,
      args: ['--import', PRELOAD, path.join(ROOT, 'web', 'node_modules', 'next', 'dist', 'bin', 'next'), 'start', '-p', String(port), '-H', '127.0.0.1'],
      cwd: path.join(ROOT, 'web'),
      env: {
        ...this.base('web'), ...this.shared(), ...this.storeEnv(),
        NEXT_TELEMETRY_DISABLED: '1', VF_WEB_DIST_DIR: this.webDist,
        DATABASE_URL: this.dbUrlFor('web'),
        SUPABASE_PUBLISHABLE_KEY: STANDIN_PUBLISHABLE_KEY,
        // The app names ONE screening service: worker-a's (two workers cannot share one port on a machine).
        SCREENING_URL: `http://127.0.0.1:${this.screeningPorts.get(this.workerNames[0])}`,
        SCREENING_SECRET: this.screeningSecret,
        MEDIA_LINK_SECRET: randomBytes(24).toString('hex'),
        VF_TEST_STRIPE_API_BASE: this.stripeFaults.url,
        APP_ORIGIN: `http://127.0.0.1:${port}`,
      },
      ready: /Ready in|started server|Local:/, readyMs: 90_000,
      restartAfterMs: this.o.restartAfterMs ?? 2000,
      logFile: path.join(this.runDir, 'logs', 'web.log'),
    };
  }

  async give(creatorId: string, credits: number, key = `chaos-${randomBytes(8).toString('hex')}`): Promise<void> {
    const r = await purchaseCredits(this.db.pool, { creatorId, microCredits: credits * 1_000_000, hasPaidPlan: true, verified: true, idempotencyKey: key }, { env: this.shared() });
    if (!r.ok) throw new Error(`credits not given: ${r.reason}`);
  }

  async alerts(sinceMs = this.startedAt): Promise<Alert[]> {
    const { rows } = await this.db.pool.query(`select id, kind, detail, created_at from public.alerts where created_at >= to_timestamp($1 / 1000.0) - interval '5 seconds' order by id`, [sinceMs]);
    return rows as Alert[];
  }

  /** Every line any program wrote that the network guard refused. */
  guardBlocks(): string[] {
    const out: string[] = [];
    for (const p of this.procs.values()) for (const l of p.lines) if (l.includes('CHAOS NETWORK GUARD BLOCKED')) out.push(`${p.spec.name}: ${l}`);
    return out;
  }

  /** Stops everything, removes every process and container of this run, drops the database. Safe twice. */
  async close(o: { keepDir?: boolean } = {}): Promise<void> {
    await Promise.all([...this.procs.values()].map((p) => p.stop(8000).catch(() => {})));
    for (const p of this.procs.values()) p.close();
    await killLeftovers(this.runId, this.allPids());
    await removeContainers(this.runId);
    await Promise.all([
      this.proxy?.close().catch(() => {}), this.model?.close().catch(() => {}), this.voice?.close().catch(() => {}),
      this.supabase?.close().catch(() => {}), this.stripe?.stop().catch(() => {}), this.stripeFaults?.close().catch(() => {}),
      this.alertSink ? new Promise<void>((r) => this.alertSink.close(() => r())) : Promise.resolve(),
    ]);
    if (this.db) {
      await this.db.drop().catch(() => {});
      const a = new pg.Client({ connectionString: process.env.DATABASE_URL });
      await a.connect();
      try { await a.query(`drop role if exists ${this.appRole}`); } finally { await a.end(); }
    }
    if (!o.keepDir) fs.rmSync(this.runDir, { recursive: true, force: true });
  }

  allPids(): number[] { return [...this.procs.values()].flatMap((p) => p.pids); }
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => { const p = (s.address() as net.AddressInfo).port; s.close(() => resolve(p)); });
  });
}

// ---------------------------------------------------------------------------------------------------
// Processes and containers of a run
// ---------------------------------------------------------------------------------------------------

export interface ProcInfo { pid: number; cmd: string; why: string }

/** Processes of this user that belong to the run: CHAOS_RUN in their environment, a working folder under the run's,
 * or an Agent SDK program whose owner (VIRALFARM_AGENT_OWNER) is one of the run's program pids. */
export function runProcesses(runId: string, ownerPids: number[]): ProcInfo[] {
  const out: ProcInfo[] = [];
  const runDir = path.join(os.tmpdir(), runId);
  const uid = process.getuid?.();
  for (const d of fs.readdirSync('/proc')) {
    if (!/^\d+$/.test(d)) continue;
    const pid = Number(d);
    if (pid === process.pid) continue;
    try {
      if (uid !== undefined && fs.statSync(`/proc/${d}`).uid !== uid) continue;
      const env = fs.readFileSync(`/proc/${d}/environ`, 'utf8');
      const cmd = fs.readFileSync(`/proc/${d}/cmdline`, 'utf8').split('\0').join(' ').slice(0, 200);
      let why = '';
      if (env.includes(`CHAOS_RUN=${runId}`)) why = 'env';
      else {
        const m = /(?:^|\0)VIRALFARM_AGENT_OWNER=[^/\0]+\/(\d+)\//.exec(env);
        if (m && ownerPids.includes(Number(m[1]))) why = 'agent-owner';
        else {
          let cwd = '';
          try { cwd = fs.readlinkSync(`/proc/${d}/cwd`); } catch { /* gone */ }
          if (cwd.startsWith(runDir)) why = 'cwd';
        }
      }
      if (why) out.push({ pid, cmd, why });
    } catch { /* gone, or not ours */ }
  }
  return out;
}

export async function killLeftovers(runId: string, ownerPids: number[]): Promise<ProcInfo[]> {
  const found = runProcesses(runId, ownerPids);
  for (const p of found) { try { process.kill(p.pid, 'SIGCONT'); process.kill(p.pid, 'SIGKILL'); } catch { /* gone */ } }
  return found;
}

import { execFile } from 'node:child_process';
const execP = (cmd: string, args: string[]) => new Promise<string>((resolve) => execFile(cmd, args, { timeout: 30_000 }, (_e, out) => resolve(String(out ?? ''))));

/** Containers of this run (named with its prefix). */
export async function runContainers(runId: string): Promise<string[]> {
  const out = await execP('docker', ['ps', '-a', '--format', '{{.Names}}', '--filter', `name=${PREFIX}-${runId.slice(-6)}`]);
  return out.split('\n').map((s) => s.trim()).filter(Boolean);
}

export async function removeContainers(runId: string): Promise<string[]> {
  const names = await runContainers(runId);
  for (const n of names) await execP('docker', ['rm', '-f', n]);
  return names;
}
