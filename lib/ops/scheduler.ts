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
// That room is checked when the scheduler is made (the phase-3 Verifier found that on a pool of 3 the
// three real tasks each took a connection for their lock and waited for ever for another, writing
// nothing): every task says how many connections its work holds at once (`connections`, default 1), and
// the pool must allow, for all tasks running side by side, each one's lock plus its work, and one more
// for the heartbeat of a run that timed out while still holding its own. A smaller pool is refused with
// an error naming both numbers. The pool must be the scheduler's own: other users of the same pool take
// connections this check cannot count.
//
// Each task runs on its own loop (R-36 of docs/DECISIONS-REVIEW.md): `run()` gives every task its own timer and its own
// time limit, so a slow, hung or failing task never delays another (alert delivery every 15 s is not held back by a
// file sweep that takes minutes). A run that passes its time limit is recorded as failed at once and goes on in the
// background holding its lock; its task is not started again until it ends. `tick()` (and `run()` with
// `stepped: true`) is the older one-step loop that waits for every task it started: kept for tests on a virtual clock,
// where loops of their own would each move the one shared clock.
//
// Time is injected (`clock`): tests pass a clock whose sleep moves time on at once, so nothing sleeps
// for minutes. The heartbeat's times are the clock's.
import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { findSecret } from '../host/secrets';
import { expireLeases, sweepStaleJobs, loadJobsConfig, type JobsConfig } from '../jobs';
import { loadLedgerConfig, type LedgerConfig } from '../ledger';
import { chargePendingModelCalls, expireDuePurchases, raiseOpenModelCalls, settleOpenModelCalls, type Env as CreditsEnv } from '../credits';
import { loadWatchConfig } from './watch';
import { purgeDeleted, sweepStrays, type ProjectStore } from '../projects';
import { PLACEHOLDER_VOICE_UNCONFIRMED_AFTER_SECONDS, raiseUnansweredVoiceAttempts } from '../voice/attempts';
import { deliverAlerts } from './alerts';
import { loadCreditsTaskConfig, loadOpsConfig, loadProjectsTaskConfig, type CreditsTaskConfig, type OpsConfig, type ProjectsTaskConfig } from './config';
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
  /** How many of the pool's connections the work holds at once, at most (default 1). */
  connections?: number;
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
  /** Called with every run's outcome as it ends (run() only; tick() returns them). Must not throw. */
  onOutcome?: (o: RunOutcome) => void;
  /**
   * true: run() is the one-step loop (tick, sleep until the next task is due, again), which waits for every task it
   * started; for tests on a virtual clock. Default false: every task on its own loop.
   */
  stepped?: boolean;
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
  /**
   * Until the signal aborts: every task on its own loop, run at its interval with its own time limit, independently of
   * the others (with `stepped`: tick, sleep until the next task is due, again). Resolves once every loop has ended.
   */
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

/** Connections the scheduler needs for these tasks: each one's lock and work, plus one heartbeat. */
export function poolNeeded(tasks: Pick<ScheduledTask, 'connections'>[]): number {
  return tasks.reduce((n, t) => n + 1 + (t.connections ?? 1), 0) + 1;
}

/** The pool's size: pg.Pool keeps it as options.max (10 when not given). */
function poolMax(db: pg.Pool): number {
  const max = (db as unknown as { options?: { max?: unknown } }).options?.max;
  return typeof max === 'number' && Number.isFinite(max) && max > 0 ? max : 10;
}

