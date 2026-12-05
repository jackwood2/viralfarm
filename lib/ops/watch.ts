// Chaos finding 5: the scheduler watches the other programs' heartbeats (./heartbeat.ts) and the queue, and tells the
// team (an `alerts` row, delivered like every other by deliver_alerts):
//   program_down            fewer fresh heartbeats of a program than expected (EXPECTED_PROGRAMS): every worker down,
//                           the web server down, the scheduler's own second copy missing;
//   program_died            an instance stopped beating without a normal stop (killed, crashed, frozen, its machine gone),
//                           once per instance, even when a supervisor restarted the program at once;
//   clock_skew              an instance's clock is more than CLOCK_SKEW_ALERT_SECONDS from the database's;
//   queue_stalled           work has waited in the queue longer than QUEUE_STALL_SECONDS and no worker has taken any
//                           work for as long (a creator held back only by their own limit of turns does not count);
//   model_provider_failing  of the requests the workers' billing proxies made to the model provider in the last window,
//                           at least PROVIDER_ALERT_MIN_REQUESTS, PROVIDER_FAILING_PERCENT or more failed (429, 5xx,
//                           529, unreachable, hung);
//   model_provider_slow     as above, PROVIDER_SLOW_PERCENT or more had their headers later than MODEL_SLOW_MS.
// The same alert (kind and what it is about) is not raised again within WATCH_ALERT_REPEAT_MINUTES while it lasts.
// Death and absence are judged only once the watch itself has reached the database for HEARTBEAT_STALE_SECONDS in a
// row: after a database outage every program's beats are old, and that is the outage (seen by itself), not N deaths.
//
// What only an outside monitor can see: the scheduler itself down (nobody runs this watch), the database down for
// everyone (nothing can be written), the whole host gone. tools/ops/README.md says what to watch from outside: the web
// app's /api/health (which also says "not ok" when the scheduler's heartbeat is old).
import type pg from 'pg';
import type { ScheduledTask } from './scheduler';

export type WatchEnv = Record<string, string | undefined>;

export interface WatchConfig {
  /** EXPECTED_PROGRAMS, e.g. "web:1,worker:2,scheduler:1": how many instances of each must be beating. */
  expected: Record<string, number>;
  staleSeconds: number;
  intervalSeconds: number;
  repeatMinutes: number;
  clockSkewSeconds: number;
  queueStallSeconds: number;
  /** CREATOR_MAX_RUNNING_TURNS, as lib/projects reads it: work held back by the creator's own limit is not stalled. */
  creatorMaxRunningTurns: number;
  providerMinRequests: number;
  providerFailingPercent: number;
  providerSlowPercent: number;
}

/** Every default a PLACEHOLDER, to be set from the deployed system. */
export const WATCH_DEFAULTS: WatchConfig = {
  expected: { web: 1, worker: 1, scheduler: 1 },
  staleSeconds: 20,
  intervalSeconds: 5,
  repeatMinutes: 30,
  clockSkewSeconds: 30,
  queueStallSeconds: 120,
  creatorMaxRunningTurns: 2,
  providerMinRequests: 3,
  providerFailingPercent: 50,
  providerSlowPercent: 50,
};

const WHOLE: [Exclude<keyof WatchConfig, 'expected'>, string, number, number][] = [
  ['staleSeconds', 'HEARTBEAT_STALE_SECONDS', 2, 3600],
  ['intervalSeconds', 'WATCH_PROGRAMS_INTERVAL_SECONDS', 1, 3600],
  ['repeatMinutes', 'WATCH_ALERT_REPEAT_MINUTES', 1, 10_080],
  ['clockSkewSeconds', 'CLOCK_SKEW_ALERT_SECONDS', 1, 86_400],
  ['queueStallSeconds', 'QUEUE_STALL_SECONDS', 10, 86_400],
  ['creatorMaxRunningTurns', 'CREATOR_MAX_RUNNING_TURNS', 1, 1000],
  ['providerMinRequests', 'PROVIDER_ALERT_MIN_REQUESTS', 1, 100_000],
  ['providerFailingPercent', 'PROVIDER_FAILING_PERCENT', 1, 100],
  ['providerSlowPercent', 'PROVIDER_SLOW_PERCENT', 1, 100],
];

export function loadWatchConfig(env: WatchEnv = process.env): WatchConfig {
  const out: WatchConfig = { ...WATCH_DEFAULTS, expected: { ...WATCH_DEFAULTS.expected } };
  for (const [key, name, min, max] of WHOLE) {
    const raw = env[name]?.trim();
    if (!raw) continue;
    const n = Number(raw);
    if (!/^\d+$/.test(raw) || n < min || n > max) throw new Error(`${name} must be a whole number from ${min} to ${max}`);
    out[key] = n;
  }
  const exp = env.EXPECTED_PROGRAMS?.trim();
  if (exp) {
    const e: Record<string, number> = {};
    for (const part of exp.split(',').map((x) => x.trim()).filter(Boolean)) {
      const m = /^([a-z][a-z0-9_-]{0,31}):(\d{1,4})$/.exec(part);
      if (!m) throw new Error('EXPECTED_PROGRAMS must be a list like "web:1,worker:2,scheduler:1"');
      e[m[1]] = Number(m[2]);
    }
    out.expected = e;
  }
  return out;
}

export interface WatchResult { raised: string[] }

