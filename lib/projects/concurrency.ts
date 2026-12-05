// The worker's own settings for running turns side by side (chaos finding 3) and for the conversation's record at the
// end of a turn (chaos finding 2). Unlike ./config.ts these have defaults: they are about how a worker process runs,
// not about a creator's product, and a worker must run without them. Every default is a PLACEHOLDER, to be set from
// measurements of the deployed system.
import { ProjectsError } from './errors';
import type { Env } from './config';

export interface WorkerRunSettings {
  /**
   * WORKER_MAX_TURNS: turns one worker process runs at once. Default 4. What bounds it is memory: each turn runs the
   * Agent SDK's program (Claude Code). Measured on this machine (docs/handover/fix-chaos-findings.md): the peak resident
   * memory of 169 such programs during the chaos runs was 230 MB at the median and 236 MB at most (short turns with a
   * stand-in model; a long real turn holds a longer conversation and may need more). Plus the worker's own heap and the
   * turn's ffmpeg or render work. Four turns: about 1 GB for the programs. Set it from the host's memory:
   * (memory for the worker - about 300 MB for the worker itself) / about 250 MB.
   */
  maxTurns: number;
  /**
   * CREATOR_MAX_RUNNING_TURNS: turns of ONE creator in progress at once, across every worker. Default 2. One creator's
   * stuck work (a hung model request, a slow render) can then hold at most this many places, and every other creator's
   * work is always taken while the workers have room (REQ-TECH-93: "one creator's failure does not slow or stop
   * another's work").
   */
  creatorMaxRunningTurns: number;
  /**
   * SESSION_RECORD_FLUSH_MS: at the end of a turn, how long the worker waits for batches of the conversation's record
   * the database has not taken yet (an outage). Default 20,000 ms. What is still unwritten then is given up and the
   * record marked incomplete: the next turn starts a new conversation from the saved files with a recap (REQ-TECH-75).
   */
  recordFlushMs: number;
}

export const WORKER_RUN_DEFAULTS: WorkerRunSettings = { maxTurns: 4, creatorMaxRunningTurns: 2, recordFlushMs: 20_000 };

const NAMES: [keyof WorkerRunSettings, string, number, number][] = [
  ['maxTurns', 'WORKER_MAX_TURNS', 1, 64],
  ['creatorMaxRunningTurns', 'CREATOR_MAX_RUNNING_TURNS', 1, 1000],
  ['recordFlushMs', 'SESSION_RECORD_FLUSH_MS', 0, 600_000],
];

/** The settings, each defaulting to WORKER_RUN_DEFAULTS; a malformed one throws, naming it. */
export function readWorkerRunSettings(env: Env = process.env): WorkerRunSettings {
  const out = { ...WORKER_RUN_DEFAULTS };
  for (const [key, name, min, max] of NAMES) {
    const raw = env[name];
    if (raw === undefined || raw.trim() === '') continue;
    const n = Number(raw.trim());
    if (!/^\d+$/.test(raw.trim()) || !Number.isSafeInteger(n) || n < min || n > max) {
      throw new ProjectsError(`${name} must be a whole number from ${min} to ${max}, got "${raw}"`, 'config');
    }
    out[key] = n;
  }
  return out;
}
