// Model price constants (REQ-PROD-44, REQ-EVID-01).
//
// FROM EVIDENCE, NOT YET SPOT-CHECKED. Every figure below is copied from docs/evidence/provider-prices.md,
// section 1.1 "Token prices" (retrieved 2026-12-04 through a summarising tool, which asks for figures
// to be spot-checked against the provider's pricing page before they are relied on). Check them first.
//
// Units: millionths of a dollar per million tokens, whole numbers (so $8 per MTok is 8_000_000 and
// $0.125 is 125_000). Every price can be overridden by an environment variable, see loadPriceTable.
// Not applied: Batch discount, fast mode, and the 1.1x US-only inference multiplier (evidence 1.3):
// the worst case assumes standard global routing.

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
