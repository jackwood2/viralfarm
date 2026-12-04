// The agent runner interface (REQ-TECH-52). Small on purpose: a real Claude runner, however it is
// hosted (docs/research/agent-runtime-options.md), implements `AgentRunner`; tests use the scripted
// stand-in in ./scripted.ts. Nothing here calls a provider.

/** The stages that use the model. `screen` is never charged to a cap (REQ-PROD-53). */
export const AGENT_STAGES = ['screen', 'timeline', 'scene_code', 'check'] as const;
export type AgentStage = (typeof AGENT_STAGES)[number];

/** Tokens, split the way a provider bills them. */
export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

/** Usage so far in one run (cumulative, not per round). */
export interface UsageReport extends TokenUsage {
  /** Look-and-fix rounds started so far. */
  rounds: number;
}

/**
 * A stage's two ceilings (REQ-TECH-53).
 * maxTokens is a ceiling on ALL billed tokens of the run added together (input + output + cache
 * reads + cache writes, over every round). A runner must hand each provider call a hard output
 * limit no larger than what is left, so the total can never pass it.
 */
export interface Ceilings {
  maxRounds: number;
  maxTokens: number;
}

/** The style's guide: a path the runner reads, or the text itself. */
export type GuideSource = { kind: 'path'; path: string } | { kind: 'text'; text: string };

export interface RunRequest {
  stage: AgentStage;
  /** The job's work folder: the runner reads and writes files here and nowhere else. */
  workDir: string;
  guide: GuideSource;
  ceilings: Ceilings;
  /** Called after every round with the usage so far. */
  onUsage?: (usage: UsageReport) => void;
}

/** Exactly one of these ends a run. */
export type RunOutcome =
  | { kind: 'result'; output: string }
  | { kind: 'failure'; message: string }
  /** The model refused the idea (REQ-PROD-52, REQ-TECH-51): never retried; the reason is shown to the creator. */
  | { kind: 'refusal'; reason: string }
  | { kind: 'ceiling_reached'; ceiling: 'rounds' | 'tokens' };

export interface RunEnd {
  outcome: RunOutcome;
  /** Final usage, the same shape as the callback's. */
  usage: UsageReport;
}

export interface AgentRunner {
  /** Resolves once, with one outcome. Errors inside the run are reported as a `failure`, not thrown. */
  run(request: RunRequest): Promise<RunEnd>;
}

export function totalTokens(u: TokenUsage): number {
  return u.inputTokens + u.outputTokens + u.cacheReadTokens + u.cacheWriteTokens;
}

export function assertValidCeilings(c: Ceilings): void {
  for (const [k, v] of Object.entries(c)) {
    if (!Number.isSafeInteger(v) || v < 1) throw new RangeError(`ceiling ${k} must be a whole number of at least 1; got ${v}`);
  }
}
