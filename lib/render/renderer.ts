// The render tool: lib/runner's `Renderer` on the worker's real pipeline (REQ-PROD-61, 62, 71; REQ-TECH-33, 39, 57).
// See ./README.md for what it guarantees.
//
// One render (draft or final):
//   1. The request is checked on the control plane (paths inside the workspace, the film under film/, no link, the
//      voice's word timings, the beats against them). A bad one is refused ('error') with nothing charged.
//   2. Block 1 is charged (lib/credits' chargeUpfront, kind renderer, naming the project); refused: 'credits', nothing
//      started. The render starts and the block clock runs (./blocks.ts): a further block is charged each time one
//      begins; a refusal stops the render at once ('credits'; what was paid stays paid; nothing is kept).
//   3. In the box (./box.ts: the job container, or TEST-ONLY this machine): the film's files, the voice's word timings
//      as the film's words.json, the voice's audio; the driver (./driver.ts: the sync and cut measurements, then the
//      worker's renderFilm); lib/pipeline's page probe (things, lettering, where the picture is); the video copied out;
//      the box destroyed. The clock stops there.
//   4. On the control plane: the technical checks (refuse) and the reports (./checks.ts). Refused: no file is put in
//      renders/. Otherwise the video is moved into renders/<kind>.mp4 (only a whole file ever appears there) and its
//      sha256 and length reported.
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { balance, chargeUpfront, formatCredits, refund } from '../credits';
import type { JobContainer, WorkerHost } from '../host';
import { hostConfig, hostFromEnv } from '../host';
import { probeFilm, type ProbeResult } from '../pipeline/probe';
import { WORKSPACE } from '../projects/types';
import type { CheckReport, RenderRequest, RenderResult, Renderer, TechnicalFault } from '../runner/tools';
import { resolveInside, WorkspaceError } from '../runner/workspace';
import { gpuRendererProblem, isRenderOutput } from '../../worker/page.mjs';
import { runInBlocks, type BlockEvent, type Clock, type RunningRender } from './blocks';
import { IMAGE_ROOT, LocalBox, SandboxBox, type RenderBox } from './box';
import { expected, technicalFaults, videoReports, type Word } from './checks';
import { readRenderConfig, workerEnv, type Env, type RenderConfig, type RenderMode } from './config';
import { renderSlots, type Cards } from './slots';
import { DRIVER_SCRIPT, parseDriverOutput, type DriverResult, type DriverSpec } from './driver';

type Db = Parameters<typeof chargeUpfront>[0];
type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

export interface RenderLogEntry { level: 'info' | 'warn' | 'error'; event: string; detail?: Record<string, unknown> }

/** What one render did, for the host's records, the tests and the measurements. */
export interface RenderInfo {
  renderId: string; kind: 'draft' | 'final'; mode: RenderMode; unsandboxed: boolean;
  outcome: 'video' | 'technical' | 'credits' | 'error';
  blocks: number; costMicroCredits: number; runningMs: number; blockEvents: BlockEvent[];
  renderer: string | null; frames: number | null; filmSeconds: number | null;
  /** How long the render waited for its slot (./slots.ts), unpaid. */
  waitedMs: number;
  /** What was given back because the host stopped the render through no fault of the film. */
  returnedMicroCredits: number;
}

/** A job as the render process gets it (the seam tests replace). */
export interface RenderJob {
  id: string; kind: 'draft' | 'final'; scale: number; fps: number; chunkFrames: number; drawEvery: number;
  /** The film's files, by path relative to the workspace's film/ folder, words.json beside the entry replaced. */
  filmFiles: Map<string, Buffer>;
  /** The entry, relative to film/. */
  entry: string;
  audio: { name: string; data: Buffer };
  words: Word[]; wordsBytes: Buffer;
  beats: { shot: string; word: number }[];
  hookEnd: number;
  /** A folder on the control plane for the outputs; removed after the render. */
  outDir: string;
}

/** What the render process hands back: the video on the control plane's disk, and what was measured in the box. */
export interface Rendered {
  driver: DriverResult;
  file: string | null;
  sha256: string | null;
  probe: ProbeResult | null;
  unsandboxed: boolean;
}

