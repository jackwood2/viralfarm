// Model price constants (REQ-PROD-44, REQ-EVID-01).
//
// FROM EVIDENCE, NOT YET SPOT-CHECKED. Every figure below is copied from docs/evidence/provider-prices.md,
// section 1.1 "Token prices" (retrieved 2026-12-04 through a summarising tool, which asks for figures
// to be spot-checked against the provider's pricing page before they are relied on). Check them first.
//
// Units: millionths of a dollar per million tokens, whole numbers (so $8 per MTok is 8_000_000 and
// $0.125 is 125_000). Every price can be overridden by an environment variable, see loadPriceTable.
// Not applied, because the runner cannot ask for them (./request.ts refuses any request that could): the Batch
// discount (cheaper, so harmless), fast mode, the 1.1x US-only inference multiplier, web search, code execution
// and Managed Agents session time (evidence 1.3, 1.4, 1.5). The worst case assumes standard global routing.

export interface ModelPrices {
  inputMicrosPerMTok: number;
  cacheWrite5mMicrosPerMTok: number;
  cacheWrite1hMicrosPerMTok: number;
  cacheReadMicrosPerMTok: number;
  outputMicrosPerMTok: number;
}

export interface PriceEntry extends ModelPrices {
  /** The row of docs/evidence/provider-prices.md this entry comes from. */
  evidenceRow: string;
}

const M = 1_000_000;

export const PRICE_TABLE_FROM_EVIDENCE: Readonly<Record<string, PriceEntry>> = {
  'claude-fable-5-2': {
    evidenceRow: '1.1, Fable 5.2',
    inputMicrosPerMTok: 8 * M, cacheWrite5mMicrosPerMTok: 10 * M, cacheWrite1hMicrosPerMTok: 16 * M,
    cacheReadMicrosPerMTok: 200_000, outputMicrosPerMTok: 40 * M,
  },
  'claude-opus-5-5': {
    evidenceRow: '1.1, Opus 5.5',
    inputMicrosPerMTok: 4 * M, cacheWrite5mMicrosPerMTok: 5 * M, cacheWrite1hMicrosPerMTok: 8 * M,
    cacheReadMicrosPerMTok: 200_000, outputMicrosPerMTok: 20 * M,
  },
  'claude-sonnet-5-5': {
    evidenceRow: '1.1, Sonnet 5.5',
    inputMicrosPerMTok: 2 * M, cacheWrite5mMicrosPerMTok: 2_500_000, cacheWrite1hMicrosPerMTok: 4 * M,
    cacheReadMicrosPerMTok: 100_000, outputMicrosPerMTok: 10 * M,
  },
  // Haiku 5.5 is priced by prompt size; both tiers are listed and the caller must pick the one
  // that covers its largest prompt (use the long one if a prompt could pass 100,000 tokens).
  'claude-haiku-5-5': {
    evidenceRow: '1.1, Haiku 5.5, prompt up to 100,000 tokens',
    inputMicrosPerMTok: 100_000, cacheWrite5mMicrosPerMTok: 125_000, cacheWrite1hMicrosPerMTok: 200_000,
    cacheReadMicrosPerMTok: 10_000, outputMicrosPerMTok: 500_000,
  },
  'claude-haiku-5-5-long-prompt': {
    evidenceRow: '1.1, Haiku 5.5, prompt over 100,000 tokens',
    inputMicrosPerMTok: 500_000, cacheWrite5mMicrosPerMTok: 625_000, cacheWrite1hMicrosPerMTok: M,
    cacheReadMicrosPerMTok: 50_000, outputMicrosPerMTok: 2_500_000,
  },
};

const FIELDS: ReadonlyArray<[keyof ModelPrices, string]> = [
  ['inputMicrosPerMTok', 'INPUT'],
  ['cacheWrite5mMicrosPerMTok', 'CACHE_WRITE_5M'],
  ['cacheWrite1hMicrosPerMTok', 'CACHE_WRITE_1H'],
  ['cacheReadMicrosPerMTok', 'CACHE_READ'],
  ['outputMicrosPerMTok', 'OUTPUT'],
];

/** 'claude-sonnet-5-5' -> 'CLAUDE_SONNET_5_5' */
const envName = (model: string) => model.toUpperCase().replace(/[^A-Z0-9]/g, '_');

