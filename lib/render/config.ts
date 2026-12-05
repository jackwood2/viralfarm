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
//                                  costs ViralFarm on the local Docker host (a placeholder: our own machine has no bill
//                                  per second). A block's price is this times RENDER_BLOCK_SECONDS. NOT used when the
//                                  host is Modal (JOB_HOST=modal, or a Modal host passed in): the price per second is
//                                  then what the render container asks for (JOB_RENDER_CPUS, JOB_RENDER_MEMORY_MB, the
//                                  card MODAL_GPU) at Modal's rates (lib/host/price.ts: MODAL_CPU_USD_PER_CORE_SECOND,
//                                  MODAL_MEMORY_USD_PER_GIB_SECOND, MODAL_GPU_USD_PER_SECOND,
//                                  MODAL_SANDBOX_CPU_MEMORY_MULTIPLIER; no defaults), and a block is that times the
//                                  block, rounded up to a whole micro-dollar (REQ-TECH-80).
//   LOOK_MAX_FRAMES                whole number >= 1, at most 20: the most frames one look_at_frames request returns.
//   RENDER_MAX_CONCURRENT          whole number >= 1, optional: the most render containers that run at once (REQ-TECH-89);
//                                  further renders wait in order, at most RENDER_TIMEOUT_MS, at no cost. Counted across
//                                  every worker process and machine through the database (./dbslots.ts) unless
//                                  RENDER_SLOTS=process (this process only, ./slots.ts). Unset: no limit but the card's.
//                                  On a host whose containers share the machine's cards (local Docker), whatever it
//                                  says, at most ONE render runs on a graphics card at a time, in any process (./slots.ts
//                                  in this process, lib/host's card lock across processes). On a host that gives each
//                                  container a card of its own (Modal) only this count limits them.
//   RENDER_SLOTS                   `database` (also when unset) or `process`: where RENDER_MAX_CONCURRENT is counted.
//   RENDER_SLOT_LEASE_SECONDS      whole seconds >= 5: how long a shared slot outlives a holder that stopped renewing it
//                                  (a crashed process). PLACEHOLDER 150 (above Modal's default container lease, 125 s).
//   RENDER_SLOT_POLL_MS            whole ms >= 20: how often a render waiting for a shared slot asks again. PLACEHOLDER 1000.
//   RENDER_CARD_LOCK_DIR           the folder of the per-card lock files (lib/host/cardlock.ts); every worker process on a
//                                  machine must use the same one. Default under the system's temporary folder.
//
// The render's own sizes and limits are lib/pipeline's (loadPipelineConfig: FINAL_SCALE, DRAFT_CHUNK_FRAMES,
// FINAL_CHUNK_FRAMES, RENDER_CONCURRENCY, RENDER_TIMEOUT_MS, PROBE_TIMEOUT_MS, PROBE_FINAL_DRAW_EVERY, TIME_CHECK_MODE,
// TIME_CHECK_SAMPLES, MAX_STILL_SECONDS, MIN_VIDEO_SECONDS, MAX_VIDEO_SECONDS, WORKER_IMAGE, JOB_CONTAINER_PREFIX) and
// the worker's (worker/config.mjs: DRAFT_SCALE, DRAFT_FPS, FINAL_FPS and the check limits), read from the same `env`.
import { costUsdMicros, hostConfig, hostKind, modalPricePerSecond, modalRates, modalSettings, picosPerSecond, type PricePerSecond } from '../host';
import { loadPipelineConfig, type PipelineConfig } from '../pipeline/config';
import { readMaxUnconfirmedSeconds } from './blocks';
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

/** How a render's block is priced: a flat setting (local Docker), or what the container asks for at Modal's rates. */
export type RenderPrice =
  | { kind: 'flat'; usdMicrosPerSecond: number; blockUsdMicros: number }
  | { kind: 'modal'; perSecond: PricePerSecond; usdPicosPerSecond: bigint; blockUsdMicros: number; cpus: number; memoryMb: number; gpu: string | null };

