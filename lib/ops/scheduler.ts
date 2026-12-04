// The scheduler (REQ-TECH-64): runs each task at its own interval; every run writes one heartbeat
// row to ops_task_runs (the task, which scheduler, when it started and finished, ok or the error, and
// a summary of counts); one task throwing or hanging does not stop the others or the loop.
//
// Two schedulers at once (two processes, or a restart overlapping the old one): before a run, the
// scheduler takes a transaction-scoped advisory lock named for the task on its own connection, and
// holds it until the run ends. The other scheduler's try fails and it skips that run (no heartbeat:
// it did not run). Transaction-scoped locks survive Supabase's transaction pooler
// (docs/evidence/supabase.md 6.4, 6.6, 6.7); the cost is one connection held open, in a transaction,
// for each task while it runs, so the pool needs room for those plus what the tasks themselves use.
//
// Time is injected (`clock`): tests pass a clock whose sleep moves time on at once, so nothing sleeps
// for minutes. The heartbeat's times are the clock's.
import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { findSecret } from '../host/secrets';
import { expireLeases, sweepStaleJobs, loadJobsConfig, type JobsConfig } from '../jobs';
import { loadLedgerConfig, type LedgerConfig } from '../ledger';
import { deliverAlerts } from './alerts';
import { loadOpsConfig, type OpsConfig } from './config';
import type { Log } from './log';

export type TaskSummary = Record<string, number | boolean>;

export interface ScheduledTask {
  /** An identifier: lower case, digits, underscores. */
  name: string;
  intervalSeconds: number;
  /** Does the work; returns counts for the heartbeat. Text in the summary is dropped. */
  run: () => Promise<TaskSummary | void>;
  /** Longer than this and the run is recorded as failed. Default OpsConfig.taskTimeoutSeconds. */
  timeoutSeconds?: number;
}

export interface SchedulerClock {
  now(): Date;
  /** Resolves after `ms`, or at once when `signal` aborts. */
  sleep(ms: number, signal: AbortSignal): Promise<void>;
}

export const realClock: SchedulerClock = {
  now: () => new Date(),
  sleep: (ms, signal) =>
    new Promise<void>((resolve) => {
      if (signal.aborted) return resolve();
      const t = setTimeout(done, ms);
      function done() {
        clearTimeout(t);
        signal.removeEventListener('abort', done);
        resolve();
      }
      signal.addEventListener('abort', done, { once: true });
    }),
};

export interface SchedulerOptions {
  clock?: SchedulerClock;
  /** Aborting it ends run() after the runs in progress finish. */
  signal: AbortSignal;
  log?: Log;
  /** Default: a random id. */
  schedulerId?: string;
  /** Default for tasks without their own. */
  timeoutSeconds?: number;
}

export type RunOutcome =
  | { task: string; outcome: 'ok'; summary: TaskSummary; startedAt: Date; finishedAt: Date }
  | { task: string; outcome: 'error' | 'timeout'; error: string; startedAt: Date; finishedAt: Date }
  | { task: string; outcome: 'busy' }
  | { task: string; outcome: 'heartbeat_failed'; error: string };

export interface Scheduler {
  readonly id: string;
  /** Runs every task that is due now (at once, side by side) and waits for them. */
  tick(): Promise<RunOutcome[]>;
  /** tick, sleep until the next task is due, again, until the signal aborts. */
  run(): Promise<void>;
}

const TASK_NAME = /^[a-z][a-z0-9_]{0,63}$/;
const SUMMARY_KEY = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
const lockKey = (task: string) => `viralfarm.ops.task:${task}`;

/** Counts and flags only, at most 20 of them. */
function cleanSummary(s: unknown): TaskSummary {
  const out: TaskSummary = {};
  if (!s || typeof s !== 'object') return out;
  for (const [k, v] of Object.entries(s as Record<string, unknown>)) {
    if (Object.keys(out).length >= 20) break;
    if (!SUMMARY_KEY.test(k)) continue;
    if (typeof v === 'boolean' || (typeof v === 'number' && Number.isSafeInteger(v))) out[k] = v;
  }
  return out;
}