/**
 * The table with environment overrides applied. A variable `PRICE_<MODEL>_<KIND>_MICROS_PER_MTOK`
 * (e.g. PRICE_CLAUDE_SONNET_5_5_OUTPUT_MICROS_PER_MTOK=10000000) replaces that one price. An override
 * for a model not in the table needs all five kinds and creates the entry.
 */
export function loadPriceTable(env: Record<string, string | undefined> = process.env): Record<string, PriceEntry> {
  const models = new Set([...Object.keys(PRICE_TABLE_FROM_EVIDENCE)]);
  for (const key of Object.keys(env)) {
    const m = /^PRICE_(.+)_(INPUT|CACHE_WRITE_5M|CACHE_WRITE_1H|CACHE_READ|OUTPUT)_MICROS_PER_MTOK$/.exec(key);
    if (m) {
      const found = [...models].find((x) => envName(x) === m[1]);
      models.add(found ?? m[1].toLowerCase().replace(/_/g, '-'));
    }
  }
  const out: Record<string, PriceEntry> = {};
  for (const model of models) {
    const base = PRICE_TABLE_FROM_EVIDENCE[model];
    const entry: Partial<PriceEntry> = { ...(base ?? {}), evidenceRow: base?.evidenceRow ?? 'configuration override (no evidence row)' };
    let overridden = false;
    for (const [field, kind] of FIELDS) {
      const raw = env[`PRICE_${envName(model)}_${kind}_MICROS_PER_MTOK`];
      if (raw === undefined || raw === '') continue;
      if (!/^\d+$/.test(raw.trim()) || !Number.isSafeInteger(Number(raw))) {
        throw new Error(`PRICE_${envName(model)}_${kind}_MICROS_PER_MTOK must be a whole number, got "${raw}"`);
      }
      entry[field] = Number(raw.trim());
      overridden = true;
    }
    for (const [field] of FIELDS) {
      if (entry[field] === undefined) throw new Error(`price for ${model} is missing ${field}`);
    }
    if (overridden && base) entry.evidenceRow = `${base.evidenceRow} (overridden by configuration)`;
    out[model] = entry as PriceEntry;
  }
  return out;
}

/** The dearest rate per million tokens of any kind for a model. */
export function highestRateMicrosPerMTok(p: ModelPrices): number {
  return Math.max(p.inputMicrosPerMTok, p.cacheWrite5mMicrosPerMTok, p.cacheWrite1hMicrosPerMTok, p.cacheReadMicrosPerMTok, p.outputMicrosPerMTok);
}

// ---------------------------------------------------------------------------------------------
// Price tiers by prompt size, and per-model limits (REQ-TECH-53; N14 of the phase-2 verification)
// ---------------------------------------------------------------------------------------------

/**
 * Evidence 1.3, "Long-context surcharge": "Only Haiku 5.5 has a tier: 'a request whose prompt is over 100,000
 * tokens pays higher prices' (the second Haiku row above). Input counts 'all of its input tokens, including
 * cache reads and cache writes'." Every other model in the table is billed at one tier ("Claude 4.6 and later
 * models (except Claude Haiku 5.5) ... include the full 1M token context window at standard pricing").
 */
export const HAIKU_5_5_SHORT_PROMPT_MAX_TOKENS = 100_000;

/** One price tier of a model: the price-table key, and the largest prompt it is billed at (null: any). */
export interface PromptTier {
  priceKey: string;
  maxPromptTokens: number | null;
}

/**
 * The tiers of each model the API bills by prompt size, cheapest prompt first (evidence 1.1 and 1.3). A model not
 * listed here has one tier, its own price-table key.
 */
export const PROMPT_TIERS_FROM_EVIDENCE: Readonly<Record<string, readonly PromptTier[]>> = {
  'claude-haiku-5-5': [
    { priceKey: 'claude-haiku-5-5', maxPromptTokens: HAIKU_5_5_SHORT_PROMPT_MAX_TOKENS },
    { priceKey: 'claude-haiku-5-5-long-prompt', maxPromptTokens: null },
  ],
};

