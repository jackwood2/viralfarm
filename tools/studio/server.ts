// ViralFarm studio: a LOCAL TEST TOOL, not the product's web app. One page on 127.0.0.1 that drives a video project by
// hand, with the real parts wired as tests/project-agent-e2e.spec.ts wires them: lib/credits on Postgres, lib/gateway,
// lib/screening, lib/projects (local-folder store, its worker loop in this process), lib/runner's Agent SDK runner,
// lib/voice, and the renderer chosen by STUDIO_RENDERER. No sign-in: one fixed test customer.
//
//   npx tsx --env-file=.env tools/studio/server.ts --dry     # scripted model, stand-in voice: spends nothing
//   npx tsx --env-file=.env tools/studio/server.ts           # REAL: Anthropic and ElevenLabs, up to STUDIO_SPEND_LIMIT_USD
//
// Settings: tools/studio/README.md. The money guard: ./money.ts.
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import pg from 'pg';
import { balance, creatorReport, CreditsCharger, CreditsError, formatCredits, projectReport } from '../../lib/credits';
import { alertingProblemReporter } from '../../lib/ops';
import { guardPool } from '../../lib/db';
import { createGateway } from '../../lib/gateway';
import {
  addReference, createProject, crashReports, FfmpegMedia, LocalDirProjectStore, PostgresSessionRecordStore, ProjectsError,
  ProjectWorker, projectState, refundCrash, sendInput, type SendInput,
  codeVersions, conversation, listProjects, readReference, readVideo,
} from '../../lib/projects';
import { createSdkRunner } from '../../lib/runner';
import { GatewayScreener } from '../../lib/screening';
import { ROOT, readConfig, secretValues, StudioConfigError, type StudioConfig } from './config';
import { addCredits, ensureCustomer, ensureDatabase, studioUserId } from './db';
import { startDryModel } from './dry';
import { creditHeadroom, creditsFor, SpendBook, SpendGuardCharger, SpendLimit } from './money';
import { buildTools, checkFfmpeg, RendererUnavailable } from './tools';
import { failedTurns } from './views';

const PUBLIC = path.join(ROOT, 'tools', 'studio', 'public');
const STATIC: Record<string, { file: string; type: string }> = {
  '/': { file: 'index.html', type: 'text/html; charset=utf-8' },
  '/app.js': { file: 'app.js', type: 'text/javascript; charset=utf-8' },
  '/app.css': { file: 'app.css', type: 'text/css; charset=utf-8' },
};
const JSON_MAX_BYTES = 64 * 1024;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const OWNER = 'studio owner (local test tool)';

/** Every key value read at start: removed from anything printed or sent. */
let SECRETS: string[] = [];
const scrubSecrets = (s: string): string => { let out = s; for (const k of SECRETS) out = out.split(k).join('[redacted]'); return out; };

class HttpError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

const STATUS_TEXT: Record<string, string> = {
  awaiting_input: 'waiting for you', queued: 'working', running: 'working', paused_no_credits: 'paused: out of credits', failed: 'failed',
};