export interface RenderToolOptions {
  /** Where renderer blocks are charged (lib/credits on Postgres). */
  db: Db;
  /** The render settings and lib/credits' settings (./config.ts). process.env by default. */
  env?: Env;
  /** The worker host for the sandbox mode. Default: the local Docker host. */
  host?: WorkerHost;
  clock?: Clock;
  log?: (e: RenderLogEntry) => void;
  onRendered?: (info: RenderInfo) => void;
  /** TEST SEAM: replaces the box and the driver (the block clock, the checks and the files are the real ones). */
  startProcess?: (job: RenderJob, cfg: RenderConfig) => RunningRender<Rendered>;
}

const UNSANDBOXED_REPORT: CheckReport = {
  check: 'unsandboxed',
  message: 'TEST-ONLY: rendered with RENDER_MODE=local-gpu-test-only on the developer\'s machine with its graphics card, OUTSIDE any sandbox. Not a production render.',
};

/** How long a block's charge may go unanswered before the balance is read (./blocks.ts `graceMs`). */
const CHARGE_GRACE_MS = 100;
/** The longest a block runs with its charge unconfirmed, at least one block (./blocks.ts `maxUnpaidMs`). */
const MAX_UNPAID_MS = 15_000;

const MAX_FILM_FILES = 2000;
const MAX_FILM_BYTES = 50 * 1024 * 1024;
const MAX_WORDS = 10_000;

class Refusal extends Error {}

export class RenderTool implements Renderer {
  private readonly env: Env;
  private readonly log: (e: RenderLogEntry) => void;
  private host: WorkerHost | null;
  readonly mode: RenderMode;

  constructor(private readonly o: RenderToolOptions) {
    this.env = o.env ?? process.env;
    this.log = o.log ?? (() => {});
    const cfg = readRenderConfig(this.env); // every setting checked when the tool is made
    this.mode = cfg.mode;
    this.host = o.host ?? null;
    if (cfg.mode === 'local-gpu') this.warnUnsandboxed('the render tool was made');
  }

  private warnUnsandboxed(when: string) {
    const text = `RENDER_MODE=local-gpu-test-only (${when}): films are rendered ON THIS MACHINE, OUTSIDE ANY SANDBOX, with the system Chrome on the graphics card. Agent-written code runs here with this user's rights. TEST-ONLY.`;
    process.emitWarning(text, { code: 'VIRALFARM_UNSANDBOXED_RENDER' });
    this.log({ level: 'warn', event: 'render.unsandboxed', detail: { text } });
  }

