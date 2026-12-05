// The render tool's settings, read from the environment (or the `env` a caller passes) when the tool is made and at
// each render, so a change needs no code change. Product values have no default: a missing or malformed one throws,
// naming it, before anything is charged or started. Tests state their own values.
//
//   RENDER_MODE                    `sandbox` (also when unset): the film is rendered in the per-job container through
//                                  lib/host, with the worker image's software renderer and no network. The production
//                                  path. `local-gpu-test-only`: TEST-ONLY, the film is rendered ON THIS MACHINE with the
//                                  system Chrome on the graphics card, with NO container: the agent's code runs
//                                  unsandboxed (README). `sandbox-gpu`: the same job container as `sandbox`, with
//                                  the machine's NVIDIA card given to it (lib/host's `gpu` option) and the GPU worker
//                                  image (worker/Dockerfile.gpu); the render refuses to draw in software. Selected by
//                                  that exact value only. Any other value throws; so does `local-gpu-test-only` when
//                                  NODE_ENV is `production`.
//   RENDER_GPU_IMAGE               sandbox-gpu only, and required there (no default): the GPU worker image, e.g. the
//                                  tag built from worker/Dockerfile.gpu. Ignored in the other modes.
//   RENDER_GPU_DEVICES             sandbox-gpu only: `all` (default) or one card's index.
//   RENDER_GPU_RENDERER            sandbox-gpu only: comma-separated substrings, one of which the browser's WebGL renderer
//                                  string must contain (default `NVIDIA`); a software renderer is refused whatever this
//                                  says. Handed to the worker as ENGINE_GPU_RENDERER and checked again on the record.
//   RENDER_BLOCK_SECONDS           whole seconds >= 1. A block of running time is charged before it starts (REQ-PROD-61).
//                                  Its value is open (REQ-PROD-61's Source).
//   RENDER_USD_MICROS_PER_SECOND   whole millionths of a dollar >= 0: what one second of the renderer's running time
//                                  costs ViralFarm. A block's price is this times RENDER_BLOCK_SECONDS.
//   LOOK_MAX_FRAMES                whole number >= 1, at most 20: the most frames one look_at_frames request returns.
//   RENDER_MAX_CONCURRENT          whole number >= 1, optional: the most renders this process runs at once (REQ-TECH-89);
//                                  further renders wait in order (./slots.ts), at most RENDER_TIMEOUT_MS, at no cost.
//                                  Unset: no limit but the card's. Whatever it says, at most ONE render runs on a
//                                  graphics card at a time (sandbox-gpu, local-gpu-test-only).
//
// The render's own sizes and limits are lib/pipeline's (loadPipelineConfig: FINAL_SCALE, DRAFT_CHUNK_FRAMES,
// FINAL_CHUNK_FRAMES, RENDER_CONCURRENCY, RENDER_TIMEOUT_MS, PROBE_TIMEOUT_MS, PROBE_FINAL_DRAW_EVERY, TIME_CHECK_MODE,
// TIME_CHECK_SAMPLES, MAX_STILL_SECONDS, MIN_VIDEO_SECONDS, MAX_VIDEO_SECONDS, WORKER_IMAGE, JOB_CONTAINER_PREFIX) and
// the worker's (worker/config.mjs: DRAFT_SCALE, DRAFT_FPS, FINAL_FPS and the check limits), read from the same `env`.
import { loadPipelineConfig, type PipelineConfig } from '../pipeline/config';
import { config as workerConfigFromProcess, CONFIG_NAMES, type Config as WorkerConfig } from '../../worker/index.mjs';

export type Env = Record<string, string | undefined>;
export type RenderMode = 'sandbox' | 'sandbox-gpu' | 'local-gpu';

/** The one value that selects the unsandboxed mode. Deliberately long, so it is never typed by accident. */
export const LOCAL_GPU_MODE_VALUE = 'local-gpu-test-only';
/** The one value that selects the sandboxed graphics-card mode. */
export const SANDBOX_GPU_MODE_VALUE = 'sandbox-gpu';

/** The sandbox-gpu mode's own settings (null in the other modes, whatever RENDER_GPU_* say). */
export interface GpuRenderConfig { image: string; devices: string; renderers: string[] }

