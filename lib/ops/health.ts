// The health report (REQ-TECH-61): every figure the row lists, from one call, read in one read-only
// snapshot so the figures agree with each other.
//
// Thresholds are OpsConfig's (lib/ops/config.ts), all placeholders until decided:
//   OPEN_RESERVATION_WARN_SECONDS  which open reservations are listed as old
//   the task intervals             a task with no successful run within twice its interval is flagged
// "The share of jobs that failed" is: of the jobs that ended (done, failed or refused, a discard
// included) within the window, how many ended failed. An ended job never changes, so its updated_at
// is when it ended. "Provider cost in the period" is the cost log's rows written in the period
// (default: the current UTC calendar month, the budget period of REQ-PROD-42), split by each row's
// charged_micros and viralfarm_micros (REQ-TECH-24): a cost above its reservation is charged up to the
// reservation and the excess counts as ViralFarm's.
// "Provider calls" (REQ-TECH-67, proposed): calls recorded in flight that no cost-log row counts yet (open, or closed
// and waiting for their stage's report), the oldest open one, and the calls counted unconfirmed (left open by a
// worker that died, or closed without a readable cost: counted at their worst case) in the period, as their own
// line; providerCost above already includes them (they are cost-log rows). Flagged when any was counted unconfirmed
// within UNCONFIRMED_CALLS_WARN_SECONDS.
// Model calls through the gateway (credit_model_calls, lib/credits): an open one is a provider call not yet counted
// too, so it is counted in providerCalls.notYetCounted (calls, open; at 0 micros, since no worst case is recorded) and
// considered for providerCalls.oldestOpen (jobId, stage and attempt null). providerCalls.modelCalls has them apart;
// flagged model_calls_open_stale when one is open longer than OPEN_MODEL_CALL_ALERT_MINUTES (lib/credits'
// raiseOpenModelCalls raises each such call once as an alert; F5 of docs/verification/credits-gateway-2-2026-12-04.md).
// providerCalls.modelCalls.chargePending: calls abandoned with their measured cost and nothing deducted yet (C3-1 of
// docs/verification/credits-gateway-3-2026-12-04.md), which the charge_pending_model_calls task deducts; flagged
// model_calls_charge_pending when one has waited longer than twice that task's interval (the sweep is not running).
import type pg from 'pg';
import { readSetting } from '../credits/config';
import { loadCreditsTaskConfig } from './config';
import { creditsFromMicros, loadLedgerConfig, type LedgerConfig } from '../ledger';
import type { JobState } from '../jobs';
import { loadOpsConfig, type OpsConfig } from './config';

const JOB_STATES: JobState[] = ['queued', 'running', 'waiting_approval', 'done', 'failed', 'refused'];

export interface HealthOptions {
  /** The instant to judge ages from; default the database's clock. */
  now?: Date;
  config?: OpsConfig;
  ledgerConfig?: LedgerConfig;
  /** Whether alerts have an address to go to. Default: OpsConfig.alertWebhookUrl is set. */
  alertDeliveryConfigured?: boolean;
  /** The period for provider cost. Default: the UTC calendar month containing `now`. */
  period?: { from: Date; to: Date };
  /** The scheduled tasks to check. Default: the three of opsTasks, at OpsConfig's intervals. */
  tasks?: { name: string; intervalSeconds: number }[];
}

export interface FailureShare {
  windowSeconds: number;
  ended: number;
  failed: number;
  /** failed / ended, or null when nothing ended. */
  share: number | null;
}

export interface TaskHealth {
  task: string;
  intervalSeconds: number;
  lastRunAt: Date | null;
  lastOkAt: Date | null;
  lastError: string | null;
  /** No successful run within twice the interval (or never). */
  overdue: boolean;
}

