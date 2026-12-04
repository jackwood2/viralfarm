// Reading a reply's `usage` and pricing it (REQ-TECH-70).
//
// The billed kinds are the ones docs/evidence/agent-sdk.md section 9 and docs/evidence/provider-prices.md 1.1 name,
// and lib/agent/prices.ts prices: input, output, cache read, 5-minute and 1-hour cache writes. Anything in a reply
// that would be billed on top of or instead of those rates is not guessed at: the reading is refused and the call
// left unconfirmed for the team (server tool use, evidence 1.4; US-only inference, fast mode, evidence 1.3; a
// service tier other than standard; a cache-write kind other than the two; cache writes without the split).
import { PROMPT_TIERS_FROM_EVIDENCE, type PriceEntry } from '../agent/prices';
import type { ReportedUsage } from './types';

export type UsageReading =
  | { ok: true; usage: ReportedUsage; unknownFields: string[] }
  | { ok: false; reason: string };

const has = (o: object, k: string) => Object.prototype.hasOwnProperty.call(o, k);
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isCount = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;

const KNOWN = new Set([
  'input_tokens', 'output_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens', 'cache_creation',
  'server_tool_use', 'service_tier', 'inference_geo', 'speed',
]);
const CACHE_KINDS = new Set(['ephemeral_5m_input_tokens', 'ephemeral_1h_input_tokens']);

/** Any positive number anywhere inside (server_tool_use may nest). */
function anyPositive(v: unknown): boolean {
  if (typeof v === 'number') return v > 0;
  if (isObj(v)) return Object.values(v).some(anyPositive);
  if (Array.isArray(v)) return v.some(anyPositive);
  return false;
}

/** A string field that must be absent, null, or one of the standard values. */
function standardOr(raw: Record<string, unknown>, field: string, allowed: string[]): string | null {
  const v = raw[field];
  if (v === undefined || v === null) return null;
  if (typeof v === 'string' && allowed.includes(v)) return null;
  return `usage.${field} is ${JSON.stringify(v)}, which the price table does not price`;
}

/** The usage object of a reply (or the merged usage of a stream), and the model the reply names. */
export function readUsage(raw: unknown, model: unknown): UsageReading {
  if (!isObj(raw)) return { ok: false, reason: 'the reply has no usage object' };
  if (typeof model !== 'string' || model === '') return { ok: false, reason: 'the reply names no model' };
  for (const f of ['input_tokens', 'output_tokens']) {
    if (!isCount(raw[f])) return { ok: false, reason: `usage.${f} is missing or not a whole number` };
  }
  const opt = (f: string): number | null | 'bad' => {
    const v = raw[f];
    if (v === undefined || v === null) return null;
    return isCount(v) ? v : 'bad';
  };
  const cacheRead = opt('cache_read_input_tokens');
  const cacheTotal = opt('cache_creation_input_tokens');
  if (cacheRead === 'bad' || cacheTotal === 'bad') return { ok: false, reason: 'a cache token count is not a whole number' };

  let c5 = 0;
  let c1 = 0;
  const split = raw.cache_creation;
  if (split !== undefined && split !== null) {
    if (!isObj(split)) return { ok: false, reason: 'usage.cache_creation is not an object' };
    for (const [k, v] of Object.entries(split)) {
      if (v === null || v === undefined) continue;
      if (!isCount(v)) return { ok: false, reason: `usage.cache_creation.${k} is not a whole number` };
      if (!CACHE_KINDS.has(k)) {
        if (v > 0) return { ok: false, reason: `usage.cache_creation.${k} is a cache-write kind the price table does not price` };
        continue;
      }
      if (k === 'ephemeral_5m_input_tokens') c5 = v; else c1 = v;
    }
    if (cacheTotal !== null && cacheTotal !== c5 + c1) {
      return { ok: false, reason: `usage.cache_creation_input_tokens (${cacheTotal}) is not the sum of the 5-minute and 1-hour writes (${c5 + c1})` };
    }
  } else if (cacheTotal !== null && cacheTotal > 0) {
    return { ok: false, reason: `usage reports ${cacheTotal} cache-write tokens without the 5-minute / 1-hour split` };
  }

  const stu = raw.server_tool_use;
  if (stu !== undefined && stu !== null) {
    if (!isObj(stu)) return { ok: false, reason: 'usage.server_tool_use is not an object' };
    if (anyPositive(stu)) return { ok: false, reason: `usage.server_tool_use reports ${JSON.stringify(stu)}, billed outside the token prices` };
  }
  const modifier = standardOr(raw, 'service_tier', ['standard']) ?? standardOr(raw, 'inference_geo', ['global']) ?? standardOr(raw, 'speed', ['standard']);
  if (modifier) return { ok: false, reason: modifier };

  return {
    ok: true,
    usage: {
      model,
      inputTokens: raw.input_tokens as number,
      outputTokens: raw.output_tokens as number,
      cacheReadInputTokens: cacheRead ?? 0,
      cacheWrite5mInputTokens: c5,
      cacheWrite1hInputTokens: c1,
    },
    unknownFields: Object.keys(raw).filter((k) => !KNOWN.has(k)),
  };
}

