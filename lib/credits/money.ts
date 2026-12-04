// Credit arithmetic. Every amount is a whole number: millionths of a credit ("micro-credits") or
// millionths of a dollar. Divisions are done in BigInt, so no step passes through a floating-point value.
import { CreditsError } from './errors';

/** Millionths of a credit in one credit. */
export const MICRO_CREDITS_PER_CREDIT = 1_000_000;

function whole(v: number, what: string, min = 0): void {
  if (!Number.isSafeInteger(v) || v < min) throw new CreditsError(`${what} must be a whole number of at least ${min}; got ${v}`, 'invalid');
}

function safe(v: bigint, what: string): number {
  const n = Number(v);
  if (!Number.isSafeInteger(n)) throw new CreditsError(`${what} is too large: ${v}`, 'invalid');
  return n;
}

/**
 * REQ-PROD-60, REQ-PROD-59: the millionths of a credit a provider cost comes to, at a credit covering
 * `creditCoversUsdMicros` millionths of a dollar: ceil(cost * 1,000,000 / creditCoversUsdMicros). Rounded
 * up to the millionth of a credit, never to a whole credit.
 */
export function creditsForCost(providerCostUsdMicros: number, creditCoversUsdMicros: number): number {
  whole(providerCostUsdMicros, 'provider cost in millionths of a dollar');
  whole(creditCoversUsdMicros, 'CREDIT_COVERS_USD_MICROS', 1);
  const a = BigInt(providerCostUsdMicros) * BigInt(MICRO_CREDITS_PER_CREDIT);
  const b = BigInt(creditCoversUsdMicros);
  return safe((a + b - 1n) / b, 'credits');
}

/** Whole credits (a setting) as millionths of a credit. */
export function microCreditsOf(credits: number, what: string): number {
  whole(credits, what);
  return safe(BigInt(credits) * BigInt(MICRO_CREDITS_PER_CREDIT), what);
}

/**
 * REQ-PROD-59: a balance as shown to the creator. Rounded DOWN (towards minus infinity) to `decimals`
 * decimal places of a credit (0 to 6; default whole credits), so it never shows more than there is:
 * 12.9999 credits shows as "12", a deficit of 0.4 credits as "-1". Plain digits, no grouping.
 */
export function formatCredits(microCredits: number, decimals = 0): string {
  if (!Number.isSafeInteger(microCredits)) throw new CreditsError(`millionths of a credit must be a whole number; got ${microCredits}`, 'invalid');
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 6) throw new CreditsError(`decimals must be 0 to 6; got ${decimals}`, 'invalid');
  const unit = 10n ** BigInt(6 - decimals);
  const m = BigInt(microCredits);
  let q = m / unit;
  if (m % unit !== 0n && m < 0n) q -= 1n; // floor, not truncation
  const neg = q < 0n;
  const abs = neg ? -q : q;
  const scale = 10n ** BigInt(decimals);
  const intPart = (abs / scale).toString();
  const frac = decimals ? '.' + (abs % scale).toString().padStart(decimals, '0') : '';
  return (neg ? '-' : '') + intPart + frac;
}
