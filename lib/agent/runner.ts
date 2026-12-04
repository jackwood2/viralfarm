// The agent runner interface (REQ-TECH-52). A real Claude runner, however it is hosted
// (docs/research/agent-runtime-options.md), implements `AgentRunner`; tests use the scripted stand-in in
// ./scripted.ts. Nothing here calls a provider.
//
// Under DECISIONS-PENDING 39 the agent's loop runs on the control plane's side and only its tools run in the job's
// no-network container. So a run is given: the stage and its typed inputs, the work folder and the tools that act
// in it (./tools.ts), the guide, the ceilings, the model and its price tiers, the reservation it must stay inside,
// the control plane's check before every paid call, an abort signal, and the state to resume from. Every model
// call goes through ./budget.ts's `gatedModelCall`, which counts the prompt before it is sent and refuses a call
// whose own worst case does not fit what is left (REQ-TECH-53, REQ-PROD-44).
import type { StagePricing } from './prices';
import type { AgentTools } from './tools';
import type { Timeline } from './timeline';

/** The stages that use the model. `screen` is never charged to a cap (REQ-PROD-53). */
export const AGENT_STAGES = ['screen', 'timeline', 'scene_code', 'check'] as const;
export type AgentStage = (typeof AGENT_STAGES)[number];

/** Tokens, split the way a provider bills them (cumulative report: the two cache-write durations added together). */
export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  /** 5-minute plus 1-hour cache writes. The split is kept per call, in `CallUsage`. */
  cacheWriteTokens: number;
}

/** Usage so far in one run (cumulative, not per round). */
export interface UsageReport extends TokenUsage {
  /** Look-and-fix rounds started so far. */
  rounds: number;
}

/** What one provider call was billed for, every kind apart (REQ-TECH-24). */
export interface CallUsage {
  /** Prompt tokens billed at the plain input rate. */
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWrite5mTokens: number;
  cacheWrite1hTokens: number;
}

/**
 * A cost that is not tokens (web search, code-execution time, session time). Always empty today: the request shape
 * cannot ask for anything that would cause one (./request.ts). Kept so the record has a place for it if that changes.
 */
export interface NonTokenCost {
  kind: string;
  units: number;
  costMicros: number;
}

/** One provider call, as the run recorded it. */
export interface CallRecord {
  /**
   * The gate's id for this call, the same as its PaidCallIntent's (a UUID): what lib/ledger's openProviderCall and
   * closeProviderCall record it under (REQ-TECH-67, proposed). Absent from records made before it existed.
   */
  callId?: string;
  /** The round it belonged to (1-based). */
  round: number;
  /** The model id sent. */
  model: string;
  /** The prompt's size as counted before the call was sent. */
  promptTokens: number;
  /**
   * The count with its margin (./prices.ts, CountMargin): the largest prompt the count is taken to stand for. The
   * call was checked at the price tier of this size. Absent from records made before the margin existed.
   */
  promptBoundTokens?: number;
  /** The output limit the call was given (clamped to what was left). */
  maxOutputTokens: number;
  /** The price-table key the call is billed at (from its prompt's size). */
  priceKey: string;
  /**
   * The most this call could cost if its prompt is the size counted, in millionths of a dollar, rounded up: the counted
   * prompt at the dearest prompt rate of the tier of `promptBoundTokens`, plus the output limit at that tier's output
   * rate (or, where ./budget.ts cuts the output limit by the margin, the bound at those rates).
   */
  worstCaseMicros: number;
  /**
   * What the provider reported. Null if the call was sent and no readable answer came back (the run was stopped, the
   * send failed, or the reported usage could not be read): then `costMicros` is the call's worst case.
   */
  usage: CallUsage | null;
  /** The provider's id for the request (its `request-id` header), to reconcile with its usage report; null if none came back. */
  providerRequestId?: string | null;
  nonTokenCosts: NonTokenCost[];
  /**
   * The call's exact cost in 10^-12 dollars (tokens x micros per million tokens), as a decimal string. A run's or
   * a stage's cost is the sum of these rounded up once (`callsCostMicros`), which is never above its reservation;
   * adding the rounded `costMicros` of many calls could be.
   */
  exactCost: string;
  /** This call's cost, rounded up, for a per-call log line. */
  costMicros: number;
}

/**
 * A stage's two ceilings (REQ-TECH-53), per attempt.
 * maxTokens is a ceiling on ALL billed tokens of the run added together (prompt tokens of every kind plus output,
 * over every call of every round). A call is sent only if its counted prompt plus at least one output token fits
 * what is left, and its output limit is clamped to what is left, so the total can never pass it.
 */
export interface Ceilings {
  maxRounds: number;
  maxTokens: number;
}

/** The style's guide: a path the runner reads, or the text itself. */
export type GuideSource = { kind: 'path'; path: string } | { kind: 'text'; text: string };

/** A failed mechanical check handed to the check stage's agent (REQ-TECH-56). */
export interface CheckFailureInput {
  check: string;
  message: string;
}

/** The stage's inputs, as typed data. */
export type StageInputs =
  | { stage: 'screen'; idea: string }
  | { stage: 'timeline'; idea: string; revisionNote?: string }
  | { stage: 'scene_code'; timeline: Timeline; revisionNote?: string }
  | { stage: 'check'; timeline: Timeline; failures: CheckFailureInput[] };

