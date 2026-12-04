// Money arithmetic. Every amount is a whole number: credits, or millionths of a dollar ("micros").
// Divisions use BigInt so no step ever passes through a floating-point value (REQ-TECH-20).
import { loadLedgerConfig, type LedgerConfig } from './config';

export function assertWhole(value: number, what: string): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`${what} must be a whole, non-negative, safe integer; got ${value}`);
  }
}

/** ceil(a / b) for non-negative whole numbers, exactly. */
function ceilDiv(a: bigint, b: bigint): bigint {
  return (a + b - 1n) / b;
}

function toSafeNumber(v: bigint, what: string): number {
  const n = Number(v);
  if (!Number.isSafeInteger(n)) throw new RangeError(`${what} is too large: ${v}`);
  return n;
}

/** REQ-PROD-43, REQ-TECH-20: credits = cost / CREDIT_USD_MICROS, rounded up. */
export function creditsFromMicros(costMicros: number, config: LedgerConfig = loadLedgerConfig()): number {
  assertWhole(costMicros, 'cost in millionths of a dollar');
  return toSafeNumber(ceilDiv(BigInt(costMicros), BigInt(config.creditUsdMicros)), 'credits');
}

/**
 * REQ-PROD-44: an LLM call's worst case is its input tokens plus max_tokens, at the provider's rates.
 * Rates are millionths of a dollar per million tokens, so $3 per million tokens is 3,000,000.
 * The rate constants themselves must trace to docs/evidence/ (REQ-EVID-01); none are held here.
 */
export function worstCaseLlmCostMicros(p: {
  inputTokens: number;
  maxTokens: number;
  inputMicrosPerMillionTokens: number;
  outputMicrosPerMillionTokens: number;
}): number {
  assertWhole(p.inputTokens, 'inputTokens');
  assertWhole(p.maxTokens, 'maxTokens');
  assertWhole(p.inputMicrosPerMillionTokens, 'inputMicrosPerMillionTokens');
  assertWhole(p.outputMicrosPerMillionTokens, 'outputMicrosPerMillionTokens');
  const total =
    BigInt(p.inputTokens) * BigInt(p.inputMicrosPerMillionTokens) + BigInt(p.maxTokens) * BigInt(p.outputMicrosPerMillionTokens);
  return toSafeNumber(ceilDiv(total, 1_000_000n), 'worst-case cost');
}

/** REQ-PROD-44: TTS's worst case is the script's length at the per-character rate. */
export function worstCaseTtsCostMicros(p: { characters: number; microsPerMillionCharacters: number }): number {
  assertWhole(p.characters, 'characters');
  assertWhole(p.microsPerMillionCharacters, 'microsPerMillionCharacters');
  return toSafeNumber(ceilDiv(BigInt(p.characters) * BigInt(p.microsPerMillionCharacters), 1_000_000n), 'worst-case cost');
}
