// The render tool (REQ-PROD-61, 62, 71; REQ-TECH-33, 39): lib/runner's renderer and frame viewer on the worker's real
// pipeline, charged by blocks of running time. See ./README.md.
import type { WorkerHost } from '../host';
import type { FrameViewer, Renderer } from '../runner/tools';
import type { Clock } from './blocks';
import { readRenderConfig, type Env, type RenderMode } from './config';
import { RenderTool, type RenderInfo, type RenderLogEntry, type RenderToolOptions } from './renderer';
import { FfmpegFrameViewer } from './viewer';

export { runInBlocks, monotonicClock, type Clock, type BlockCharge, type BlockOutcome, type BlockEvent, type RunningRender, type RunInBlocksOptions } from './blocks';
export { readRenderConfig, renderMode, gpuRenderConfig, workerConfig, workerEnv, modalRenderPrice, RenderConfigError, LOCAL_GPU_MODE_VALUE, SANDBOX_GPU_MODE_VALUE, type RenderConfig, type RenderMode, type RenderPrice, type GpuRenderConfig, type Env } from './config';
export { RenderSlots, renderSlots, SlotWaitError, type Cards } from './slots';
export { SharedRenderSlots, type SharedAcquire, type SharedSlotsOptions } from './dbslots';
export { RenderTool, type RenderInfo, type RenderJob, type Rendered, type RenderLogEntry, type RenderToolOptions } from './renderer';
export { FfmpegFrameViewer, LOOK_FRAME } from './viewer';
export { technicalFaults, videoReports, syncReports, draftCheckReports, draftAgainstFinal, draftLimits, sceneFromProbe, expected } from './checks';
export { SandboxBox, LocalBox, REPO_ROOT, type RenderBox } from './box';
export { DRIVER_SCRIPT, parseDriverOutput, type DriverResult, type DriverSpec } from './driver';

/**
 * The renderer and the frame viewer for lib/runner's `RunnerTools`, in place of its stand-ins:
 *   createSdkRunner({ gateway, sessions, tools: { ...createRenderTools({ db: pool }), voice, balanceOf } })
 * The mode is RENDER_MODE's (./config.ts); every setting is checked here, so a misconfigured tool fails at start.
 */
export function createRenderTools(o: { db: RenderToolOptions['db']; env?: Env; host?: WorkerHost; clock?: Clock; log?: (e: RenderLogEntry) => void; onRendered?: (info: RenderInfo) => void }): { renderer: Renderer & { mode: RenderMode }; viewer: FrameViewer } {
  const env = o.env ?? process.env;
  const cfg = readRenderConfig(env);
  return {
    renderer: new RenderTool({ db: o.db, env, host: o.host, clock: o.clock, log: o.log, onRendered: o.onRendered }),
    viewer: new FfmpegFrameViewer({ maxFrames: cfg.lookMaxFrames }),
  };
}
