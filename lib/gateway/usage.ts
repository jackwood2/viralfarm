// Reading a reply's `usage` and pricing it (REQ-TECH-70), and what a request may ask for (W1 of
// docs/verification/credits-gateway-2026-12-04.md).
//
// Priced exactly (lib/agent/prices.ts for the tokens; docs/evidence/provider-prices.md for the rest):
//   input, output, cache read, 5-minute and 1-hour cache writes      at the model's rates (1.1), at its prompt tier
//   usage.inference_geo "us"                                         every token kind at 1.1 times (1.3; agent-sdk 1)
//   usage.server_tool_use.web_search_requests                        $10 per 1,000 searches, on top (1.4)
//   usage.server_tool_use.web_fetch_requests                         no charge beyond the tokens (1.4)
//
// Floors (risk b of docs/verification/credits-gateway-2-2026-12-04.md) count every token the reply reports in a
// known shape, at the standard table, never less:
//   usage.speed "fast"                    input and output at evidence 1.3's fast-mode prices for the models it lists
//                                          (Fable 5.2, Opus 5.5, Opus 5); cache kinds at the same multiple of the base
//                                          input price (evidence 1.1 states them as multiples of it). Other models:
//                                          standard
//   a cache-write kind the table lacks      counted as 5-minute writes (the cheapest write)
//   iterations adding up to more            each kind priced at the larger of the total and the iterations' sum
//   (a compaction or advisor step)
// Kinds no evidence prices (a priority tier, a count field the gateway does not know) stay at the standard price or
// uncounted: such a request is refused before forwarding (unpriceableRequest), so they reach a floor only if the
// provider reports them anyway, and the floor is raised to the team.
//
// A reading has one of three results:
//   exact      every billed kind in the usage is one of the above: the cost is the call's cost
//   floor      input and output counts can be read, but something else cannot be priced exactly (fast mode, a
//              priority tier, another geography, another server tool, an unknown cache-write kind, cache writes
//              without their split, a count field the gateway does not know, counts that do not add up, a reply
//              naming a model the table lacks): what CAN be priced at the standard table is the floor. It is
//              deducted (ViralFarm absorbs no provider cost, REQ-PROD-58) and the call is raised to the team
//   none       no input and output counts can be read, or the usage object is too deep or too large to read
//              (a hostile reply): nothing can be priced; the call is abandoned
//
// Every walk over a reply's data is iterative and bounded (W3): a usage object nested 200,000 deep is refused as
// unreadable, never recursed into.
import { PROMPT_TIERS_FROM_EVIDENCE, type PriceEntry } from '../agent/prices';
import type { ReportedUsage } from './types';

/** provider-prices.md 1.4: "web search costs $10 USD per 1,000 searches" = 10,000 millionths of a dollar a search. */
export const WEB_SEARCH_USD_MICROS_EACH = 10_000;
/**
 * provider-prices.md 1.3, "Fast mode": "Fable 5.2 $16 in / $80 out; Opus 5.5 $8 / $40; Opus 5 $10 / $50", in millionths
 * of a dollar per million tokens. Used only to price a reply that reports `speed: "fast"` (a floor); a request asking
 * for fast mode is refused.
 */
export const FAST_MODE_FROM_EVIDENCE: Readonly<Record<string, { inputMicrosPerMTok: number; outputMicrosPerMTok: number }>> = {
  'claude-fable-5-2': { inputMicrosPerMTok: 16_000_000, outputMicrosPerMTok: 80_000_000 },
  'claude-opus-5-5': { inputMicrosPerMTok: 8_000_000, outputMicrosPerMTok: 40_000_000 },
  'claude-opus-5': { inputMicrosPerMTok: 10_000_000, outputMicrosPerMTok: 50_000_000 },
};
/** provider-prices.md 1.3: "using `inference_geo: "us"` applies a 1.1x pricing multiplier" on all token categories. */
const US_NUM = 11n;
const US_DEN = 10n;

/** Deeper or larger than this, a usage object is not read (real ones are 3 levels and a few dozen values). */
const MAX_DEPTH = 16;
const MAX_NODES = 10_000;

