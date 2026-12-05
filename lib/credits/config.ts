// The settings the credit balance reads. Each is read from the environment (or the `env` a caller passes)
// at the moment it is needed, and a missing or malformed value fails loudly, as lib/ledger does for
// PLAN_MONTHLY_CREDITS. Only two have a default: BOUGHT_CREDITS_MONTHS (12, REQ-MON-14 as amended) and
// OPEN_MODEL_CALL_ALERT_MINUTES (90, an operational threshold, not a product decision). Read per call, so a changed value takes effect without a
// code change (REQ-PROD-60: "can be changed at any time without a code change").
import { CreditsError } from './errors';

export type Env = Record<string, string | undefined>;

export type SettingName =
  | 'CREDIT_COVERS_USD_MICROS' // REQ-PROD-60: provider cost one credit covers, millionths of a dollar
  | 'CREDITS_PER_USD' // REQ-MON-12: credits a dollar of the plan's price buys
  | 'PLAN_MONTHLY_CREDITS' // REQ-MON-12: whole credits a paid plan gives each billing month
  | 'FREE_TIER_CREDITS' // REQ-MON-12: whole credits a creator without a plan gets each billing month
  | 'ROLLOVER_CAP_CREDITS' // REQ-MON-14: whole credits a paid creator may carry into the next month
  | 'BOUGHT_CREDITS_MONTHS' // REQ-MON-14 (amended): months after which what is left of a purchase expires
  | 'OPEN_MODEL_CALL_ALERT_MINUTES' // REQ-TECH-70: a model call open longer than this is raised to the team
  | 'OPEN_MODEL_CALL_SETTLE_MINUTES'; // REQ-PROD-58: a call open longer than this, its proxy gone, is settled from seen usage

const MIN: Record<SettingName, number> = {
  CREDIT_COVERS_USD_MICROS: 1,
  CREDITS_PER_USD: 1,
  PLAN_MONTHLY_CREDITS: 0,
  FREE_TIER_CREDITS: 0,
  ROLLOVER_CAP_CREDITS: 0,
  BOUGHT_CREDITS_MONTHS: 1,
  OPEN_MODEL_CALL_ALERT_MINUTES: 1,
  OPEN_MODEL_CALL_SETTLE_MINUTES: 1,
};

/**
 * The only defaults. BOUGHT_CREDITS_MONTHS: the row's own default. OPEN_MODEL_CALL_ALERT_MINUTES: longer than the
 * gateway's providerMaxMs (60 minutes) plus its close retries, so a call still being read is never raised.
 */
const DEFAULTS: Partial<Record<SettingName, number>> = {
  BOUGHT_CREDITS_MONTHS: 12,
  OPEN_MODEL_CALL_ALERT_MINUTES: 90,
};

const ROW: Record<SettingName, string> = {
  CREDIT_COVERS_USD_MICROS: 'REQ-PROD-60',
  CREDITS_PER_USD: 'REQ-MON-12',
  PLAN_MONTHLY_CREDITS: 'REQ-MON-12',
  FREE_TIER_CREDITS: 'REQ-MON-12',
  ROLLOVER_CAP_CREDITS: 'REQ-MON-14',
  BOUGHT_CREDITS_MONTHS: 'REQ-MON-14',
  OPEN_MODEL_CALL_ALERT_MINUTES: 'REQ-TECH-70',
  OPEN_MODEL_CALL_SETTLE_MINUTES: 'REQ-PROD-58',
};

/**
 * OPEN_MODEL_CALL_SETTLE_MINUTES: how long a model call must have been open, its billing proxy gone, before it is
 * settled from the usage the proxy recorded (lib/credits settleOpenModelCalls). Unset: the value of
 * OPEN_MODEL_CALL_ALERT_MINUTES, so a call is settled at the moment it would otherwise have been raised, and the team
 * gets one alert for it, not two. A PLACEHOLDER; the proxy's death is judged from its heartbeat, so it may be short.
 */
export function settleMinutes(env: Env = process.env): number {
  const raw = env.OPEN_MODEL_CALL_SETTLE_MINUTES;
  if (raw === undefined || raw.trim() === '') return readSetting('OPEN_MODEL_CALL_ALERT_MINUTES', env);
  return readSetting('OPEN_MODEL_CALL_SETTLE_MINUTES', env);
}

/** A setting as a whole number, or a CreditsError('config') naming it. */
export function readSetting(name: SettingName, env: Env = process.env): number {
  const raw = env[name];
  if ((raw === undefined || raw.trim() === '') && DEFAULTS[name] !== undefined) return DEFAULTS[name] as number;
  if (raw === undefined || raw.trim() === '') {
    throw new CreditsError(`${name} is not set: it has no default (docs/REQUIREMENTS.md ${ROW[name]}); set it before credits can be charged or given`, 'config');
  }
  const s = raw.trim();
  const n = Number(s);
  if (!/^\d+$/.test(s) || !Number.isSafeInteger(n) || n < MIN[name]) {
    throw new CreditsError(`${name} must be a whole number of at least ${MIN[name]}, got "${raw}"`, 'config');
  }
  return n;
}