/** Price-table keys that name a tier rather than a model, and the model (API id) they belong to. */
const TIER_KEYS: Readonly<Record<string, string>> = { 'claude-haiku-5-5-long-prompt': 'claude-haiku-5-5' };

/** The model id sent to the provider for a configured AGENT_MODEL (a tier key maps to its model). */
export const apiModelOf = (configured: string): string => TIER_KEYS[configured] ?? configured;

/** Per-model limits, evidence 1.2 "Limits per model" ("Max output: Synchronous Messages API limit."). */
export interface ModelLimits {
  maxOutputTokens: number;
  contextWindowTokens: number;
  evidenceRow: string;
}

const LIMITS_1_2: ModelLimits = { maxOutputTokens: 128_000, contextWindowTokens: 1_000_000, evidenceRow: '1.2, Fable 5.2, Opus 5.5, Sonnet 5.5, Haiku 5.5' };
export const MODEL_LIMITS_FROM_EVIDENCE: Readonly<Record<string, ModelLimits>> = {
  'claude-fable-5-2': LIMITS_1_2,
  'claude-opus-5-5': LIMITS_1_2,
  'claude-sonnet-5-5': LIMITS_1_2,
  'claude-haiku-5-5': LIMITS_1_2,
};

// ---------------------------------------------------------------------------------------------
// The count is an estimate (phase-3 verification, P2)
// ---------------------------------------------------------------------------------------------

/**
 * How much larger than the provider's token count a billed prompt is assumed it can be. The token-counting page
 * (platform.claude.com/docs/en/build-with-claude/token-counting, as quoted in
 * docs/verification/agent-phase3-2026-12-04.md, read 2026-12-04): "The token count is an **estimate**. In some cases,
 * the actual number of input tokens used when creating a message might differ by a small amount." No figure is given
 * and none has been measured (no key exists), so the margin is configuration.
 *
 *   bound(count) = ceil(count x (1,000,000 + ppm) / 1,000,000) + tokens
 *
 * PLACEHOLDER default: 2% and no fixed tokens (AGENT_COUNT_MARGIN_PPM, AGENT_COUNT_MARGIN_TOKENS). Why 2%: "a small
 * amount" read generously; what it costs is small, because the margin decides only the price tier a call is checked
 * at (and, where the reservation has no slack for it, the output limit; see ./budget.ts): a Haiku 5.5 stage whose
 * ceiling is at most 100,000 tokens cannot send a prompt counted above 98,039, and one with a larger ceiling checks
 * prompts counted from 98,040 at the long-prompt price. Why no fixed tokens: a fixed part on a small prompt is a
 * large fraction of it and would cut the output limit of every small call (./budget.ts, the slack check). It must be
 * replaced by a measured figure (count against billed prompt over real calls, images included) before the bound is
 * relied on: it is a third-party fact without an evidence row.
 */
export interface CountMargin {
  /** Parts per million of the count. */
  ppm: number;
  /** Fixed tokens added after the proportional part. */
  tokens: number;
}

export const DEFAULT_COUNT_MARGIN: Readonly<CountMargin> = Object.freeze({ ppm: 20_000, tokens: 0 });

export function assertValidCountMargin(m: CountMargin): void {
  for (const [k, v] of Object.entries(m)) {
    if (!Number.isSafeInteger(v) || v < 0) throw new RangeError(`count margin ${k} must be a whole number of at least 0; got ${v}`);
  }
}

/** The largest prompt a count may stand for, with the margin: ceil(count x (1 + ppm / 10^6)) + tokens. Integer arithmetic. */
export function inflatedCount(count: number, m: CountMargin = DEFAULT_COUNT_MARGIN): number {
  const n = (BigInt(count) * BigInt(1_000_000 + m.ppm) + 999_999n) / 1_000_000n + BigInt(m.tokens);
  if (n > BigInt(Number.MAX_SAFE_INTEGER)) throw new RangeError('a token count is past a safe integer');
  return Number(n);
}

/**
 * What a run is told about the money side of its model (REQ-TECH-52, 53): which model it calls, every tier that
 * model can be billed at, and the tiers a prompt within the stage's token ceiling can reach.
 */
