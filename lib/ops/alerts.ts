// Alert delivery (REQ-TECH-63): every alert row is posted to ALERT_WEBHOOK_URL, at least once, in the
// order the alerts were written; a failed delivery is recorded and tried again on a later run after a
// back-off; an alert counts as delivered only once the address answered with a 2xx status.
//
// Delivery state lives in alert_delivery_attempts (append-only; `alerts` itself refuses UPDATE).
//
// What is sent, and why only this. The body may go to a chat service, which is outside ViralFarm's
// control and readable by everyone in the channel, so it carries:
//   alertId, kind, jobId, createdAt  ids and a time: what the team needs to open the job's history;
//   message, text                    a fixed sentence chosen by the kind, written here, never text
//                                    taken from the alert;
//   stage, code                      for job_failed only, and only when they are one of the known
//                                    stage names and failure codes.
// Never sent: the alert's `detail` and `operation_key`. detail can hold a worker's raw error text
// (lib/jobs puts the failing attempt's error there), and a raw error can carry a credential, a
// creator's idea or a provider's reply. Whoever needs them reads the job history (team-only).
//
// Order: alerts are posted oldest first, and a run stops at the first failure (or at an alert still
// waiting out its back-off), so a later alert is not delivered before an earlier one. But an alert
// holds the later ones back only until it has failed ALERT_BLOCKING_ATTEMPTS times (the phase-3
// Verifier: one alert an address always refuses, for example a 4xx for that one body, would otherwise
// hold back every later alert for ever). After that it is set aside: a run passes over it while it waits
// out its back-off, tries it when it is due, and goes on past it when it fails again. It is never given
// up: it stays undelivered, is retried at most every ALERT_RETRY_MAX_SECONDS, and the health report shows
// it (the oldest undelivered alert and its attempts). Only a set-aside alert can be overtaken.
//
// A batch (phase-4 Verifier, G4): a run reads the alerts not set aside first, oldest first, then the set-aside ones
// that are due, and never reads a set-aside alert still in its back-off (the database leaves it out, and counts it as
// passed over). So however many alerts are set aside, an alert written after them is in the next run's batch: only
// alerts the run will actually try fill it.
//
// Redirects are not followed (a 3xx is a failure): an alert is never carried to an address nobody set.
// The address is never logged or stored: a chat webhook's URL is itself a credential.
import type pg from 'pg';
import { STAGES } from '../jobs/stages';
import { loadOpsConfig, checkWebhookUrl, type OpsConfig } from './config';
import type { Log } from './log';

/** Fixed sentences, by alert kind (the kinds lib/ledger and lib/jobs write). */
const MESSAGES: Record<string, string> = {
  job_failed: 'A job failed for good and everything it recorded against its cap was released.',
  reservation_max_age: 'A job held a reservation longer than RESERVATION_MAX_AGE and was failed by the backstop.',
  actual_cost_over_reservation: 'A stage cost more than it reserved; the excess is borne by ViralFarm.',
  settle_after_release: 'A stage reported its cost after its reservation was released; the cost is borne by ViralFarm.',
  late_cost_over_worst_case: 'A late worker reported a cost above its stage\'s worst case.',
  ended_job_held_budget: 'An ended job still held budget; it has now been released.',
  sweep_error: 'A sweep could not handle one job or operation; the others went on.',
  provider_calls_unconfirmed: 'Provider calls of an attempt that ended without their replies are counted at their worst case, unconfirmed.',
  provider_call_over_worst_case: 'A provider call cost more than the worst case recorded before it was sent.',
  reported_cost_below_calls: 'A stage reported less provider cost than its recorded calls; the calls\' figures were kept.',
  provider_total_mismatch: 'A provider\'s total for a period differs from the cost log by more than the tolerance.',
};
const FALLBACK_MESSAGE = 'An alert was raised.';
const IDENT = /^[a-z][a-z0-9_]{0,63}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const FAILURE_CODES = ['attempts_exhausted', 'stuck', 'internal'];
const STAGE_NAMES: readonly string[] = STAGES;

/** The JSON body posted for one alert. */
export interface AlertPayload {
  source: 'viralfarm';
  alertId: number;
  kind: string;
  jobId: string | null;
  createdAt: string;
  message: string;
  /** One line for a chat service: kind, message, job and time. */
  text: string;
  stage?: string;
  code?: string;
}