/** Price-table keys that name a tier of a model rather than a model (e.g. claude-haiku-5-5-long-prompt). */
const tierOnlyKeys = (): Set<string> => {
  const s = new Set<string>();
  for (const [model, tiers] of Object.entries(PROMPT_TIERS_FROM_EVIDENCE)) for (const t of tiers) if (t.priceKey !== model) s.add(t.priceKey);
  return s;
};

const tiersOf = (model: string) =>
  has(PROMPT_TIERS_FROM_EVIDENCE, model) ? PROMPT_TIERS_FROM_EVIDENCE[model] : [{ priceKey: model, maxPromptTokens: null }];

/** Whether a call to this model (as a request or reply names it) can be priced. */
export function isPricedModel(model: string, table: Record<string, PriceEntry>): boolean {
  if (tierOnlyKeys().has(model)) return false;
  return tiersOf(model).every((t) => has(table, t.priceKey));
}

export type CostResult = { ok: true; costUsdMicros: number; priceKey: string } | { ok: false; reason: string };

/**
 * The call's cost in millionths of a dollar: each kind at its own rate, at the tier the prompt (input of every
 * kind) falls in, summed exactly and rounded up once. Integer arithmetic only.
 */
export function costUsdMicros(u: ReportedUsage, table: Record<string, PriceEntry>): CostResult {
  if (!isPricedModel(u.model, table)) return { ok: false, reason: `model ${JSON.stringify(u.model.slice(0, 100))} is not in the price table` };
  const prompt = u.inputTokens + u.cacheReadInputTokens + u.cacheWrite5mInputTokens + u.cacheWrite1hInputTokens;
  const tiers = tiersOf(u.model);
  const tier = tiers.find((t) => t.maxPromptTokens === null || prompt <= t.maxPromptTokens) ?? tiers[tiers.length - 1];
  const p = table[tier.priceKey];
  const total =
    BigInt(u.inputTokens) * BigInt(p.inputMicrosPerMTok) +
    BigInt(u.outputTokens) * BigInt(p.outputMicrosPerMTok) +
    BigInt(u.cacheReadInputTokens) * BigInt(p.cacheReadMicrosPerMTok) +
    BigInt(u.cacheWrite5mInputTokens) * BigInt(p.cacheWrite5mMicrosPerMTok) +
    BigInt(u.cacheWrite1hInputTokens) * BigInt(p.cacheWrite1hMicrosPerMTok);
  const micros = (total + 999_999n) / 1_000_000n;
  if (micros > BigInt(Number.MAX_SAFE_INTEGER)) return { ok: false, reason: 'the cost is past a safe integer' };
  return { ok: true, costUsdMicros: Number(micros), priceKey: tier.priceKey };
}

export const ZERO_USAGE = (model: string): ReportedUsage => ({
  model, inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0, cacheWrite5mInputTokens: 0, cacheWrite1hInputTokens: 0,
});