export interface HealthReport {
  now: Date;
  /** Short codes of what needs a look; empty when everything is fine. */
  flags: string[];
  ok: boolean;
  jobsByState: Record<JobState, number>;
  /** The oldest job in state 'queued' (waiting for budget or not). */
  oldestQueued: { jobId: string; createdAt: Date; ageSeconds: number; waitingForBudget: boolean } | null;
  /** The oldest queued job a worker could claim now (not waiting for budget). */
  oldestClaimable: { jobId: string; createdAt: Date; ageSeconds: number } | null;
  expiredLeases: { count: number; jobs: { jobId: string; stage: string; leaseExpiresAt: Date; overdueSeconds: number }[] };
  waitingForBudget: { count: number; jobs: { jobId: string; channelId: string; shortfallCredits: number; since: Date }[] };
  oldOpenReservations: {
    thresholdSeconds: number;
    count: number;
    /** At most 100, oldest first. */
    reservations: { reservationId: number; jobId: string | null; stage: string | null; credits: number; openedAt: Date; ageSeconds: number }[];
  };
  storedTotalMismatches: { capId: string; periodStart: string; spentCredits: number; entriesCredits: number; reservedCredits: number; openReservedCredits: number }[];
  alerts: {
    deliveryConfigured: boolean;
    undelivered: number;
    /** Undelivered alerts with at least one failed attempt. */
    failingDelivery: number;
    oldestUndelivered: { alertId: number; kind: string; createdAt: Date; attempts: number; lastError: string | null } | null;
  };
  failures: { lastHour: FailureShare; lastDay: FailureShare };
  providerCost: {
    from: Date;
    to: Date;
    totalMicros: number;
    chargedToCapMicros: number;
    borneByViralfarmMicros: number;
    totalCredits: number;
    chargedToCapCredits: number;
    borneByViralfarmCredits: number;
  };
  providerCalls: {
    /** Calls recorded in flight that no cost-log row counts yet: open ones at their worst case, closed at their cost. */
    notYetCounted: { calls: number; open: number; micros: number };
    oldestOpen: { callId: string; jobId: string | null; stage: string | null; attempt: number | null; openedAt: Date; ageSeconds: number } | null;
    /** Counted unconfirmed by cost-log rows written in the period (at their worst case). */
    unconfirmed: { calls: number; micros: number };
    /** Counted unconfirmed within the last unconfirmedCallsWarnSeconds. */
    recentUnconfirmed: { windowSeconds: number; calls: number };
    /** Model calls through the gateway still open (lib/credits credit_model_calls); also counted in the lines above. */
    modelCalls: {
      open: number;
      /** Open longer than OPEN_MODEL_CALL_ALERT_MINUTES. */
      staleOpen: number;
      staleAfterSeconds: number;
      oldestOpen: { callId: string; creatorId: string; projectId: string; model: string; openedAt: Date; ageSeconds: number } | null;
      /** Abandoned with a measured cost not yet deducted (C3-1); `overdue`: waiting longer than overdueAfterSeconds. */
      chargePending: { count: number; micros: number; overdue: number; overdueAfterSeconds: number };
    };
  };
  scheduler: TaskHealth[];
}

const n = (v: unknown): number => {
  const x = Number(v);
  if (!Number.isSafeInteger(x)) throw new RangeError(`expected a whole number, got ${String(v)}`);
  return x;
};
const ageSeconds = (now: Date, then: Date) => Math.floor((now.getTime() - new Date(then).getTime()) / 1000);