async function main(): Promise<void> {
  let cfg: StudioConfig;
  try {
    cfg = readConfig(process.argv.slice(2));
  } catch (e) {
    if (e instanceof StudioConfigError) { process.stderr.write(`${e.message}\n`); process.exit(2); }
    throw e;
  }
  SECRETS = secretValues(cfg);
  const scrub = scrubSecrets;
  const log = (e: Record<string, unknown>) => {
    let line: string;
    try { line = JSON.stringify({ t: new Date().toISOString(), ...e }); } catch { line = JSON.stringify({ t: new Date().toISOString(), event: String(e.event) }); }
    process.stdout.write(scrub(line) + '\n');
  };

  fs.mkdirSync(cfg.dataDir, { recursive: true });
  for (const d of ['store', 'work', 'scratch']) fs.mkdirSync(path.join(cfg.dataDir, d), { recursive: true });
  const env = cfg.env;
  const book = new SpendBook(path.join(cfg.dataDir, 'spend.json'), cfg.spendLimitUsdMicros);
  // The pool connects only when first used: the tools (the renderer above all) are checked before the database is.
  // guardPool: a connection that fails, idle or in use, is logged and never ends the process (chaos finding 1).
  const pool = guardPool(new pg.Pool({ connectionString: cfg.databaseUrl, max: 16 }), (e) => log({ event: 'studio.db_connection_failed', error: e.message }));
  pool.on('error', (e) => log({ event: 'studio.db_error', error: e.message }));
  let tools: Awaited<ReturnType<typeof buildTools>>;
  try {
    await checkFfmpeg();
    tools = await buildTools({ cfg, pool, book, log });
  } catch (e) {
    if (e instanceof RendererUnavailable) { process.stderr.write(`refusing to start: ${scrub(e.message)}\n`); await pool.end(); process.exit(2); }
    throw e;
  }
  await ensureDatabase(cfg.databaseUrl, log);
  // The running total: the database's record of provider cost, or the file's if larger (money.ts).
  const limit = new SpendLimit(book, pool, cfg.unmeasuredCallUsdMicros);

  // Money: the running total (above), and the customer's credits bounded by what the rest of the limit buys. A dry
  // and a real session each have their own customer (db.ts): a real worker never runs a dry session's queued work.
  const limitCredits = creditsFor(cfg.spendLimitUsdMicros - (await limit.total()), cfg.coversUsdMicros);
  const initial = cfg.startCredits === null ? limitCredits : Math.min(limitCredits, cfg.startCredits * 1_000_000);
  const { creatorId, created } = await ensureCustomer(pool, { userId: studioUserId(cfg.dry), initialMicroCredits: initial, env });
  if (created) log({ event: 'studio.customer_created', creatorId, microCredits: initial });

  // The model: the real provider, or the scripted stand-in.
  let upstreamUrl = 'https://api.anthropic.com';
  let providerKey = cfg.secrets.anthropicKey ?? '';
  let closeUpstream = async () => {};
  if (cfg.dry) {
    const dry = await startDryModel(env.AGENT_MODEL);
    upstreamUrl = dry.upstream.url;
    providerKey = 'dry-run-placeholder-not-a-key';
    closeUpstream = () => dry.upstream.close();
  }
  const charger = new SpendGuardCharger(new CreditsCharger(pool, { env }), book, cfg.unmeasuredCallUsdMicros, log, limit);
  const gw = createGateway({
    upstreamBaseUrl: upstreamUrl, providerApiKey: providerKey, charger,
    log: (e) => log({ src: 'gateway', ...e }),
    spillFile: path.join(cfg.dataDir, 'gateway-spill.jsonl'),
  });
  providerKey = '';
  await gw.replaySpill();
  const gatewayUrl = (await gw.listen(0, '127.0.0.1')).url;

  const store = new LocalDirProjectStore(path.join(cfg.dataDir, 'store'));
  const sessions = new PostgresSessionRecordStore(pool);
  const media = new FfmpegMedia();
  const runner = createSdkRunner({
    gateway: gw, sessions,
    // REQ-PROD-81: the agent's report_problem tool and its instructions paragraph; each report is an alert of its own kind.
    tools: { renderer: tools.renderer, voice: tools.voice, viewer: tools.viewer, balanceOf: (c) => balance(pool, c, { env }), reporter: alertingProblemReporter(pool) },
    settings: cfg.runnerSettings, scratchDir: path.join(cfg.dataDir, 'scratch'),
    baseEnv: { PATH: process.env.PATH, LANG: 'C.UTF-8' },
    log: (e) => log({ src: 'runner', ...(e as unknown as Record<string, unknown>) }),
  });
  const worker = new ProjectWorker({
    pool, store, runner, sessions, workRoot: path.join(cfg.dataDir, 'work'), workerId: `studio-${process.pid}`, frames: media, env, creatorId,
    log: (e) => log({ src: 'worker', ...e }),
  });
  const screener = new GatewayScreener({ gateway: gw, gatewayUrl, env });
  const stop = new AbortController();
  const workerDone = worker.loop({ signal: stop.signal, idleMs: 400 });

  // ------------------------------------------------------------------------------------------------
  // HTTP
  // ------------------------------------------------------------------------------------------------
  let port = cfg.port;
  const allowedOrigins = () => [`http://127.0.0.1:${port}`, `http://localhost:${port}`];
  const allowedHosts = () => [`127.0.0.1:${port}`, `localhost:${port}`];

  const headersFor = (type: string): Record<string, string> => ({
    'content-type': type,
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'x-frame-options': 'DENY',
    'referrer-policy': 'no-referrer',
    'cross-origin-resource-policy': 'same-origin',
    'content-security-policy': "default-src 'self'; img-src 'self' blob: data:; media-src 'self' blob:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  });
  const sendJson = (res: http.ServerResponse, status: number, body: unknown) => {
    let text = JSON.stringify(body);
    if (scrub(text) !== text) { log({ event: 'studio.reply_withheld', why: 'a reply held a key' }); status = 500; text = JSON.stringify({ error: 'reply withheld' }); }
    res.writeHead(status, headersFor('application/json; charset=utf-8'));
    res.end(text);
  };

  /** Refuses what a page in another tab, or a rebound host name, could send. */
  function guard(req: http.IncomingMessage): string | null {
    const host = req.headers.host ?? '';
    if (!allowedHosts().includes(host)) return 'Host not allowed (this tool answers 127.0.0.1 and localhost only)';
    const origin = req.headers.origin;
    if (origin !== undefined && !allowedOrigins().includes(origin)) return 'cross-site Origin refused';
    const site = req.headers['sec-fetch-site'];
    if (site !== undefined && site !== 'same-origin' && site !== 'none') return 'cross-site request refused';
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      if (req.method !== 'POST') return 'method not allowed';
      if (req.headers['x-studio'] !== '1') return 'missing the x-studio header (only this tool\'s page may change anything)';
    }
    return null;
  }

  function readBody(req: http.IncomingMessage, max: number): Promise<Buffer> {
    const declared = Number(req.headers['content-length'] ?? NaN);
    if (Number.isFinite(declared) && declared > max) return Promise.reject(new HttpError(413, `too large: at most ${max} bytes`));
    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      let n = 0;
      let over = false;
      req.on('data', (c: Buffer) => {
        if (over) return;
        n += c.length;
        if (n > max) { over = true; chunks.length = 0; reject(new HttpError(413, `too large: at most ${max} bytes`)); return; }
        chunks.push(c);
      });
      req.on('end', () => { if (!over) resolve(Buffer.concat(chunks)); });
      req.on('error', reject);
    });
  }
  async function readJson(req: http.IncomingMessage): Promise<Record<string, unknown>> {
    if (!/^application\/json\b/.test(String(req.headers['content-type'] ?? ''))) throw new HttpError(415, 'send JSON');
    const raw = await readBody(req, JSON_MAX_BYTES);
    try {
      const v = JSON.parse(raw.toString('utf8') || '{}');
      if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error();
      return v;
    } catch {
      throw new HttpError(400, 'not a JSON object');
    }
  }

  const money = async () => {
    const bal = await balance(pool, creatorId, { env });
    const headroom = creditHeadroom({ limitUsdMicros: cfg.spendLimitUsdMicros, spentUsdMicros: await limit.total(), balanceMicroCredits: bal, coversUsdMicros: cfg.coversUsdMicros });
    return { bal, headroom };
  };
  let moneyLock: Promise<unknown> = Promise.resolve();
  const serially = <T>(fn: () => Promise<T>): Promise<T> => { const p = moneyLock.then(fn, fn); moneyLock = p.catch(() => {}); return p; };

  async function summary() {
    const { bal, headroom } = await money();
    return {
      tool: 'ViralFarm studio: local test tool',
      mode: cfg.dry ? 'dry' : 'real',
      renderer: tools.rendererLabel,
      customerId: creatorId,
      balanceMicroCredits: bal,
      balanceText: formatCredits(bal, 2),
      addCredits: { maxMicroCredits: headroom, maxText: formatCredits(headroom, 0) },
      owner: { spend: await limit.totals() },
      projects: await listProjects(pool, { creatorId }),
    };
  }

  async function projectView(projectId: string) {
    const s = await projectState(pool, { projectId, creatorId });
    const title = (await pool.query(`select title from public.projects where id = $1`, [projectId])).rows[0]?.title ?? null;
    return {
      project: { id: projectId, title },
      state: {
        status: s.status, statusText: STATUS_TEXT[s.status] ?? s.status, lastOutcome: s.lastOutcome, lastRefusal: s.lastRefusal,
        latestVideo: s.latestVideo ? { fileId: s.latestVideo.fileId, bytes: s.latestVideo.bytes, codeVersion: s.latestVideo.codeVersion, url: `/api/projects/${projectId}/video/${s.latestVideo.fileId}` } : null,
        latestCodeVersion: s.latestCodeVersion,
        references: s.references.map((r) => ({ ...r, url: `/api/projects/${projectId}/references/${r.id}` })),
        balanceMicroCredits: s.balanceMicroCredits, balanceText: formatCredits(s.balanceMicroCredits, 2), mayDo: s.mayDo,
      },
      // lib/projects' read API; the page names the creator's lines "you"
      conversation: (await conversation(pool, { projectId, creatorId })).map((i) => (i.from === 'creator' ? { ...i, from: 'you' as const } : i)),
      versions: await codeVersions(pool, { projectId, creatorId }),
    };
  }

  async function team() {
    const projects = await listProjects(pool, { creatorId });
    return {
      label: 'TEAM VIEW: what each project cost us and what the customer was charged (never shown to a customer)',
      customer: await creatorReport(pool, creatorId),
      projects: await Promise.all(projects.map(async (p) => ({ ...p, report: await projectReport(pool, p.id, { creatorId }), failedTurns: await failedTurns(pool, p.id) }))),
      crashes: (await crashReports(pool, {})).filter((c) => c.creatorId === creatorId),
      spend: await limit.totals(),
    };
  }

  /** The kept video through lib/projects' ranged read: only the asked bytes are read from storage. */
  async function serveVideo(req: http.IncomingMessage, res: http.ServerResponse, projectId: string, fileId: string): Promise<void> {
    const deps = { db: pool, store };
    const size = (await readVideo(deps, { projectId, creatorId, fileId, range: { start: 0, end: 0 } })).total;
    const head = { ...headersFor('video/mp4'), 'accept-ranges': 'bytes' };
    const range = req.headers.range;
    if (range === undefined) {
      res.writeHead(200, { ...head, 'content-length': String(size) });
      res.end(req.method === 'HEAD' ? undefined : (await readVideo(deps, { projectId, creatorId, fileId })).bytes);
      return;
    }
    const m = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
    let start = NaN;
    let end = NaN;
    if (m && (m[1] !== '' || m[2] !== '')) {
      if (m[1] === '') { const suffix = Number(m[2]); start = Math.max(0, size - suffix); end = size - 1; if (suffix === 0) start = NaN; }
      else { start = Number(m[1]); end = m[2] === '' ? size - 1 : Math.min(Number(m[2]), size - 1); }
    }
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start > end || start >= size) {
      res.writeHead(416, { ...head, 'content-range': `bytes */${size}` });
      res.end();
      return;
    }
    res.writeHead(206, { ...head, 'content-range': `bytes ${start}-${end}/${size}`, 'content-length': String(end - start + 1) });
    res.end(req.method === 'HEAD' ? undefined : (await readVideo(deps, { projectId, creatorId, fileId, range: { start, end } })).bytes);
  }

  async function route(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://studio.invalid');
    const p = url.pathname;
    const method = req.method ?? 'GET';
    const isGet = method === 'GET' || method === 'HEAD';

    if (isGet && STATIC[p]) {
      const s = STATIC[p];
      res.writeHead(200, headersFor(s.type));
      res.end(method === 'HEAD' ? undefined : fs.readFileSync(path.join(PUBLIC, s.file)));
      return;
    }
    if (isGet && p === '/favicon.ico') { res.writeHead(204, headersFor('image/x-icon')); res.end(); return; }
    if (isGet && p === '/api/summary') return sendJson(res, 200, await summary());
    if (isGet && p === '/api/team') return sendJson(res, 200, await team());
    if (method === 'POST' && p === '/api/projects') {
      const b = await readJson(req);
      const title = typeof b.title === 'string' && b.title.trim() ? b.title.trim().slice(0, 200) : undefined;
      return sendJson(res, 201, await createProject(pool, { creatorId, title }));
    }
    if (method === 'POST' && p === '/api/credits') {
      const b = await readJson(req);
      const credits = b.credits;
      if (typeof credits !== 'number' || !Number.isSafeInteger(credits) || credits < 1) throw new HttpError(400, 'credits: a whole number of at least 1');
      return sendJson(res, 200, await serially(async () => {
        const { headroom } = await money();
        const micro = credits * 1_000_000;
        if (micro > headroom) throw new HttpError(400, `at most ${formatCredits(headroom, 0)} credits can be added: the spend limit allows no more`);
        const bal = await addCredits(pool, { creatorId, microCredits: micro, env });
        log({ event: 'studio.credits_added', microCredits: micro });
        return { ok: true, balanceMicroCredits: bal, balanceText: formatCredits(bal, 2) };
      }));
    }
    if (method === 'POST' && p === '/api/team/refund') {
      const b = await readJson(req);
      const turnId = String(b.turnId ?? '');
      const reason = typeof b.reason === 'string' && b.reason.trim() ? b.reason.trim().slice(0, 500) : '';
      if (!UUID.test(turnId)) throw new HttpError(400, 'turnId: a crashed turn\'s id');
      if (!reason) throw new HttpError(400, 'reason: say why');
      return sendJson(res, 200, await serially(async () => {
        const crash = (await crashReports(pool, {})).find((c) => c.turnId === turnId && c.creatorId === creatorId);
        if (!crash) throw new HttpError(404, 'no crashed turn of the test customer with that id');
        if (crash.refund) return { ok: true, alreadyRefunded: crash.refund };
        const amount = crash.lostMicroCredits;
        if (amount <= 0) throw new HttpError(400, 'the lost work cost nothing: there is nothing to refund');
        const { headroom } = await money();
        if (amount > headroom) throw new HttpError(400, `the refund (${formatCredits(amount, 2)} credits) is more than the spend limit allows (${formatCredits(headroom, 0)})`);
        const w = await refundCrash(pool, { turnId, givenBy: OWNER, reason });
        log({ event: 'studio.refund', turnId });
        return { ok: true, entry: w };
      }));
    }

    const pm = /^\/api\/projects\/([0-9a-f-]{36})(\/.*)?$/.exec(p);
    if (pm) {
      const projectId = pm[1];
      const rest = pm[2] ?? '';
      if (!UUID.test(projectId)) throw new HttpError(404, 'no such project');
      if (isGet && rest === '') return sendJson(res, 200, await projectView(projectId));
      if (method === 'POST' && rest === '/send') {
        const b = await readJson(req);
        const input = b.input as SendInput;
        if (!input || typeof input !== 'object') throw new HttpError(400, 'input: what to send');
        const r = await sendInput({ db: pool, store, screener, env, scratchDir: path.join(cfg.dataDir, 'scratch') }, { projectId, creatorId, input });
        log({ event: 'studio.sent', projectId, kind: input.kind, result: r.ok ? 'queued' : r.reason });
        return sendJson(res, r.ok ? 200 : 409, r);
      }
      if (method === 'POST' && rest === '/references') {
        const bytes = await readBody(req, cfg.uploadMaxBytes);
        if (!bytes.length) throw new HttpError(400, 'send the picture\'s bytes');
        const r = await addReference({ db: pool, store, shrinker: media, env, scratchDir: path.join(cfg.dataDir, 'scratch') }, { projectId, creatorId, bytes });
        return sendJson(res, 201, { ...r, url: `/api/projects/${projectId}/references/${r.referenceId}` });
      }
      const fm = /^\/(video|references)\/([0-9a-f-]{36})$/.exec(rest);
      if (isGet && fm && UUID.test(fm[2])) {
        // lib/projects' read API: the customer's own project, its kept video or reference, or not_found (404)
        if (fm[1] === 'video') return serveVideo(req, res, projectId, fm[2]);
        const ref = await readReference({ db: pool, store }, { projectId, creatorId, referenceId: fm[2] });
        const type = ({ png: 'image/png', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp' } as Record<string, string>)[ref.format] ?? 'application/octet-stream';
        res.writeHead(200, { ...headersFor(type), 'content-length': String(ref.bytes.length) });
        res.end(req.method === 'HEAD' ? undefined : ref.bytes);
        return;
      }
    }
    throw new HttpError(404, 'not found');
  }

  const server = http.createServer((req, res) => {
    const refused = guard(req);
    if (refused) {
      log({ event: 'studio.refused', method: req.method, path: (req.url ?? '').slice(0, 200), why: refused });
      req.resume();
      return sendJson(res, 403, { error: refused });
    }
    route(req, res).catch((e) => {
      const status = e instanceof HttpError ? e.status
        : e instanceof ProjectsError ? ({ invalid: 400, not_found: 404, not_allowed: 409, limit: 409, refused_file: 400 } as Record<string, number>)[e.code] ?? 500
        : e instanceof CreditsError ? 400 : 500;
      const message = String((e as Error)?.message ?? e);
      if (status >= 500) log({ event: 'studio.error', path: (req.url ?? '').slice(0, 200), error: message.slice(0, 1000) });
      if (status === 413) req.resume();
      if (!res.headersSent) sendJson(res, status, { error: status >= 500 ? `server error: ${message.slice(0, 300)}` : message });
      else res.destroy();
    });
  });
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(cfg.port, '127.0.0.1', () => resolve()); });
  port = (server.address() as AddressInfo).port;
  const url = `http://127.0.0.1:${port}`;
  const t = await limit.totals();
  log({
    event: 'studio.ready', url, mode: cfg.dry ? 'dry' : 'REAL (spends money)', renderer: tools.rendererLabel,
    spendLimitUsd: cfg.spendLimitUsdMicros / 1e6, spentUsd: t.totalUsdMicros / 1e6,
  });
  process.stdout.write(`STUDIO READY ${url}\n`);

  let stopping = false;
  const shutdown = async (sig: string) => {
    if (stopping) return;
    stopping = true;
    log({ event: 'studio.stopping', signal: sig });
    stop.abort();
    server.close();
    server.closeAllConnections();
    await Promise.race([workerDone, new Promise((r) => setTimeout(r, 5000))]);
    await gw.close({ graceMs: 2000 }).catch(() => {});
    await closeUpstream().catch(() => {});
    await pool.end().catch(() => {});
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

main().catch((e) => {
  process.stderr.write(`studio failed: ${scrubSecrets(String((e as Error)?.stack ?? e))}\n`);
  process.exit(1);
});
