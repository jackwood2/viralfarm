// The worker process for the creator web app (web/): the web app only reads and writes through the back-end modules;
// the work itself is done here. Wired as tools/studio/server.ts wires the parts (lib/credits on Postgres, lib/gateway,
// lib/screening, lib/projects' worker loop, lib/runner's Agent SDK runner, lib/voice, the renderer), configured from the
// environment, on the same database as the web app.
//
//   node --import tsx tools/worker/run-worker.ts --dry   # scripted model, stand-in voice and renderer: spends nothing
//   node --import tsx tools/worker/run-worker.ts         # REAL: Anthropic and ElevenLabs, charged to creators' credits
//
// What it runs:
//   - lib/projects' ProjectWorker loop (every creator's projects). A creator's stop (lib/projects' requestStop, from the
//     web app) is seen by the worker itself (it polls the running turn's stop request); a remake of an earlier version
//     (requestRemake) is rendered by the same render tool the agent uses (ProjectWorkerOptions.renderer).
//   - the screening service the web app calls (POST /screen on SCREENING_HOST:SCREENING_PORT, 127.0.0.1 by default, bearer SCREENING_SECRET):
//     lib/screening's GatewayScreener through this process's gateway, so only this process holds the model key.
//   - the sweep that carries a project paused for credits on by itself once credits arrive (REQ-PROD-63, 77): a
//     project paused, whose creator received credits (a grant, a purchase or a refund) after the pause and whose
//     balance is above zero, is sent a resume (lib/projects' sendInput). It goes through ALL such projects, 50 at a
//     time, in turn (a cursor that starts again at the beginning once it reaches the end), so none waits for ever.
//   - the Agent SDK's program of each turn ends when this process ends, however it ends; what an earlier worker left
//     running is swept at start (./agent-process.ts).
//   - a normal stop (SIGTERM, SIGINT): no new work is taken; each running turn goes on to its next save point, is
//     stopped there and handed over (lib/projects' ProjectWorker.drain: closed with nothing after its save lost, the
//     project queued again, so another worker carries the same conversation on at once: nothing is done or charged
//     twice); then the process ends. A turn that reaches no save point within WORKER_STOP_GRACE_MS (default 20000) is
//     left as it is when the process ends, as before: the next worker takes it up once its lease runs out, closes it as
//     crashed (raised to the team), and the work after its last save is done, and charged, again. Then the billing
//     proxy (lib/gateway) is closed: every request to the model still in flight is let finish and is charged, for up to
//     WORKER_PROXY_CLOSE_GRACE_MS (default 30000, the 30 s lib/gateway/README.md asks for; R-29 of
//     docs/DECISIONS-REVIEW.md: it was given 2 s). The same setting is the gateway's own closeGraceMs. So the host's
//     stop timeout must be at least WORKER_STOP_GRACE_MS + WORKER_PROXY_CLOSE_GRACE_MS (50 s with the defaults), plus a
//     margin; the host is not chosen yet (R-8).
// Not run here: lib/ops' scheduler (tools/ops/run-scheduler.ts, its own process). The command container (lib/commands)
// runs only with AGENT_COMMANDS=1.
//
// Settings (environment): DATABASE_URL (or SUPABASE_DB_URL; the pool is lib/db's servicePool: every statement as
// service_role); the store, the same as the web app's (lib/projects' projectStoreFromEnv): PROJECT_STORE=local with
// PROJECT_STORE_DIR (or PROJECT_STORE_DIR alone), or PROJECT_STORE=supabase with SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY
// and PROJECT_STORE_BUCKET;
// WORKER_DATA_DIR (workspaces, scratch, the gateway's spill file; default tmp/worker); SCREENING_PORT (default 4790); SCREENING_HOST (default 127.0.0.1; see readScreeningListener);
// SCREENING_SECRET (32+ characters, the same as the web app's); lib/runner's (AGENT_MODEL, LOW_CREDITS_THRESHOLD,
// AGENT_*), lib/screening's (SCREEN_MODEL), lib/credits' and lib/projects' settings; for a real run also
// ANTHROPIC_API_KEY, ELEVENLABS_API_KEY, AGENT_MAX_OUTPUT_TOKENS and lib/voice's VOICE_*; WORKER_RENDERER (standin,
// sandbox, sandbox-gpu, local-gpu-test-only; real runs only, default sandbox).
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import type pg from 'pg';
import { balance, CreditsCharger } from '../../lib/credits';
import { servicePool, SERVICE_ROLE, waitForDatabase } from '../../lib/db';
import { commandSessionsFromEnv } from '../../lib/commands';
import { createGateway } from '../../lib/gateway';
import { alertingProblemReporter, startHeartbeat } from '../../lib/ops';
import {
  FfmpegMedia, mayPass, PostgresSessionRecordStore, ProjectWorker, projectStoreFromEnv, ScreeningUnavailable, sendInput,
  type ProjectStore, type Screener,
} from '../../lib/projects';
import { createSdkRunner, StandInViewer, StandInVoice, type FrameViewer, type Renderer, type VoiceTool } from '../../lib/runner';
import { GatewayScreener } from '../../lib/screening';
import { ElevenLabsVoice } from '../../lib/voice';
import { spawnWithLifeline, sweepLeftovers } from './agent-process';
import { diskSweepEveryMs, sweepWorkerDisk } from './sweep-disk';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../..');

