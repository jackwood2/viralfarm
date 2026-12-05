// The worker process for the creator web app (web/): the web app only reads and writes through the back-end modules;
// the work itself is done here. Wired as tools/studio/server.ts wires the parts (lib/credits on Postgres, lib/gateway,
// lib/screening, lib/projects' worker loop, lib/runner's Agent SDK runner, lib/voice, the renderer), configured from the
// environment, on the same database as the web app.
//
//   node --import tsx tools/worker/run-worker.ts --dry   # scripted model, stand-in voice and renderer: spends nothing
//   node --import tsx tools/worker/run-worker.ts         # REAL: Anthropic and ElevenLabs, charged to creators' credits
//
// What it runs:
//   - lib/projects' ProjectWorker loop (every creator's projects), with the runner wrapped so a creator can STOP a turn:
//     the web app sends pg_notify('viralfarm_stop', <projectId>) (SHIM: lib/projects has no stop operation).
//   - the screening service the web app calls (POST /screen on 127.0.0.1:SCREENING_PORT, bearer SCREENING_SECRET):
//     lib/screening's GatewayScreener through this process's gateway, so only this process holds the model key.
//   - the sweep that carries a project paused for credits on by itself once credits arrive (REQ-PROD-63, 77): a
//     project paused, whose creator received credits (a grant, a purchase or a refund) after the pause and whose
//     balance is above zero, is sent a resume (lib/projects' sendInput).
// Not run here: lib/ops' scheduler (tools/ops/run-scheduler.ts, its own process); the command container (lib/commands).
//
// Settings (environment): DATABASE_URL (or SUPABASE_DB_URL); PROJECT_STORE_DIR (shared with the web app);
// WORKER_DATA_DIR (workspaces, scratch, the gateway's spill file; default tmp/worker); SCREENING_PORT (default 4790);
// SCREENING_SECRET (32+ characters, the same as the web app's); lib/runner's (AGENT_MODEL, LOW_CREDITS_THRESHOLD,
// AGENT_*), lib/screening's (SCREEN_MODEL), lib/credits' and lib/projects' settings; for a real run also
// ANTHROPIC_API_KEY, ELEVENLABS_API_KEY, AGENT_MAX_OUTPUT_TOKENS and lib/voice's VOICE_*; WORKER_RENDERER (standin,
// sandbox, sandbox-gpu, local-gpu-test-only; real runs only, default sandbox).
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { timingSafeEqual } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import pg from 'pg';
import { balance, CreditsCharger } from '../../lib/credits';
import { createGateway } from '../../lib/gateway';
import {
  FfmpegMedia, LocalDirProjectStore, PostgresSessionRecordStore, ProjectWorker, ScreeningUnavailable, sendInput,
  type Runner, type RunTurnInput, type RunTurnResult, type Screener, type TurnHooks,
} from '../../lib/projects';
import { createSdkRunner, StandInViewer, StandInVoice, type FrameViewer, type Renderer, type VoiceTool } from '../../lib/runner';
import { GatewayScreener } from '../../lib/screening';
import { ElevenLabsVoice } from '../../lib/voice';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../..');

/** The same text web/server/constants.ts shows and recognises. */
export const STOPPED_MESSAGE = 'You stopped the work. What was made so far is saved. Send a message to carry on, or ask for something else.';
export const STOP_CHANNEL = 'viralfarm_stop';
const DB_ROLE = 'service_role';

const SECRET_NAMES = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ELEVENLABS_API_KEY', 'SCREENING_SECRET', 'DATABASE_URL', 'SUPABASE_DB_URL'];
let SECRETS: string[] = [];
const scrub = (s: string) => { let out = s; for (const k of SECRETS) if (k) out = out.split(k).join('[redacted]'); return out; };
const log = (e: Record<string, unknown>) => {
  let line: string;
  try { line = JSON.stringify({ t: new Date().toISOString(), component: 'worker', ...e }); } catch { line = JSON.stringify({ t: new Date().toISOString(), event: String(e.event) }); }
  process.stdout.write(scrub(line) + '\n');
};

