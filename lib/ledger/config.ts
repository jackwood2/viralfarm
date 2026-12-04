// The ledger's config constants, in one place, read from environment variables.
//
// CREDIT_USD_MICROS is decided (REQ-PROD-43, REQ-TECH-20: 1 credit = $0.01 = 10,000 millionths).
// RESERVATION_MAX_AGE and OPERATION_TIMEOUT have no decided value yet (docs/DECISIONS-PENDING.md);
// the defaults below are placeholders for tests and local runs, not decisions.
// PLAN_MONTHLY_CREDITS and FREE_TIER_CREDITS (REQ-MON-11) are set once one real job's cost has been
// measured; until then they have no default, and a cap change fails loudly without them.

export interface LedgerConfig {
  /** Millionths of a dollar in one credit. */
  creditUsdMicros: number;
  /** REQ-TECH-26: a job's reservation still open after this many seconds is released and the job failed. */
  reservationMaxAgeSeconds: number;
  /** REQ-TECH-26: a reservation outside a job is released if not settled within this many seconds. */
  operationTimeoutSeconds: number;
  /** REQ-MON-11: the allowance with an active plan, in credits. */
  planMonthlyCredits?: number;
  /** REQ-MON-11: the allowance without a plan, in credits. */
  freeTierCredits?: number;
}

const PLACEHOLDER_RESERVATION_MAX_AGE_SECONDS = 6 * 60 * 60;
const PLACEHOLDER_OPERATION_TIMEOUT_SECONDS = 10 * 60;

function wholeNumber(env: Record<string, string | undefined>, name: string, min: number): number | undefined {
  const raw = env[name];
  if (raw === undefined || raw === '') return undefined;
  if (!/^\d+$/.test(raw.trim())) throw new Error(`${name} must be a whole number, got "${raw}"`);
  const n = Number(raw.trim());
  if (!Number.isSafeInteger(n) || n < min) throw new Error(`${name} must be a whole number of at least ${min}, got "${raw}"`);
  return n;
}

export function loadLedgerConfig(env: Record<string, string | undefined> = process.env): LedgerConfig {
  return {
    creditUsdMicros: wholeNumber(env, 'CREDIT_USD_MICROS', 1) ?? 10_000,
    reservationMaxAgeSeconds: wholeNumber(env, 'RESERVATION_MAX_AGE', 1) ?? PLACEHOLDER_RESERVATION_MAX_AGE_SECONDS,
    operationTimeoutSeconds: wholeNumber(env, 'OPERATION_TIMEOUT', 1) ?? PLACEHOLDER_OPERATION_TIMEOUT_SECONDS,
    planMonthlyCredits: wholeNumber(env, 'PLAN_MONTHLY_CREDITS', 0),
    freeTierCredits: wholeNumber(env, 'FREE_TIER_CREDITS', 0),
  };
}
