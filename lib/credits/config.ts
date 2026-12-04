// The settings the credit balance reads. None has a default: each is read from the environment (or
// the `env` a caller passes) at the moment it is needed, and a missing or malformed value fails loudly,
// as lib/ledger does for PLAN_MONTHLY_CREDITS. Read per call, so a changed value takes effect without a
// code change (REQ-PROD-60: "can be changed at any time without a code change").
import { CreditsError } from './errors';

export type Env = Record<string, string | undefined>;

export type SettingName =
  | 'CREDIT_COVERS_USD_MICROS' // REQ-PROD-60: provider cost one credit covers, millionths of a dollar
  | 'CREDITS_PER_USD' // REQ-MON-12: credits a dollar of the plan's price buys
  | 'PLAN_MONTHLY_CREDITS' // REQ-MON-12: whole credits a paid plan gives each billing month
  | 'FREE_TIER_CREDITS' // REQ-MON-12: whole credits a creator without a plan gets each billing month
  | 'ROLLOVER_CAP_CREDITS'; // REQ-MON-14: whole credits a paid creator may carry into the next month

const MIN: Record<SettingName, number> = {
  CREDIT_COVERS_USD_MICROS: 1,
  CREDITS_PER_USD: 1,
  PLAN_MONTHLY_CREDITS: 0,
  FREE_TIER_CREDITS: 0,
  ROLLOVER_CAP_CREDITS: 0,
};

const ROW: Record<SettingName, string> = {
  CREDIT_COVERS_USD_MICROS: 'REQ-PROD-60',
  CREDITS_PER_USD: 'REQ-MON-12',
  PLAN_MONTHLY_CREDITS: 'REQ-MON-12',
  FREE_TIER_CREDITS: 'REQ-MON-12',
  ROLLOVER_CAP_CREDITS: 'REQ-MON-14',
};

/** A setting as a whole number, or a CreditsError('config') naming it. */
export function readSetting(name: SettingName, env: Env = process.env): number {
  const raw = env[name];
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
