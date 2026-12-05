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
//   AGENT_REPORTS_PER_TURN    optional, whole number >= 1, default 3 (a placeholder, no decided value): the most reports
//                             to the team (report_problem, REQ-PROD-81) accepted in one turn; the next is refused.
//   AGENT_THINKING            optional: unset (today's behaviour: nothing passed, so the SDK's and its CLI's default,
//                             measured as `thinking: {type: "adaptive"}` on every request for the -5-5 models), "adaptive"
//                             (the same, asked for), or "disabled": no thinking asked for. Measured with the SDK 0.3.336
//                             (tests/runner-thinking.spec.ts): the SDK's `thinking: {type: "disabled"}` alone still
//                             sent adaptive thinking; the CLI's CLAUDE_CODE_DISABLE_THINKING=1 sends no `thinking`, so
//                             "disabled" sets both. A token budget for thinking is not offered: Anthropic's documentation
//                             says it is deprecated and "Claude 4.7 and later models do not support it and reject requests
//                             that use it, returning a 400 error", and the CLI sent adaptive thinking when given one
//                             (README, "Thinking"). Thinking is otherwise bounded only by the output cap
//                             (AGENT_MAX_OUTPUT_TOKENS: "max_tokens is a hard cap on total output for the request,
//                             thinking and response text combined") and steered by AGENT_EFFORT ("a behavioral signal,
//                             not a strict token budget").

/** AGENT_REPORTS_PER_TURN's placeholder default (REQ-PROD-81 names the setting, not its value). */
export const DEFAULT_REPORTS_PER_TURN = 3;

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
  /** AGENT_REPORTS_PER_TURN (REQ-PROD-81). */
  reportsPerTurn: number;
  /** AGENT_THINKING: null = the SDK's default (nothing passed). */
  thinking: ThinkingSetting | null;
}

/** What AGENT_THINKING asks for: the SDK's `thinking` option (and, for disabled, the CLI's CLAUDE_CODE_DISABLE_THINKING). */
export type ThinkingSetting = { type: 'adaptive' } | { type: 'disabled' };

function readThinking(raw: string | undefined): ThinkingSetting | null {
  const v = raw?.trim();
  if (!v) return null;
  if (v === 'adaptive' || v === 'disabled') return { type: v };
  throw new RunnerConfigError(`AGENT_THINKING must be adaptive or disabled (or unset: the SDK's default); got "${v}". A token budget for thinking is not offered (lib/runner/README.md, "Thinking")`);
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
  const maxOutputTokens = maxOut ? wholeNumber('AGENT_MAX_OUTPUT_TOKENS', maxOut, 1) : null;
  const reports = env.AGENT_REPORTS_PER_TURN?.trim();
  return {
    model,
    lowCreditsThresholdMicroCredits: lowCredits * 1_000_000,
    effort: effortRaw ? (effortRaw as Effort) : null,
    maxOutputTokens,
    maxTurns: maxTurns ? wholeNumber('AGENT_MAX_TURNS', maxTurns, 1) : 200,
    promptCache1h: cache === '1',
    reportsPerTurn: reports ? wholeNumber('AGENT_REPORTS_PER_TURN', reports, 1) : DEFAULT_REPORTS_PER_TURN,
    thinking: readThinking(env.AGENT_THINKING),
  };
}