export type UsageReading =
  | { ok: true; usage: ReportedUsage }
  /** `floor`: what could be read and priced at the standard table; absent when not even that could be read. */
  | { ok: false; reason: string; floor?: { usage: ReportedUsage; unknownFields: string[] } };

const has = (o: object, k: string) => Object.prototype.hasOwnProperty.call(o, k);
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isCount = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
const show = (v: unknown) => (typeof v === 'string' ? JSON.stringify(v.slice(0, 40)) : typeof v === 'number' || typeof v === 'boolean' || v === null ? String(v) : typeof v);

/** Why a value cannot be read (too deep, too large), or null. Iterative. */
function shapeProblem(root: unknown): string | null {
  const stack: [unknown, number][] = [[root, 0]];
  let nodes = 0;
  while (stack.length) {
    const [v, depth] = stack.pop()!;
    if (++nodes > MAX_NODES) return `more than ${MAX_NODES} values`;
    if (typeof v !== 'object' || v === null) continue;
    if (depth >= MAX_DEPTH) return `nested more than ${MAX_DEPTH} deep`;
    for (const c of Array.isArray(v) ? v : Object.values(v)) stack.push([c, depth + 1]);
  }
  return null;
}

/** Whether any number inside is above zero. Iterative; only called on values shapeProblem has bounded. */
function anyPositive(root: unknown): boolean {
  const stack: unknown[] = [root];
  while (stack.length) {
    const v = stack.pop();
    if (typeof v === 'number') { if (v > 0) return true; continue; }
    if (typeof v === 'object' && v !== null) for (const c of Array.isArray(v) ? v : Object.values(v)) stack.push(c);
  }
  return false;
}

const KNOWN = new Set([
  'input_tokens', 'output_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens', 'cache_creation',
  'server_tool_use', 'service_tier', 'inference_geo', 'speed',
  // Seen on real replies (docs/research/agent-sdk-gateway-probe-2026-12-04.md, section 2); checked below.
  'output_tokens_details', 'iterations',
]);
const CACHE_KINDS = new Set(['ephemeral_5m_input_tokens', 'ephemeral_1h_input_tokens']);
const ITERATION_COUNTS = ['input_tokens', 'output_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens'] as const;

/**
 * The usage object of a reply (or the merged usage of a stream) and the model the reply names. `ok` when it is
 * priced exactly (see the top of this file); otherwise the reason, and the floor when input and output can be read.
 * A floor's model is '' when the reply names none (the caller prices it at the requested model).
 */