/** Builds the body from an alert row. Reads `detail` only for job_failed's stage and code, and only known values. */
export function alertPayload(row: { id: number | string; kind: string; job_id: string | null; created_at: Date; detail?: unknown }): AlertPayload {
  const kind = IDENT.test(row.kind) ? row.kind : 'unknown';
  const jobId = row.job_id && UUID.test(row.job_id) ? row.job_id : null;
  const message = MESSAGES[kind] ?? FALLBACK_MESSAGE;
  const createdAt = new Date(row.created_at).toISOString();
  const p: AlertPayload = {
    source: 'viralfarm', alertId: Number(row.id), kind, jobId, createdAt, message,
    text: `[ViralFarm alert ${kind}] ${message}${jobId ? ` Job ${jobId}.` : ''} ${createdAt}`,
  };
  if (kind === 'job_failed' && row.detail && typeof row.detail === 'object') {
    const d = row.detail as Record<string, unknown>;
    if (typeof d.stage === 'string' && STAGE_NAMES.includes(d.stage)) p.stage = d.stage;
    if (typeof d.code === 'string' && FAILURE_CODES.includes(d.code)) p.code = d.code;
  }
  return p;
}

export interface DeliverOptions {
  /** Where to post. Undefined: nothing is sent, alerts stay undelivered. */
  webhookUrl: string | undefined;
  /** For tests; default the global fetch. */
  fetch?: typeof fetch;
  /** The instant for back-off and the attempt's time, for tests; default the database's clock. */
  now?: Date;
  config?: OpsConfig;
  log?: Log;
}

export interface DeliverResult {
  configured: boolean;
  /** Another delivery run held the lock; this one did nothing. */
  busy: boolean;
  attempted: number;
  delivered: number;
  failed: number;
  /** The run stopped at an alert still waiting out its back-off. */
  waitingForBackoff: boolean;
  /** Set-aside alerts (failed ALERT_BLOCKING_ATTEMPTS times or more) passed over while in back-off. */
  passedOver: number;
  /** Alerts still undelivered after this run. */
  undelivered: number;
}

/** The wait before the next try of an alert that has failed `failures` times. */
export function backoffSeconds(failures: number, config: Pick<OpsConfig, 'alertRetryBaseSeconds' | 'alertRetryMaxSeconds'>): number {
  if (failures <= 0) return 0;
  const exp = Math.min(failures - 1, 30);
  return Math.min(config.alertRetryBaseSeconds * 2 ** exp, config.alertRetryMaxSeconds);
}

const LOCK_KEY = 'viralfarm.ops.deliver_alerts';

/**
 * Each alert with its delivery state: the same rows as the view ops_private.alert_delivery_state
 * (supabase/migrations/20261204030000_ops.sql; keep the two in step), read from the two public tables service_role
 * may read. The scheduler runs as service_role (lib/db's servicePool), and ops_private is the owner's alone
 * (REQ-TECH-62's test), so delivery may not read the view.
 */
const ALERT_DELIVERY_STATE = `(select a.id as alert_id, a.kind, a.job_id, a.created_at,
       s.attempted_at as delivered_at, coalesce(n.attempts, 0)::int as attempts,
       l.attempted_at as last_attempt_at, l.http_status as last_http_status, l.error as last_error
  from public.alerts a
  left join public.alert_delivery_attempts s on s.alert_id = a.id and s.ok
  left join lateral (select count(*) as attempts from public.alert_delivery_attempts d where d.alert_id = a.id) n on true
  left join lateral (select d.attempted_at, d.http_status, d.error from public.alert_delivery_attempts d
                      where d.alert_id = a.id order by d.attempt_no desc limit 1) l on true)`;

async function countUndelivered(db: pg.Pool | pg.PoolClient): Promise<number> {
  const r = await db.query(`select count(*)::int as n from ${ALERT_DELIVERY_STATE} s where s.delivered_at is null`);
  return r.rows[0].n;
}

/** Posts one body; returns the attempt's outcome as stored (a code, never the reply). */
async function post(
  f: typeof fetch,
  url: string,
  body: AlertPayload,
  timeoutMs: number,
): Promise<{ ok: boolean; httpStatus: number | null; error: string | null }> {
  try {
    const res = await f(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    });
    // The reply is never read: drain it only so the connection can be reused.
    await res.body?.cancel().catch(() => {});
    const status = res.status;
    if (status >= 200 && status <= 299) return { ok: true, httpStatus: status, error: null };
    const valid = status >= 100 && status <= 599 ? status : null;
    if (status >= 300 && status <= 399) return { ok: false, httpStatus: valid, error: `redirect_${status}` };
    return { ok: false, httpStatus: valid, error: valid ? `http_${status}` : 'bad_status' };
  } catch (e) {
    const name = (e as { name?: string })?.name;
    if (name === 'TimeoutError' || name === 'AbortError') return { ok: false, httpStatus: null, error: 'timeout' };
    return { ok: false, httpStatus: null, error: 'network' };
  }
}