  async render(r: RenderRequest): Promise<RenderResult> {
    let cfg: RenderConfig;
    try { cfg = readRenderConfig(this.env); } catch (e) {
      return { ok: false, refused: 'error', message: `the render tool is not configured (ViralFarm's fault, nothing was charged): ${(e as Error).message}`, costMicroCredits: 0 };
    }
    if (cfg.mode !== this.mode) return { ok: false, refused: 'error', message: 'the render mode changed since the tool was made; nothing was charged', costMicroCredits: 0 };
    if (cfg.mode === 'local-gpu') this.warnUnsandboxed(`a ${r.kind} render starts`);
    const tag = cfg.mode === 'local-gpu' ? 'TEST-ONLY, unsandboxed render: ' : '';
    const id = randomUUID();
    const info: RenderInfo = { renderId: id, kind: r.kind, mode: cfg.mode, unsandboxed: cfg.mode === 'local-gpu', outcome: 'error', blocks: 0, costMicroCredits: 0, runningMs: 0, blockEvents: [], renderer: null, frames: null, filmSeconds: null, waitedMs: 0, returnedMicroCredits: 0 };
    let box: RenderBox | null = null;
    const done = async (res: RenderResult): Promise<RenderResult> => {
      // what the host did to the box on its own (the graphics card's watchdog) is part of why a render failed
      const notes = box?.notes ?? [];
      if (!res.ok && res.refused === 'technical' && notes.length) res = { ok: false, refused: 'error', message: `${tag}the ${r.kind} failed: ${res.faults.map((f) => f.message).join('; ')}`, costMicroCredits: res.costMicroCredits };
      if (!res.ok && res.refused === 'error' && notes.length) res = { ...res, message: `${res.message} The host: ${notes.join('; ')}.` };
      // the host stopped it through no fault provable against the film (another process on the card, the host's
      // memory, the card unreadable): its customer pays nothing for it (fault 2 of day2-2026-12-05 section 2.2)
      if (!res.ok && res.costMicroCredits > 0 && box?.hostCaused) res = await this.giveBack(r, id, res, notes, info);
      info.outcome = res.ok ? 'video' : res.refused;
      try { this.o.onRendered?.(info); } catch { /* a listener's fault is not the render's */ }
      this.log({ level: res.ok ? 'info' : 'warn', event: `render.${info.outcome}`, detail: { renderId: id, kind: r.kind, blocks: info.blocks, runningMs: Math.round(info.runningMs), costMicroCredits: info.costMicroCredits } });
      return res;
    };

    let job: RenderJob;
    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-render-'));
    try {
      try { job = this.prepare(r, cfg, id, outDir); } catch (e) {
        if (e instanceof Refusal || e instanceof WorkspaceError) return done({ ok: false, refused: 'error', message: `${tag}nothing was rendered or charged: ${(e as Error).message}`, costMicroCredits: 0 });
        throw e;
      }
      // at most one render on a graphics card, and RENDER_MAX_CONCURRENT in all; the wait comes BEFORE the block clock
      // starts, so it costs nothing (./slots.ts)
      const cards: Cards = cfg.mode === 'sandbox-gpu' ? [cfg.gpu!.devices === 'all' ? '*' : cfg.gpu!.devices] : cfg.mode === 'local-gpu' ? ['*'] : [];
      // a final is made with the renderer its draft was made with (F5): a draft drawn in another mode (software against
      // the graphics card) is not what this final will look like, so the final is refused before anything is charged
      if (r.kind === 'final') {
        const why = draftModeMismatch(r.workspaceDir, cfg.mode);
        if (why) return done({ ok: false, refused: 'error', message: `${tag}nothing was rendered or charged: ${why}`, costMicroCredits: 0 });
      }
      const askedAt = Date.now();
      let releaseSlot: () => void;
      try {
        releaseSlot = await renderSlots.acquire({ cards, max: cfg.maxConcurrent ?? Number.POSITIVE_INFINITY, maxWaitMs: cfg.pipeline.renderTimeoutMs, signal: r.signal });
      } catch (e) {
        return done({ ok: false, refused: 'error', message: `${tag}nothing was rendered or charged: ${(e as Error).message}`, costMicroCredits: 0 });
      }
      info.waitedMs = Date.now() - askedAt;
      if (info.waitedMs >= 1000) this.log({ level: 'info', event: 'render.waited', detail: { renderId: id, waitedMs: info.waitedMs } });
      this.log({ level: 'info', event: 'render.start', detail: { renderId: id, kind: r.kind, mode: cfg.mode, projectId: r.projectId, blockSeconds: cfg.blockSeconds } });
      let blockPrice: number | null = null;
      const outcome = await runInBlocks<Rendered>({
        blockMs: cfg.blockSeconds * 1000,
        clock: this.o.clock,
        signal: r.signal,
        onBlock: (e) => { info.blockEvents.push(e); this.log({ level: e.ok ? 'info' : 'warn', event: e.ok ? 'render.block_charged' : 'render.block_refused', detail: { renderId: id, block: e.block, atMs: Math.round(e.atMs) } }); },
        charge: async (n) => {
          const c = await chargeUpfront(this.o.db, { creatorId: r.creatorId, projectId: r.projectId, kind: 'renderer', providerCostUsdMicros: cfg.blockUsdMicros, idempotencyKey: `renderer:${id}:${n}` }, { env: this.env });
          if (c.ok) { blockPrice ??= Math.abs(c.entry.microCredits); return { ok: true, microCredits: Math.abs(c.entry.microCredits) }; }
          return { ok: false, message: `the balance (${formatCredits(c.balanceMicroCredits, 2)} credits) does not cover block ${n} of rendering (${formatCredits(c.priceMicroCredits, 2)} credits for ${cfg.blockSeconds} s)` };
        },
        // the box is started before block 1 is charged: a box that cannot start (ViralFarm's machine) costs nothing (F4)
        ...(this.o.startProcess ? {} : {
          open: async () => { box = await this.openBox(job, cfg); },
          release: async () => { await box?.destroy(); },
        }),
        start: () => (this.o.startProcess ? this.o.startProcess(job, cfg) : this.startProcess(job, cfg, box!)),
        // a block whose charge waits (a lock, a slow database) is checked against a plain read of the balance, and
        // never runs unconfirmed for more than RENDER_MAX_UNPAID_MS (./blocks.ts)
        canCover: async (pending) => {
          // the balance first, then which of the waiting charges are already written (read in that order, a charge
          // written between the two reads is counted as paid and the balance read before it covers the rest: never a
          // false "does not cover")
          const bal = await balance(this.o.db, r.creatorId, { env: this.env });
          const keys = pending.map((n) => `renderer:${id}:${n}`);
          const written = Number((await this.o.db.query(`select count(*)::int as n from credit_entries where idempotency_key = any($1::text[])`, [keys])).rows[0].n);
          return bal >= (pending.length - written) * (blockPrice ?? Infinity);
        },
        graceMs: CHARGE_GRACE_MS,
        maxUnpaidMs: Math.max(MAX_UNPAID_MS, cfg.blockSeconds * 1000),
      }).finally(() => releaseSlot());   // the box is gone by now (the render's own end, its stop, or `release`)
      Object.assign(info, { blocks: outcome.blocks, costMicroCredits: outcome.costMicroCredits, runningMs: outcome.runningMs });
      const cost = outcome.costMicroCredits;
      const paid = `${outcome.blocks} block(s) of ${cfg.blockSeconds} s were paid (${formatCredits(cost, 2)} credits)`;
      if (outcome.kind === 'credits') {
        return done({ ok: false, refused: 'credits', message: `${tag}${outcome.message}. ${outcome.blocks ? `${paid} and used; the ${r.kind} was stopped after ${(outcome.runningMs / 1000).toFixed(1)} s of rendering and nothing was kept: a render starts again from the beginning.` : 'Nothing was started or charged.'}`, costMicroCredits: cost });
      }
      if (outcome.kind === 'failed') {
        const why = outcome.aborted ? 'the turn was stopped' : String((outcome.error as Error)?.message ?? outcome.error).slice(0, 600);
        this.log({ level: 'error', event: 'render.fault', detail: { renderId: id, why } });
        return done({ ok: false, refused: 'error', message: `${tag}the ${r.kind} could not be rendered (${why}). ${paid}.`, costMicroCredits: cost });
      }
      const res = await this.finish(r, cfg, job, outcome.value, info, tag);
      return done({ ...res, costMicroCredits: cost } as RenderResult);
    } finally {
      fs.rmSync(outDir, { recursive: true, force: true });
    }
  }