export async function health(db: pg.Pool, options: HealthOptions = {}): Promise<HealthReport> {
  const config = options.config ?? loadOpsConfig();
  const ledgerConfig = options.ledgerConfig ?? loadLedgerConfig();
  const tasks = options.tasks ?? Object.entries(config.intervals).map(([name, intervalSeconds]) => ({ name, intervalSeconds }));
  const deliveryConfigured = options.alertDeliveryConfigured ?? config.alertWebhookUrl !== undefined;

  const c = await db.connect();
  try {
    await c.query('begin isolation level repeatable read read only');
    const nowRow = await c.query(`select coalesce($1::timestamptz, now()) as now`, [options.now ?? null]);
    const now: Date = nowRow.rows[0].now;
    const P = [now];

    const states = await c.query(`select state, count(*)::int as n from public.jobs group by state`);
    const jobsByState = Object.fromEntries(JOB_STATES.map((s) => [s, 0])) as Record<JobState, number>;
    for (const r of states.rows) jobsByState[r.state as JobState] = r.n;

    const oq = await c.query(
      `select id, created_at, blocked_at is not null as waiting from public.jobs where state = 'queued' order by created_at, seq limit 1`,
    );
    const oc = await c.query(
      `select id, created_at from public.jobs where state = 'queued' and blocked_at is null order by created_at, seq limit 1`,
    );

    const leases = await c.query(
      `select id, stage, lease_expires_at from public.jobs where state = 'running' and lease_expires_at <= $1::timestamptz order by lease_expires_at`,
      P,
    );
    const waiting = await c.query(
      `select id, channel_id, blocked_shortfall_credits, blocked_at from public.jobs where blocked_at is not null order by blocked_at, seq`,
    );
    const oldCount = await c.query(
      `select count(*)::int as n from public.reservations where state = 'open' and opened_at < $1::timestamptz - make_interval(secs => $2)`,
      [now, config.openReservationWarnSeconds],
    );
    const old = await c.query(
      `select id, job_id, stage, credits, opened_at from public.reservations
        where state = 'open' and opened_at < $1::timestamptz - make_interval(secs => $2) order by opened_at, id limit 100`,
      [now, config.openReservationWarnSeconds],
    );
    const mism = await c.query(
      `select cap_id, period_start::text as period_start, spent_credits, entries_credits, reserved_credits, open_reserved_credits
         from public.cap_period_total_mismatches order by period_start, cap_id`,
    );
    const al = await c.query(
      `select count(*) filter (where delivered_at is null)::int as undelivered,
              count(*) filter (where delivered_at is null and attempts > 0)::int as failing
         from ops_private.alert_delivery_state`,
    );
    const oldestAlert = await c.query(
      `select alert_id, kind, created_at, attempts, last_error from ops_private.alert_delivery_state
        where delivered_at is null order by alert_id limit 1`,
    );

    const share = async (windowSeconds: number): Promise<FailureShare> => {
      const r = await c.query(
        `select count(*)::int as ended, count(*) filter (where state = 'failed')::int as failed from public.jobs
          where state in ('done', 'failed', 'refused') and updated_at > $1::timestamptz - make_interval(secs => $2) and updated_at <= $1::timestamptz`,
        [now, windowSeconds],
      );
      const { ended, failed } = r.rows[0];
      return { windowSeconds, ended, failed, share: ended === 0 ? null : failed / ended };
    };
    const lastHour = await share(3600);
    const lastDay = await share(86400);

    const period = options.period ?? (() => {
      const from = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
      const to = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
      return { from, to };
    })();
    const cost = await c.query(
      `select coalesce(sum(cost_micros), 0)::text as total,
              coalesce(sum(charged_micros), 0)::text as cap,
              coalesce(sum(viralfarm_micros), 0)::text as vf
         from public.cost_log where created_at >= $1::timestamptz and created_at < $2::timestamptz`,
      [period.from, period.to],
    );
    const total = n(cost.rows[0].total);
    const cap = n(cost.rows[0].cap);
    const vf = n(cost.rows[0].vf);

    const pend = await c.query(
      `select count(*)::int as calls, count(*) filter (where k.call_id is null)::int as open,
              coalesce(sum(coalesce(k.actual_micros, p.worst_case_micros)), 0)::text as micros
         from public.provider_calls p left join public.provider_call_closes k on k.call_id = p.call_id
        where not exists (select 1 from public.cost_log_calls l where l.call_id = p.call_id)`,
    );
    const oldestOpen = await c.query(
      `select p.call_id, p.job_id, p.stage, p.attempt, p.opened_at from public.provider_calls p
        where not exists (select 1 from public.provider_call_closes k where k.call_id = p.call_id)
          and not exists (select 1 from public.cost_log_calls l where l.call_id = p.call_id)
        order by p.opened_at, p.id limit 1`,
    );
    const unconf = await c.query(
      `select count(*)::int as calls, coalesce(sum(l.counted_micros), 0)::text as micros
         from public.cost_log_calls l join public.cost_log g on g.id = l.cost_log_id
        where l.unconfirmed and g.created_at >= $1::timestamptz and g.created_at < $2::timestamptz`,
      [period.from, period.to],
    );
    const recentUnconf = await c.query(
      `select count(*)::int as calls from public.cost_log_calls l
        where l.unconfirmed and l.covered_at > $1::timestamptz - make_interval(secs => $2) and l.covered_at <= $1::timestamptz`,
      [now, config.unconfirmedCallsWarnSeconds],
    );

    const staleAfterSeconds = readSetting('OPEN_MODEL_CALL_ALERT_MINUTES') * 60;
    const mc = await c.query(
      `select count(*)::int as open,
              count(*) filter (where opened_at < $1::timestamptz - make_interval(secs => $2))::int as stale
         from public.credit_model_calls where outcome = 'open'`,
      [now, staleAfterSeconds],
    );
    const overdueAfterSeconds = 2 * loadCreditsTaskConfig().intervals.charge_pending_model_calls;
    const cp = await c.query(
      `select count(*)::int as n, coalesce(sum(cost_usd_micros), 0)::text as micros,
              count(*) filter (where settled_at < $1::timestamptz - make_interval(secs => $2))::int as overdue
         from public.credit_model_calls where outcome = 'abandoned' and cost_usd_micros is not null and entry_id is null`,
      [now, overdueAfterSeconds],
    );
    const mcOldest = await c.query(
      `select call_id, creator_id, project_id, model, opened_at from public.credit_model_calls
        where outcome = 'open' order by opened_at, call_id limit 1`,
    );

    const scheduler: TaskHealth[] = [];
    for (const t of tasks) {
      const r = await c.query(
        `select (select max(finished_at) from public.ops_task_runs where task = $1 and ok) as last_ok,
                (select started_at from public.ops_task_runs where task = $1 order by started_at desc, id desc limit 1) as last_run,
                (select error from public.ops_task_runs where task = $1 order by started_at desc, id desc limit 1) as last_error`,
        [t.name],
      );
      const lastOkAt: Date | null = r.rows[0].last_ok;
      const overdue = lastOkAt === null || now.getTime() - new Date(lastOkAt).getTime() > 2 * t.intervalSeconds * 1000;
      scheduler.push({ task: t.name, intervalSeconds: t.intervalSeconds, lastRunAt: r.rows[0].last_run, lastOkAt, lastError: r.rows[0].last_error, overdue });
    }
    await c.query('commit');

    const report: HealthReport = {
      now,
      flags: [],
      ok: true,
      jobsByState,
      oldestQueued: oq.rows.length
        ? { jobId: oq.rows[0].id, createdAt: oq.rows[0].created_at, ageSeconds: ageSeconds(now, oq.rows[0].created_at), waitingForBudget: oq.rows[0].waiting }
        : null,
      oldestClaimable: oc.rows.length ? { jobId: oc.rows[0].id, createdAt: oc.rows[0].created_at, ageSeconds: ageSeconds(now, oc.rows[0].created_at) } : null,
      expiredLeases: {
        count: leases.rows.length,
        jobs: leases.rows.map((r) => ({ jobId: r.id, stage: r.stage, leaseExpiresAt: r.lease_expires_at, overdueSeconds: ageSeconds(now, r.lease_expires_at) })),
      },
      waitingForBudget: {
        count: waiting.rows.length,
        jobs: waiting.rows.map((r) => ({ jobId: r.id, channelId: r.channel_id, shortfallCredits: n(r.blocked_shortfall_credits), since: r.blocked_at })),
      },
      oldOpenReservations: {
        thresholdSeconds: config.openReservationWarnSeconds,
        count: oldCount.rows[0].n,
        reservations: old.rows.map((r) => ({
          reservationId: n(r.id), jobId: r.job_id, stage: r.stage, credits: n(r.credits), openedAt: r.opened_at, ageSeconds: ageSeconds(now, r.opened_at),
        })),
      },
      storedTotalMismatches: mism.rows.map((r) => ({
        capId: r.cap_id, periodStart: r.period_start, spentCredits: n(r.spent_credits), entriesCredits: n(r.entries_credits),
        reservedCredits: n(r.reserved_credits), openReservedCredits: n(r.open_reserved_credits),
      })),
      alerts: {
        deliveryConfigured,
        undelivered: al.rows[0].undelivered,
        failingDelivery: al.rows[0].failing,
        oldestUndelivered: oldestAlert.rows.length
          ? {
              alertId: n(oldestAlert.rows[0].alert_id), kind: oldestAlert.rows[0].kind, createdAt: oldestAlert.rows[0].created_at,
              attempts: oldestAlert.rows[0].attempts, lastError: oldestAlert.rows[0].last_error,
            }
          : null,
      },
      failures: { lastHour, lastDay },
      providerCost: {
        from: period.from, to: period.to, totalMicros: total, chargedToCapMicros: cap, borneByViralfarmMicros: vf,
        totalCredits: creditsFromMicros(total, ledgerConfig), chargedToCapCredits: creditsFromMicros(cap, ledgerConfig),
        borneByViralfarmCredits: creditsFromMicros(vf, ledgerConfig),
      },
      providerCalls: {
        notYetCounted: { calls: pend.rows[0].calls + mc.rows[0].open, open: pend.rows[0].open + mc.rows[0].open, micros: n(pend.rows[0].micros) },
        oldestOpen: oldestOpen.rows.length && (!mcOldest.rows.length || new Date(oldestOpen.rows[0].opened_at) <= new Date(mcOldest.rows[0].opened_at))
          ? {
              callId: oldestOpen.rows[0].call_id, jobId: oldestOpen.rows[0].job_id, stage: oldestOpen.rows[0].stage, attempt: oldestOpen.rows[0].attempt,
              openedAt: oldestOpen.rows[0].opened_at, ageSeconds: ageSeconds(now, oldestOpen.rows[0].opened_at),
            }
          : mcOldest.rows.length
            ? { callId: mcOldest.rows[0].call_id, jobId: null, stage: null, attempt: null, openedAt: mcOldest.rows[0].opened_at, ageSeconds: ageSeconds(now, mcOldest.rows[0].opened_at) }
            : null,
        unconfirmed: { calls: unconf.rows[0].calls, micros: n(unconf.rows[0].micros) },
        recentUnconfirmed: { windowSeconds: config.unconfirmedCallsWarnSeconds, calls: recentUnconf.rows[0].calls },
        modelCalls: {
          open: mc.rows[0].open,
          staleOpen: mc.rows[0].stale,
          staleAfterSeconds,
          oldestOpen: mcOldest.rows.length
            ? {
                callId: mcOldest.rows[0].call_id, creatorId: mcOldest.rows[0].creator_id, projectId: mcOldest.rows[0].project_id,
                model: mcOldest.rows[0].model, openedAt: mcOldest.rows[0].opened_at, ageSeconds: ageSeconds(now, mcOldest.rows[0].opened_at),
              }
            : null,
          chargePending: { count: cp.rows[0].n, micros: n(cp.rows[0].micros), overdue: cp.rows[0].overdue, overdueAfterSeconds },
        },
      },
      scheduler,
    };
    const flags = report.flags;
    if (report.providerCalls.recentUnconfirmed.calls) flags.push('provider_calls_unconfirmed');
    if (report.providerCalls.modelCalls.staleOpen) flags.push('model_calls_open_stale');
    if (report.providerCalls.modelCalls.chargePending.overdue) flags.push('model_calls_charge_pending');
    if (report.expiredLeases.count) flags.push('expired_leases');
    if (report.oldOpenReservations.count) flags.push('old_open_reservations');
    if (report.storedTotalMismatches.length) flags.push('stored_total_mismatch');
    if (!deliveryConfigured) flags.push('alert_delivery_not_configured');
    if (report.alerts.undelivered) flags.push('alerts_undelivered');
    for (const t of scheduler) if (t.overdue) flags.push(`task_overdue:${t.task}`);
    report.ok = flags.length === 0;
    return report;
  } catch (e) {
    await c.query('rollback').catch(() => {});
    throw e;
  } finally {
    c.release();
  }
}