export interface StagePricing {
  /** The model id the runner sends. */
  apiModel: string;
  /** The model's tiers, cheapest prompt first, each with its prices (and evidence row). */
  tiers: ReadonlyArray<PromptTier & { prices: PriceEntry }>;
  /** The price-table keys a prompt within the ceiling can be billed at; the worst case is taken over these. */
  reachableTiers: string[];
  /**
   * If set, the configuration named a tier key (claude-haiku-5-5-long-prompt): the reservation is taken at that
   * tier whatever the ceiling. A call is still billed at the tier its prompt falls in.
   */
  forcedTier: string | null;
  /** Evidence 1.2; null for a model the evidence has no row for (then only the token ceiling limits a call). */
  maxOutputTokensPerCall: number | null;
  contextWindowTokens: number | null;
  /** How far the provider's count may be under the billed prompt (./budget.ts). Absent: DEFAULT_COUNT_MARGIN. */
  countMargin?: CountMargin;
}

/**
 * The pricing of a configured model for a stage with this token ceiling.
 *
 * The long-prompt choice (N14): a stage is reserved at the dearest tier a prompt within its token ceiling can
 * reach. A prompt counts against the ceiling, so a ceiling of at most 100,000 tokens can never send a Haiku prompt
 * over 100,000 and is reserved at the short-prompt price; a larger ceiling is reserved at the long-prompt price for
 * every token. Choosing a ceiling at or under 100,000 is therefore how an operator gets "refuse a prompt that
 * would enter the dearer tier" (the token ceiling refuses it); the rest of the time the reservation covers it.
 * Configuring AGENT_MODEL=claude-haiku-5-5-long-prompt reserves at the long tier whatever the ceiling.
 */
export function stagePricing(configuredModel: string, maxTokens: number, table: Record<string, PriceEntry>, countMargin: CountMargin = DEFAULT_COUNT_MARGIN): StagePricing {
  assertValidCountMargin(countMargin);
  const apiModel = apiModelOf(configuredModel);
  const listed = PROMPT_TIERS_FROM_EVIDENCE[apiModel] ?? [{ priceKey: apiModel, maxPromptTokens: null }];
  const tiers = listed.map((t) => {
    const prices = table[t.priceKey];
    if (!prices) throw new Error(`no prices for model "${t.priceKey}"`);
    return { ...t, prices };
  });
  const forcedTier = TIER_KEYS[configuredModel] ? configuredModel : null;
  const reachableTiers: string[] = [];
  let below = 0; // the largest prompt billed at a cheaper tier
  for (const t of tiers) {
    if (below < maxTokens) reachableTiers.push(t.priceKey); // a prompt of below+1 tokens fits in the ceiling
    if (t.maxPromptTokens === null) break;
    below = t.maxPromptTokens;
  }
  const limits = MODEL_LIMITS_FROM_EVIDENCE[apiModel];
  return {
    apiModel,
    tiers,
    reachableTiers: forcedTier ? [...new Set([...reachableTiers, forcedTier])] : reachableTiers,
    forcedTier,
    maxOutputTokensPerCall: limits?.maxOutputTokens ?? null,
    contextWindowTokens: limits?.contextWindowTokens ?? null,
    countMargin: { ...countMargin },
  };
}

/** The prices one call is billed at, from the size of its prompt (input of every kind). */
export function tierForPrompt(p: StagePricing, promptTokens: number): PromptTier & { prices: PriceEntry } {
  const t = p.tiers.find((x) => x.maxPromptTokens === null || promptTokens <= x.maxPromptTokens) ?? p.tiers[p.tiers.length - 1];
  return t;
}

/** The dearest per-token rate a call within the ceiling can be billed at: the worst case's rate. */
export function dearestReachableRate(p: StagePricing): number {
  return Math.max(...p.tiers.filter((t) => p.reachableTiers.includes(t.priceKey)).map((t) => highestRateMicrosPerMTok(t.prices)));
}

/** The dearest rate one prompt token can be billed at: uncached input, either cache write, or a cache read. */
export function highestPromptRateMicrosPerMTok(p: ModelPrices): number {
  return Math.max(p.inputMicrosPerMTok, p.cacheWrite5mMicrosPerMTok, p.cacheWrite1hMicrosPerMTok, p.cacheReadMicrosPerMTok);
}