/** The error's name and message, cut short, the message dropped if it holds a credential. */
export function errorText(e: unknown): string {
  const name = e instanceof Error && /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(e.name) ? e.name : 'Error';
  const message = e instanceof Error ? e.message : String(e);
  const safe = findSecret(message) === null ? message : '[message held a credential and was dropped]';
  return `${name}: ${safe}`.slice(0, 300);
}

export function createScheduler(db: pg.Pool, tasks: ScheduledTask[], options: SchedulerOptions): Scheduler {
  const names = new Set<string>();
  for (const t of tasks) {
    if (!TASK_NAME.test(t.name)) throw new Error(`task name "${t.name}" must be lower case letters, digits and underscores`);
    if (names.has(t.name)) throw new Error(`task "${t.name}" is registered twice`);
    if (!Number.isFinite(t.intervalSeconds) || t.intervalSeconds <= 0) throw new Error(`task "${t.name}" needs an interval above zero`);
    names.add(t.name);
  }
  const clock = options.clock ?? realClock;
  const id = options.schedulerId ?? `scheduler-${randomUUID().slice(0, 8)}`;
  const defaultTimeout = options.timeoutSeconds ?? loadOpsConfig().taskTimeoutSeconds;
  const nextDue = new Map<string, number>(tasks.map((t) => [t.name, clock.now().getTime()]));
  const inFlight = new Set<string>();
  const log = options.log;

  async function writeHeartbeat(q: pg.Pool | pg.PoolClient, task: string, startedAt: Date, finishedAt: Date, ok: boolean, error: string | null, summary: TaskSummary) {
    await q.query(
      `insert into public.ops_task_runs (task, scheduler_id, started_at, finished_at, ok, error, summary) values ($1, $2, $3, $4, $5, $6, $7)`,
      [task, id, startedAt, finishedAt < startedAt ? startedAt : finishedAt, ok, error, JSON.stringify(summary)],
    );
  }

  async function runOne(t: ScheduledTask): Promise<RunOutcome> {
    let client: pg.PoolClient;
    try {
      client = await db.connect();
    } catch (e) {
      return { task: t.name, outcome: 'heartbeat_failed', error: errorText(e) };
    }
    let keepLock = false;
    try {
      await client.query('begin');
      const got = await client.query(`select pg_try_advisory_xact_lock(hashtextextended($1, 0)) as ok`, [lockKey(t.name)]);
      if (!got.rows[0].ok) {
        log?.('debug', 'task skipped: another scheduler is running it', { task: t.name, schedulerId: id });
        return { task: t.name, outcome: 'busy' };
      }
      inFlight.add(t.name);
      const startedAt = clock.now();
      const work = Promise.resolve().then(t.run);
      const timeoutMs = (t.timeoutSeconds ?? defaultTimeout) * 1000;
      let timer: NodeJS.Timeout | undefined;
      const timedOut = new Promise<'timeout'>((resolve) => (timer = setTimeout(() => resolve('timeout'), timeoutMs)));
      const settled = work.then(
        (v) => ({ ok: true as const, v }),
        (e) => ({ ok: false as const, e }),
      );
      const first = await Promise.race([settled, timedOut]);
      clearTimeout(timer);
      const finishedAt = clock.now();

      if (first === 'timeout') {
        // The run goes on in the background holding its lock, so no other scheduler starts it
        // meanwhile; this scheduler does not start it again until it ends. Recorded as failed now.
        const error = `TimeoutError: still running after ${t.timeoutSeconds ?? defaultTimeout} s`;
        keepLock = true;
        void settled.then(async () => {
          await client.query('rollback').catch(() => {});
          client.release();
          inFlight.delete(t.name);
        });
        log?.('error', 'task timed out', { task: t.name, schedulerId: id });
        try {
          await writeHeartbeat(db, t.name, startedAt, finishedAt, false, error, {});
        } catch (e) {
          return { task: t.name, outcome: 'heartbeat_failed', error: errorText(e) };
        }
        return { task: t.name, outcome: 'timeout', error, startedAt, finishedAt };
      }

      inFlight.delete(t.name);
      const durationMs = Math.max(0, finishedAt.getTime() - startedAt.getTime());
      if (first.ok) {
        const summary = cleanSummary(first.v);
        await writeHeartbeat(client, t.name, startedAt, finishedAt, true, null, summary);
        await client.query('commit');
        log?.('info', 'task ran', { task: t.name, schedulerId: id, durationMs });
        return { task: t.name, outcome: 'ok', summary, startedAt, finishedAt };
      }
      const error = errorText(first.e);
      await writeHeartbeat(client, t.name, startedAt, finishedAt, false, error, {});
      await client.query('commit');
      log?.('error', 'task failed', { task: t.name, schedulerId: id, durationMs, error: first.e });
      return { task: t.name, outcome: 'error', error, startedAt, finishedAt };
    } catch (e) {
      // The database failed us (the lock or the heartbeat). The loop goes on.
      inFlight.delete(t.name);
      log?.('error', 'task heartbeat could not be written', { task: t.name, schedulerId: id, error: e });
      return { task: t.name, outcome: 'heartbeat_failed', error: errorText(e) };
    } finally {
      if (!keepLock) {
        await client.query('rollback').catch(() => {});
        client.release();
      }
    }
  }

  async function tick(): Promise<RunOutcome[]> {
    const now = clock.now().getTime();
    const due = tasks.filter((t) => !inFlight.has(t.name) && (nextDue.get(t.name) ?? 0) <= now);
    for (const t of due) nextDue.set(t.name, now + t.intervalSeconds * 1000);
    return Promise.all(due.map((t) => runOne(t)));
  }

  async function run(): Promise<void> {
    log?.('info', 'scheduler started', { schedulerId: id, count: tasks.length });
    while (!options.signal.aborted) {
      await tick();
      if (options.signal.aborted) break;
      const soonest = Math.min(...tasks.map((t) => nextDue.get(t.name) ?? 0));
      // At least 50 ms, so a task still running past its time does not make the loop spin.
      await clock.sleep(Math.max(50, soonest - clock.now().getTime()), options.signal);
    }
    log?.('info', 'scheduler stopped', { schedulerId: id });
  }

  return { id, tick, run };
}

