// The runner's settings, read from the environment when a turn starts (so a change needs no code change). Unset or
// malformed required settings throw, naming the setting, before anything runs (the pattern of lib/credits/config.ts).
//
//   AGENT_MODEL               required. The model id every turn runs on (must be in lib/agent/prices.ts's table, or
//                             the gateway refuses every request with a 400).
//   LOW_CREDITS_THRESHOLD     required, whole credits >= 0. Below it every tool reply tells the agent to stop quickly
//                             (REQ-PROD-70). Its value is open (DECISIONS-PENDING 79).
//   AGENT_EFFORT              optional: low | medium | high | xhigh | max. Unset: the SDK's default.
//   AGENT_MAX_OUTPUT_TOKENS   optional, whole number >= 1: the output cap per request, passed to the CLI as
//                             CLAUDE_CODE_MAX_OUTPUT_TOKENS (docs/evidence/agent-sdk.md 3.1: "for most requests";
//                             the CLI lowers a value above the model's cap to the cap). Unset: the CLI's default.
//   AGENT_MAX_TURNS           optional, whole number >= 1, default 200: a loop guard on model round trips per turn of
//                             the project. Reaching it ends the turn as failed (ours). Proposed, not from a row.
//   AGENT_PROMPT_CACHE_1H     optional, "1" to ask for the one-hour cache (ENABLE_PROMPT_CACHING_1H=1, evidence 9):
//                             cache writes then cost 2x the input price instead of 1.25x. Default off (README).

export type Effort = 'low' | 'medium' | 'high' | 'xhigh' | 'max';
const EFFORTS: readonly Effort[] = ['low', 'medium', 'high', 'xhigh', 'max'];

export interface RunnerConfig {
  model: string;
  /** Millionths of a credit. */
  lowCreditsThresholdMicroCredits: number;
  effort: Effort | null;
  maxOutputTokens: number | null;
  maxTurns: number;
  promptCache1h: boolean;
}

export class RunnerConfigError extends Error {
  constructor(message: string) { super(message); this.name = 'RunnerConfigError'; }
}

const wholeNumber = (name: string, v: string, min: number): number => {
  if (!/^\d+$/.test(v.trim())) throw new RunnerConfigError(`${name} must be a whole number; got "${v}"`);
  const n = Number(v.trim());
  if (!Number.isSafeInteger(n) || n < min) throw new RunnerConfigError(`${name} must be at least ${min}; got ${v}`);
  return n;
};

export function readRunnerConfig(env: Record<string, string | undefined> = process.env): RunnerConfig {
  const model = env.AGENT_MODEL?.trim();
  if (!model) throw new RunnerConfigError('AGENT_MODEL is not set: the model every turn runs on');
  if (!/^[a-z0-9][a-z0-9.\-]*$/i.test(model)) throw new RunnerConfigError(`AGENT_MODEL is not a model id: "${model}"`);
  const low = env.LOW_CREDITS_THRESHOLD;
  if (low === undefined || low.trim() === '') throw new RunnerConfigError('LOW_CREDITS_THRESHOLD is not set: the balance, in whole credits, below which the agent is told to stop quickly (REQ-PROD-70)');
  const lowCredits = wholeNumber('LOW_CREDITS_THRESHOLD', low, 0);
  const effortRaw = env.AGENT_EFFORT?.trim();
  if (effortRaw && !EFFORTS.includes(effortRaw as Effort)) throw new RunnerConfigError(`AGENT_EFFORT must be one of ${EFFORTS.join(', ')}; got "${effortRaw}"`);
  const maxOut = env.AGENT_MAX_OUTPUT_TOKENS?.trim();
  const maxTurns = env.AGENT_MAX_TURNS?.trim();
  const cache = env.AGENT_PROMPT_CACHE_1H?.trim();
  if (cache && cache !== '0' && cache !== '1') throw new RunnerConfigError(`AGENT_PROMPT_CACHE_1H must be 0 or 1; got "${cache}"`);
  return {
    model,
    lowCreditsThresholdMicroCredits: lowCredits * 1_000_000,
    effort: effortRaw ? (effortRaw as Effort) : null,
    maxOutputTokens: maxOut ? wholeNumber('AGENT_MAX_OUTPUT_TOKENS', maxOut, 1) : null,
    maxTurns: maxTurns ? wholeNumber('AGENT_MAX_TURNS', maxTurns, 1) : 200,
    promptCache1h: cache === '1',
  };
}