/** A pg Client that runs `set role service_role` as part of connecting (Supabase's pooler ignores a role option). */
class ServiceRoleClient extends pg.Client {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  connect(callback?: any): any {
    const done = super.connect().then(() => super.query(`set role ${DB_ROLE}`)).then(() => this);
    if (callback) {
      done.then((c) => callback(null, c), (e: Error) => callback(e));
      return undefined;
    }
    return done;
  }
}

function sslFor(url: string): pg.ClientConfig['ssl'] {
  const host = new URL(url).hostname;
  return host === '127.0.0.1' || host === 'localhost' || host === '::1' ? undefined : { rejectUnauthorized: false };
}

export function servicePool(url: string, max: number): pg.Pool {
  return new pg.Pool({ connectionString: url, ssl: sslFor(url), max, Client: ServiceRoleClient as unknown as typeof pg.Client });
}

// ---------------------------------------------------------------------------------------------------
// Stopping a turn (SHIM until lib/projects has a stop operation)
// ---------------------------------------------------------------------------------------------------

/**
 * Wraps the runner: a stop request for a project aborts its running turn (the runner ends the run credential at once
 * and winds the SDK down), and the turn is reported as failed, NOT ours, with STOPPED_MESSAGE: lib/projects then saves
 * what was made, records the message for the creator, raises nothing to the team, and lets the creator send again. A
 * request for a project not running yet (queued) is kept for ten minutes and stops its next turn as it starts.
 */
export class StoppableRunner implements Runner {
  private readonly running = new Map<string, { ac: AbortController; stopped: boolean }>();
  private readonly pending = new Map<string, number>();
  constructor(private readonly inner: Runner, private readonly keepMs = 10 * 60_000) {}

  requestStop(projectId: string): void {
    const r = this.running.get(projectId);
    if (r) {
      r.stopped = true;
      r.ac.abort(new Error('stopped by the creator'));
      log({ event: 'turn.stop_requested', projectId, running: true });
      return;
    }
    this.pending.set(projectId, Date.now());
    log({ event: 'turn.stop_requested', projectId, running: false });
  }

  async runTurn(input: RunTurnInput, hooks: TurnHooks): Promise<RunTurnResult> {
    const now = Date.now();
    for (const [p, at] of this.pending) if (now - at > this.keepMs) this.pending.delete(p);
    const ac = new AbortController();
    const entry = { ac, stopped: false };
    const onOuter = () => ac.abort(input.signal.reason);
    if (input.signal.aborted) ac.abort(input.signal.reason);
    else input.signal.addEventListener('abort', onOuter, { once: true });
    if (this.pending.delete(input.projectId)) {
      entry.stopped = true;
      ac.abort(new Error('stopped by the creator'));
    }
    this.running.set(input.projectId, entry);
    try {
      const r = await this.inner.runTurn({ ...input, signal: ac.signal }, hooks);
      if (entry.stopped && !input.signal.aborted && r.outcome.kind === 'failed') {
        return { sessionId: r.sessionId || input.sessionId || '', outcome: { kind: 'failed', reason: STOPPED_MESSAGE, ours: false }, savePoints: r.savePoints };
      }
      return r;
    } finally {
      input.signal.removeEventListener('abort', onOuter);
      if (this.running.get(input.projectId) === entry) this.running.delete(input.projectId);
    }
  }
}

