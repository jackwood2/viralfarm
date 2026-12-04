// Running a stage's work in the job's container (REQ-TECH-41, 42, 43, 13): one container per stage attempt,
// started from the worker image with an empty work folder; the job's saved files copied in, the work done by
// commands the control plane runs in it (it has no network), the results copied out, and the container
// destroyed. When the worker loses its claim, the stage's abort signal destroys the container at once, which
// kills everything running in it.
//
// Each container is started for a named stage (REQ-TECH-43: the host reads JOB_<STAGE>_* limits first), so a
// render can be given more processors, memory and time than an agent's tools: containers that render (the render
// stage, and the check stage's drafts and final) are started as `render`; the check stage's agent works in one
// started as `check`.
import fs from 'node:fs';
import path from 'node:path';
import type { FileSet, JobContainer, WorkerHost } from '../host';
import type { PipelineConfig } from './config';
import { errorText, type Log } from './log';

export class StageAborted extends Error {
  constructor(why: string) {
    super(`the stage was abandoned: ${why}`);
    this.name = 'StageAborted';
  }
}

export function throwIfAborted(signal: AbortSignal): void {
  if (signal.aborted) throw new StageAborted(String(signal.reason ?? 'aborted'));
}

/**
 * Starts the job's container, runs `fn` with it, and destroys it whatever happens. If `signal` fires while `fn`
 * runs, the container is destroyed immediately (every process in it dies), so `fn`'s command fails and the
 * stage ends.
 */
export async function withJobContainer<T>(
  host: WorkerHost,
  opts: {
    jobId: string; config: PipelineConfig; signal: AbortSignal; log: Log; stage: string; attempt: number;
    /** The stage whose limits the host applies (JOB_<STAGE>_*); default `stage`. */
    hostStage?: string;
  },
  fn: (c: JobContainer) => Promise<T>,
): Promise<T> {
  throwIfAborted(opts.signal);
  const t0 = Date.now();
  const hostStage = opts.hostStage ?? opts.stage;
  const c = await host.start({ jobId: opts.jobId, namePrefix: opts.config.containerPrefix, stage: hostStage, ...(opts.config.workerImage ? { image: opts.config.workerImage } : {}) });
  const ctx = { component: 'pipeline.container', job: opts.jobId, stage: opts.stage, attempt: opts.attempt };
  opts.log({ level: 'info', ...ctx, message: 'container started', container: c.name, kind: hostStage, ms: Date.now() - t0 });
  const onAbort = () => {
    opts.log({ level: 'warn', ...ctx, message: 'claim lost: destroying the container', container: c.name });
    void c.destroy();
  };
  opts.signal.addEventListener('abort', onAbort, { once: true });
  try {
    throwIfAborted(opts.signal);
    return await fn(c);
  } catch (e) {
    if (opts.signal.aborted) throw new StageAborted(String(opts.signal.reason ?? 'aborted'));
    throw e;
  } finally {
    opts.signal.removeEventListener('abort', onAbort);
    await c.destroy();
    opts.log({ level: 'info', ...ctx, message: 'container destroyed', container: c.name, ms: Date.now() - t0 });
  }
}

/** The film's URL path as the engine's page takes it: the work folder is served under the image's /app. */
export function filmUrl(c: JobContainer): string {
  if (!c.workDir.startsWith('/app/')) throw new Error(`the work folder ${c.workDir} is not under /app, where the engine's page serves files from`);
  return `${c.workDir.slice('/app'.length)}/film.js`;
}

export interface RenderedFilm {
  /** The video, on the control plane's disk (copied out with copyOutTo: never whole in memory on the way). */
  file: string;
  /** The worker's film record (worker/README.md): frames, renderer, image, the film's hash, the sync result. */
  record: { frames: number; fps: number; width: number; height: number; seconds: number; renderer: string; image: string; filmHash?: string; [k: string]: unknown };
  /** How long the render command ran. */
  ms: number;
}

/**
 * Stops every process the job has running in the container (copy-out's own `stopProcesses`, without copying):
 * `kill -9 -1` as the job's user reaches all of that user's processes but the one sending it.
 */