  /**
   * Gives back what a render paid when the host stopped it through no fault provable against the film (lib/host's
   * watchdog: `hostCaused`). Through lib/credits' `refund` (the team's credit-back entry, here written automatically,
   * once per render: its key is the render's id). If it cannot be written the render says so; nothing is retried here.
   */
  private async giveBack(r: RenderRequest, id: string, res: RenderResult & { ok: false }, notes: readonly string[], info: RenderInfo): Promise<RenderResult> {
    const paid = res.costMicroCredits;
    const why = `render ${id} (${r.kind}) was stopped by the host's graphics card watchdog through no fault of the film: ${notes.join('; ')}`.slice(0, 1900);
    try {
      await refund(this.o.db, { creatorId: r.creatorId, projectId: r.projectId, microCredits: paid, givenBy: 'ViralFarm, automatically (render host)', reason: why, idempotencyKey: `render_host_return:${id}` });
      info.returnedMicroCredits = paid;
      this.log({ level: 'warn', event: 'render.returned', detail: { renderId: id, microCredits: paid } });
      const text = `The ${formatCredits(paid, 2)} credits it paid were given back: the host stopped it through no fault of the film.`;
      return res.refused === 'technical' ? res : { ...res, message: `${res.message} ${text}`, costMicroCredits: 0 };
    } catch (e) {
      this.log({ level: 'error', event: 'render.return_failed', detail: { renderId: id, microCredits: paid, error: String((e as Error)?.message ?? e).slice(0, 300) } });
      return res.refused === 'technical' ? res : { ...res, message: `${res.message} What it paid (${formatCredits(paid, 2)} credits) is owed back to the creator: the host stopped it through no fault of the film, and the return could not be written now.` };
    }
  }