/**
 * One delivery run. Takes a database lock first, so two runs never post at the same time (a run that
 * finds it taken does nothing and returns busy). Pass a pool: the lock is held on one connection for
 * the run, and each attempt is recorded on another as soon as it is known.
 */
export async function deliverAlerts(db: pg.Pool, options: DeliverOptions): Promise<DeliverResult> {
  const config = options.config ?? loadOpsConfig();
  const url = checkWebhookUrl(options.webhookUrl);
  const result: DeliverResult = {
    configured: url !== undefined, busy: false, attempted: 0, delivered: 0, failed: 0, waitingForBackoff: false, passedOver: 0, undelivered: 0,
  };
  if (url === undefined) {
    result.undelivered = await countUndelivered(db);
    return result;
  }
  const f = options.fetch ?? fetch;
  const lock = await db.connect();
  try {
    await lock.query('begin');
    const got = await lock.query(`select pg_try_advisory_xact_lock(hashtextextended($1, 0)) as ok`, [LOCK_KEY]);
    if (!got.rows[0].ok) {
      result.busy = true;
      await lock.query('rollback');
      result.undelivered = await countUndelivered(db);
      return result;
    }
    // A set-aside alert (failed alertBlockingAttempts times or more) still in its back-off: the wait is
    // backoffSeconds(attempts), computed the same way in SQL.
    const inBackoff = `s.attempts >= $3 and s.last_attempt_at
        + make_interval(secs => least($4::numeric * power(2::numeric, least(s.attempts - 1, 30)), $5::numeric)::double precision)
        > coalesce($2::timestamptz, now())`;
    const pending = await db.query(
      `select s.alert_id, s.kind, s.job_id, s.created_at, s.attempts, s.last_attempt_at, a.detail,
              coalesce($2::timestamptz, now()) as now
         from ${ALERT_DELIVERY_STATE} s join public.alerts a on a.id = s.alert_id
        where s.delivered_at is null and not (${inBackoff})
        order by (s.attempts >= $3), s.alert_id
        limit $1`,
      [config.alertDeliveryBatch, options.now ?? null, config.alertBlockingAttempts, config.alertRetryBaseSeconds, config.alertRetryMaxSeconds],
    );
    const passed = await db.query(
      `select count(*)::int as n from ${ALERT_DELIVERY_STATE} s
        where s.delivered_at is null and ${inBackoff} and $1::int is not null`,
      [config.alertDeliveryBatch, options.now ?? null, config.alertBlockingAttempts, config.alertRetryBaseSeconds, config.alertRetryMaxSeconds],
    );
    result.passedOver = passed.rows[0].n;
    for (const row of pending.rows) {
      const attempts: number = row.attempts;
      const setAside = attempts >= config.alertBlockingAttempts;
      if (attempts > 0) {
        const due = new Date(row.last_attempt_at).getTime() + backoffSeconds(attempts, config) * 1000;
        if (due > new Date(row.now).getTime()) {
          if (setAside) {
            result.passedOver++;
            continue;
          }
          result.waitingForBackoff = true;
          break;
        }
      }
      const body = alertPayload({ id: row.alert_id, kind: row.kind, job_id: row.job_id, created_at: row.created_at, detail: row.detail });
      const outcome = await post(f, url, body, config.alertDeliveryTimeoutMs);
      result.attempted++;
      // Recorded at once, on its own: a crash after a success at most sends it again (at least once).
      await db.query(
        `insert into public.alert_delivery_attempts (alert_id, attempt_no, attempted_at, ok, http_status, error)
         values ($1, $2, coalesce($3::timestamptz, now()), $4, $5, $6)
         on conflict do nothing`,
        [row.alert_id, attempts + 1, options.now ?? null, outcome.ok, outcome.httpStatus, outcome.error],
      ).catch((e: { code?: string }) => {
        // Another writer recorded it delivered meanwhile (only possible without this lock): fine.
        if (e.code !== '23505') throw e;
      });
      if (outcome.ok) {
        result.delivered++;
        options.log?.('info', 'alert delivered', { alertId: Number(row.alert_id), kind: body.kind, httpStatus: outcome.httpStatus ?? undefined });
      } else {
        result.failed++;
        options.log?.('warn', 'alert delivery failed; will retry after back-off', {
          alertId: Number(row.alert_id), kind: body.kind, code: outcome.error ?? undefined, httpStatus: outcome.httpStatus ?? undefined,
          count: attempts + 1,
        });
        // Still within its blocking failures: stop, so nothing overtakes it. Set aside now: go on.
        if (attempts + 1 < config.alertBlockingAttempts) break;
      }
    }
    await lock.query('commit');
  } catch (e) {
    await lock.query('rollback').catch(() => {});
    throw e;
  } finally {
    lock.release();
  }
  result.undelivered = await countUndelivered(db);
  return result;
}