export function createScheduler(db: pg.Pool, tasks: ScheduledTask[], options: SchedulerOptions): Scheduler {
  const names = new Set<string>();
  for (const t of tasks) {
    if (!TASK_NAME.test(t.name)) throw new Error(`task name "${t.name}" must be lower case letters, digits and underscores`);
    if (names.has(t.name)) throw new Error(`task "${t.name}" is registered twice`);
    if (!Number.isFinite(t.intervalSeconds) || t.intervalSeconds <= 0) throw new Error(`task "${t.name}" needs an interval above zero`);
    if (t.connections !== undefined && (!Number.isSafeInteger(t.connections) || t.connections < 1)) {
      throw new Error(`task "${t.name}" needs a whole number of connections, at least 1`);
    }
    names.add(t.name);
  }
  const needed = poolNeeded(tasks);
  const max = poolMax(db);
  if (max < needed) {
    throw new Error(
      `the scheduler needs ${needed} database connections to run its ${tasks.length} task(s) side by side ` +
        `(each task's lock and its work, and one for a timed-out run's heartbeat), but its pool has ${max}: ` +
        `give the scheduler its own pool with max of at least ${needed}`,
    );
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
      // This transaction only holds the task's lock while the work runs on other connections: it is idle by design for
      // as long as the run takes, so lib/db's idle-in-transaction limit (R-28) is lifted for it alone.
      await client.query(`set local idle_in_transaction_session_timeout = 0`);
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

  const report = (o: RunOutcome) => {
    try { options.onOutcome?.(o); } catch { /* a reporter's fault never stops a loop */ }
  };

  /** One task's own loop: due, run (bounded by its own time limit), wait for its next turn; nothing else waits on it. */
  async function loop(t: ScheduledTask): Promise<void> {
    while (!options.signal.aborted) {
      const now = clock.now().getTime();
      const wait = (nextDue.get(t.name) ?? 0) - now;
      if (wait > 0) {
        await clock.sleep(wait, options.signal);
        continue;
      }
      nextDue.set(t.name, now + t.intervalSeconds * 1000);
      // A run past its time limit still holds its lock: this turn is skipped, the next one tried.
      if (inFlight.has(t.name)) continue;
      let o: RunOutcome;
      try {
        o = await runOne(t);
      } catch (e) {
        o = { task: t.name, outcome: 'heartbeat_failed', error: errorText(e) };
      }
      // Another copy holds the task's lock now. Copies started together tick in step, so the one that loses would lose
      // every time and never run (nor write its heartbeat): its next try is moved by a random part of the interval, so
      // the copies drift apart and each runs the task in turn. The lock still lets one run at a time.
      if (o.outcome === 'busy') nextDue.set(t.name, (nextDue.get(t.name) ?? now) + Math.floor(Math.random() * t.intervalSeconds * 1000 * 0.9) - Math.floor(t.intervalSeconds * 1000 * 0.45));
      report(o);
    }
  }

  async function run(): Promise<void> {
    log?.('info', 'scheduler started', { schedulerId: id, count: tasks.length });
    if (options.stepped) {
      while (!options.signal.aborted) {
        for (const o of await tick()) report(o);
        if (options.signal.aborted) break;
        const soonest = Math.min(...tasks.map((t) => nextDue.get(t.name) ?? 0));
        // At least 50 ms, so a task still running past its time does not make the loop spin.
        await clock.sleep(Math.max(50, soonest - clock.now().getTime()), options.signal);
      }
    } else {
      await Promise.all(tasks.map((t) => loop(t)));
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
        // One connection at a time: each job in its own short transaction.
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
      // deliverAlerts holds its own lock connection and records each attempt on another.
      connections: 2,
      run: async () => {
        const r = await deliverAlerts(db, { webhookUrl, fetch: options.fetch, config: ops, log: options.log });
        return { ...r };
      },
    },
  ];
}

/**
 * The credit balance's sweeps (docs/verification/credits-gateway-3-2026-12-04.md: none was scheduled), to run beside
 * opsTasks: `createScheduler(pool, [...opsTasks(pool), ...creditsTasks(pool)], ...)`. Each is safe to run from two
 * processes at once and to repeat, on its own as well as under the scheduler's per-task lock:
 *   charge_pending_model_calls  lib/credits chargePendingModelCalls (C3-1): a model call abandoned with its measured
 *                               cost has that cost deducted, once (row lock, and the key model_call:<call id>)
 *   expire_due_purchases        lib/credits expireDuePurchases (C3-2): the expiry entry of each purchase past its expiry
 *                               (the creator's lock, one entry per purchase); the balance left it out already
 *   raise_open_model_calls      first lib/credits settleOpenModelCalls (REQ-PROD-58): each call left open by a billing
 *                               proxy whose heartbeat is gone (older than HEARTBEAT_STALE_SECONDS, or stopped) is charged
 *                               from the usage the proxy recorded, once, with one alert; judged only once this task has
 *                               reached the database for HEARTBEAT_STALE_SECONDS in a row (after an outage every beat is
 *                               old). Then raiseOpenModelCalls (F5): one alert per call still open too long (a unique
 *                               index), leaving out calls due for that settlement
 *   raise_voice_unconfirmed     lib/voice raiseUnansweredVoiceAttempts (REQ-PROD-80): one voice_unconfirmed alert per
 *                               voice attempt left awaiting the provider's answer past VOICE_UNCONFIRMED_AFTER_SECONDS
 *                               (our process died during the request), settled in the same transaction (a row lock)
 * A run that fails some calls throws after the rest are done, so the heartbeat records the failure and the next run
 * tries them again. Each holds one connection at a time.
 */
export function creditsTasks(db: pg.Pool, options: { config?: CreditsTaskConfig; env?: CreditsEnv; heartbeatStaleSeconds?: number } = {}): ScheduledTask[] {
  const config = options.config ?? loadCreditsTaskConfig();
  const intervals = config.intervals;
  const env = options.env;
  const staleSeconds = options.heartbeatStaleSeconds ?? loadWatchConfig(env ?? process.env).staleSeconds;
  // Since when this task has reached the database without a gap (performance.now(), a monotonic clock).
  const reach = { upSince: null as number | null, lastRun: null as number | null };
  return [
    {
      name: 'charge_pending_model_calls',
      intervalSeconds: intervals.charge_pending_model_calls,
      run: async () => {
        const r = await chargePendingModelCalls(db, { env });
        if (r.failed.length) throw new Error(`${r.failed.length} pending model charge(s) could not be taken (${r.charged.length} taken); first: ${r.failed[0].error}`);
        return { charged: r.charged.length, microUsd: r.charged.reduce((t, c) => t + (c.costUsdMicros ?? 0), 0) };
      },
    },
    {
      name: 'expire_due_purchases',
      intervalSeconds: intervals.expire_due_purchases,
      run: async () => {
        const r = await expireDuePurchases(db, {}, { env });
        return { creators: r.creators, expired: r.expired.filter((w) => !w.duplicate).length };
      },
    },
    {
      name: 'raise_open_model_calls',
      intervalSeconds: intervals.raise_open_model_calls,
      run: async () => {
        const t = performance.now();
        if (reach.lastRun !== null && t - reach.lastRun > Math.max(intervals.raise_open_model_calls * 3000, staleSeconds * 1000)) reach.upSince = null;
        try {
          if (reach.upSince === null) reach.upSince = t;
          const judge = t - reach.upSince >= staleSeconds * 1000;
          const s = judge ? await settleOpenModelCalls(db, { env, staleSeconds }) : null;
          const raised = (await raiseOpenModelCalls(db, { env, staleSeconds })).length;
          reach.lastRun = performance.now();
          if (s?.failed.length) throw new Error(`${s.failed.length} open model call(s) could not be settled from their seen usage (${s.settled.length} settled); first: ${s.failed[0].error}`);
          return {
            raised, settledFromSeen: s?.settled.length ?? 0, unpriced: s?.unpriced.length ?? 0,
            settledMicroUsd: s?.settled.reduce((a, c) => a + c.costUsdMicros, 0) ?? 0, judged: judge ? 1 : 0,
          };
        } catch (e) {
          reach.upSince = null; // the database failed us: judge proxies dead again only after a stale period
          throw e;
        }
      },
    },
    {
      name: 'raise_voice_unconfirmed',
      intervalSeconds: intervals.raise_voice_unconfirmed ?? 60,
      run: async () => {
        const r = await raiseUnansweredVoiceAttempts(db, { afterSeconds: config.voiceUnconfirmedAfterSeconds ?? PLACEHOLDER_VOICE_UNCONFIRMED_AFTER_SECONDS });
        return { raised: r.raised.length, settledQuietly: r.quiet };
      },
    },
  ];
}

/**
 * The project files' sweeps (P5-3 of docs/verification/fix-rounds-2026-12-04.md: nothing scheduled them), to run beside
 * the others where the scheduler can reach the projects' store: `[...opsTasks(pool), ...creditsTasks(pool),
 * ...projectsTasks(pool, store)]`. Both are safe beside live workers and a second scheduler:
 *   sweep_project_strays         lib/projects sweepStrays: what a worker that died left (a temporary video removed, or
 *                                moved if it was recorded; an unrecorded video or kept final removed), each project
 *                                only while the sweep holds its row and no worker has claimed it since it looked
 *   purge_deleted_project_files  lib/projects purgeDeleted: objects of files recorded as no longer kept whose removal
 *                                failed (removing one twice is not an error)
 * A sweep that could not act on some objects throws after the rest are done, so the heartbeat records it. Each holds
 * one connection at a time.
 */
export function projectsTasks(db: pg.Pool, store: ProjectStore, options: { config?: ProjectsTaskConfig } = {}): ScheduledTask[] {
  const intervals = (options.config ?? loadProjectsTaskConfig()).intervals;
  return [
    {
      name: 'sweep_project_strays',
      intervalSeconds: intervals.sweep_project_strays,
      run: async () => {
        const r = await sweepStrays(db, store);
        if (r.failed.length) throw new Error(`${r.failed.length} stray object(s) could not be swept (${r.removed.length} removed, ${r.moved.length} moved); first: ${r.failed[0].key}: ${r.failed[0].error}`);
        return { removed: r.removed.length, moved: r.moved.length, skippedProjects: r.skipped.length };
      },
    },
    {
      name: 'purge_deleted_project_files',
      intervalSeconds: intervals.purge_deleted_project_files,
      run: async () => ({ purged: await purgeDeleted(db, store) }),
    },
  ];
}