  // ---------------------------------------------------------------------------------------------
  // 1. The request
  // ---------------------------------------------------------------------------------------------

  private prepare(r: RenderRequest, cfg: RenderConfig, id: string, outDir: string): RenderJob {
    if (r.kind !== 'draft' && r.kind !== 'final') throw new Refusal(`a render is a draft or a final, not ${String(r.kind)}`);
    const ws = r.workspaceDir;
    const under = (rel: string, top: string, what: string) => {
      const abs = resolveInside(ws, rel);
      const parts = String(rel).split('/').filter((x) => x && x !== '.');
      if (parts[0] !== top) throw new Refusal(`${what} "${rel}" is not under ${top}/`);
      let st: fs.Stats;
      try { st = fs.lstatSync(abs); } catch { throw new Refusal(`${what} "${rel}" does not exist`); }
      if (!st.isFile()) throw new Refusal(`${what} "${rel}" is not a file`);
      return { abs, parts };
    };
    const film = under(r.film, WORKSPACE.code, 'the film\'s entry');
    if (!/\.m?js$/.test(film.abs)) throw new Refusal(`the film's entry "${r.film}" is not a .js module`);
    const audio = under(r.audio, WORKSPACE.voice, 'the voice\'s audio');
    const wordsFile = under(r.words, WORKSPACE.voice, 'the voice\'s word timings');
    const wordsBytes = fs.readFileSync(wordsFile.abs);
    let words: Word[];
    try { words = JSON.parse(wordsBytes.toString('utf8')); } catch { throw new Refusal(`the word timings ${r.words} are not JSON`); }
    if (!Array.isArray(words) || !words.length || words.length > MAX_WORDS || words.some((w) => !w || typeof w.w !== 'string' || !Number.isFinite(w.s) || !Number.isFinite(w.e))) {
      throw new Refusal(`the word timings ${r.words} are not [{ w, s, e }, ...] with 1 to ${MAX_WORDS} words`);
    }
    if (!Array.isArray(r.beats) || !r.beats.length) throw new Refusal('beats are [{ shot, word }, ...], one per shot');
    r.beats.forEach((b, k) => {
      if (!b || typeof b.shot !== 'string' || !b.shot || !Number.isInteger(b.word) || b.word < 0 || b.word >= words.length) {
        throw new Refusal(`beat ${k} (${JSON.stringify(b)}) must name a shot and the index of its first word, 0 to ${words.length - 1} in ${r.words}`);
      }
      if (k > 0 && b.word <= r.beats[k - 1].word) throw new Refusal(`beat ${k} ("${b.shot}") starts at word ${b.word}, not after beat ${k - 1}'s word ${r.beats[k - 1].word}: beats are in the order they are spoken`);
    });

    // the film's whole folder (film/), regular files only, no link anywhere; the voice's words as the film's words.json
    const filmRoot = resolveInside(ws, WORKSPACE.code);
    const files = new Map<string, Buffer>();
    let bytes = 0;
    const walk = (dir: string, rel: string[]) => {
      for (const name of fs.readdirSync(dir).sort()) {
        const full = path.join(dir, name), st = fs.lstatSync(full), relName = [...rel, name].join('/');
        if (st.isSymbolicLink()) throw new Refusal(`film/${relName} is a link: links are not followed`);
        if (st.isDirectory()) { if (!isRenderOutput(name, true)) walk(full, [...rel, name]); continue; }
        if (!st.isFile() || isRenderOutput(name, false)) continue;
        bytes += st.size;
        if (files.size >= MAX_FILM_FILES || bytes > MAX_FILM_BYTES) throw new Refusal(`the film's folder holds more than ${MAX_FILM_FILES} files or ${MAX_FILM_BYTES / 1024 / 1024} MB`);
        files.set(relName, fs.readFileSync(full));
      }
    };
    walk(filmRoot, []);
    const entry = film.parts.slice(1).join('/');
    const entryDir = path.posix.dirname(entry);
    files.set(entryDir === '.' ? 'words.json' : `${entryDir}/words.json`, wordsBytes);

    const w = cfg.worker, p = cfg.pipeline;
    const isDraft = r.kind === 'draft';
    return {
      id, kind: r.kind,
      scale: isDraft ? w.DRAFT_SCALE : p.finalScale,
      fps: isDraft ? w.DRAFT_FPS : w.FINAL_FPS,
      chunkFrames: isDraft ? p.draftChunkFrames : p.finalChunkFrames,
      drawEvery: isDraft ? 1 : p.probeFinalDrawEvery,
      filmFiles: files, entry,
      audio: { name: path.basename(audio.abs), data: fs.readFileSync(audio.abs) },
      words, wordsBytes, beats: r.beats.map((b) => ({ shot: b.shot, word: b.word })),
      hookEnd: r.beats.length > 1 ? words[r.beats[1].word].s : 1e9,
      outDir,
    };
  }

