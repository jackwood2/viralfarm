// The pipeline's config constants, read from environment variables.
//
// PLACEHOLDERS: none of the defaults below is a decision. MAX_STILL_SECONDS is named by REQ-TECH-56 with no
// value anywhere in the requirements; the render compute figures wait on the worker host (A4) and a measured
// job; the rest are sizes for local runs and tests. Set them through the environment.

import { loadTimelineBounds, type TimelineBounds } from '../agent';

export interface PipelineConfig {
  /** REQ-TECH-56: the longest stretch of the draft that may be frozen (identical frames), in seconds. */
  maxStillSeconds: number;
  /** REQ-TECH-39: the draft's scale and frame rate (passed to the worker's render as DRAFT_SCALE, DRAFT_FPS). */
  draftScale: number;
  draftFps: number;
  /**
   * The final render's scale. 1 (1080 x 1920) in production; REQ-TECH-31 fixes the final at full size. Tests
   * may lower it to save time, and say so.
   */
  finalScale: number;
  /** Frames per render chunk (a whole number of keyframe intervals: 15 at 15 and 30 fps). */
  draftChunkFrames: number;
  finalChunkFrames: number;
  /** Browsers drawing at once inside one job's container. */
  renderConcurrency: number;
  /** Time limit of one render command in the container, ms. */
  renderTimeoutMs: number;
  /** Time limit of the check stage's page probe in the container, ms. */
  probeTimeoutMs: number;
  /**
   * The probe poses every frame of the video it checks (the draft's at DRAFT_FPS, the final's at its own rate) and
   * draws, in the hook beat, every frame of the draft and every `probeFinalDrawEvery`-th frame of the final
   * (drawing at full size is the probe's one heavy part; 3 at 30 fps keeps the old 0.1 s and still covers odd and
   * even final frames). PROBE_STEP_SECONDS is gone (verification phase 4, P2).
   */
  probeFinalDrawEvery: number;
  /** REQ-TECH-33: the render's time-only check (worker/README.md): `sampled` (default) or `full`, and the sampled check's frames per segment. */
  timeCheckMode: 'sampled' | 'full';
  timeCheckSamples: number;
  /**
   * PLACEHOLDER compute prices (no evidence: the worker host is not chosen, A4). The worst case reserved for
   * one draft render and for the final render, and the rate a stage reports for the container's measured
   * running time, in millionths of a dollar. A reported compute cost is never above its worst case.
   */
  draftRenderWorstCaseMicros: number;
  finalRenderWorstCaseMicros: number;
  computeMicrosPerSecond: number;
  /** REQ-TECH-54's bounds, for validating the timeline (and the render's length bounds). */
  timelineBounds: TimelineBounds;
  /** The worker image a job's container runs. */
  workerImage: string | undefined;
  /** Prefix of every job container's name. */
  containerPrefix: string;
}

function num(env: Record<string, string | undefined>, name: string, dflt: number, opts: { whole?: boolean; min?: number } = {}): number {
  const raw = env[name];
  if (raw === undefined || raw.trim() === '') return dflt;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < (opts.min ?? 0) || (opts.whole && !Number.isInteger(n))) {
    throw new Error(`${name} must be a ${opts.whole ? 'whole ' : ''}number of at least ${opts.min ?? 0}, got "${raw}"`);
  }
  return n;
}

function timeCheckMode(env: Record<string, string | undefined>): 'sampled' | 'full' {
  const raw = (env.TIME_CHECK_MODE ?? '').trim();
  if (raw === '' || raw === 'sampled') return 'sampled';
  if (raw === 'full') return 'full';
  throw new Error(`TIME_CHECK_MODE must be sampled or full, got "${raw}"`);
}

export function loadPipelineConfig(env: Record<string, string | undefined> = process.env): PipelineConfig {
  if ((env.PROBE_STEP_SECONDS ?? '').trim()) throw new Error('PROBE_STEP_SECONDS is no longer a setting: the probe samples every frame of the video it checks (PROBE_FINAL_DRAW_EVERY sets how many final frames of the hook it draws)');
  return {
    maxStillSeconds: num(env, 'MAX_STILL_SECONDS', 1.0, { min: 0.01 }), // PLACEHOLDER
    draftScale: num(env, 'DRAFT_SCALE', 0.5, { min: 0.01 }),
    draftFps: num(env, 'DRAFT_FPS', 15, { whole: true, min: 1 }),
    finalScale: num(env, 'FINAL_SCALE', 1, { min: 0.01 }),
    draftChunkFrames: num(env, 'DRAFT_CHUNK_FRAMES', 30, { whole: true, min: 1 }), // PLACEHOLDER
    finalChunkFrames: num(env, 'FINAL_CHUNK_FRAMES', 60, { whole: true, min: 1 }), // PLACEHOLDER
    renderConcurrency: num(env, 'RENDER_CONCURRENCY', 2, { whole: true, min: 1 }), // PLACEHOLDER
    renderTimeoutMs: num(env, 'RENDER_TIMEOUT_MS', 30 * 60_000, { whole: true, min: 1 }), // PLACEHOLDER
    probeTimeoutMs: num(env, 'PROBE_TIMEOUT_MS', 10 * 60_000, { whole: true, min: 1 }), // PLACEHOLDER
    probeFinalDrawEvery: num(env, 'PROBE_FINAL_DRAW_EVERY', 3, { whole: true, min: 1 }), // PLACEHOLDER
    timeCheckMode: timeCheckMode(env),
    timeCheckSamples: num(env, 'TIME_CHECK_SAMPLES', 6, { whole: true, min: 2 }),
    draftRenderWorstCaseMicros: num(env, 'DRAFT_RENDER_WORST_CASE_MICROS', 20_000, { whole: true, min: 1 }), // PLACEHOLDER: 2 credits
    finalRenderWorstCaseMicros: num(env, 'FINAL_RENDER_WORST_CASE_MICROS', 50_000, { whole: true, min: 1 }), // PLACEHOLDER: 5 credits
    computeMicrosPerSecond: num(env, 'COMPUTE_MICROS_PER_SECOND', 100, { whole: true, min: 0 }), // PLACEHOLDER: $0.36 an hour
    timelineBounds: loadTimelineBounds(env),
    workerImage: env.WORKER_IMAGE?.trim() || undefined,
    containerPrefix: env.JOB_CONTAINER_PREFIX?.trim() || 'vf-job-',
  };
}