export interface RenderConfig {
  mode: RenderMode;
  /** CONTAINER_MAX_UNCONFIRMED_SECONDS, the one rule shared with lib/commands (./blocks.ts maxUnconfirmedMs, R-2); default 15 when absent. */
  maxUnconfirmedSeconds?: number;
  /** Set in sandbox-gpu mode only. */
  gpu: GpuRenderConfig | null;
  /**
   * REQ-TECH-95: VIDEO_MAX_BYTES (lib/projects' limit on a stored video) when set: a final larger than it is refused by
   * the render tool before it reaches renders/, with its size told to the agent. Unset (or absent): not checked here,
   * and lib/projects still refuses to store it.
   */
  videoMaxBytes?: number | null;
  blockSeconds: number;
  /** RENDER_USD_MICROS_PER_SECOND; null when the host is Modal and it is not set. */
  usdMicrosPerSecond: number | null;
  /** One block's provider cost, millionths of a dollar (from `price`). */
  blockUsdMicros: number;
  /** How a block is priced for the host JOB_HOST names. */
  price: RenderPrice;
  lookMaxFrames: number;
  /** RENDER_MAX_CONCURRENT; null: no limit but one render per graphics card. */
  maxConcurrent: number | null;
  /** Where RENDER_MAX_CONCURRENT is counted. */
  slots: { shared: boolean; leaseSeconds: number; pollMs: number };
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

const optionalWhole = (env: Env, name: string, dflt: number, min: number, max: number) => ((env[name] ?? '').trim() === '' ? dflt : whole(env, name, min, max));

/**
 * The price of a render's block on a Modal host: what the render container asks for (lib/host's limits for the stage
 * `render`; the card MODAL_GPU in sandbox-gpu mode) at Modal's rates (lib/host/price.ts). Throws RenderConfigError
 * naming a missing rate.
 */
export function modalRenderPrice(env: Env, mode: RenderMode, blockSeconds: number): RenderPrice {
  try {
    const limits = hostConfig(env, 'render').limits;
    const gpu = mode === 'sandbox-gpu' ? modalSettings(env).gpu : null;
    const perSecond = modalPricePerSecond({ cpus: limits.cpus, memoryMb: limits.memoryMb, gpu }, modalRates(env));
    return { kind: 'modal', perSecond, usdPicosPerSecond: picosPerSecond(perSecond), blockUsdMicros: costUsdMicros(perSecond, blockSeconds), cpus: limits.cpus, memoryMb: limits.memoryMb, gpu };
  } catch (e) { throw new RenderConfigError((e as Error).message); }
}

export function readRenderConfig(env: Env = process.env): RenderConfig {
  const mode = renderMode(env);
  const gpu = mode === 'sandbox-gpu' ? gpuRenderConfig(env) : null;
  const blockSeconds = whole(env, 'RENDER_BLOCK_SECONDS', 1, 24 * 3600);
  let onModal: boolean;
  try { onModal = hostKind(env) === 'modal'; } catch (e) { throw new RenderConfigError((e as Error).message); }
  // on Modal the price comes from the container's resources and Modal's rates; the flat setting is for Docker
  const usdMicrosPerSecond = onModal && (env.RENDER_USD_MICROS_PER_SECOND ?? '').trim() === '' ? null : whole(env, 'RENDER_USD_MICROS_PER_SECOND', 0);
  const lookMaxFrames = whole(env, 'LOOK_MAX_FRAMES', 1, 20);
  const maxConcurrent = (env.RENDER_MAX_CONCURRENT ?? '').trim() === '' ? null : whole(env, 'RENDER_MAX_CONCURRENT', 1, 10_000);
  const slotsRaw = (env.RENDER_SLOTS ?? '').trim();
  if (slotsRaw !== '' && slotsRaw !== 'database' && slotsRaw !== 'process') throw new RenderConfigError(`RENDER_SLOTS must be database (or unset) or process; got "${slotsRaw}"`);
  const slots = { shared: slotsRaw !== 'process', leaseSeconds: optionalWhole(env, 'RENDER_SLOT_LEASE_SECONDS', 150, 5, 24 * 3600), pollMs: optionalWhole(env, 'RENDER_SLOT_POLL_MS', 1000, 20, 600_000) };
  let pipeline: PipelineConfig, worker: WorkerConfig;
  try { pipeline = loadPipelineConfig(env); worker = workerConfig(env); } catch (e) { throw new RenderConfigError((e as Error).message); }
  let price: RenderPrice;
  if (onModal) price = modalRenderPrice(env, mode, blockSeconds);
  else {
    const blockUsdMicros = usdMicrosPerSecond! * blockSeconds;
    if (!Number.isSafeInteger(blockUsdMicros)) throw new RenderConfigError('RENDER_USD_MICROS_PER_SECOND x RENDER_BLOCK_SECONDS is too large');
    price = { kind: 'flat', usdMicrosPerSecond: usdMicrosPerSecond!, blockUsdMicros };
  }
  let maxUnconfirmedSeconds: number;
  try { maxUnconfirmedSeconds = readMaxUnconfirmedSeconds(env); } catch (e) { throw new RenderConfigError((e as Error).message); }
  const videoMaxBytes = (env.VIDEO_MAX_BYTES ?? '').trim() === '' ? null : whole(env, 'VIDEO_MAX_BYTES', 1);
  return { mode, maxUnconfirmedSeconds, gpu, videoMaxBytes, blockSeconds, usdMicrosPerSecond, blockUsdMicros: price.blockUsdMicros, price, lookMaxFrames, maxConcurrent, slots, pipeline, worker };
}