export function readUsage(raw: unknown, model: unknown): UsageReading {
  if (!isObj(raw)) return { ok: false, reason: 'the reply has no usage object' };
  const bad = shapeProblem(raw);
  if (bad) return { ok: false, reason: `the usage object cannot be read: ${bad}` };
  for (const f of ['input_tokens', 'output_tokens']) {
    if (!isCount(raw[f])) return { ok: false, reason: `usage.${f} is missing or not a whole number (${show(raw[f])})` };
  }
  const floor: string[] = [];
  const unknownFields: string[] = [];
  const name = typeof model === 'string' && model !== '' ? model : '';
  if (!name) floor.push('the reply names no model');

  const opt = (f: string): number => {
    const v = raw[f];
    if (v === undefined || v === null) return 0;
    if (isCount(v)) return v;
    floor.push(`usage.${f} is not a whole number (${show(v)}); counted as 0`);
    return 0;
  };
  const cacheRead = opt('cache_read_input_tokens');
  const cacheTotalRaw = raw.cache_creation_input_tokens;
  const cacheTotal = opt('cache_creation_input_tokens');
  const hasCacheTotal = cacheTotalRaw !== undefined && cacheTotalRaw !== null && isCount(cacheTotalRaw);

  let c5 = 0;
  let c1 = 0;
  const split = raw.cache_creation;
  if (split !== undefined && split !== null) {
    if (!isObj(split)) floor.push('usage.cache_creation is not an object');
    else {
      for (const [k, v] of Object.entries(split)) {
        if (v === null || v === undefined) continue;
        if (!isCount(v)) { floor.push(`usage.cache_creation.${k} is not a whole number (${show(v)}); counted as 0`); continue; }
        if (!CACHE_KINDS.has(k)) {
          if (v > 0) { floor.push(`usage.cache_creation.${k.slice(0, 60)} (${v}) is a cache-write kind the price table does not price; counted as 5-minute writes`); c5 += v; }
          continue;
        }
        if (k === 'ephemeral_5m_input_tokens') c5 += v; else c1 = v;
      }
    }
  }
  if (hasCacheTotal && cacheTotal !== c5 + c1) {
    if (cacheTotal > c5 + c1) {
      // Cache writes the split does not account for: priced as 5-minute writes, the cheaper of the two.
      floor.push(`usage.cache_creation_input_tokens (${cacheTotal}) is more than the 5-minute and 1-hour writes (${c5 + c1}); the rest priced as 5-minute writes`);
      c5 += cacheTotal - (c5 + c1);
    } else {
      floor.push(`usage.cache_creation_input_tokens (${cacheTotal}) is less than the 5-minute and 1-hour writes (${c5 + c1}); the split priced`);
    }
  }

  let searches = 0;
  const stu = raw.server_tool_use;
  if (stu !== undefined && stu !== null) {
    if (!isObj(stu)) floor.push('usage.server_tool_use is not an object');
    else {
      for (const [k, v] of Object.entries(stu)) {
        if (k === 'web_search_requests') {
          if (v === null || v === undefined) continue;
          if (isCount(v)) searches = v;
          else floor.push(`usage.server_tool_use.web_search_requests is not a whole number (${show(v)}); not counted`);
        } else if (k === 'web_fetch_requests') {
          if (v !== null && v !== undefined && !isCount(v)) floor.push(`usage.server_tool_use.web_fetch_requests is not a whole number (${show(v)})`);
          // A web fetch costs nothing beyond its tokens (evidence 1.4).
        } else if (anyPositive(v)) {
          floor.push(`usage.server_tool_use.${k.slice(0, 60)} reports use of a server tool the price table does not price`);
        }
      }
    }
  }

  const standard = (field: string, allowed: string[]) => {
    const v = raw[field];
    if (v === undefined || v === null || (typeof v === 'string' && allowed.includes(v))) return;
    floor.push(`usage.${field} is ${show(v)}, which the price table does not price; priced as standard`);
  };
  standard('service_tier', ['standard']);
  let fast = false;
  if (raw.speed === 'fast') {
    fast = true;
    floor.push('usage.speed is "fast": priced at evidence 1.3\'s fast-mode prices where it lists the model (cache kinds at the same multiple of the base input price), else at the standard price');
  } else standard('speed', ['standard']);
  let us = false;
  if (raw.inference_geo === 'us') us = true;
  else standard('inference_geo', ['global']);

  // output_tokens_details: a breakdown of output_tokens (thinking_tokens: 0 on every real reply seen). Billed
  // separately only if a part were larger than the whole, which is then raised.
  const otd = raw.output_tokens_details;
  if (otd !== undefined && otd !== null) {
    if (!isObj(otd)) floor.push('usage.output_tokens_details is not an object');
    else for (const [k, v] of Object.entries(otd)) {
      if (v === null || v === undefined) continue;
      if (!isCount(v)) floor.push(`usage.output_tokens_details.${k.slice(0, 60)} is not a whole number (${show(v)})`);
      else if (v > (raw.output_tokens as number)) floor.push(`usage.output_tokens_details.${k.slice(0, 60)} (${v}) is more than output_tokens (${raw.output_tokens as number})`);
    }
  }
  // iterations: on the one real reply seen, a single entry repeating the top-level counts. What it holds with more
  // than one iteration was not observed; if the entries add up to more than the top-level counts, the difference
  // may be billed and is not priced here, so the call is raised.
  const iterOver: Record<string, number> = {};
  const its = raw.iterations;
  if (its !== undefined && its !== null) {
    if (!Array.isArray(its)) floor.push('usage.iterations is not a list');
    else {
      const sums: Record<string, number> = {};
      let readable = true;
      for (const it of its) {
        if (!isObj(it)) { readable = false; break; }
        for (const k of ITERATION_COUNTS) {
          const v = it[k];
          if (v === undefined || v === null) continue;
          if (!isCount(v)) { readable = false; break; }
          sums[k] = (sums[k] ?? 0) + v;
        }
        if (!readable) break;
      }
      if (!readable) floor.push('usage.iterations holds an entry that cannot be read');
      else {
        const top: Record<string, number> = { input_tokens: raw.input_tokens as number, output_tokens: raw.output_tokens as number, cache_read_input_tokens: cacheRead, cache_creation_input_tokens: hasCacheTotal ? cacheTotal : c5 + c1 };
        const over = ITERATION_COUNTS.filter((k) => (sums[k] ?? 0) > top[k]);
        if (over.length) {
          floor.push(`usage.iterations add up to more than the totals for ${over.join(', ')}; priced at the iterations' sums`);
          for (const k of over) iterOver[k] = (sums[k] as number) - top[k];
        }
      }
    }
  }

  for (const [k, v] of Object.entries(raw)) {
    if (KNOWN.has(k)) continue;
    if (anyPositive(v)) unknownFields.push(k.slice(0, 60));
  }
  if (unknownFields.length) floor.push(`usage carries counts the price table does not know: ${unknownFields.join(', ').slice(0, 200)}`);

  const usage: ReportedUsage = {
    model: name,
    inputTokens: (raw.input_tokens as number) + (iterOver.input_tokens ?? 0),
    outputTokens: (raw.output_tokens as number) + (iterOver.output_tokens ?? 0),
    cacheReadInputTokens: cacheRead + (iterOver.cache_read_input_tokens ?? 0),
    // Cache writes the iterations add beyond the total: priced as 5-minute writes, the cheaper of the two.
    cacheWrite5mInputTokens: c5 + (iterOver.cache_creation_input_tokens ?? 0),
    cacheWrite1hInputTokens: c1,
  };
  if (searches > 0) usage.webSearchRequests = searches;
  if (us) usage.inferenceGeo = 'us';
  if (fast) usage.speed = 'fast';
  if (floor.length) return { ok: false, reason: floor.join('; ').slice(0, 2000), floor: { usage, unknownFields } };
  return { ok: true, usage };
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
 * The call's cost in millionths of a dollar: each token kind at its own rate, at the tier the prompt (input of every
 * kind) falls in, times 1.1 for US-only inference, summed exactly and rounded up once; plus web searches. Integer
 * arithmetic only.
 */