/** Listens for stop requests on its own connection (LISTEN needs one session), reconnecting if it drops. */
export async function listenForStops(url: string, runner: StoppableRunner, signal: AbortSignal): Promise<void> {
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
  while (!signal.aborted) {
    const c = new ServiceRoleClient({ connectionString: url, ssl: sslFor(url) });
    try {
      await c.connect();
      await c.query(`listen ${STOP_CHANNEL}`);
      log({ event: 'stop.listening' });
      await new Promise<void>((resolve) => {
        c.on('notification', (n) => { if (n.channel === STOP_CHANNEL && n.payload && uuid.test(n.payload)) runner.requestStop(n.payload); });
        c.on('error', () => resolve());
        c.on('end', () => resolve());
        signal.addEventListener('abort', () => resolve(), { once: true });
      });
    } catch (e) {
      log({ event: 'stop.listen_failed', error: String((e as Error)?.message ?? e).slice(0, 200) });
    } finally {
      await c.end().catch(() => {});
    }
    if (!signal.aborted) await new Promise((r) => setTimeout(r, 2000));
  }
}

// ---------------------------------------------------------------------------------------------------
// Carrying on after credits arrive (REQ-PROD-63, 77)
// ---------------------------------------------------------------------------------------------------

const NO_SCREENING: Screener = { screen: async () => { throw new ScreeningUnavailable('a resume is not screened'); } };

export async function resumeFundedProjects(pool: pg.Pool, store: LocalDirProjectStore | import('../../lib/projects').ProjectStore, env: Record<string, string | undefined>): Promise<string[]> {
  const { rows } = await pool.query(
    `select p.id, p.creator_id from public.projects p
      where p.status = 'paused_no_credits'
        and exists (
          select 1 from public.credit_entries e
           where e.creator_id = p.creator_id and e.micro_credits > 0 and e.kind in ('plan_grant', 'purchase', 'refund')
             and e.created_at > coalesce((select max(t.ended_at) from public.project_turns t where t.project_id = p.id), p.updated_at))
      order by p.updated_at limit 50`,
  );
  const resumed: string[] = [];
  for (const r of rows) {
    if ((await balance(pool, r.creator_id, { env })) <= 0) continue;
    try {
      const a = await sendInput({ db: pool, store, screener: NO_SCREENING, env }, { projectId: r.id, creatorId: r.creator_id, input: { kind: 'resume' } });
      if (a.ok) { resumed.push(r.id); log({ event: 'project.resumed_after_credits', projectId: r.id }); }
    } catch (e) {
      log({ event: 'project.resume_failed', projectId: r.id, error: String((e as Error)?.message ?? e).slice(0, 200) });
    }
  }
  return resumed;
}

// ---------------------------------------------------------------------------------------------------
// The screening service for the web app
// ---------------------------------------------------------------------------------------------------

export function screeningServer(screener: Screener, secret: string, scratch: string): http.Server {
  const want = Buffer.from(`Bearer ${secret}`);
  return http.createServer((req, res) => {
    const answer = (status: number, body: unknown) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
    const got = Buffer.from(String(req.headers.authorization ?? ''));
    if (req.method !== 'POST' || req.url !== '/screen' || got.length !== want.length || !timingSafeEqual(got, want)) { req.resume(); return answer(403, { error: 'refused' }); }
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (c: Buffer) => { size += c.length; if (size <= 80 * 1024 * 1024) chunks.push(c); });
    req.on('end', async () => {
      if (size > 80 * 1024 * 1024) return answer(413, { error: 'too large' });
      let dir: string | null = null;
      try {
        const b = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { projectId: string; creatorId: string; inputId: string; texts: string[]; images: { id: string; ext: string; base64: string }[] };
        dir = fs.mkdtempSync(path.join(scratch, 'screen-'));
        const images = (b.images ?? []).map((i) => {
          if (!/^[0-9a-f-]{36}$/.test(i.id) || !/^(png|jpg|jpeg|gif|webp)$/.test(i.ext)) throw new Error('bad image');
          const p = path.join(dir!, `${i.id}.${i.ext}`);
          fs.writeFileSync(p, Buffer.from(i.base64, 'base64'));
          return { id: i.id, path: p };
        });
        const v = await screener.screen({ projectId: b.projectId, creatorId: b.creatorId, inputId: b.inputId, texts: b.texts, images });
        answer(200, v);
      } catch (e) {
        if (e instanceof ScreeningUnavailable) return answer(200, { unavailable: e.code });
        log({ event: 'screening.failed', error: String((e as Error)?.message ?? e).slice(0, 300) });
        answer(200, { unavailable: 'failed' });
      } finally {
        if (dir) fs.rmSync(dir, { recursive: true, force: true });
      }
    });
  });
}

