// The worker host's config (REQ-TECH-43): a job container's limits and the image it runs.
//
// PLACEHOLDERS: none of the default values below is a decision. They are sized so the sample film renders
// in the local image (docs/research/render-benchmark-2026-12-04.md measured 1 GB or more per Chromium) and
// wait on a measured job and on the host chosen under A4. Set the real ones through the environment:
//   JOB_CPUS, JOB_MEMORY_MB, JOB_PIDS, JOB_WORK_DISK_MB, JOB_WORK_FILES, JOB_TMP_DISK_MB, JOB_SHM_MB,
//   JOB_MAX_SECONDS, JOB_COPY_OUT_MAX_MB, JOB_COPY_OUT_MAX_FILE_MB, JOB_COPY_OUT_MAX_NAME_MB,
//   WORKER_IMAGE, WORKER_USER, WORKER_WORK_DIR
// Each JOB_ limit may also be set for one stage: JOB_<STAGE>_<NAME>, e.g. JOB_RENDER_MAX_SECONDS, which wins
// over JOB_<NAME> for a container started with `stage: 'render'`.
//
// What a measurement says about these placeholders (Verifier, 2026-12-04, the whole 7-second sample film at
// full size in the hardened container, 2 processors and 4 GiB): 488 s, peak memory 3.1 GiB. At that rate a
// 60-second film takes about 70 minutes, over the 3,600 s placeholder, and two browsers leave little memory
// spare. A render stage will need its own, larger JOB_RENDER_* values; an agent's tools need far less.
import type { ContainerLimits } from './types';
import type { CopyOutLimits } from './tar';

/** PLACEHOLDER limits, not decided. */
const PLACEHOLDER_LIMITS: ContainerLimits = {
  cpus: 2,
  memoryMb: 4096,
  pids: 512,
  workDiskMb: 1024,
  workFiles: 262_144,
  tmpDiskMb: 1024,
  shmMb: 1024,
  maxSeconds: 3600,
};

export interface HostConfig {
  limits: ContainerLimits;
  /**
   * Most bytes one copy-out may bring back: JOB_COPY_OUT_MAX_MB, but never more than the work folder can
   * hold (workDiskMb), which is also the default. Use copyOutLimits() for the limits of one container.
   */
  copyOutMaxBytes: number;
  /** JOB_COPY_OUT_MAX_MB in bytes if set, else null (then a container's own work folder size is the cap). */
  copyOutCapBytes: number | null;
  /** Most bytes in one file copied out (JOB_COPY_OUT_MAX_FILE_MB; default: no lower than the total). */
  copyOutMaxFileBytes: number | null;
  /** Most bytes of names in one copy-out (PLACEHOLDER 64 MiB). */
  copyOutMaxNameBytes: number;
  /** The worker image (worker/Dockerfile). PLACEHOLDER tag: the one worker/README.md builds. */
  image: string;
  /**
   * The user commands run as, `uid:gid`. 1001:1001 is `pwuser`, the user without administrator rights that
   * the base image (mcr.microsoft.com/playwright) already has; using it needs no change to the image.
   */
  user: string;
  /**
   * The work folder. Under /app because the engine's page serves /app (the repository root in the image),
   * so a job's own film at /app/job/film.js loads as /job/film.js, and nothing else under /app is writable.
   */
  workDir: string;
}

const ENV_LIMITS: Record<keyof ContainerLimits, string> = {
  cpus: 'JOB_CPUS',
  memoryMb: 'JOB_MEMORY_MB',
  pids: 'JOB_PIDS',
  workDiskMb: 'JOB_WORK_DISK_MB',
  workFiles: 'JOB_WORK_FILES',
  tmpDiskMb: 'JOB_TMP_DISK_MB',
  shmMb: 'JOB_SHM_MB',
  maxSeconds: 'JOB_MAX_SECONDS',
};

function num(env: Record<string, string | undefined>, name: string, dflt: number, { whole = true } = {}): number {
  const raw = env[name];
  if (raw === undefined || raw.trim() === '') return dflt;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0 || (whole && !Number.isInteger(n))) {
    throw new Error(`config: ${name} must be a positive ${whole ? 'whole ' : ''}number, not "${raw}"`);
  }
  return n;
}