export function costUsdMicros(u: ReportedUsage, table: Record<string, PriceEntry>): CostResult {
  if (!isPricedModel(u.model, table)) return { ok: false, reason: `model ${JSON.stringify(u.model.slice(0, 100))} is not in the price table` };
  const prompt = u.inputTokens + u.cacheReadInputTokens + u.cacheWrite5mInputTokens + u.cacheWrite1hInputTokens;
  const tiers = tiersOf(u.model);
  const tier = tiers.find((t) => t.maxPromptTokens === null || prompt <= t.maxPromptTokens) ?? tiers[tiers.length - 1];
  const p = table[tier.priceKey];
  const inputSide =
    BigInt(u.inputTokens) * BigInt(p.inputMicrosPerMTok) +
    BigInt(u.cacheReadInputTokens) * BigInt(p.cacheReadMicrosPerMTok) +
    BigInt(u.cacheWrite5mInputTokens) * BigInt(p.cacheWrite5mMicrosPerMTok) +
    BigInt(u.cacheWrite1hInputTokens) * BigInt(p.cacheWrite1hMicrosPerMTok);
  const outputSide = BigInt(u.outputTokens) * BigInt(p.outputMicrosPerMTok);
  let total = inputSide + outputSide;
  let den = 1_000_000n;
  const f = u.speed === 'fast' && has(FAST_MODE_FROM_EVIDENCE, tier.priceKey) ? FAST_MODE_FROM_EVIDENCE[tier.priceKey] : null;
  if (f) {
    // Every input-side kind scaled by fast input / standard input, output by fast output / standard output.
    const si = BigInt(p.inputMicrosPerMTok);
    const so = BigInt(p.outputMicrosPerMTok);
    total = inputSide * BigInt(f.inputMicrosPerMTok) * so + outputSide * BigInt(f.outputMicrosPerMTok) * si;
    den *= si * so;
  }
  if (u.inferenceGeo === 'us') { total *= US_NUM; den *= US_DEN; }
  const micros = (total + den - 1n) / den + BigInt(u.webSearchRequests ?? 0) * BigInt(WEB_SEARCH_USD_MICROS_EACH);
  if (micros > BigInt(Number.MAX_SAFE_INTEGER)) return { ok: false, reason: 'the cost is past a safe integer' };
  return { ok: true, costUsdMicros: Number(micros), priceKey: tier.priceKey };
}