// ---------------------------------------------------------------------------------------------------
// Tools: the renderer, the frame viewer, the voice
// ---------------------------------------------------------------------------------------------------

async function buildTools(dry: boolean, pool: pg.Pool, env: Record<string, string>, elevenLabsKey: string): Promise<{ renderer: Renderer; viewer: FrameViewer; voice: VoiceTool; label: string }> {
  if (dry) {
    // tools/studio's playable stand-in: a short test picture made by ffmpeg, so the page's player and downloads work.
    const { PlayableStandInRenderer } = await import('../studio/tools');
    return { renderer: new PlayableStandInRenderer(), viewer: new StandInViewer(), voice: new StandInVoice(0), label: 'dry: stand-in renderer and voice' };
  }
  const choice = process.env.WORKER_RENDERER?.trim() || 'sandbox';
  let renderer: Renderer;
  let viewer: FrameViewer;
  if (choice === 'standin') {
    const { PlayableStandInRenderer } = await import('../studio/tools');
    renderer = new PlayableStandInRenderer();
    viewer = new StandInViewer();
  } else {
    const mod = (await import(pathToFileURL(path.join(ROOT, 'lib', 'render', 'index.ts')).href)) as { createRenderTools: (x: unknown) => { renderer: Renderer; viewer: FrameViewer } };
    const made = mod.createRenderTools({ db: pool, env, log: (e: unknown) => log({ event: 'render', ...(e as object) }) });
    renderer = made.renderer;
    viewer = made.viewer;
  }
  const voice = new ElevenLabsVoice({ db: pool, env: { ...env, ELEVENLABS_API_KEY: elevenLabsKey } });
  return { renderer, viewer, voice, label: `real: renderer ${choice}, ElevenLabs voice` };
}

// ---------------------------------------------------------------------------------------------------

