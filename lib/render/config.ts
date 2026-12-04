// The render tool's settings, read from the environment (or the `env` a caller passes) when the tool is made and at
// each render, so a change needs no code change. Product values have no default: a missing or malformed one throws,
// naming it, before anything is charged or started. Tests state their own values.
//
//   RENDER_MODE                    `sandbox` (also when unset): the film is rendered in the per-job container through
//                                  lib/host, with the worker image's software renderer and no network. The production
//                                  path. `local-gpu-test-only`: TEST-ONLY, the film is rendered ON THIS MACHINE with the
//                                  system Chrome on the graphics card, with NO container: the agent's code runs
//                                  unsandboxed (README). Any other value throws; so does `local-gpu-test-only` when
//                                  NODE_ENV is `production`.
//   RENDER_BLOCK_SECONDS           whole seconds >= 1. A block of running time is charged before it starts (REQ-PROD-61).
//                                  Its value is open (REQ-PROD-61's Source).
//   RENDER_USD_MICROS_PER_SECOND   whole millionths of a dollar >= 0: what one second of the renderer's running time
//                                  costs ViralFarm. A block's price is this times RENDER_BLOCK_SECONDS.
//   LOOK_MAX_FRAMES                whole number >= 1, at most 20: the most frames one look_at_frames request returns.
//
// The render's own sizes and limits are lib/pipeline's (loadPipelineConfig: FINAL_SCALE, DRAFT_CHUNK_FRAMES,
// FINAL_CHUNK_FRAMES, RENDER_CONCURRENCY, RENDER_TIMEOUT_MS, PROBE_TIMEOUT_MS, PROBE_FINAL_DRAW_EVERY, TIME_CHECK_MODE,
// TIME_CHECK_SAMPLES, MAX_STILL_SECONDS, MIN_VIDEO_SECONDS, MAX_VIDEO_SECONDS, WORKER_IMAGE, JOB_CONTAINER_PREFIX) and
// the worker's (worker/config.mjs: DRAFT_SCALE, DRAFT_FPS, FINAL_FPS and the check limits), read from the same `env`.
import { loadPipelineConfig, type PipelineConfig } from '../pipeline/config';
import { config as workerConfigFromProcess, CONFIG_NAMES, type Config as WorkerConfig } from '../../worker/index.mjs';

export type Env = Record<string, string | undefined>;
export type RenderMode = 'sandbox' | 'local-gpu';

/** The one value that selects the unsandboxed mode. Deliberately long, so it is never typed by accident. */
export const LOCAL_GPU_MODE_VALUE = 'local-gpu-test-only';

export class RenderConfigError extends Error {
  constructor(message: string) { super(message); this.name = 'RenderConfigError'; }
}

export interface RenderConfig {
  mode: RenderMode;
  blockSeconds: number;
  usdMicrosPerSecond: number;
  /** usdMicrosPerSecond x blockSeconds: one block's provider cost, millionths of a dollar. */
  blockUsdMicros: number;
  lookMaxFrames: number;
  pipeline: PipelineConfig;
  worker: WorkerConfig;
}

function whole(env: Env, name: string, min: number, max = Number.MAX_SAFE_INTEGER): number {
  const raw = env[name];
  if (raw === undefined || raw.trim() === '') throw new RenderConfigError(`${name} is not set: it has no default`);
  if (!/^\d+$/.test(raw.trim())) throw new RenderConfigError(`${name} must be a whole number; got "${raw}"`);
  const n = Number(raw.trim());
  if (!Number.isSafeInteger(n) || n < min || n > max) throw new RenderConfigError(`${name} must be between ${min} and ${max}; got ${raw}`);
  return n;
}

/**
 * The worker's own config (worker/config.mjs) as it reads `env`: the worker reads process.env only, so its names are
 * set from `env` for the duration of one synchronous call and put back. Nothing else runs in between.
 */
export function workerConfig(env: Env): WorkerConfig {
  if (env === process.env) return workerConfigFromProcess();
  const saved = new Map<string, string | undefined>();
  for (const k of CONFIG_NAMES) { saved.set(k, process.env[k]); if (env[k] === undefined) delete process.env[k]; else process.env[k] = env[k]; }
  try { return workerConfigFromProcess(); } finally {
    for (const [k, v] of saved) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
}

/** The worker's settings to hand to the render process: every worker setting `env` sets, as given. */
export function workerEnv(env: Env): Record<string, string> {
  const out: Record<string, string> = {};
  for (const k of CONFIG_NAMES) if (env[k] !== undefined && env[k]!.trim() !== '') out[k] = env[k]!.trim();
  return out;
}

export function renderMode(env: Env): RenderMode {
  const raw = (env.RENDER_MODE ?? '').trim();
  if (raw === '' || raw === 'sandbox') return 'sandbox';
  if (raw === LOCAL_GPU_MODE_VALUE) {
    if ((env.NODE_ENV ?? '').trim() === 'production') throw new RenderConfigError(`RENDER_MODE=${LOCAL_GPU_MODE_VALUE} runs agent-written code unsandboxed on this machine; it is refused when NODE_ENV is production`);
    return 'local-gpu';
  }
  throw new RenderConfigError(`RENDER_MODE must be sandbox (or unset) or ${LOCAL_GPU_MODE_VALUE}; got "${raw}"`);
}

export function readRenderConfig(env: Env = process.env): RenderConfig {
  const mode = renderMode(env);
  const blockSeconds = whole(env, 'RENDER_BLOCK_SECONDS', 1, 24 * 3600);
  const usdMicrosPerSecond = whole(env, 'RENDER_USD_MICROS_PER_SECOND', 0);
  const lookMaxFrames = whole(env, 'LOOK_MAX_FRAMES', 1, 20);
  let pipeline: PipelineConfig, worker: WorkerConfig;
  try { pipeline = loadPipelineConfig(env); worker = workerConfig(env); } catch (e) { throw new RenderConfigError((e as Error).message); }
  const blockUsdMicros = usdMicrosPerSecond * blockSeconds;
  if (!Number.isSafeInteger(blockUsdMicros)) throw new RenderConfigError('RENDER_USD_MICROS_PER_SECOND x RENDER_BLOCK_SECONDS is too large');
  return { mode, blockSeconds, usdMicrosPerSecond, blockUsdMicros, lookMaxFrames, pipeline, worker };
}