const SECRET_NAMES = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ELEVENLABS_API_KEY', 'SCREENING_SECRET', 'DATABASE_URL', 'SUPABASE_DB_URL', 'SUPABASE_SERVICE_ROLE_KEY'];
let SECRETS: string[] = [];
const scrub = (s: string) => { let out = s; for (const k of SECRETS) if (k) out = out.split(k).join('[redacted]'); return out; };
const log = (e: Record<string, unknown>) => {
  let line: string;
  try { line = JSON.stringify({ t: new Date().toISOString(), component: 'worker', ...e }); } catch { line = JSON.stringify({ t: new Date().toISOString(), event: String(e.event) }); }
  process.stdout.write(scrub(line) + '\n');
};

// ---------------------------------------------------------------------------------------------------
// Carrying on after credits arrive (REQ-PROD-63, 77)
// ---------------------------------------------------------------------------------------------------

const NO_SCREENING: Screener = { screen: async () => { throw new ScreeningUnavailable('a resume is not screened'); } };

/** Where the sweep goes on from: the last project it looked at, in (updated_at, id) order; null: from the start. */
export interface SweepCursor { after: { updatedAt: string; id: string } | null }
const defaultCursor: SweepCursor = { after: null };
/** How many paused projects one sweep looks at. */
export const SWEEP_PAGE = 50;

/**
 * One sweep: the next SWEEP_PAGE candidates after the cursor (oldest first), each resumed if its creator's balance is
 * above zero; the cursor moves past them, and back to the start when fewer than a page were left. A candidate whose
 * creator is still at or below zero no longer keeps the others waiting: the next sweep looks further on.
 */