  // ---------------------------------------------------------------------------------------------
  // 3. The render process: the box, the driver, the probe, the copy-out
  // ---------------------------------------------------------------------------------------------

  /** The worker's environment for every command of a render. */
  private boxEnv(cfg: RenderConfig): Record<string, string> {
    const p = cfg.pipeline;
    return {
      ...workerEnv(this.env),
      MIN_VIDEO_SECONDS: String(p.timelineBounds.minSeconds), MAX_VIDEO_SECONDS: String(p.timelineBounds.maxSeconds),
      // the worker's own draft comparison is measured but must not refuse (REQ-PROD-71): it comes back as a report
      DRAFT_MATCH_MAX: '1000000', DRAFT_MATCH_LOCAL_MAX: '1000000',
    };
  }

  /**
   * Starts the box a render runs in, before block 1 is charged (./blocks.ts `open`). Nothing of the film's is in it
   * yet. A box that cannot start throws here and the render costs nothing (F4).
   */
  private async openBox(job: RenderJob, cfg: RenderConfig): Promise<RenderBox> {
    const p = cfg.pipeline;
    // the container's own lifetime (lib/host's `sleep <maxSeconds>`) is no longer than this render can need: the
    // driver's limit, the probe's, and ten minutes for the copies, so a container this process lost cannot outlive it
    const limits = hostConfig(this.env, 'render').limits;
    const maxSeconds = Math.min(limits.maxSeconds, Math.ceil((p.renderTimeoutMs + p.probeTimeoutMs) / 1000) + 600);
    if (cfg.mode === 'sandbox') {
      this.host ??= hostFromEnv(this.env);
      // the render container's limits as the render's own settings give them (JOB_RENDER_*, then JOB_*: lib/host)
      return SandboxBox.start(this.host, { jobId: `render-${job.id.slice(0, 8)}`, namePrefix: p.containerPrefix, image: p.workerImage, limits: { ...limits, maxSeconds } });
    }
    if (cfg.mode === 'sandbox-gpu') {
      this.host ??= hostFromEnv(this.env);
      // the same container with the card (lib/host's gpu option) and the GPU image; every command in it (the driver
      // and lib/pipeline's probe) draws in gpu mode and refuses a renderer that is not an accepted card
      const g = cfg.gpu!;
      return SandboxBox.start(this.host, {
        jobId: `render-${job.id.slice(0, 8)}`, namePrefix: p.containerPrefix, image: g.image, limits: { ...limits, maxSeconds },
        gpu: { devices: g.devices }, env: { ENGINE_BROWSER: 'gpu', ENGINE_GPU_RENDERER: g.renderers.join(',') },
      });
    }
    return new LocalBox(`r-${job.id}`, this.boxEnv(cfg));
  }

