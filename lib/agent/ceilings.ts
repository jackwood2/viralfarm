// Ceilings and the worst case (REQ-PROD-48, REQ-TECH-53).
//
// PLACEHOLDERS: none of the default values below is a decision. They wait on one measured job
// (REQUIREMENTS.md, REQ-TECH-53). Set the real ones through the environment:
//   AGENT_<STAGE>_MAX_ROUNDS and AGENT_<STAGE>_MAX_TOKENS, STAGE in TIMELINE, SCENE_CODE, CHECK, SCREEN
//   AGENT_MODEL (the model key in the price table)
import { worstCaseLlmCostMicros } from '../ledger';
import { highestRateMicrosPerMTok, loadPriceTable, type ModelPrices, type PriceEntry } from './prices';
import { assertValidCeilings, type AgentStage, type Ceilings } from './runner';

/** PLACEHOLDER defaults, not decided. */
const PLACEHOLDER_CEILINGS: Record<AgentStage, Ceilings> = {
  screen: { maxRounds: 1, maxTokens: 4_000 },
  timeline: { maxRounds: 3, maxTokens: 30_000 },
  scene_code: { maxRounds: 8, maxTokens: 400_000 },
  check: { maxRounds: 4, maxTokens: 200_000 },
};
/** PLACEHOLDER: which model the agent uses is not decided; this key must exist in the price table. */
const PLACEHOLDER_MODEL = 'claude-sonnet-5-5';

export interface AgentConfig {
  model: string;
  ceilings: Record<AgentStage, Ceilings>;
  prices: Record<string, PriceEntry>;
}

function whole(env: Record<string, string | undefined>, name: string): number | undefined {
  const raw = env[name];
  if (raw === undefined || raw === '') return undefined;
  if (!/^\d+$/.test(raw.trim()) || Number(raw) < 1 || !Number.isSafeInteger(Number(raw))) {
    throw new Error(`${name} must be a whole number of at least 1, got "${raw}"`);
  }
  return Number(raw.trim());
}

export function loadAgentConfig(env: Record<string, string | undefined> = process.env): AgentConfig {
  const ceilings = {} as Record<AgentStage, Ceilings>;
  for (const stage of Object.keys(PLACEHOLDER_CEILINGS) as AgentStage[]) {
    const name = stage.toUpperCase();
    ceilings[stage] = {
      maxRounds: whole(env, `AGENT_${name}_MAX_ROUNDS`) ?? PLACEHOLDER_CEILINGS[stage].maxRounds,
      maxTokens: whole(env, `AGENT_${name}_MAX_TOKENS`) ?? PLACEHOLDER_CEILINGS[stage].maxTokens,
    };
  }
  return { model: env.AGENT_MODEL || PLACEHOLDER_MODEL, ceilings, prices: loadPriceTable(env) };
}

/**
 * The stage's worst-case cost, in millionths of a dollar, from its ceilings (REQ-TECH-53). This is
 * what is reserved (REQ-PROD-44).
 *
 * Formula: ceil(maxTokens x highest per-million-token rate of the model, over every kind of token
 * it prices) / 1,000,000, integer arithmetic only, through the ledger's worstCaseLlmCostMicros.
 *
 * It is a true upper bound under these assumptions, and only these:
 *  1. maxTokens bounds the SUM of all billed tokens of the run (input, output, cache reads, cache
 *     writes, over every round), and the runner enforces it by never letting a call run past what
 *     is left. The split between kinds is not known in advance, so every token is priced as if it
 *     were of the dearest kind (usually output, or a 1-hour cache write).
 *  2. The prices are the standard ones in the table, with no surcharge: not US-only inference
 *     (1.1x), not a Haiku prompt over 100,000 tokens unless that tier's entry is chosen.
 *  The round ceiling does not enter the cost: rounds only stop the run sooner than the token
 *  ceiling would, so the bound is the same without it.
 */
export function worstCaseAgentStageCostMicros(
  ceilings: Ceilings,
  prices: ModelPrices,
): number {
  assertValidCeilings(ceilings);
  return worstCaseLlmCostMicros({
    inputTokens: 0,
    maxTokens: ceilings.maxTokens,
    inputMicrosPerMillionTokens: 0,
    outputMicrosPerMillionTokens: highestRateMicrosPerMTok(prices),
  });
}

/** The same, for a stage of a configured agent. */
export function worstCaseForStage(stage: AgentStage, config: AgentConfig = loadAgentConfig()): number {
  const prices = config.prices[config.model];
  if (!prices) throw new Error(`no prices for model "${config.model}"`);
  return worstCaseAgentStageCostMicros(config.ceilings[stage], prices);
}

/** A screening step is never charged to a cap (REQ-PROD-53); the other stages are. */
export const isChargedAgentStage = (stage: AgentStage): boolean => stage !== 'screen';