async function main(): Promise<void> {
  const dry = process.argv.includes('--dry');
  const dbUrl = process.env.DATABASE_URL?.trim() || process.env.SUPABASE_DB_URL?.trim();
  const storeDir = process.env.PROJECT_STORE_DIR?.trim();
  const secret = process.env.SCREENING_SECRET?.trim() ?? '';
  const anthropicKey = process.env.ANTHROPIC_API_KEY?.trim() ?? '';
  const elevenLabsKey = process.env.ELEVENLABS_API_KEY?.trim() ?? '';
  SECRETS = [secret, anthropicKey, elevenLabsKey, dbUrl ?? ''].filter((s) => s.length >= 8);
  for (const n of SECRET_NAMES) delete process.env[n];
  const missing = [!dbUrl && 'DATABASE_URL', !storeDir && 'PROJECT_STORE_DIR', secret.length < 32 && 'SCREENING_SECRET (32+ characters)', !process.env.AGENT_MODEL && 'AGENT_MODEL', !process.env.SCREEN_MODEL && 'SCREEN_MODEL']
    .concat(dry ? [] : [!anthropicKey && 'ANTHROPIC_API_KEY', !elevenLabsKey && 'ELEVENLABS_API_KEY', !process.env.AGENT_MAX_OUTPUT_TOKENS && 'AGENT_MAX_OUTPUT_TOKENS'])
    .filter(Boolean);
  if (missing.length) { process.stderr.write(`refusing to start: not set: ${missing.join(', ')}\n`); process.exit(2); }

  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined) env[k] = v;
  const dataDir = path.resolve(process.env.WORKER_DATA_DIR?.trim() || path.join(ROOT, 'tmp', 'worker'));
  for (const d of ['work', 'scratch']) fs.mkdirSync(path.join(dataDir, d), { recursive: true });

  const pool = servicePool(dbUrl!, Number(process.env.WORKER_DB_POOL_MAX ?? 16) || 16);
  pool.on('error', (e) => log({ event: 'db_error', error: e.message }));
  const who = (await pool.query(`select current_user`)).rows[0].current_user;
  if (who !== DB_ROLE) throw new Error(`the database role is ${who}, not ${DB_ROLE}`);

  let upstreamUrl = 'https://api.anthropic.com';
  let providerKey = anthropicKey;
  let closeUpstream = async () => {};
  if (dry) {
    const { startDryModel } = await import('../studio/dry');
    const m = await startDryModel(env.AGENT_MODEL);
    upstreamUrl = m.upstream.url;
    providerKey = 'dry-run-placeholder-not-a-key';
    closeUpstream = () => m.upstream.close();
  }
  const gw = createGateway({
    upstreamBaseUrl: upstreamUrl, providerApiKey: providerKey, charger: new CreditsCharger(pool, { env }),
    log: (e) => log({ src: 'gateway', ...e }),
    spillFile: path.join(dataDir, 'gateway-spill.jsonl'),
  });
  providerKey = '';
  await gw.replaySpill();
  const gatewayUrl = (await gw.listen(0, '127.0.0.1')).url;

  const tools = await buildTools(dry, pool, env, elevenLabsKey);
  const store = new LocalDirProjectStore(path.resolve(storeDir!));
  const sessions = new PostgresSessionRecordStore(pool);
  const inner = createSdkRunner({
    gateway: gw, sessions,
    tools: { renderer: tools.renderer, voice: tools.voice, viewer: tools.viewer, balanceOf: (c) => balance(pool, c, { env }) },
    settings: env, scratchDir: path.join(dataDir, 'scratch'),
    baseEnv: { PATH: process.env.PATH, LANG: 'C.UTF-8' },
    log: (e) => log({ src: 'runner', ...(e as unknown as Record<string, unknown>) }),
  });
  const runner = new StoppableRunner(inner);
  const worker = new ProjectWorker({
    pool, store, runner, sessions, workRoot: path.join(dataDir, 'work'), workerId: `worker-${os.hostname()}-${process.pid}`,
    frames: new FfmpegMedia(), env, log: (e) => log({ src: 'projects', ...e }),
  });

  const stop = new AbortController();
  const screener = new GatewayScreener({ gateway: gw, gatewayUrl, env });
  const server = screeningServer(screener, secret, path.join(dataDir, 'scratch'));
  const port = Number(process.env.SCREENING_PORT ?? 4790);
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', () => resolve()); });

  const listening = listenForStops(dbUrl!, runner, stop.signal);
  const loop = worker.loop({ signal: stop.signal, idleMs: 400 });
  const sweep = (async () => {
    while (!stop.signal.aborted) {
      try { await resumeFundedProjects(pool, store, env); } catch (e) { log({ event: 'resume_sweep_failed', error: String((e as Error)?.message ?? e).slice(0, 200) }); }
      await new Promise((r) => setTimeout(r, 3000));
    }
  })();
  log({ event: 'ready', mode: dry ? 'dry' : 'REAL (spends money)', tools: tools.label, screening: `127.0.0.1:${(server.address() as { port: number }).port}` });
  process.stdout.write(`WORKER READY ${(server.address() as { port: number }).port}\n`);

  let stopping = false;
  const shutdown = async (sig: string) => {
    if (stopping) return;
    stopping = true;
    log({ event: 'stopping', signal: sig });
    stop.abort();
    server.close();
    await Promise.race([Promise.all([loop, sweep, listening]), new Promise((r) => setTimeout(r, 5000))]);
    await gw.close({ graceMs: 2000 }).catch(() => {});
    await closeUpstream().catch(() => {});
    await pool.end().catch(() => {});
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main().catch((e) => {
    process.stderr.write(`worker failed: ${scrub(String((e as Error)?.stack ?? e))}\n`);
    process.exit(1);
  });
}
