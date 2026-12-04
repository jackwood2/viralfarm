// The worker host's config (REQ-TECH-43): a job container's limits and the image it runs.
//
// PLACEHOLDERS: none of the default values below is a decision. They are sized so the sample film renders
// in the local image (docs/research/render-benchmark-2026-12-04.md measured 1 GB or more per Chromium) and
// wait on a measured job and on the host chosen under A4. Set the real ones through the environment:
//   JOB_CPUS, JOB_MEMORY_MB, JOB_PIDS, JOB_WORK_DISK_MB, JOB_TMP_DISK_MB, JOB_SHM_MB, JOB_MAX_SECONDS,
//   JOB_COPY_OUT_MAX_MB, WORKER_IMAGE, WORKER_USER, WORKER_WORK_DIR
import type { ContainerLimits } from './types';

/** PLACEHOLDER limits, not decided. */
const PLACEHOLDER_LIMITS: ContainerLimits = {
  cpus: 2,
  memoryMb: 4096,
  pids: 512,
  workDiskMb: 1024,
  tmpDiskMb: 1024,
  shmMb: 1024,
  maxSeconds: 3600,
};

export interface HostConfig {
  limits: ContainerLimits;
  /** Most bytes one copy-out may bring back (PLACEHOLDER 2048 MiB). */
  copyOutMaxBytes: number;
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

/** The host config, from the environment where set. Read on every call so a test or a job can set it. */
export function hostConfig(env: Record<string, string | undefined> = process.env): HostConfig {
  const limits = {} as ContainerLimits;
  for (const [k, name] of Object.entries(ENV_LIMITS) as [keyof ContainerLimits, string][]) {
    limits[k] = num(env, name, PLACEHOLDER_LIMITS[k], { whole: k !== 'cpus' });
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
    copyOutMaxBytes: num(env, 'JOB_COPY_OUT_MAX_MB', 2048) * 1024 * 1024,
    image: env.WORKER_IMAGE?.trim() || 'viralfarm-worker',
    user,
    workDir,
  };
}