  private startProcess(job: RenderJob, cfg: RenderConfig, box: RenderBox): RunningRender<Rendered> {
    let stopped = false;
    const alive = () => { if (stopped) throw new Error('the render was stopped'); };
    const p = cfg.pipeline;
    const boxEnv = this.boxEnv(cfg);
    const done = (async (): Promise<Rendered> => {
      try {
        alive();
        const wd = box.workDir;
        const spec: DriverSpec = {
          film: `${box.urlRoot}/film/${job.entry}`, audio: `${wd}/audio/${job.audio.name}`, out: `${wd}/out/${job.kind}.mp4`, words: `${wd}/words.json`,
          beats: job.beats, draft: job.kind === 'draft', scale: job.scale, fps: job.fps, chunkFrames: job.chunkFrames,
          concurrency: p.renderConcurrency, minSeconds: p.timelineBounds.minSeconds, maxSeconds: p.timelineBounds.maxSeconds,
          timeCheckMode: p.timeCheckMode, timeCheckSamples: p.timeCheckSamples,
        };
        const files = new Map<string, Buffer>([
          ...[...job.filmFiles].map(([n, b]) => [`film/${n}`, b] as [string, Buffer]),
          [`audio/${job.audio.name}`, job.audio.data], ['words.json', job.wordsBytes], ['spec.json', Buffer.from(JSON.stringify(spec))],
        ]);
        await box.copyIn(files);
        alive();
        const run = await box.run(['node', '--input-type=module', '-', `${wd}/spec.json`], { timeoutMs: p.renderTimeoutMs, stdin: DRIVER_SCRIPT, cwd: IMAGE_ROOT, env: boxEnv, maxOutputBytes: 64 * 1024 * 1024 });
        alive();
        if (run.timedOut) throw new Error(`the render took longer than RENDER_TIMEOUT_MS (${p.renderTimeoutMs} ms)`);
        const driver = parseDriverOutput(run.stdout);
        if (!driver) throw new Error(`the render process gave no result (exit ${run.exitCode}): ${run.stderr.trim().split('\n').slice(-3).join(' ').slice(0, 400)}`);
        if (!driver.ok) return { driver, file: null, sha256: null, probe: null, unsandboxed: box.unsandboxed };
        const probe = await probeFilm(box.asContainer as JobContainer, { film: spec.film, scale: job.scale, fps: job.fps, drawWindows: [[0, job.hookEnd]], drawEvery: job.drawEvery, timeoutMs: p.probeTimeoutMs });
        alive();
        const got = await box.collect([`out/${job.kind}.mp4`], job.outDir);
        const f = got.get(`out/${job.kind}.mp4`);
        if (!f) throw new Error(`the render left no out/${job.kind}.mp4`);
        return { driver, file: f.path, sha256: f.sha256, probe, unsandboxed: box.unsandboxed };
      } finally {
        await box.destroy();
      }
    })();
    return {
      done,
      stop: async () => { stopped = true; await box.destroy(); },
    };
  }

  // ---------------------------------------------------------------------------------------------
  // 4. Judging the video, and keeping it
  // ---------------------------------------------------------------------------------------------

