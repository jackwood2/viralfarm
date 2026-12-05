// The scheduler process (REQ-TECH-64; the fourth credits/gateway report's RISK "no process starts the scheduler"):
// runs lib/ops' scheduler with its three tasks (opsTasks: expire_leases, sweep_stale_jobs, deliver_alerts), the
// credit balance's three (creditsTasks: charge_pending_model_calls, expire_due_purchases, raise_open_model_calls) and,
// with PROJECT_STORE_DIR set, the project files' two (projectsTasks) against the database at DATABASE_URL, until
// SIGTERM or SIGINT.
//
//   DATABASE_URL=postgres://... node --import tsx tools/ops/run-scheduler.ts
//
// Settings, all from the environment: DATABASE_URL (required); lib/ops' (loadOpsConfig, loadCreditsTaskConfig:
// intervals, ALERT_WEBHOOK_URL, ...), lib/jobs' and lib/ledger's, and lib/credits' (CREDIT_COVERS_USD_MICROS,
// CREDITS_PER_USD, BOUGHT_CREDITS_MONTHS, OPEN_MODEL_CALL_ALERT_MINUTES: read by each run, so a credits task whose
// settings are missing fails each run, with its heartbeat saying why, and the other tasks go on);
// PROJECT_STORE (optional: `local` with PROJECT_STORE_DIR, or `supabase` with SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY and
// PROJECT_STORE_BUCKET: lib/projects' projectStoreFromEnv) or, as before, PROJECT_STORE_DIR alone (the local-folder
// store); when either is set, lib/projects' two sweeps run too:
// projectsTasks, sweep_project_strays and purge_deleted_project_files, at SWEEP_PROJECT_STRAYS_INTERVAL_SECONDS and
// PURGE_DELETED_PROJECT_FILES_INTERVAL_SECONDS); SCHEDULER_POLL_MS (still accepted and checked, no longer used:
// each task now waits for its own turn on its own loop); SCHEDULER_STOP_GRACE_MS (default 30000: how long runs in progress may take to finish after SIGTERM before the
// process exits 1 anyway).
//
// Output: one JSON line per event on standard output: started, each task's result (task, outcome ok/error/timeout/
// busy/heartbeat_failed, its counts, its error's name and message with any credential dropped), stopped. Every run
// also writes its heartbeat row (ops_task_runs), which lib/ops' health report reads.
//
// The database pool is lib/db's servicePool: every statement runs as service_role in a transaction of its own (`set
// local role`), never as the login (on Supabase, `postgres`, the owner), and nothing is set for the whole connection.
//
// Two copies at once are safe: each task runs under a per-task advisory lock (lib/ops/scheduler.ts), so a task due in
// both runs in one, and the other logs it `busy`. Each copy needs its own pool of poolNeeded(tasks) connections.
import type pg from 'pg';
import { servicePool } from '../../lib/db';
import { createLogger, createScheduler, creditsTasks, errorText, opsTasks, poolNeeded, projectsTasks, type RunOutcome, type ScheduledTask } from '../../lib/ops';
import { LocalDirProjectStore, projectStoreFromEnv } from '../../lib/projects';

function whole(name: string, d: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return d;
  if (!/^\d+$/.test(raw.trim()) || Number(raw) < 1) throw new Error(`${name} must be a whole number, at least 1`);
  return Number(raw);
}

const line = (o: Record<string, unknown>) => process.stdout.write(JSON.stringify({ time: new Date().toISOString(), component: 'scheduler', ...o }) + '\n');

function report(schedulerId: string, o: RunOutcome) {
  if (o.outcome === 'ok') {
    line({ level: 'info', message: 'task result', schedulerId, task: o.task, outcome: o.outcome, durationMs: o.finishedAt.getTime() - o.startedAt.getTime(), summary: o.summary });
  } else if (o.outcome === 'busy') {
    line({ level: 'debug', message: 'task result', schedulerId, task: o.task, outcome: o.outcome });
  } else {
    // errorText: the error's name and message, the message dropped if it holds a credential (lib/ops/scheduler.ts)
    line({ level: 'error', message: 'task result', schedulerId, task: o.task, outcome: o.outcome, error: o.error.slice(0, 300) });
  }
}

async function main(): Promise<number> {
  const url = process.env.DATABASE_URL;
  if (!url) {
    line({ level: 'error', message: 'DATABASE_URL is required' });
    return 2;
  }
  whole('SCHEDULER_POLL_MS', 1000); // accepted so existing settings do not break; each task now has its own loop
  const graceMs = whole('SCHEDULER_STOP_GRACE_MS', 30_000);
  const logger = createLogger({ component: 'scheduler' });
  // The pool's size from the tasks' own needs (the scheduler refuses a smaller one): the task lists are built once
  // without a pool only to count, then for real.
  // The project files' sweeps need the projects' store: run only where PROJECT_STORE (or PROJECT_STORE_DIR alone) names
  // it. Without it the six tasks above run alone.
  const storeDir = process.env.PROJECT_STORE_DIR?.trim();
  const store = process.env.PROJECT_STORE?.trim() ? projectStoreFromEnv(process.env).store : storeDir ? new LocalDirProjectStore(storeDir) : null;
  const build = (db: pg.Pool): ScheduledTask[] => [...opsTasks(db, { log: logger.log }), ...creditsTasks(db), ...(store ? projectsTasks(db, store) : [])];
  // lib/db's pool: every statement as service_role (`set local role`), never as the login (tests/service-pool.spec.ts).
  const pool = servicePool(url, { max: poolNeeded(build({} as pg.Pool)) });
  pool.on('error', (e) => line({ level: 'error', message: 'idle database connection failed', error: errorText(e) }));
  const ac = new AbortController();
  let stopping = false;
  const stop = (signal: string) => {
    if (stopping) {
      line({ level: 'error', message: 'second signal: exiting now', signal });
      process.exit(1);
    }
    stopping = true;
    line({ level: 'info', message: 'stopping: letting runs in progress finish', signal });
    ac.abort();
    setTimeout(() => {
      line({ level: 'error', message: 'runs still in progress after the stop grace; exiting', graceMs });
      process.exit(1);
    }, graceMs).unref();
  };
  process.on('SIGTERM', () => stop('SIGTERM'));
  process.on('SIGINT', () => stop('SIGINT'));

  const tasks = build(pool);
  // Every task on its own loop with its own time limit (R-36 of docs/DECISIONS-REVIEW.md): a slow sweep never holds back
  // alert delivery or the charging of pending model calls. Each run's outcome is reported as it ends.
  let schedulerId = '';
  const scheduler = createScheduler(pool, tasks, { signal: ac.signal, log: logger.log, onOutcome: (o) => report(schedulerId, o) });
  schedulerId = scheduler.id;
  line({ level: 'info', message: 'scheduler started', schedulerId: scheduler.id, tasks: tasks.map((t) => [t.name, t.intervalSeconds]), poolMax: poolNeeded(tasks) });
  try {
    await scheduler.run();
  } finally {
    await pool.end().catch(() => {});
  }
  line({ level: 'info', message: 'scheduler stopped', schedulerId: scheduler.id });
  return 0;
}

main().then(
  (code) => { process.exitCode = code; },
  (e) => {
    line({ level: 'error', message: 'the scheduler could not start or failed', error: errorText(e) });
    process.exitCode = 1;
  },
);