/** What the control plane is asked before every paid call. */
export interface PaidCallIntent {
  /**
   * The gate's id for this call (a UUID), carried by the call's CallRecord too. The control plane records the call in
   * flight under it before saying yes (lib/ledger openProviderCall) and closes it from the record (closeProviderCall).
   */
  callId: string;
  stage: AgentStage;
  model: string;
  priceKey: string;
  promptTokens: number;
  /** The count with its margin; the call is checked at the price tier of this size. */
  promptBoundTokens: number;
  maxOutputTokens: number;
  /** This call's worst case, rounded up. */
  worstCaseMicros: number;
  /** What the run has spent so far (exact sum, rounded up once), not counting other calls still in flight. */
  spentMicros: number;
  /** The reservation the run is inside. */
  reservationMicros: number;
}

export type PaidCallDecision = { ok: true } | { ok: false; reason: string };

/**
 * State a runner may return and be handed back on the next attempt (JSON-safe). It comes back from storage, so a
 * runner validates it before trusting it (shape, its own runner name and version, the stage and model it was made
 * for) and ends the run as a `failure` with cause `invalid_resume` if it does not hold; it never skips work on the
 * strength of state it has not checked.
 */
export interface ResumeState {
  runner: string;
  version: number;
  data: unknown;
}

export interface RunRequest {
  stage: AgentStage;
  /** The job's work folder as the run's tools see it; the runner reads and writes files there and nowhere else. */
  workDir: string;
  guide: GuideSource;
  ceilings: Ceilings;
  /** Called after every round with the usage so far. */
  onUsage?: (usage: UsageReport) => void;
  /** Called after every provider call with its record (REQ-TECH-24's cost log needs one per call). */
  onCall?: (call: CallRecord) => void;
  /** The stage's inputs. Optional for compatibility; a real runner needs them. */
  inputs?: StageInputs;
  /** How the run acts in the work folder (in the job's container, for a real run). Absent: a local folder at workDir, no commands. */
  tools?: AgentTools;
  /** The model and its price tiers. Absent: the placeholder model of `loadAgentConfig({})`. */
  pricing?: StagePricing;
  /**
   * The reservation the run must stay inside, in millionths of a dollar. Absent: the worst case of the ceilings.
   * It may not be less than that worst case (REQ-TECH-53: the worst case is what is reserved).
   */
  reservationMicros?: number;
  /** The control plane's check before every paid call (REQ-TECH-42's gateway); the runner must obey a no. */
  beforePaidCall?: (call: PaidCallIntent) => PaidCallDecision | Promise<PaidCallDecision>;
  /**
   * Called when a call the control plane said yes to is then not sent (the run was stopped or halted after the yes):
   * it cost nothing, so a call recorded in flight can be closed at 0. Not called for a call that was sent (onCall is).
   */
  onCallNotSent?: (callId: string) => void;
  /** Fires when the run must stop (the worker lost its claim, the job was discarded). */
  signal?: AbortSignal;
  /** What an earlier attempt's run returned as `resume`. */
  resume?: ResumeState;
}

/**
 * Why a run ended in `failure`, when it is not the model's own work failing:
 *   aborted        the signal fired; the usage so far is reported
 *   not_permitted  the control plane's beforePaidCall said no, or a call's worst case did not fit the reservation
 *   count_mismatch the provider billed a larger prompt than was counted before the call (the bound may be broken)
 *   invalid_resume the resume state given was not valid for this runner, stage and model; nothing was run
 *   error          anything else (a tool or provider error, a failed count, a control plane or callback that threw,
 *                  a reply whose usage could not be read)
 */
export type FailureCause = 'aborted' | 'not_permitted' | 'count_mismatch' | 'invalid_resume' | 'error';

/** Exactly one of these ends a run (REQ-TECH-52's four outcomes; a stop by signal is a `failure` whose cause is `aborted`). */
export type RunOutcome =
  | { kind: 'result'; output: string }
  | { kind: 'failure'; message: string; cause?: FailureCause }
  /** The model refused the idea (REQ-PROD-52, REQ-TECH-51): never retried; the reason is shown to the creator. */
  | { kind: 'refusal'; reason: string }
  | { kind: 'ceiling_reached'; ceiling: 'rounds' | 'tokens' };

export interface RunEnd {
  outcome: RunOutcome;
  /** Final usage, the same shape as the callback's. */
  usage: UsageReport;
  /** Every provider call made, in order. Absent only from runners written before this field existed. */
  calls?: CallRecord[];
  /** The run's cost: the exact sum of its calls, rounded up once. */
  costMicros?: number;
  /** State the next attempt may be given back. */
  resume?: ResumeState;
}

export interface AgentRunner {
  /**
   * Resolves once, with one outcome. Errors inside the run are reported as a `failure`, not thrown, with the calls
   * made so far. Only a request that is itself invalid (ceilings that are not whole numbers of at least 1, inputs for
   * another stage, a reservation below the worst case) is refused by a rejection, before anything runs.
   */
  run(request: RunRequest): Promise<RunEnd>;
}

export function totalTokens(u: TokenUsage): number {
  return u.inputTokens + u.outputTokens + u.cacheReadTokens + u.cacheWriteTokens;
}

/** Prompt tokens of one call: every input kind (evidence 1.3: input counts cache reads and writes). */
export function promptTokensOf(u: CallUsage): number {
  return u.inputTokens + u.cacheReadTokens + u.cacheWrite5mTokens + u.cacheWrite1hTokens;
}

export function assertValidCeilings(c: Ceilings): void {
  for (const [k, v] of Object.entries(c)) {
    if (!Number.isSafeInteger(v) || v < 1) throw new RangeError(`ceiling ${k} must be a whole number of at least 1; got ${v}`);
  }
}