  private async finish(r: RenderRequest, cfg: RenderConfig, job: RenderJob, out: Rendered, info: RenderInfo, tag: string): Promise<DistributiveOmit<RenderResult, 'costMicroCredits'>> {
    const d = out.driver;
    if (!d.ok) {
      const technical: Record<string, string> = { 'time-dependence': 'frames_depend_on_order', length: 'wrong_length', audio: 'wrong_length', 'draft-mismatch': 'draft_differs_from_full_size' };
      if (technical[d.code]) return { ok: false, refused: 'technical', faults: [{ check: technical[d.code], message: `${tag}${d.message}` }] };
      return { ok: false, refused: 'error', message: `${tag}the film could not be rendered [${d.code}]: ${d.message}` };
    }
    if (!out.file || !out.probe) return { ok: false, refused: 'error', message: `${tag}the render gave no video` };
    info.renderer = String(d.record.renderer ?? '');
    // sandbox-gpu: the worker refused software already; the record is checked again here, on the control plane
    if (cfg.mode === 'sandbox-gpu') {
      const why = d.record.mode !== 'gpu' ? `the render ran in browser mode "${String(d.record.mode)}", not gpu` : gpuRendererProblem(info.renderer, cfg.gpu!.renderers);
      if (why) return { ok: false, refused: 'error', message: `the ${job.kind} was not drawn on the graphics card (RENDER_MODE=sandbox-gpu never falls back to software; ViralFarm's fault): ${why}` };
    }
    info.frames = d.record.frames ?? null;
    info.filmSeconds = out.probe.end;
    const p = cfg.pipeline;
    const want = expected({ scale: job.scale, fps: job.fps, filmEnd: out.probe.end, minSeconds: p.timelineBounds.minSeconds, maxSeconds: p.timelineBounds.maxSeconds });
    const tech = await technicalFaults(out.file, want);
    if (tech.faults.length) return { ok: false, refused: 'technical', faults: tech.faults.map((f: TechnicalFault) => ({ ...f, message: `${tag}${f.message}` })) };

    // a final is compared with the latest draft of the same film files, if the workspace has one
    let draft: { file: string; fps: number; scale: number } | null = null;
    let otherRenderer: string | null = null;
    if (job.kind === 'final') {
      try {
        const rec = JSON.parse(fs.readFileSync(resolveInside(r.workspaceDir, `${WORKSPACE.renders}/draft.json`), 'utf8'));
        const file = resolveInside(r.workspaceDir, `${WORKSPACE.renders}/draft.mp4`);
        if (rec.filmHash === d.record.filmHash && rec.sha256 === sha256File(file)) {
          // the draft's renderer is recorded with it (the browser's own word, driver version included): a final drawn by
          // another renderer is still compared, and the difference is named
          if (String(rec.renderer ?? '') !== String(d.record.renderer ?? '')) otherRenderer = String(rec.renderer ?? '(not recorded)');
          draft = { file, fps: rec.fps, scale: rec.scale };
        }
      } catch { draft = null; }
    }
    const reports = await videoReports({ file: out.file, facts: tech.facts!, audio: tech.audio, probe: out.probe, driver: d, beats: job.beats, words: job.words, maxStillSeconds: p.maxStillSeconds, kind: job.kind, scale: job.scale, worker: cfg.worker, draft });
    if (out.unsandboxed) reports.unshift(UNSANDBOXED_REPORT);
    if (otherRenderer !== null) reports.push({ check: 'draft_renderer_differs', message: `the draft was drawn by "${otherRenderer}", this final by "${String(d.record.renderer)}"; the picture is meant not to depend on the renderer, and the draft-against-final comparison above says how far it does` });

    // only a whole file ever appears in renders/: copied beside it under a name no reader takes, then renamed over it
    const rel = `${WORKSPACE.renders}/${job.kind}.mp4`;
    const dest = resolveInside(r.workspaceDir, rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    resolveInside(r.workspaceDir, rel); // again, now the folder exists: no link on the way
    const part = `${dest}.${job.id}.part`;
    try {
      fs.copyFileSync(out.file, part, fs.constants.COPYFILE_EXCL);
      const sha256 = sha256File(part);
      if (out.sha256 && sha256 !== out.sha256) throw new Error('the video changed on its way out of the box');
      const bytes = fs.statSync(part).size;
      fs.renameSync(part, dest);
      const recFile = resolveInside(r.workspaceDir, `${WORKSPACE.renders}/${job.kind}.json`);
      fs.writeFileSync(recFile, JSON.stringify({ kind: job.kind, filmHash: d.record.filmHash, fps: job.fps, scale: job.scale, sha256, bytes, renderer: d.record.renderer, image: d.record.image, unsandboxed: out.unsandboxed, mode: cfg.mode, renderId: job.id }, null, 1));
      return { ok: true, mp4Path: rel, sha256, bytes, seconds: Math.round(tech.facts!.seconds * 1000) / 1000, reports };
    } finally {
      fs.rmSync(part, { force: true });
    }
  }
}

/**
 * Why a final may not be made from the workspace's draft in `mode`, or null: the draft's record names another render
 * mode (renders/draft.json, written with every draft). No draft, or one without a mode: null.
 */
function draftModeMismatch(workspaceDir: string, mode: RenderMode): string | null {
  let rec: { mode?: unknown };
  try { rec = JSON.parse(fs.readFileSync(resolveInside(workspaceDir, `${WORKSPACE.renders}/draft.json`), 'utf8')); } catch { return null; }
  if (typeof rec?.mode !== 'string' || rec.mode === mode) return null;
  return `the draft in renders/ was drawn in render mode "${rec.mode}" and this final would be drawn in "${mode}", which can draw a different picture; render the draft again first`;
}

function sha256File(f: string): string {
  const h = createHash('sha256'), fd = fs.openSync(f, 'r'), buf = Buffer.alloc(1 << 20);
  try { let n; while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) h.update(buf.subarray(0, n)); } finally { fs.closeSync(fd); }
  return h.digest('hex');
}
