// Test helper for the jobs tests (tests/req-tech-45 … 51, req-prod-49, 50, 56).
//
// Builds on tests/helpers/ledger-db.ts (a throwaway database with every migration applied). Adds a
// controllable clock, the jobs config a test chooses, and fake workers: plain functions that claim
// a stage and then finish it, fail it, stall (hold the lease and do nothing), die (stop renewing and
// lose their connection) or report a refusal. No test sleeps for a lease's length: time is passed in.
import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import {
  claimNextStage,
  finishStage,
  failAttempt,
  reportRefusal,
  createJob,
  loadJobsConfig,
  type Claim,
  type Flow,
  type JobsConfig,
  type WorkerStage,
} from '../../lib/jobs';
import type { Db } from '../../lib/ledger';
import { usd } from './ledger-db';

export { usd };

/** A clock the test moves by hand. Starts at the real time so budget periods are the current month. */
export class FakeClock {
  private t: number;
  constructor(start: Date = new Date()) {
    this.t = start.getTime();
  }
  now(): Date {
    return new Date(this.t);
  }
  advance(seconds: number): Date {
    this.t += seconds * 1000;
    return this.now();
  }
}

/** The jobs config for tests: a 60 s lease and the concurrency limit the test chooses. */
export function jobsTestConfig(over: Partial<JobsConfig> = {}): JobsConfig {
  return { ...loadJobsConfig({}), leaseSeconds: 60, maxConcurrentJobs: 2, ...over };
}

/** Every charged stage's worst case is `credits` credits. */
export const flatWorstCase = (credits = 50) => () => usd(credits);

/** The stages a worker runs for each flow, in order. */
export const WORKER_STAGES: WorkerStage[] = ['screen', 'timeline', 'scene_code', 'voice', 'render', 'check'];

export async function newJob(
  db: Db,
  channelId: string,
  clock: FakeClock,
  opts: { flow?: Flow; projectId?: string } = {},
) {
  return createJob(db, {
    channelId,
    projectId: opts.projectId ?? randomUUID(),
    flow: opts.flow ?? 'autopilot',
    kind: 'first',
    now: clock.now(),
  });
}

/** What a fake worker does with the stage it claimed. */
export type Behaviour =
  | { do: 'finish'; costCredits?: number }
  | { do: 'fail'; costCredits?: number }
  | { do: 'refuse'; reason: string }
  | { do: 'stall' }
  | { do: 'die'; connection?: pg.Client };

export interface WorkerLog {
  /** Every stage this worker ran, in order: what a real handler would have redone. */
  ran: { jobId: string; stage: WorkerStage; attempt: number }[];
}

/**
 * One fake worker step: claim the next stage (of `onlyJobId` if given), then act. Returns the claim
 * (or null if nothing was claimable) and the outcome of the write it made.
 */
export async function workerStep(
  db: Db,
  opts: {
    workerId: string;
    clock: FakeClock;
    config: JobsConfig;
    behaviour: (stage: WorkerStage, attempt: number) => Behaviour;
    log?: WorkerLog;
    onlyJobId?: string;
    worstCaseCredits?: number;
  },
): Promise<{ claim: Claim | null; outcome?: unknown }> {
  const claim = await claimNextStage(
    db,
    {
      workerId: opts.workerId,
      now: opts.clock.now(),
      onlyJobId: opts.onlyJobId,
      worstCaseMicros: flatWorstCase(opts.worstCaseCredits ?? 50),
    },
    opts.config,
  );
  if (!claim) return { claim };
  opts.log?.ran.push({ jobId: claim.jobId, stage: claim.stage, attempt: claim.attempt });
  const b = opts.behaviour(claim.stage, claim.attempt);
  const now = opts.clock.now();
  const base = { jobId: claim.jobId, fence: claim.fence, stage: claim.stage, now };
  switch (b.do) {
    case 'finish':
      return {
        claim,
        outcome: await finishStage(db, {
          ...base,
          resultRef: `jobs/${claim.jobId}/${claim.stage}/attempt-${claim.attempt}`,
          cost: { provider: 'fake', unit: 'tokens', unitsUsed: 100, costMicros: usd(b.costCredits ?? 5) },
        }),
      };
    case 'fail':
      return {
        claim,
        outcome: await failAttempt(db, {
          ...base,
          error: 'the fake worker failed',
          cost: { provider: 'fake', unit: 'tokens', unitsUsed: 10, costMicros: usd(b.costCredits ?? 1) },
        }),
      };
    case 'refuse':
      return { claim, outcome: await reportRefusal(db, { ...base, reason: b.reason }) };
    case 'stall':
      return { claim };
    case 'die':
      if (b.connection) {
        await b.connection.end().catch(() => {});
      }
      return { claim };
  }
}

/** Runs one job through every remaining stage with workers that always finish. */
export async function runToEnd(
  db: Db,
  jobId: string,
  clock: FakeClock,
  config: JobsConfig,
  log?: WorkerLog,
  costCredits = 5,
): Promise<void> {
  for (let i = 0; i < 20; i++) {
    const { claim } = await workerStep(db, {
      workerId: `w-${i}`, clock, config, onlyJobId: jobId, log,
      behaviour: () => ({ do: 'finish', costCredits }),
    });
    if (!claim) return;
  }
  throw new Error('job did not end within 20 steps');
}

/** The job's ledger entries' credit sum (what it contributes to its cap). */
export async function jobRecordedCredits(db: Db, jobId: string): Promise<number> {
  const { rows } = await db.query(`select coalesce(sum(credits), 0)::int as s from ledger_entries where job_id = $1`, [jobId]);
  return rows[0].s;
}

export async function openReservedCredits(db: Db, jobId: string): Promise<number> {
  const { rows } = await db.query(
    `select coalesce(sum(credits), 0)::int as s from reservations where job_id = $1 and state = 'open'`,
    [jobId],
  );
  return rows[0].s;
}