/** Runs the scheduler until `options.signal` aborts. */
export async function runScheduler(db: pg.Pool, tasks: ScheduledTask[], options: SchedulerOptions): Promise<void> {
  return createScheduler(db, tasks, options).run();
}

/**
 * The three tasks a deployed system schedules (REQ-TECH-64), at OpsConfig's intervals:
 *   expire_leases     lib/jobs expireLeases: ends run-out leases, wakes jobs waiting for budget
 *   sweep_stale_jobs  lib/jobs sweepStaleJobs: the stuck-job backstop (REQ-TECH-26)
 *   deliver_alerts    deliverAlerts to ALERT_WEBHOOK_URL (REQ-TECH-63)
 * Neither jobs function is given a clock: production uses the database's.
 */
export function opsTasks(
  db: pg.Pool,
  options: {
    ops?: OpsConfig;
    jobs?: JobsConfig;
    ledger?: LedgerConfig;
    /** Default OpsConfig.alertWebhookUrl. */
    webhookUrl?: string;
    fetch?: typeof fetch;
    log?: Log;
  } = {},
): ScheduledTask[] {
  const ops = options.ops ?? loadOpsConfig();
  const jobs = options.jobs ?? loadJobsConfig();
  const ledger = options.ledger ?? loadLedgerConfig();
  const webhookUrl = 'webhookUrl' in options ? options.webhookUrl : ops.alertWebhookUrl;
  return [
    {
      name: 'expire_leases',
      intervalSeconds: ops.intervals.expire_leases,
      run: async () => {
        const r = await expireLeases(db, {}, jobs);
        return { requeued: r.requeued.length, failed: r.failed.length, woken: r.woken.length };
      },
    },
    {
      name: 'sweep_stale_jobs',
      intervalSeconds: ops.intervals.sweep_stale_jobs,
      run: async () => {
        const r = await sweepStaleJobs(db, {}, ledger);
        return { failedJobs: r.failedJobs.length, skippedJobs: r.skippedJobs.length, errors: r.errors.length, releasedOperations: r.releasedOperations.length };
      },
    },
    {
      name: 'deliver_alerts',
      intervalSeconds: ops.intervals.deliver_alerts,
      run: async () => {
        const r = await deliverAlerts(db, { webhookUrl, fetch: options.fetch, config: ops, log: options.log });
        return { ...r };
      },
    },
  ];
}