export async function resumeFundedProjects(pool: pg.Pool, store: ProjectStore, env: Record<string, string | undefined>, cursor: SweepCursor = defaultCursor): Promise<string[]> {
  const after = cursor.after;
  const { rows } = await pool.query(
    `select p.id, p.creator_id, p.updated_at::text as ts from public.projects p
      where p.status = 'paused_no_credits'
        -- REQ-PROD-79: a blocked creator's work is not continued (the database refuses to queue it anyway).
        and coalesce((select b.action from public.creator_blocks b where b.creator_id = p.creator_id order by b.id desc limit 1), 'unblock') <> 'block'
        and ($1::timestamptz is null or (p.updated_at, p.id) > ($1::timestamptz, $2::uuid))
        and exists (
          select 1 from public.credit_entries e
           where e.creator_id = p.creator_id and e.micro_credits > 0 and e.kind in ('plan_grant', 'purchase', 'refund', 'plan_change', 'free_allowance')
             and e.created_at > coalesce((select max(t.ended_at) from public.project_turns t where t.project_id = p.id), p.updated_at))
      order by p.updated_at, p.id limit ${SWEEP_PAGE}`,
    [after?.updatedAt ?? null, after?.id ?? null],
  );
  // The time as Postgres' text (microseconds), not a JS Date (milliseconds), so the next page starts exactly after it.
  cursor.after = rows.length < SWEEP_PAGE ? null : { updatedAt: rows[rows.length - 1].ts as string, id: rows[rows.length - 1].id as string };
  const resumed: string[] = [];
  const balances = new Map<string, number>();
  for (const r of rows) {
    if (!balances.has(r.creator_id)) balances.set(r.creator_id, await balance(pool, r.creator_id, { env }));
    if ((balances.get(r.creator_id) ?? 0) <= 0) continue;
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

/** The worker's state; GET /health on the screening port answers only ok (ready) or not ok (any other state). */
export interface WorkerHealth { state: 'waiting_for_database' | 'starting' | 'ready' | 'database_failing' | 'stopping' }

/**
 * The screening listener's settings. It may face the internet (the web app on Vercel calls a public address, through
 * TLS in front of it), so everything is bounded. Every default a PLACEHOLDER:
 *   SCREENING_HOST (127.0.0.1): the listener's bind address; 0.0.0.0 or :: to take requests from outside (::1 allowed).
 *     It applies ONLY to this listener: the billing proxy always listens on 127.0.0.1.
 *   SCREENING_MAX_BODY_BYTES (64 MiB): the largest request body. One creator message: at most 8,000 characters of text
 *     and its reference pictures (REFERENCE_MAX_COUNT, 10 by default, each already reduced to REFERENCE_MAX_PIXELS),
 *     sent base64 (4/3 of their bytes) in JSON: ten pictures of up to about 4.5 MB each, plus overhead.
 *   SCREENING_RATE_PER_SOURCE_PER_MINUTE (120): requests from one source address in a minute (every request counts);
 *   SCREENING_RATE_PER_MINUTE (600): authenticated screening requests in all in a minute. Past either: 429.
 *   SCREENING_HEADERS_TIMEOUT_MS (10000), SCREENING_REQUEST_TIMEOUT_MS (120000): the time a client has to send its
 *     headers, and its whole request (64 MiB at about 0.5 MiB/s); past either the connection is cut.
 */
export interface ScreeningListener {
  host: string;
  maxBodyBytes: number;
  perSourcePerMinute: number;
  perMinute: number;
  headersTimeoutMs: number;
  requestTimeoutMs: number;
}

export function readScreeningListener(env: Record<string, string | undefined>): ScreeningListener {
  const host = env.SCREENING_HOST === undefined || env.SCREENING_HOST.trim() === '' ? '127.0.0.1' : env.SCREENING_HOST;
  if (!['127.0.0.1', '::1', '0.0.0.0', '::'].includes(host)) throw new Error('SCREENING_HOST must be 127.0.0.1 (the default), ::1, 0.0.0.0 or ::');
  const whole = (name: string, d: number, min: number, max: number) => {
    const raw = env[name]?.trim();
    if (!raw) return d;
    const n = Number(raw);
    if (!/^\d+$/.test(raw) || !Number.isSafeInteger(n) || n < min || n > max) throw new Error(`${name} must be a whole number from ${min} to ${max}`);
    return n;
  };
  return {
    host,
    maxBodyBytes: whole('SCREENING_MAX_BODY_BYTES', 64 * 1024 * 1024, 1024, 1024 * 1024 * 1024),
    perSourcePerMinute: whole('SCREENING_RATE_PER_SOURCE_PER_MINUTE', 120, 1, 1_000_000),
    perMinute: whole('SCREENING_RATE_PER_MINUTE', 600, 1, 10_000_000),
    headersTimeoutMs: whole('SCREENING_HEADERS_TIMEOUT_MS', 10_000, 1000, 600_000),
    requestTimeoutMs: whole('SCREENING_REQUEST_TIMEOUT_MS', 120_000, 1000, 3_600_000),
  };
}

/** Requests counted per fixed minute: per key, and in all. Old keys are dropped as minutes pass (bounded memory). */
class MinuteCounter {
  private minute = -1;
  private counts = new Map<string, number>();
  constructor(private readonly max: number) {}
  /** Counts one for `key`; false when it is over the limit this minute. */
  take(key: string, now = Date.now()): boolean {
    const m = Math.floor(now / 60_000);
    if (m !== this.minute) { this.minute = m; this.counts.clear(); }
    const n = (this.counts.get(key) ?? 0) + 1;
    this.counts.set(key, n);
    return n <= this.max;
  }
}

/**
 * The screening service for the web app: POST /screen (bearer SCREENING_SECRET) and GET /health (ok or not ok, no
 * detail); every other path 404. In this order, nothing of the body read before the last step: the path; the source's
 * rate (every request); /health answered; the bearer, compared in constant time (401, the body never read, the
 * connection closed); the global rate (authenticated requests); ready, else 503 (the web app tries another worker); the
 * declared length (413 before reading); the body read up to the bound (413 as soon as it passes). Nothing of a
 * request's content is logged: an error is logged by its kind only.
 */
export function screeningServer(screener: Screener, secret: string, scratch: string, health?: WorkerHealth, o: { limits?: ScreeningListener; log?: (e: Record<string, unknown>) => void } = {}): http.Server {
  const want = createHash('sha256').update(`Bearer ${secret}`).digest();
  const limits = o.limits ?? readScreeningListener({});
  const write = o.log ?? log;
  const perSource = new MinuteCounter(limits.perSourcePerMinute);
  const global = new MinuteCounter(limits.perMinute);
  // The time limits are given at creation: Node checks them on a timer started then (every second here).
  const server = http.createServer({ headersTimeout: limits.headersTimeoutMs, requestTimeout: limits.requestTimeoutMs, connectionsCheckingInterval: 1000 }, (req, res) => {
    const answer = (status: number, body: unknown, close = false) => {
      res.writeHead(status, { 'content-type': 'application/json', ...(close ? { connection: 'close' } : {}) });
      res.end(JSON.stringify(body));
    };
    // Refused before the body is read: the socket is closed after the answer, so nothing more is taken from it.
    const refuse = (status: number, error: string) => { res.once('finish', () => { if (!req.complete) req.socket.destroy(); }); answer(status, { error }, true); };
    const route = req.method === 'GET' && req.url === '/health' ? 'health' : req.method === 'POST' && req.url === '/screen' ? 'screen' : null;
    if (!route) return refuse(404, 'not found');
    if (!perSource.take(req.socket.remoteAddress ?? 'unknown')) return refuse(429, 'too many requests');
    if (route === 'health') { const ok = !health || health.state === 'ready'; res.once('finish', () => { if (!req.complete) req.socket.destroy(); }); return answer(ok ? 200 : 503, { ok }, true); }
    // The bearer: hashed to one length and compared in constant time, so neither its length nor its bytes leak by timing.
    const got = createHash('sha256').update(String(req.headers.authorization ?? '')).digest();
    if (!timingSafeEqual(got, want)) return refuse(401, 'unauthorized');
    if (!global.take('all')) return refuse(429, 'too many requests');
    if (health && health.state !== 'ready') return refuse(503, 'not ready');
    const declared = req.headers['content-length'] === undefined ? null : Number(req.headers['content-length']);
    if (declared !== null && (!Number.isSafeInteger(declared) || declared > limits.maxBodyBytes)) return refuse(413, 'too large');
    const chunks: Buffer[] = [];
    let size = 0;
    let over = false;
    req.on('data', (c: Buffer) => {
      if (over) return;
      size += c.length;
      if (size > limits.maxBodyBytes) { over = true; chunks.length = 0; return refuse(413, 'too large'); }
      chunks.push(c);
    });
    req.on('end', async () => {
      if (over) return;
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
        // Only the error's kind: its message may quote the request (a JSON parser's does) or the model's words.
        write({ event: 'screening.failed', error: e instanceof SyntaxError ? 'the request body is not JSON' : (e as Error)?.name ?? 'error' });
        answer(200, { unavailable: 'failed' });
      } finally {
        if (dir) fs.rmSync(dir, { recursive: true, force: true });
      }
    });
  });
  return server;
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
  const secret = process.env.SCREENING_SECRET?.trim() ?? '';
  const anthropicKey = process.env.ANTHROPIC_API_KEY?.trim() ?? '';
  const elevenLabsKey = process.env.ELEVENLABS_API_KEY?.trim() ?? '';
  SECRETS = [secret, anthropicKey, elevenLabsKey, dbUrl ?? '', process.env.SUPABASE_SERVICE_ROLE_KEY?.trim() ?? ''].filter((s) => s.length >= 8);
  // The store first (the Supabase store keeps the secret key itself), then every secret leaves the environment.
  let made: ReturnType<typeof projectStoreFromEnv>;
  try { made = projectStoreFromEnv(process.env); } catch (e) { process.stderr.write(`refusing to start: ${scrub(String((e as Error)?.message ?? e))}\n`); process.exit(2); }
  for (const n of SECRET_NAMES) delete process.env[n];
  const missing = [!dbUrl && 'DATABASE_URL', secret.length < 32 && 'SCREENING_SECRET (32+ characters)', !process.env.AGENT_MODEL && 'AGENT_MODEL', !process.env.SCREEN_MODEL && 'SCREEN_MODEL']
    .concat(dry ? [] : [!anthropicKey && 'ANTHROPIC_API_KEY', !elevenLabsKey && 'ELEVENLABS_API_KEY', !process.env.AGENT_MAX_OUTPUT_TOKENS && 'AGENT_MAX_OUTPUT_TOKENS'])
    .filter(Boolean);
  if (missing.length) { process.stderr.write(`refusing to start: not set: ${missing.join(', ')}\n`); process.exit(2); }

  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined) env[k] = v;
  const health: WorkerHealth = { state: 'starting' };
  let proxyGraceMs: number;
  try { proxyGraceMs = readProxyCloseGraceMs(process.env); } catch (e) { process.stderr.write(`refusing to start: ${(e as Error).message}\n`); process.exit(2); }
  let diskSweepEvery: number;
  try { diskSweepEvery = diskSweepEveryMs(process.env); } catch (e) { process.stderr.write(`refusing to start: ${(e as Error).message}\n`); process.exit(2); }
  let modelTimeouts: ReturnType<typeof readModelTimeouts>;
  let usageRecording: ReturnType<typeof readUsageRecording>;
  try { modelTimeouts = readModelTimeouts(process.env); usageRecording = readUsageRecording(process.env); modelUpstreamUrl(process.env); } catch (e) { process.stderr.write(`refusing to start: ${(e as Error).message}\n`); process.exit(2); }
  const graceRaw = process.env.WORKER_STOP_GRACE_MS?.trim();
  const stopGraceMs = graceRaw ? Number(graceRaw) : 20_000;
  if (!Number.isSafeInteger(stopGraceMs) || stopGraceMs < 0 || stopGraceMs > 3_600_000) { process.stderr.write('refusing to start: WORKER_STOP_GRACE_MS must be a whole number of milliseconds from 0 to 3600000\n'); process.exit(2); }
  // What an earlier worker on this machine left running (the Agent SDK's programs of a worker that was killed).
  const swept = sweepLeftovers();
  if (swept.length) log({ event: 'leftovers_swept', processes: swept.length });
  const dataDir = path.resolve(process.env.WORKER_DATA_DIR?.trim() || path.join(ROOT, 'tmp', 'worker'));
  for (const d of ['work', 'scratch']) fs.mkdirSync(path.join(dataDir, d), { recursive: true });

  // The screening service and the health reading listen from the start; until the worker is ready a screening request
  // is answered "unavailable" (the web app records the send as failed, nothing charged; the creator may send again).
  let realScreener: Screener | null = null;
  const deferredScreener: Screener = { screen: async (r) => { if (!realScreener) throw new ScreeningUnavailable('the worker is starting'); return realScreener.screen(r); } };
  // SCREENING_HOST may open this listener (and only this one) to other machines; the billing proxy stays on 127.0.0.1.
  let screeningListener: ScreeningListener;
  try { screeningListener = readScreeningListener(process.env); } catch (e) { process.stderr.write(`refusing to start: ${(e as Error).message}\n`); process.exit(2); }
  const server = screeningServer(deferredScreener, secret, path.join(dataDir, 'scratch'), health, { limits: screeningListener });
  const port = Number(process.env.SCREENING_PORT ?? 4790);
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(port, screeningListener.host, () => resolve()); });

  // lib/db's pool: every statement as service_role in its own transaction (`set local role`), nothing set for the session.
  // A connection that fails, idle or in use, is logged and never ends the process (lib/db's guardPool; chaos finding 1).
  const pool = servicePool(dbUrl!, { max: Number(process.env.WORKER_DB_POOL_MAX ?? 16) || 16, onConnectionError: (e) => log({ event: 'db_connection_failed', error: String(e?.message ?? e).slice(0, 200) }) });
  // Started while the database is down: wait for it, saying so (log, and GET /health on the screening port: not ok),
  // instead of ending (chaos finding 1).
  health.state = 'waiting_for_database';
  let who = '';
  for (;;) {
    await waitForDatabase(pool, { log: (e) => log({ ...e }) });
    // the database may go away again between the two: then wait again (a refusal of the role is not retried)
    try { who = (await pool.query(`select current_user`)).rows[0].current_user; break; } catch (e) { if (!mayPass(e)) throw e; }
  }
  health.state = 'starting';
  if (who !== SERVICE_ROLE) throw new Error(`the database role is ${who}, not ${SERVICE_ROLE}`);
  // Chaos finding 4: what crashed turns left on this disk (workspaces, the Agent SDK's scratch folders) is removed now,
  // and every WORKER_DISK_SWEEP_SECONDS; never what a live turn holds (./sweep-disk.ts).
  const sweepDisk = (minAgeMs?: number) => sweepWorkerDisk({ pool, dataDir, minAgeMs, log: (e) => log(e) })
    .catch((e) => log({ event: 'disk.sweep_failed', error: String((e as Error)?.message ?? e).slice(0, 200) }));
  await sweepDisk(0);
  const diskTimer = setInterval(() => void sweepDisk(), diskSweepEvery);
  diskTimer.unref();

  // MODEL_UPSTREAM_URL: where the billing proxy sends requests to the model (chaos finding 7: it was fixed outside --dry).
  // Default Anthropic's API; a test stand-in or a provider's regional address otherwise.
  let upstreamUrl = modelUpstreamUrl(process.env);
  let providerKey = anthropicKey;
  let closeUpstream = async () => {};
  if (dry) {
    const { startDryModel } = await import('../studio/dry');
    const m = await startDryModel(env.AGENT_MODEL);
    upstreamUrl = m.upstream.url;
    providerKey = 'dry-run-placeholder-not-a-key';
    closeUpstream = () => m.upstream.close();
  }
  // This process's heartbeat instance, also the billing proxy's name on every call it opens.
  const heartbeatInstance = `${os.hostname().replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 64)}/${process.pid}/${randomUUID().slice(0, 8)}`;
  const gw = createGateway({
    upstreamBaseUrl: upstreamUrl, providerApiKey: providerKey, charger: new CreditsCharger(pool, { env }),
    log: (e) => log({ src: 'gateway', ...e }),
    spillFile: path.join(dataDir, 'gateway-spill.jsonl'),
    // One setting for the proxy's grace at a stop, here and at shutdown (closeBillingProxy).
    closeGraceMs: proxyGraceMs,
    // Chaos finding 3: a hung provider is given up on in a time that fits a request to a model (readModelTimeouts).
    ...modelTimeouts,
    // REQ-PROD-58: each call names this proxy (the heartbeat's instance) and carries the usage seen so far, so a call left
    // open by this process's death is settled from it by the scheduler (lib/credits settleOpenModelCalls).
    instance: heartbeatInstance,
    ...usageRecording,
  });
  providerKey = '';
  await gw.replaySpill();
  const gatewayUrl = (await gw.listen(0, '127.0.0.1')).url;

  const tools = await buildTools(dry, pool, env, elevenLabsKey);
  const commands = commandSessionsFromEnv({ db: pool, env });
  const store = made.store;
  // the conversation's record: written in order, kept and retried while the database is away (chaos finding 2)
  const sessions = new PostgresSessionRecordStore(pool, { log: (e) => log({ src: 'record', ...e }), onAlertFailed: (d) => log({ event: 'session.alert_failed', ...d }) });
  const runner = createSdkRunner({
    gateway: gw, sessions,
    // REQ-PROD-81: the agent's report_problem tool and its instructions paragraph; each report is an alert of its own kind.
    tools: { renderer: tools.renderer, voice: tools.voice, viewer: tools.viewer, balanceOf: (c) => balance(pool, c, { env }), reporter: alertingProblemReporter(pool) },
    settings: env, scratchDir: path.join(dataDir, 'scratch'),
    baseEnv: { PATH: process.env.PATH, LANG: 'C.UTF-8' },
    log: (e) => log({ src: 'runner', ...(e as unknown as Record<string, unknown>) }),
    // The program ends when this worker ends, however it ends (./agent-process.ts).
    spawnClaudeCodeProcess: spawnWithLifeline,
  });
  const worker = new ProjectWorker({
    pool, store, runner, sessions, workRoot: path.join(dataDir, 'work'), workerId: `worker-${os.hostname()}-${process.pid}`,
    frames: new FfmpegMedia(), env, log: (e) => log({ src: 'projects', ...e }),
    // REQ-PROD-69: an earlier version made again is rendered by the same render tool (and charged as a render)
    renderer: tools.renderer,
    // REQ-PROD-72 / REQ-TECH-79: the agent's command container, only with AGENT_COMMANDS=1 (off by default; its settings:
    // lib/commands/README.md). Chaos finding 7: it was wired nowhere outside tests. The key is passed only when on, so a
    // worker without it gives each turn exactly what it gave before.
    ...(commands ? { commands } : {}),
  });

  const stop = new AbortController();
  realScreener = new GatewayScreener({ gateway: gw, gatewayUrl, env });
  health.state = 'ready';
  // The worker's heartbeat (chaos finding 5): turns running and what the billing proxy saw of the model provider in the
  // last minute; lib/ops' watch_programs turns a missing, dead or failing worker into alerts. A heartbeat that cannot be
  // written makes GET /health not ok until one is written again.
  const beat = startHeartbeat(pool, {
    program: 'worker', instance: heartbeatInstance,
    doing: () => ({ turns: worker.turnsRunning, model: gw.providerHealth(60_000) }),
    log: (e) => {
      log({ event: e.event, error: e.error });
      if (health.state === 'ready' || health.state === 'database_failing') health.state = e.event === 'heartbeat_failed' ? 'database_failing' : 'ready';
    },
  });

  const loop = worker.loop({ signal: stop.signal, idleMs: 400 });
  const sweep = (async () => {
    const cursor: SweepCursor = { after: null };
    while (!stop.signal.aborted) {
      try { await resumeFundedProjects(pool, store, env, cursor); } catch (e) { log({ event: 'resume_sweep_failed', error: String((e as Error)?.message ?? e).slice(0, 200) }); }
      await new Promise((r) => setTimeout(r, 3000));
    }
  })();
  log({ event: 'ready', mode: dry ? 'dry' : 'REAL (spends money)', store: process.env.PROJECT_STORE?.trim() || 'local', tools: tools.label, screening: `127.0.0.1:${(server.address() as { port: number }).port}` });
  process.stdout.write(`WORKER READY ${(server.address() as { port: number }).port}\n`);

  let stopping = false;
  const shutdown = async (sig: string) => {
    if (stopping) return;
    stopping = true;
    health.state = 'stopping';
    log({ event: 'stopping', signal: sig, graceMs: stopGraceMs });
    // No new work; each running turn is handed over at its next save point (lib/projects' drain).
    worker.drain();
    stop.abort();
    server.close();
    const ended = await Promise.race([Promise.all([loop, sweep]).then(() => true), new Promise<boolean>((r) => setTimeout(() => r(false), stopGraceMs))]);
    if (!ended) log({ event: 'stopping_with_turns_open', note: 'turns not at a save point within WORKER_STOP_GRACE_MS: the next worker takes them up after their lease' });
    await beat.stop(true);
    await closeBillingProxy(gw, proxyGraceMs, log);
    await closeUpstream().catch(() => {});
    await pool.end().catch(() => {});
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

/**
 * WORKER_PROXY_CLOSE_GRACE_MS: how long the billing proxy may take, at a normal stop, to let requests to the model in
 * flight finish and be charged. Default 30000 (lib/gateway/README.md: "Give a deploy at least that long before killing
 * the process"); a whole number of milliseconds from 0 to 600000.
 */
export function readProxyCloseGraceMs(env: Record<string, string | undefined>): number {
  const raw = env.WORKER_PROXY_CLOSE_GRACE_MS?.trim();
  if (!raw) return 30_000;
  const n = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(n) || n > 600_000) throw new Error('WORKER_PROXY_CLOSE_GRACE_MS must be a whole number of milliseconds from 0 to 600000');
  return n;
}