/**
 * The cost of a reading. A floor, or a reply that names a model the table lacks (a dated id, say), is priced at the
 * requested model's prices (the request's model was checked against the table before it was forwarded).
 */
export function priceReading(usage: ReportedUsage, requestedModel: string, table: Record<string, PriceEntry>):
  { ok: true; costUsdMicros: number; usage: ReportedUsage; note: string | null } | { ok: false; reason: string } {
  let u = usage;
  let note: string | null = null;
  if (!isPricedModel(u.model, table)) {
    if (u.model !== '') note = `the reply names model ${JSON.stringify(u.model.slice(0, 100))}, which is not in the price table; priced as the requested ${requestedModel}`;
    u = { ...u, model: requestedModel };
  }
  const c = costUsdMicros(u, table);
  return c.ok ? { ok: true, costUsdMicros: c.costUsdMicros, usage: u, note } : { ok: false, reason: c.reason };
}

export const ZERO_USAGE = (model: string): ReportedUsage => ({
  model, inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0, cacheWrite5mInputTokens: 0, cacheWrite1hInputTokens: 0,
});

// ---------------------------------------------------------------------------------------------
// What a request may ask for (W1a). Checked before anything is recorded or forwarded.
// ---------------------------------------------------------------------------------------------

/** Anthropic-defined tools that run on the client (their tokens are all there is to price), by type prefix. */
const CLIENT_TOOL_TYPE = /^(bash|text_editor|computer|memory)_[0-9]{8}$/;
/** Server tools priced from evidence 1.4: web search ($10 per 1,000) and web fetch (tokens only). */
const PRICED_SERVER_TOOL_TYPE = /^(web_search|web_fetch)_[0-9]{8}$/;

/**
 * Why the gateway cannot price a call this request asks for, or null. A request may not ask for: a `speed` other than
 * standard (fast mode is priced in evidence 1.3 for input and output only, and every SDK turn reads and writes the
 * cache); a `service_tier` other than "standard_only" (the API's "auto" can select a priority tier, which has no
 * price in evidence; absent is allowed, since the SDK sends none, and a reply that reports another tier is a floor); an `inference_geo` other than global or "us"
 * ("us" is priced, 1.1 times); a server tool in `tools` other than web search and web fetch (code execution is
 * billed per container-hour with an allowance shared by the organisation, so no one call can be priced; other server
 * tools have no price in evidence); MCP servers run by the provider (`mcp_servers`), which have no price in evidence.
 * Only the top level of the body and the `type` of each tool are read.
 */