export async function stopEverything(c: JobContainer): Promise<void> {
  const r = await c.run(['sh', '-c', 'kill -9 -1 2>/dev/null; exit 0'], { timeoutMs: 30_000 });
  if (r.timedOut || r.exitCode !== 0) throw new Error(`could not stop the processes in the job's container (exit ${r.exitCode})`);
}

/**
 * Renders the film in the work folder with the worker's own command (worker/plan.mjs: the sync and cut checks,
 * chunks, the join), as a draft or the final. Inputs must already be copied in: film.js and its files,
 * beats.json, words.json, voice.wav. Afterwards every process left in the container is stopped and the render's
 * outputs are streamed out into `outDir` (copyOutTo: hashed on the way, nothing held whole in memory).
 */
export async function renderInContainer(
  c: JobContainer,
  opts: { kind: 'draft' | 'final'; config: PipelineConfig; log: Log; ctx: { job: string; stage: string; attempt: number }; outDir: string },
): Promise<RenderedFilm> {
  const { config } = opts;
  const out = `out/${opts.kind}.mp4`;
  const w = c.workDir;
  const args = ['node', '/app/worker/plan.mjs', '--film', filmUrl(c), '--audio', `${w}/voice.wav`, '--out', `${w}/${out}`,
    '--beats', `${w}/beats.json`, '--words', `${w}/words.json`, '--concurrency', String(config.renderConcurrency)];
  if (opts.kind === 'draft') args.push('--draft', '--chunk-frames', String(config.draftChunkFrames));
  else args.push('--scale', String(config.finalScale), '--chunk-frames', String(config.finalChunkFrames));
  const env = {
    MIN_VIDEO_SECONDS: String(config.timelineBounds.minSeconds), MAX_VIDEO_SECONDS: String(config.timelineBounds.maxSeconds),
    DRAFT_SCALE: String(config.draftScale), DRAFT_FPS: String(config.draftFps),
    TIME_CHECK_MODE: config.timeCheckMode, TIME_CHECK_SAMPLES: String(config.timeCheckSamples),
  };
  opts.log({ level: 'info', component: 'pipeline.render', ...opts.ctx, message: 'render started', kind: opts.kind, scale: opts.kind === 'draft' ? config.draftScale : config.finalScale });
  const r = await c.run(args, { timeoutMs: config.renderTimeoutMs, cwd: '/app', env });
  if (r.timedOut) throw new Error(`the ${opts.kind} render took longer than ${config.renderTimeoutMs} ms`);
  if (r.exitCode !== 0) {
    // the worker prints `[code] message` on stderr (worker/README.md): the film's own fault, given to the attempt
    throw new Error(`the ${opts.kind} render failed: ${r.stderr.trim().split('\n').slice(-2).join(' ')}`);
  }
  fs.rmSync(opts.outDir, { recursive: true, force: true });
  fs.mkdirSync(opts.outDir, { recursive: true });
  const copied = await c.copyOutTo(opts.outDir, { stopProcesses: true });
  const video = copied.changed.get(out), rec = copied.changed.get(`${out}.json`);
  if (!video || !rec) throw new Error(`the ${opts.kind} render left no ${out} and record`);
  const record = JSON.parse(fs.readFileSync(rec.path, 'utf8'));
  // only the video and its record are kept: anything else the render left is removed from the control plane's disk
  for (const [name, f] of copied.changed) if (name !== out && name !== `${out}.json`) fs.rmSync(f.path, { force: true });
  opts.log({ level: 'info', component: 'pipeline.render', ...opts.ctx, message: 'render finished', kind: opts.kind, frames: record.frames, width: record.width, height: record.height, ms: r.durationMs, bytes: video.size });
  return { file: path.resolve(video.path), record, ms: r.durationMs };
}

/** Copies files in, logging a failure with its cause. */
export async function copyIn(c: JobContainer, files: FileSet, log: Log, ctx: { job: string; stage: string; attempt: number }): Promise<void> {
  try {
    await c.copyIn(files);
  } catch (e) {
    log({ level: 'error', component: 'pipeline.container', ...ctx, message: 'copy-in failed', error: errorText(e) });
    throw e;
  }
}
