// Watching the system's config constants (REQ-TECH-61, 63, 64), in one place, read from environment
// variables. None of these has a decided value: every default below is a PLACEHOLDER for tests and
// local runs, marked as such, to be set by Yesh/Jack (docs/DECISIONS-PENDING.md). ALERT_WEBHOOK_URL
// has no default: without it alerts stay undelivered and the health report says so (REQ-TECH-63).

export interface OpsConfig {
  /** REQ-TECH-61: an open reservation older than this is listed in the health report. */
  openReservationWarnSeconds: number;
  /** REQ-TECH-63: where alerts are posted. Undefined: alerts stay undelivered. Never logged. */
  alertWebhookUrl: string | undefined;
  /** REQ-TECH-63: how long one delivery may take before it counts as failed. */
  alertDeliveryTimeoutMs: number;
  /** REQ-TECH-63: the wait after the first failed delivery of an alert; doubled after each further failure. */
  alertRetryBaseSeconds: number;
  /** REQ-TECH-63: the longest wait between two deliveries of one alert. */
  alertRetryMaxSeconds: number;
  /** REQ-TECH-63: alerts posted per run at most. */
  alertDeliveryBatch: number;
  /**
   * REQ-TECH-63: an undelivered alert holds back the alerts written after it (so they arrive in order)
   * only until it has failed this many times; after that it is set aside, tried again on its own
   * back-off, and the later alerts go out.
   */
  alertBlockingAttempts: number;
  /** REQ-TECH-64: each scheduled task's interval, in seconds. */
  intervals: { expire_leases: number; sweep_stale_jobs: number; deliver_alerts: number };
  /** REQ-TECH-64: a run taking longer than this is recorded as failed (the task is not restarted until it ends). */
  taskTimeoutSeconds: number;
}

// PLACEHOLDERS, not decisions.
/** 1 hour: well under RESERVATION_MAX_AGE's placeholder (6 h), so a stuck job is seen before the backstop fails it. */
export const PLACEHOLDER_OPEN_RESERVATION_WARN_SECONDS = 60 * 60;
export const PLACEHOLDER_ALERT_DELIVERY_TIMEOUT_MS = 10_000;
export const PLACEHOLDER_ALERT_RETRY_BASE_SECONDS = 30;
export const PLACEHOLDER_ALERT_RETRY_MAX_SECONDS = 30 * 60;
export const PLACEHOLDER_ALERT_DELIVERY_BATCH = 50;
/** Three failures (about 1.5 minutes at the placeholder back-off): long enough for a brief outage, short enough that one odd alert does not hide the rest. */
export const PLACEHOLDER_ALERT_BLOCKING_ATTEMPTS = 3;
/** LEASE_SECONDS' placeholder (120) halved: the jobs Verifier's "about every LEASE_SECONDS / 2". */
export const PLACEHOLDER_EXPIRE_LEASES_INTERVAL_SECONDS = 60;
/** The Verifier's "every 1 to 5 minutes". */
export const PLACEHOLDER_SWEEP_STALE_JOBS_INTERVAL_SECONDS = 120;
export const PLACEHOLDER_DELIVER_ALERTS_INTERVAL_SECONDS = 15;
export const PLACEHOLDER_TASK_TIMEOUT_SECONDS = 5 * 60;

function wholeNumber(env: Record<string, string | undefined>, name: string, min: number): number | undefined {
  const raw = env[name];
  if (raw === undefined || raw === '') return undefined;
  if (!/^\d+$/.test(raw.trim())) throw new Error(`${name} must be a whole number, got "${raw}"`);
  const n = Number(raw.trim());
  if (!Number.isSafeInteger(n) || n < min) throw new Error(`${name} must be a whole number of at least ${min}, got "${raw}"`);
  return n;
}

/** The address, checked: http or https only. The value itself is never put in an error or a log line. */
export function checkWebhookUrl(raw: string | undefined): string | undefined {
  if (raw === undefined || raw.trim() === '') return undefined;
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    throw new Error('ALERT_WEBHOOK_URL is not a URL');
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new Error('ALERT_WEBHOOK_URL must be an http or https address');
  return u.toString();
}

export function loadOpsConfig(env: Record<string, string | undefined> = process.env): OpsConfig {
  return {
    openReservationWarnSeconds: wholeNumber(env, 'OPEN_RESERVATION_WARN_SECONDS', 1) ?? PLACEHOLDER_OPEN_RESERVATION_WARN_SECONDS,
    alertWebhookUrl: checkWebhookUrl(env.ALERT_WEBHOOK_URL),
    alertDeliveryTimeoutMs: wholeNumber(env, 'ALERT_DELIVERY_TIMEOUT_MS', 1) ?? PLACEHOLDER_ALERT_DELIVERY_TIMEOUT_MS,
    alertRetryBaseSeconds: wholeNumber(env, 'ALERT_RETRY_BASE_SECONDS', 0) ?? PLACEHOLDER_ALERT_RETRY_BASE_SECONDS,
    alertRetryMaxSeconds: wholeNumber(env, 'ALERT_RETRY_MAX_SECONDS', 0) ?? PLACEHOLDER_ALERT_RETRY_MAX_SECONDS,
    alertDeliveryBatch: wholeNumber(env, 'ALERT_DELIVERY_BATCH', 1) ?? PLACEHOLDER_ALERT_DELIVERY_BATCH,
    alertBlockingAttempts: wholeNumber(env, 'ALERT_BLOCKING_ATTEMPTS', 1) ?? PLACEHOLDER_ALERT_BLOCKING_ATTEMPTS,
    intervals: {
      expire_leases: wholeNumber(env, 'EXPIRE_LEASES_INTERVAL_SECONDS', 1) ?? PLACEHOLDER_EXPIRE_LEASES_INTERVAL_SECONDS,
      sweep_stale_jobs: wholeNumber(env, 'SWEEP_STALE_JOBS_INTERVAL_SECONDS', 1) ?? PLACEHOLDER_SWEEP_STALE_JOBS_INTERVAL_SECONDS,
      deliver_alerts: wholeNumber(env, 'DELIVER_ALERTS_INTERVAL_SECONDS', 1) ?? PLACEHOLDER_DELIVER_ALERTS_INTERVAL_SECONDS,
    },
    taskTimeoutSeconds: wholeNumber(env, 'OPS_TASK_TIMEOUT_SECONDS', 1) ?? PLACEHOLDER_TASK_TIMEOUT_SECONDS,
  };
}