/** Checks a set of limits; throws naming the first bad one. */
export function assertValidLimits(l: ContainerLimits): void {
  for (const [k, v] of Object.entries(l)) {
    if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0) throw new Error(`limits: ${k} must be a positive number, not ${v}`);
    if (k !== 'cpus' && !Number.isInteger(v)) throw new Error(`limits: ${k} must be a whole number, not ${v}`);
  }
  if (l.memoryMb < 64) throw new Error('limits: memoryMb below 64 cannot start the container');
  if (l.pids < 8) throw new Error('limits: pids below 8 cannot run a command');
}

/** A stage name as it may appear in a variable name. */
export const STAGE_NAME = /^[a-z][a-z_]{0,31}$/;

/**
 * The host config, from the environment where set. Read on every call so a test or a job can set it.
 * With `stage`, each limit is read from JOB_<STAGE>_<NAME> first.
 */
export function hostConfig(env: Record<string, string | undefined> = process.env, stage?: string): HostConfig {
  if (stage !== undefined && !STAGE_NAME.test(stage)) throw new Error(`config: a stage name is lower-case letters and _, not "${stage}"`);
  const limits = {} as ContainerLimits;
  for (const [k, name] of Object.entries(ENV_LIMITS) as [keyof ContainerLimits, string][]) {
    const general = num(env, name, PLACEHOLDER_LIMITS[k], { whole: k !== 'cpus' });
    limits[k] = stage ? num(env, name.replace(/^JOB_/, `JOB_${stage.toUpperCase()}_`), general, { whole: k !== 'cpus' }) : general;
  }
  assertValidLimits(limits);
  const user = env.WORKER_USER?.trim() || '1001:1001';
  if (!/^[1-9]\d*:[1-9]\d*$/.test(user)) throw new Error(`config: WORKER_USER must be uid:gid, neither 0, not "${user}"`);
  if (user.split(':').includes('65534')) throw new Error('config: WORKER_USER must not be 65534, the user the container\'s own processes run as');
  const workDir = env.WORKER_WORK_DIR?.trim() || '/app/job';
  if (!/^\/[A-Za-z0-9._\-/]+$/.test(workDir) || workDir.split('/').includes('..') || workDir.endsWith('/')) {
    throw new Error(`config: WORKER_WORK_DIR must be an absolute folder path, not "${workDir}"`);
  }
  return {
    limits,
    copyOutMaxBytes: Math.min(num(env, 'JOB_COPY_OUT_MAX_MB', limits.workDiskMb), limits.workDiskMb) * 1024 * 1024,
    copyOutCapBytes: env.JOB_COPY_OUT_MAX_MB ? num(env, 'JOB_COPY_OUT_MAX_MB', 1) * 1024 * 1024 : null,
    copyOutMaxFileBytes: env.JOB_COPY_OUT_MAX_FILE_MB ? num(env, 'JOB_COPY_OUT_MAX_FILE_MB', 1) * 1024 * 1024 : null,
    copyOutMaxNameBytes: num(env, 'JOB_COPY_OUT_MAX_NAME_MB', 64) * 1024 * 1024,
    image: env.WORKER_IMAGE?.trim() || 'viralfarm-worker',
    user,
    workDir,
  };
}

/**
 * What one copy-out from a container with `limits` may bring back. The total is never more than the work
 * folder can hold, whatever the files claim (a sparse file's apparent size counts in full).
 */
export function copyOutLimits(cfg: HostConfig, limits: ContainerLimits): CopyOutLimits {
  const work = limits.workDiskMb * 1024 * 1024;
  const total = Math.min(cfg.copyOutCapBytes ?? work, work);
  return {
    maxTotalBytes: total,
    maxFileBytes: Math.min(cfg.copyOutMaxFileBytes ?? total, total),
    maxFiles: limits.workFiles,
    maxNameBytes: cfg.copyOutMaxNameBytes,
  };
}