/** One look (the task's run). `state` carries, between runs, since when the watch has reached the database. */
export async function watchPrograms(db: pg.Pool, cfg: WatchConfig, state: { upSince: number | null } = { upSince: null }): Promise<WatchResult> {
  const raised: string[] = [];
  const nowRow = (await db.query(`select floor(extract(epoch from now()) * 1000)::bigint as now`)).rows[0];
  const now = Number(nowRow.now);
  if (state.upSince === null) state.upSince = now;
  const judge = now - state.upSince >= cfg.staleSeconds * 1000;

  const raise = async (kind: string, key: string, detail: Record<string, unknown>) => {
    const r = await db.query(
      `insert into public.alerts (kind, detail)
       select $1, $2::jsonb
        where not exists (select 1 from public.alerts where kind = $1 and detail->>'key' = $3 and created_at > now() - make_interval(mins => $4))
       returning id`,
      [kind, JSON.stringify({ key, ...detail }), key, cfg.repeatMinutes],
    );
    if (r.rows.length) raised.push(kind);
  };

  const { rows } = await db.query(
    `select program, instance, started_at, beat_at, clock_skew_ms, doing, stopped_at, died_reported_at,
            extract(epoch from (now() - beat_at))::float8 as age
       from public.program_heartbeats where beat_at > now() - interval '1 day'`,
  );
  const fresh = rows.filter((r) => r.stopped_at === null && r.age <= cfg.staleSeconds);

  if (judge) {
    // program_died: an instance that stopped beating without a normal stop, once.
    for (const r of rows) {
      if (r.stopped_at !== null || r.died_reported_at !== null || r.age <= cfg.staleSeconds) continue;
      const u = await db.query(
        `update public.program_heartbeats set died_reported_at = now() where program = $1 and instance = $2 and died_reported_at is null and stopped_at is null returning 1`,
        [r.program, r.instance],
      );
      if (!u.rows.length) continue;
      await db.query(`insert into public.alerts (kind, detail) values ('program_died', $1::jsonb)`, [JSON.stringify({ key: `${r.program}/${r.instance}`, program: r.program, instance: r.instance, lastBeatSecondsAgo: Math.round(r.age), doing: r.doing })]);
      raised.push('program_died');
    }
    // program_down: fewer fresh instances than expected.
    for (const [program, want] of Object.entries(cfg.expected)) {
      const have = fresh.filter((r) => r.program === program).length;
      if (have < want) await raise('program_down', program, { program, expected: want, beating: have, staleSeconds: cfg.staleSeconds });
    }
  }

  // clock_skew
  for (const r of fresh) {
    const skew = r.clock_skew_ms === null ? 0 : Number(r.clock_skew_ms);
    if (Math.abs(skew) > cfg.clockSkewSeconds * 1000) await raise('clock_skew', `${r.program}/${r.instance}`, { program: r.program, instance: r.instance, skewSeconds: Math.round(skew / 1000) });
  }

  // queue_stalled: claimable work waiting, and no worker has taken any for as long.
  const q = (await db.query(
    `select extract(epoch from (now() - min(p.queued_at)))::float8 as waited, count(*)::int as n,
            (select extract(epoch from (now() - max(t.started_at)))::float8 from public.project_turns t) as since_claim
       from public.projects p
      where p.status = 'queued' and p.deleted_at is null
        and (select count(*) from public.projects r where r.creator_id = p.creator_id and r.status = 'running' and r.lease_expires_at > now()) < $1`,
    [cfg.creatorMaxRunningTurns],
  )).rows[0];
  if (q && q.n > 0 && q.waited > cfg.queueStallSeconds && (q.since_claim === null || q.since_claim > cfg.queueStallSeconds)) {
    await raise('queue_stalled', 'projects', { waiting: q.n, oldestSeconds: Math.round(q.waited), noClaimForSeconds: q.since_claim === null ? null : Math.round(q.since_claim) });
  }

  // the model provider, as the workers' billing proxies saw it
  let requests = 0, failed = 0, slow = 0, windowMs = 0;
  for (const r of fresh) {
    const m = (r.doing as { model?: { requests?: unknown; failed?: unknown; slow?: unknown; windowMs?: unknown } } | null)?.model;
    if (!m) continue;
    requests += Number(m.requests) || 0;
    failed += Number(m.failed) || 0;
    slow += Number(m.slow) || 0;
    windowMs = Math.max(windowMs, Number(m.windowMs) || 0);
  }
  if (requests >= cfg.providerMinRequests) {
    if (failed * 100 >= cfg.providerFailingPercent * requests) await raise('model_provider_failing', 'model', { requests, failed, windowSeconds: Math.round(windowMs / 1000) });
    if (slow * 100 >= cfg.providerSlowPercent * requests) await raise('model_provider_slow', 'model', { requests, slow, windowSeconds: Math.round(windowMs / 1000) });
  }

  await db.query(`delete from public.program_heartbeats where beat_at < now() - interval '1 day'`);
  return { raised };
}

/** The scheduler's task (tools/ops/run-scheduler.ts adds it): watch_programs, every WATCH_PROGRAMS_INTERVAL_SECONDS. */
export function watchTasks(db: pg.Pool, cfg: WatchConfig = loadWatchConfig()): ScheduledTask[] {
  const state = { upSince: null as number | null };
  let lastRun: number | null = null; // performance.now() of the last run that reached the database (a monotonic clock)
  return [{
    name: 'watch_programs',
    intervalSeconds: cfg.intervalSeconds,
    run: async () => {
      // Runs the scheduler could not start (the database away) never reach here: a long gap since the last run that
      // reached the database is an outage, after which every beat is old: judge again only after a stale period.
      const t = performance.now();
      if (lastRun !== null && t - lastRun > cfg.intervalSeconds * 3000) state.upSince = null;
      try {
        const r = await watchPrograms(db, cfg, state);
        lastRun = performance.now();
        return { raised: r.raised.length };
      } catch (e) {
        state.upSince = null; // the database failed us: judge again only after a stale period of reaching it
        throw e;
      }
    },
  }];
}