/**
 * MODEL_UPSTREAM_URL (chaos finding 7): the model provider's address for the billing proxy. Default
 * https://api.anthropic.com. http or https, no query or fragment (lib/gateway checks it again).
 */
export function modelUpstreamUrl(env: Record<string, string | undefined>): string {
  const raw = env.MODEL_UPSTREAM_URL?.trim();
  if (!raw) return 'https://api.anthropic.com';
  let u: URL;
  try { u = new URL(raw); } catch { throw new Error('MODEL_UPSTREAM_URL must be an http or https address'); }
  if ((u.protocol !== 'http:' && u.protocol !== 'https:') || u.search || u.hash) throw new Error('MODEL_UPSTREAM_URL must be an http or https address with no query or fragment');
  return raw.replace(/\/+$/, '');
}

/**
 * The billing proxy's limits on a silent provider (chaos finding 3), whole milliseconds; every default a PLACEHOLDER:
 *   MODEL_FIRST_BYTE_TIMEOUT_MS (60000): a streamed reply's headers (the Agent SDK streams; the headers come before the
 *     model's work, so a minute without them is a hung provider, not a long answer);
 *   MODEL_STREAM_STALL_MS (120000): silence inside a streamed reply (the stream carries ping events through pauses);
 *   MODEL_STALL_TIMEOUT_MS (600000): silence of a NON-streamed reply, which sends nothing until it is complete;
 *   MODEL_SLOW_MS (5000): headers later than this count as slow in the provider's health (lib/ops' alerts). For a streamed
 *     reply the headers come with `message_start`, before the first token: this is the time to first token, which for an
 *     interactive agent is slow at a few seconds (20 s, the first placeholder, let a provider taking 6 s before every
 *     reply go untold: the chaos scenario model-slow). An alert needs PROVIDER_SLOW_PERCENT of at least
 *     PROVIDER_ALERT_MIN_REQUESTS requests, so one long uncached prompt does not raise it.
 * The Agent SDK's own limit on a request (Claude Code's, 10 minutes by default as far as this repository knows: not in
 * docs/evidence) is longer, so the proxy's limits decide; past one, the call is cut (502), abandoned and charged nothing
 * (the provider sent no reply), raised (model_call_abandoned), and the SDK tries the request again.
 */