export function unpriceableRequest(body: Record<string, unknown>): string | null {
  const s = (k: string) => body[k];
  // A key that differs from a checked one only in case: what the provider makes of it is not in evidence (risk a).
  for (const k of Object.keys(body)) {
    const lk = k.toLowerCase();
    if (CHECKED_TOP.has(lk) && k !== lk) return `the field ${show(k)} differs only in case from ${lk}, which the gateway checks`;
  }
  // container: skills and code run in a container, billed per container-hour against an allowance the organisation
  // shares (evidence 1.4): no one call can be priced.
  if (s('container') !== undefined && s('container') !== null) return 'container (code execution and skills, billed per container-hour) has no price the gateway can apply';
  const cm = contextManagementProblem(s('context_management'));
  if (cm) return cm;
  if (s('speed') !== undefined && s('speed') !== null && s('speed') !== 'standard') return `speed ${show(s('speed'))} has no price the gateway can apply`;
  if (s('service_tier') !== undefined && s('service_tier') !== null && s('service_tier') !== 'standard_only') return `service_tier ${show(s('service_tier'))} can select a tier the gateway has no price for (only "standard_only" is accepted)`;
  if (s('inference_geo') !== undefined && s('inference_geo') !== null && s('inference_geo') !== 'global' && s('inference_geo') !== 'us') return `inference_geo ${show(s('inference_geo'))} has no price the gateway can apply`;
  const mcp = s('mcp_servers');
  if (mcp !== undefined && mcp !== null && !(Array.isArray(mcp) && mcp.length === 0)) return 'mcp_servers (tools run by the provider) have no price the gateway can apply';
  const tools = s('tools');
  if (Array.isArray(tools)) {
    for (let i = 0; i < tools.length && i < 10_000; i++) {
      const t = tools[i];
      if (isObj(t)) for (const k of Object.keys(t)) if (k !== 'type' && k.toLowerCase() === 'type') return `tools[${i}] has a field ${show(k)} that differs only in case from type`;
      if (!isObj(t) || t.type === undefined || t.type === null || t.type === 'custom') continue;
      if (typeof t.type !== 'string') return `tools[${i}] has a type that is not a string`;
      if (CLIENT_TOOL_TYPE.test(t.type) || PRICED_SERVER_TOOL_TYPE.test(t.type)) continue;
      return `tools[${i}] is a server tool of type ${show(t.type)}, which has no price the gateway can apply`;
    }
    if (tools.length > 10_000) return 'more than 10,000 tools';
  }
  return null;
}

/** Top-level fields the request check reads; a key equal to one of them but for case is refused. */
const CHECKED_TOP = new Set(['model', 'speed', 'service_tier', 'inference_geo', 'mcp_servers', 'tools', 'container', 'context_management']);

/**
 * context_management. The Agent SDK sends it on every turn (docs/research/agent-sdk-gateway-probe-2026-12-04.md,
 * section 1), so it cannot be refused outright. Allowed: `{ edits: [...] }` whose every edit is a clearing edit
 * (`clear_tool_uses_*`, `clear_thinking_*`): it removes content from the prompt, whose tokens the reply's usage reports
 * and the table prices. Refused: any other edit (`compact_*` runs a summarising step of its own, reported in
 * `iterations` beyond the totals, which no evidence prices) and any other key. If the real SDK sends something else,
 * every call is refused with a 400 naming it: loud, not silent.
 */
const CLEARING_EDIT = /^clear_(tool_uses|thinking)_[0-9]{8}$/;
function contextManagementProblem(cm: unknown): string | null {
  if (cm === undefined || cm === null) return null;
  if (!isObj(cm)) return 'context_management is not an object';
  for (const k of Object.keys(cm)) if (k !== 'edits') return `context_management.${k.slice(0, 60)} has no price the gateway can apply`;
  const edits = cm.edits;
  if (edits === undefined || edits === null) return null;
  if (!Array.isArray(edits)) return 'context_management.edits is not a list';
  for (let i = 0; i < edits.length && i < 1_000; i++) {
    const e = edits[i];
    if (!isObj(e)) return `context_management.edits[${i}] is not an object`;
    for (const k of Object.keys(e)) if (k !== 'type' && k.toLowerCase() === 'type') return `context_management.edits[${i}] has a field ${show(k)} that differs only in case from type`;
    if (typeof e.type !== 'string' || !CLEARING_EDIT.test(e.type)) return `context_management.edits[${i}] of type ${show(e.type)} is not a clearing edit; it has no price the gateway can apply`;
  }
  if (edits.length > 1_000) return 'more than 1,000 context_management edits';
  return null;
}
