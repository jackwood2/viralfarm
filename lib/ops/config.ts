// Watching the system's config constants (REQ-TECH-61, 63, 64), in one place, read from environment
// variables. None of these has a decided value: every default below is a PLACEHOLDER for tests and
// local runs, marked as such, to be set by Yesh/Jack (docs/DECISIONS-PENDING.md). ALERT_WEBHOOK_URL
// has no default: without it alerts stay undelivered and the health report says so (REQ-TECH-63).

import { PLACEHOLDER_VOICE_UNCONFIRMED_AFTER_SECONDS } from '../voice/attempts';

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
  /**
   * REQ-TECH-68 (proposed): a provider's total for a period is taken to match the cost log when it is within the
   * larger of these two of what the log can account for: a fixed amount in millionths of a dollar, and a share of
   * the provider's total in parts per million.
   */
  providerReconcileToleranceMicros: number;
  providerReconcileTolerancePpm: number;
  /** REQ-TECH-67 (proposed): the health report flags provider calls counted unconfirmed within this many seconds. */
  unconfirmedCallsWarnSeconds: number;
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
/** One cent: rounding on either side of a month of calls. */
export const PLACEHOLDER_PROVIDER_RECONCILE_TOLERANCE_MICROS = 10_000;
/** 1%: a provider's figures are rounded and dated by its own clock. */
export const PLACEHOLDER_PROVIDER_RECONCILE_TOLERANCE_PPM = 10_000;
/** A day: long enough to be seen, short enough that the flag clears once it has been looked at. */
export const PLACEHOLDER_UNCONFIRMED_CALLS_WARN_SECONDS = 24 * 60 * 60;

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
    providerReconcileToleranceMicros: wholeNumber(env, 'PROVIDER_RECONCILE_TOLERANCE_MICROS', 0) ?? PLACEHOLDER_PROVIDER_RECONCILE_TOLERANCE_MICROS,
    providerReconcileTolerancePpm: wholeNumber(env, 'PROVIDER_RECONCILE_TOLERANCE_PPM', 0) ?? PLACEHOLDER_PROVIDER_RECONCILE_TOLERANCE_PPM,
    unconfirmedCallsWarnSeconds: wholeNumber(env, 'UNCONFIRMED_CALLS_WARN_SECONDS', 1) ?? PLACEHOLDER_UNCONFIRMED_CALLS_WARN_SECONDS,
  };
}

// ---------------------------------------------------------------------------------------------------------------
// The credit balance's sweeps (lib/credits; creditsTasks in ./scheduler.ts), scheduled beside the tasks above. Kept
// apart from OpsConfig.intervals so the three existing tasks, the health report's default task list and the
// scheduler's pool check are unchanged. PLACEHOLDERS, not decisions.
// ---------------------------------------------------------------------------------------------------------------

/** A minute: a measured model charge the database could not take is taken within about a minute of it answering. */
export const PLACEHOLDER_CHARGE_PENDING_INTERVAL_SECONDS = 60;
/** Five minutes: a purchase's expiry is already left out of every balance check; the entry only records it. */
export const PLACEHOLDER_EXPIRE_PURCHASES_INTERVAL_SECONDS = 5 * 60;
/** Five minutes, against OPEN_MODEL_CALL_ALERT_MINUTES' 90: an open call is raised within minutes of going stale. */
export const PLACEHOLDER_RAISE_OPEN_MODEL_CALLS_INTERVAL_SECONDS = 5 * 60;

/** A minute: an attempt left open past VOICE_UNCONFIRMED_AFTER_SECONDS is raised within about a minute. */
export const PLACEHOLDER_RAISE_VOICE_UNCONFIRMED_INTERVAL_SECONDS = 60;

export interface CreditsTaskConfig {
  intervals: { charge_pending_model_calls: number; expire_due_purchases: number; raise_open_model_calls: number; raise_voice_unconfirmed?: number };
  /**
   * REQ-PROD-80: VOICE_UNCONFIRMED_AFTER_SECONDS, how long a voice attempt may await the provider's answer before it is
   * raised as voice_unconfirmed (lib/voice/attempts.ts). A placeholder, 15 minutes: longer than the tool can wait at the
   * default settings. Absent (an older literal): the placeholder.
   */
  voiceUnconfirmedAfterSeconds?: number;
}

export function loadCreditsTaskConfig(env: Record<string, string | undefined> = process.env): CreditsTaskConfig {
  return {
    intervals: {
      charge_pending_model_calls: wholeNumber(env, 'CHARGE_PENDING_INTERVAL_SECONDS', 1) ?? PLACEHOLDER_CHARGE_PENDING_INTERVAL_SECONDS,
      expire_due_purchases: wholeNumber(env, 'EXPIRE_PURCHASES_INTERVAL_SECONDS', 1) ?? PLACEHOLDER_EXPIRE_PURCHASES_INTERVAL_SECONDS,
      raise_open_model_calls: wholeNumber(env, 'RAISE_OPEN_MODEL_CALLS_INTERVAL_SECONDS', 1) ?? PLACEHOLDER_RAISE_OPEN_MODEL_CALLS_INTERVAL_SECONDS,
      raise_voice_unconfirmed: wholeNumber(env, 'RAISE_VOICE_UNCONFIRMED_INTERVAL_SECONDS', 1) ?? PLACEHOLDER_RAISE_VOICE_UNCONFIRMED_INTERVAL_SECONDS,
    },
    voiceUnconfirmedAfterSeconds: wholeNumber(env, 'VOICE_UNCONFIRMED_AFTER_SECONDS', 1) ?? PLACEHOLDER_VOICE_UNCONFIRMED_AFTER_SECONDS,
  };
}

// ---------------------------------------------------------------------------------------------------------------
// The project files' sweeps (lib/projects; projectsTasks in ./scheduler.ts): what a worker that died left in storage
// (sweepStrays) and replaced files whose removal failed (purgeDeleted). Kept apart like the credits sweeps, and run
// only where the scheduler is given the projects' store. PLACEHOLDERS, not decisions.
// ---------------------------------------------------------------------------------------------------------------

/** Ten minutes: a stray object costs only storage, and a recorded video left under its temporary key is rare. */
export const PLACEHOLDER_SWEEP_PROJECT_STRAYS_INTERVAL_SECONDS = 10 * 60;
/** Ten minutes: a replaced file whose removal failed costs only storage. */
export const PLACEHOLDER_PURGE_DELETED_PROJECT_FILES_INTERVAL_SECONDS = 10 * 60;

export interface ProjectsTaskConfig {
  intervals: { sweep_project_strays: number; purge_deleted_project_files: number };
}

export function loadProjectsTaskConfig(env: Record<string, string | undefined> = process.env): ProjectsTaskConfig {
  return {
    intervals: {
      sweep_project_strays: wholeNumber(env, 'SWEEP_PROJECT_STRAYS_INTERVAL_SECONDS', 1) ?? PLACEHOLDER_SWEEP_PROJECT_STRAYS_INTERVAL_SECONDS,
      purge_deleted_project_files: wholeNumber(env, 'PURGE_DELETED_PROJECT_FILES_INTERVAL_SECONDS', 1) ?? PLACEHOLDER_PURGE_DELETED_PROJECT_FILES_INTERVAL_SECONDS,
    },
  };
}