export class RenderConfigError extends Error {
  constructor(message: string) { super(message); this.name = 'RenderConfigError'; }
}

export interface RenderConfig {
  mode: RenderMode;
  /** Set in sandbox-gpu mode only. */
  gpu: GpuRenderConfig | null;
  blockSeconds: number;
  usdMicrosPerSecond: number;
  /** usdMicrosPerSecond x blockSeconds: one block's provider cost, millionths of a dollar. */
  blockUsdMicros: number;
  lookMaxFrames: number;
  /** RENDER_MAX_CONCURRENT; null: no limit but one render per graphics card. */
  maxConcurrent: number | null;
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
  if (raw === SANDBOX_GPU_MODE_VALUE) return 'sandbox-gpu';
  if (raw === LOCAL_GPU_MODE_VALUE) {
    if ((env.NODE_ENV ?? '').trim() === 'production') throw new RenderConfigError(`RENDER_MODE=${LOCAL_GPU_MODE_VALUE} runs agent-written code unsandboxed on this machine; it is refused when NODE_ENV is production`);
    return 'local-gpu';
  }
  throw new RenderConfigError(`RENDER_MODE must be sandbox (or unset), ${SANDBOX_GPU_MODE_VALUE} or ${LOCAL_GPU_MODE_VALUE}; got "${raw}"`);
}

/** The sandbox-gpu settings; throws naming a missing or malformed one. */
export function gpuRenderConfig(env: Env): GpuRenderConfig {
  const image = (env.RENDER_GPU_IMAGE ?? '').trim();
  if (!image) throw new RenderConfigError(`RENDER_GPU_IMAGE is not set: RENDER_MODE=${SANDBOX_GPU_MODE_VALUE} needs the GPU worker image (worker/Dockerfile.gpu); it has no default`);
  if (!/^[a-z0-9][a-z0-9._\/:@-]{0,254}$/.test(image)) throw new RenderConfigError(`RENDER_GPU_IMAGE is not an image reference: "${image}"`);
  const devices = (env.RENDER_GPU_DEVICES ?? '').trim() || 'all';
  if (!/^(all|\d{1,2})$/.test(devices)) throw new RenderConfigError(`RENDER_GPU_DEVICES must be all or one card's index; got "${devices}"`);
  const raw = (env.RENDER_GPU_RENDERER ?? '').trim();
  const renderers = raw ? raw.split(',').map((x) => x.trim()).filter(Boolean) : ['NVIDIA'];
  if (!renderers.length || renderers.some((x) => !/^[A-Za-z0-9 ._()-]{2,64}$/.test(x))) throw new RenderConfigError(`RENDER_GPU_RENDERER must be comma-separated names of graphics cards (letters, digits, spaces, . _ ( ) -); got "${raw}"`);
  return { image, devices, renderers };
}

export function readRenderConfig(env: Env = process.env): RenderConfig {
  const mode = renderMode(env);
  const gpu = mode === 'sandbox-gpu' ? gpuRenderConfig(env) : null;
  const blockSeconds = whole(env, 'RENDER_BLOCK_SECONDS', 1, 24 * 3600);
  const usdMicrosPerSecond = whole(env, 'RENDER_USD_MICROS_PER_SECOND', 0);
  const lookMaxFrames = whole(env, 'LOOK_MAX_FRAMES', 1, 20);
  const maxConcurrent = (env.RENDER_MAX_CONCURRENT ?? '').trim() === '' ? null : whole(env, 'RENDER_MAX_CONCURRENT', 1, 10_000);
  let pipeline: PipelineConfig, worker: WorkerConfig;
  try { pipeline = loadPipelineConfig(env); worker = workerConfig(env); } catch (e) { throw new RenderConfigError((e as Error).message); }
  const blockUsdMicros = usdMicrosPerSecond * blockSeconds;
  if (!Number.isSafeInteger(blockUsdMicros)) throw new RenderConfigError('RENDER_USD_MICROS_PER_SECOND x RENDER_BLOCK_SECONDS is too large');
  return { mode, gpu, blockSeconds, usdMicrosPerSecond, blockUsdMicros, lookMaxFrames, maxConcurrent, pipeline, worker };
}
