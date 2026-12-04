// What each stage costs: the worst case reserved before it runs (REQ-PROD-44, 48; REQ-TECH-53, 59) and the
// actual cost it reports when it ends (REQ-TECH-24, 47). Integer arithmetic on millionths of a dollar only.
import { callsCostMicros, worstCaseForStage, type AgentConfig, type AgentStage, type CallRecord, type ModelPrices, type UsageReport, type Timeline } from '../agent';
import type { WorkerStage } from '../jobs';
import type { PipelineConfig } from './config';
import type { VoiceInterface } from './voice';

export interface StageCost {
  provider: string;
  unit: string;
  unitsUsed: number;
  costMicros: number;
}

const ceilDiv = (a: bigint, b: bigint) => (a + b - 1n) / b;

/**
 * What an agent run cost, from its usage and the model's prices: each kind of token at its own rate (cache
 * writes at the 5-minute rate, the one a runner uses unless it asks for the hour), rounded up. Never more than
 * the stage's worst case, which prices every token at the dearest rate.
 */
export function agentCostMicros(usage: UsageReport, prices: ModelPrices): number {
  const total =
    BigInt(usage.inputTokens) * BigInt(prices.inputMicrosPerMTok) +
    BigInt(usage.outputTokens) * BigInt(prices.outputMicrosPerMTok) +
    BigInt(usage.cacheReadTokens) * BigInt(prices.cacheReadMicrosPerMTok) +
    BigInt(usage.cacheWriteTokens) * BigInt(prices.cacheWrite5mMicrosPerMTok);
  return Number(ceilDiv(total, 1_000_000n));
}

export function agentCost(usage: UsageReport, agent: AgentConfig, provider = `agent:${agent.model}`): StageCost {
  const prices = agent.prices[agent.model];
  if (!prices) throw new Error(`no prices for model "${agent.model}"`);
  const tokens = usage.inputTokens + usage.outputTokens + usage.cacheReadTokens + usage.cacheWriteTokens;
  return { provider, unit: 'tokens', unitsUsed: tokens, costMicros: agentCostMicros(usage, prices) };
}

/**
 * What an agent run cost, from its calls (lib/agent): each call at the tier its prompt was billed at, every token
 * kind at its own rate (both cache-write durations apart), the exact sum rounded up once. A call whose answer never
 * came back (the run was stopped) counts at its worst case. Never more than the stage's worst case.
 */
export function agentCallsCost(calls: CallRecord[], agent: AgentConfig, provider = `agent:${agent.model}`): StageCost {
  const tokens = calls.reduce((s, c) => s + (c.usage
    ? c.usage.inputTokens + c.usage.cacheReadTokens + c.usage.cacheWrite5mTokens + c.usage.cacheWrite1hTokens + c.usage.outputTokens
    : c.promptTokens + c.maxOutputTokens), 0);
  return { provider, unit: 'tokens', unitsUsed: tokens, costMicros: callsCostMicros(calls) };
}

/** The container's running time at the PLACEHOLDER compute rate, never above `bound`. */
export function computeCost(ms: number, config: PipelineConfig, bound: number): StageCost {
  const seconds = Math.max(1, Math.ceil(ms / 1000));
  return { provider: 'render-compute', unit: 'seconds', unitsUsed: seconds, costMicros: Math.min(bound, seconds * config.computeMicrosPerSecond) };
}

/** Adds costs into one (lib/jobs takes one cost per finished stage; see the report on combined stages). */
export function combineCosts(costs: StageCost[], label: string): StageCost | undefined {
  const real = costs.filter((c) => c.costMicros > 0 || c.unitsUsed > 0);
  if (!real.length) return undefined;
  if (real.length === 1) return real[0];
  return {
    provider: label,
    unit: real.map((c) => `${c.unitsUsed} ${c.unit} (${c.provider})`).join(' + ').slice(0, 200),
    unitsUsed: real.reduce((s, c) => s + c.unitsUsed, 0),
    costMicros: real.reduce((s, c) => s + c.costMicros, 0),
  };
}

/**
 * The worst case of a stage, in millionths of a dollar, reserved when it is claimed (lib/jobs calls this inside
 * the claim; it must be quick and must not call a provider):
 *   timeline, scene_code   the agent's ceilings at the dearest token rate (lib/agent)
 *   voice                  the script's characters at the TTS rate (voice.ts); the script is the timeline the
 *                          stage will voice, so the caller passes a loader that reads it from storage
 *   render                 one draft render (PLACEHOLDER compute bound)
 *   check                  the agent's check ceilings, plus a draft render per fix round, plus the final render
 *   screen                 never reserved (REQ-PROD-53); lib/jobs does not ask
 */
export function stageWorstCaseMicros(
  stage: WorkerStage,
  deps: { agent: AgentConfig; pipeline: PipelineConfig; voice: VoiceInterface; script?: Timeline },
): number {
  const agent = (s: AgentStage) => worstCaseForStage(s, deps.agent);
  switch (stage) {
    case 'screen':
      return agent('screen');
    case 'timeline':
    case 'scene_code':
      return agent(stage);
    case 'voice':
      if (!deps.script) throw new Error('the voice stage\'s worst case needs the script');
      return Math.max(1, deps.voice.worstCaseMicros(deps.script));
    case 'render':
      return deps.pipeline.draftRenderWorstCaseMicros;
    case 'check':
      return agent('check') + deps.agent.ceilings.check.maxRounds * deps.pipeline.draftRenderWorstCaseMicros + deps.pipeline.finalRenderWorstCaseMicros;
  }
}
