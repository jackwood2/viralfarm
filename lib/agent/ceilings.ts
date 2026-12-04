// Ceilings and the worst case (REQ-PROD-48, REQ-TECH-53).
//
// PLACEHOLDERS: none of the default values below is a decision. They wait on one measured job
// (REQUIREMENTS.md, REQ-TECH-53). Set the real ones through the environment:
//   AGENT_<STAGE>_MAX_ROUNDS and AGENT_<STAGE>_MAX_TOKENS, STAGE in TIMELINE, SCENE_CODE, CHECK, SCREEN
//   AGENT_MODEL (the model key in the price table; claude-haiku-5-5-long-prompt reserves Haiku at its long tier)
//   AGENT_TOOL_TIMEOUT_MS (the most one tool command in the job's container may run)
//   AGENT_COUNT_MARGIN_PPM, AGENT_COUNT_MARGIN_TOKENS (how far the provider's token count may be low; ./prices.ts)
import { worstCaseLlmCostMicros } from '../ledger';
import { worstCaseForPricing } from './budget';
import {
  DEFAULT_COUNT_MARGIN, highestRateMicrosPerMTok, loadPriceTable, stagePricing, type CountMargin, type ModelPrices, type PriceEntry, type StagePricing,
} from './prices';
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
/** PLACEHOLDER: the most one tool command may run, in ms. */
const PLACEHOLDER_TOOL_TIMEOUT_MS = 120_000;

export interface AgentConfig {
  model: string;
  ceilings: Record<AgentStage, Ceilings>;
  prices: Record<string, PriceEntry>;
  /** The most one tool command in the job's container may run (the tools clamp every command to it). */
  toolTimeoutMs?: number;
  /** How far the provider's token count may be under the billed prompt. Absent: DEFAULT_COUNT_MARGIN (./prices.ts). */
  countMargin?: CountMargin;
}

function whole(env: Record<string, string | undefined>, name: string, least = 1): number | undefined {
  const raw = env[name];
  if (raw === undefined || raw === '') return undefined;
  if (!/^\d+$/.test(raw.trim()) || Number(raw) < least || !Number.isSafeInteger(Number(raw))) {
    throw new Error(`${name} must be a whole number of at least ${least}, got "${raw}"`);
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
  return {
    model: env.AGENT_MODEL || PLACEHOLDER_MODEL,
    ceilings,
    prices: loadPriceTable(env),
    toolTimeoutMs: whole(env, 'AGENT_TOOL_TIMEOUT_MS') ?? PLACEHOLDER_TOOL_TIMEOUT_MS,
    countMargin: {
      ppm: whole(env, 'AGENT_COUNT_MARGIN_PPM', 0) ?? DEFAULT_COUNT_MARGIN.ppm,
      tokens: whole(env, 'AGENT_COUNT_MARGIN_TOKENS', 0) ?? DEFAULT_COUNT_MARGIN.tokens,
    },
  };
}

/**
 * The worst case of one price tier, in millionths of a dollar: ceil(maxTokens x the tier's dearest rate over every
 * kind of token / 1,000,000), integer arithmetic only. Kept for callers that hold one tier's prices; a configured
 * stage uses `worstCaseForStage`, which also takes the dearest tier the ceiling can reach.
 */
export function worstCaseAgentStageCostMicros(ceilings: Ceilings, prices: ModelPrices): number {
  assertValidCeilings(ceilings);
  return worstCaseLlmCostMicros({
    inputTokens: 0,
    maxTokens: ceilings.maxTokens,
    inputMicrosPerMillionTokens: 0,
    outputMicrosPerMillionTokens: highestRateMicrosPerMTok(prices),
  });
}

/** The model, its tiers and limits for a stage of a configured agent (what a run is given as `pricing`). */
export function pricingForStage(stage: AgentStage, config: AgentConfig = loadAgentConfig(), ceilings: Ceilings = config.ceilings[stage]): StagePricing {
  assertValidCeilings(ceilings);
  return stagePricing(config.model, ceilings.maxTokens, config.prices, config.countMargin ?? DEFAULT_COUNT_MARGIN);
}

/**
 * The stage's worst-case cost, in millionths of a dollar, from its ceilings (REQ-TECH-53). This is what is
 * reserved (REQ-PROD-44).
 *
 *   worst = ceil( maxTokens x R / 1,000,000 ),
 *   R = the dearest per-million-token rate of any token kind (input, output, cache read, 5-minute and 1-hour cache
 *       write) in any price tier a prompt within maxTokens can be billed at.
 *
 * Why it is an upper bound: every call goes through ./budget.ts's gate, which (a) counts the prompt before sending
 * and sends only if prompt + output limit fits what is left of maxTokens, so the billed tokens of all calls add up
 * to at most maxTokens; (b) a call's tier follows its prompt, which is at most maxTokens, so its tier is reachable
 * and none of its rates is above R; (c) nothing that is not tokens, or that costs more per token than the table,
 * can be asked for (./request.ts). So the cost is a sum of at most maxTokens tokens at rates of at most R. Costs
 * are summed exactly and rounded up once, so rounding cannot push it over either.
 * The round ceiling does not enter it: rounds only stop a run sooner.
 */
export function worstCaseForStage(stage: AgentStage, config: AgentConfig = loadAgentConfig()): number {
  return worstCaseForPricing(config.ceilings[stage], pricingForStage(stage, config));
}

/** A screening step is never charged to a cap (REQ-PROD-53); the other stages are. */
export const isChargedAgentStage = (stage: AgentStage): boolean => stage !== 'screen';