export function readModelTimeouts(env: Record<string, string | undefined>): { providerFirstByteMs: number; providerStreamStallMs: number; providerStallMs: number; providerSlowMs: number } {
  const read = (name: string, d: number) => {
    const raw = env[name]?.trim();
    if (!raw) return d;
    const n = Number(raw);
    if (!/^\d+$/.test(raw) || !Number.isSafeInteger(n) || n < 1000 || n > 3_600_000) throw new Error(`${name} must be a whole number of milliseconds from 1000 to 3600000`);
    return n;
  };
  return {
    providerFirstByteMs: read('MODEL_FIRST_BYTE_TIMEOUT_MS', 60_000),
    providerStreamStallMs: read('MODEL_STREAM_STALL_MS', 120_000),
    providerStallMs: read('MODEL_STALL_TIMEOUT_MS', 600_000),
    providerSlowMs: read('MODEL_SLOW_MS', 5_000),
  };
}

/**
 * REQ-PROD-58: how often the billing proxy writes on an open call the usage its streamed reply has reported so far
 * (lib/gateway usageRecordEveryMs / usageRecordEveryTokens; lib/credits settleOpenModelCalls charges a call whose worker
 * died from it). PLACEHOLDERS: MODEL_USAGE_RECORD_SECONDS 5 (1 to 300), MODEL_USAGE_RECORD_TOKENS 1000 (1 to 1,000,000).
 * The input side is written at once whatever they say; between writes the output tokens are what a death loses.
 */
export function readUsageRecording(env: Record<string, string | undefined>): { usageRecordEveryMs: number; usageRecordEveryTokens: number } {
  const read = (name: string, d: number, max: number) => {
    const raw = env[name]?.trim();
    if (!raw) return d;
    const n = Number(raw);
    if (!/^\d+$/.test(raw) || n < 1 || n > max) throw new Error(`${name} must be a whole number from 1 to ${max}`);
    return n;
  };
  return { usageRecordEveryMs: read('MODEL_USAGE_RECORD_SECONDS', 5, 300) * 1000, usageRecordEveryTokens: read('MODEL_USAGE_RECORD_TOKENS', 1000, 1_000_000) };
}

/** The shutdown's last step for the billing proxy: calls in flight finish and are charged within `graceMs`. */
export async function closeBillingProxy(gw: { close(o?: { graceMs?: number }): Promise<void> }, graceMs: number, log: (e: Record<string, unknown>) => void = () => {}): Promise<void> {
  const t0 = Date.now();
  await gw.close({ graceMs }).catch((e) => log({ event: 'gateway_close_failed', error: String((e as Error)?.message ?? e).slice(0, 200) }));
  log({ event: 'gateway_closed', ms: Date.now() - t0, graceMs });
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main().catch((e) => {
    process.stderr.write(`worker failed: ${scrub(String((e as Error)?.stack ?? e))}\n`);
    process.exit(1);
  });
}
