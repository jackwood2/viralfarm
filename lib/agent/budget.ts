// The inner step of every run: one model call, inside the stage's ceilings and reservation (REQ-TECH-53,
// REQ-PROD-44, REQ-PROD-48). A runner (the real one and the scripted stand-in alike) makes a model call only
// through `gatedModelCall`, which, in this order:
//   1. stops if the run's signal has fired, or the budget was halted by an earlier count mismatch;
//   2. refuses a request that could ask for anything the worst case does not bound (./request.ts);
//   3. counts the prompt with the client's counting call, BEFORE sending it (a provider bills a whole prompt or none);
//   then, with no await until the call's share is held (so calls made at the same time are checked one against the
//   other: phase-3 P1):
//   4. opens a round if none is open, and refuses the call if that passes the round ceiling (phase-3 I3);
//   5. refuses the call if the prompt plus one output token does not fit what is left of the token ceiling (the run
//      ends `ceiling_reached: tokens`), or the model's context window;
//   6. takes the count's bound (the count plus its margin, ./prices.ts CountMargin: the count is an estimate, P2) and
//      checks the call at the dearest price tier between the count and the bound; a tier the stage was not reserved
//      for is refused like the ceiling;
//   7. clamps the output limit to what is left (of the token ceiling, of the model's own output limit and context
//      window, of the reservation in money), computes the call's worst case, checks it fits what is left of the
//      reservation, and HOLDS the call's tokens and worst case in the budget until its answer is recorded;
//   8. asks the control plane (beforePaidCall), racing the signal, and obeys a no (the hold is given back); a stop while
//      it is being asked ends the call there (phase-4 G5), and a call it said yes to that is then not sent is reported
//      by onCallNotSent;
//   9. sends it, with the output limit it computed, racing the signal;
//  10. records what the provider reports, every kind apart, in place of the hold. A reply whose usage cannot be read,
//      a send that fails and a stop while it is in flight are recorded at the call's worst case (whether the provider
//      billed it is unknown). A billed prompt larger than was counted, or more output than the limit, ends the run as
//      a `count_mismatch` failure and halts the budget.
// Every error after step 2 is returned as a failure outcome, never thrown (phase-4 G6: a reply that throws when read,
// or whose cost does not fit a safe integer of micros, is recorded at the call's worst case and ends the run as a
// failure); a malformed request or a model other than the stage's is the caller's bug and throws.
//
// A call refused at step 5 because calls still in flight hold what is left (not because the run has used it) is told
// `ceiling_reached: tokens`, as before; `budget.tokensHeld > 0` at that moment tells the two apart, so a runner that
// fans out can wait for its calls in flight and try again (the phase-4 Verifier's recorded risk).
//
// Why the cost never passes the reservation, R being the rate the stage is reserved at (./ceilings.ts, the dearest
// rate of any token kind in any tier the ceiling reaches), when every billed prompt is at most its count's bound:
//   - a call's billed tier is at most the tier of its bound, which step 6 checked is reachable, so every rate it is
//     billed at is at most R;
//   - a call whose count c and bound b satisfy b x (its dearest prompt rate) <= c x R costs at most
//     (c + under-count) x prompt rate + output x R <= (c + output) x R: the reservation already prices its c counted
//     prompt tokens at R, which is enough to pay for the bound at the prompt rate. Otherwise the output limit and the
//     hold use b instead of c, and the call costs at most (b + output) x R;
//   - every call is admitted only if its held tokens fit with every other call's billed or held tokens under the
//     ceiling, so these per-call amounts add up to at most ceiling x R <= the reservation.
// With the evidence's prices every prompt rate is at most 0.4 of the output rate, so the first case holds for any
// margin up to 150%. What it cannot guarantee: a billed prompt larger than its count's bound (an estimate worse than
// the margin) may be billed at a tier the stage was not reserved for, and passes the token ceiling by its excess; the
// token ceiling itself can be passed by the under-count (at most the margin) of calls that end the run as
// count_mismatch; a provider that bills more output than the limit it was sent is detected, not prevented.
import { assertBoundableRequest, type ContentBlock, type ModelCallRequest, type SentModelCall } from './request';
import {
  DEFAULT_COUNT_MARGIN, dearestReachableRate, highestPromptRateMicrosPerMTok, inflatedCount, tierForPrompt,
  type ModelPrices, type StagePricing,
} from './prices';
import {
  assertValidCeilings, promptTokensOf,
  type AgentStage, type CallRecord, type CallUsage, type Ceilings, type NonTokenCost, type PaidCallDecision, type PaidCallIntent,
  type RunOutcome, type UsageReport,
} from './runner';
import { randomUUID } from 'node:crypto';
import { worstCaseLlmCostMicros } from '../ledger';

/**
 * The usage a client hands back, mapped from the provider's reply. The Messages API documents
 * `cache_read_input_tokens` and `cache_creation_input_tokens` as "number or null" and `cache_creation` as
 * "CacheCreation or null" (verification report P3, quoting platform.claude.com/docs/en/api/messages/create), so:
 *   cacheReadTokens, cacheWrite5mTokens, cacheWrite1hTokens  null or absent reads as 0;
 *   cacheWriteUnsplitTokens  cache writes whose duration was not reported (cache_creation null, cache_creation_input_tokens
 *                            set): priced at the dearer of the two write rates. Only writes not in the two fields above.
 * inputTokens and outputTokens must be whole numbers. A usage that cannot be read this way records the call at its
 * worst case and ends the run as a failure.
 */
export interface ReportedUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number | null;
  cacheWrite5mTokens?: number | null;
  cacheWrite1hTokens?: number | null;
  cacheWriteUnsplitTokens?: number | null;
}

/** What the provider answered. */
export interface ModelReply {
  content: ContentBlock[];
  /** The provider's stop reason (e.g. end_turn, tool_use, max_tokens). */
  stopReason: string;
  usage: ReportedUsage;
  /** Always empty today (see ./request.ts). */
  nonTokenCosts?: NonTokenCost[];
  /** The provider's id for the request (the `request-id` header). */
  requestId?: string | null;
}

/**
 * The provider, as a runner sees it. The real Claude runner implements this with the provider's token-counting
 * call and its message call; the stand-in with its script. Both must honour `signal`. An error `send` throws may
 * carry the provider's request id as `requestId` (or the SDK's `requestID`, or `request_id`); it is recorded.
 * Every failed send is recorded at its worst case: the provider's documentation does not say which errors are not
 * billed (phase-3 I2, left open; see the report).
 */
export interface ModelClient {
  /** The prompt's size in tokens as the provider will bill it (every input kind, tools and images included). */
  countTokens(request: ModelCallRequest, signal: AbortSignal): Promise<number>;
  send(call: SentModelCall, signal: AbortSignal): Promise<ModelReply>;
}

const MILLION = 1_000_000n;
const ceilMicros = (exact: bigint): number => {
  const n = (exact + MILLION - 1n) / MILLION;
  if (n > BigInt(Number.MAX_SAFE_INTEGER)) throw new RangeError('a cost is past a safe integer of micros');
  return Number(n);
};

/** A call's exact cost, in 10^-12 dollars (tokens x micros per million tokens). */
export function callCostExact(u: CallUsage, p: ModelPrices): bigint {
  return BigInt(u.inputTokens) * BigInt(p.inputMicrosPerMTok)
    + BigInt(u.outputTokens) * BigInt(p.outputMicrosPerMTok)
    + BigInt(u.cacheReadTokens) * BigInt(p.cacheReadMicrosPerMTok)
    + BigInt(u.cacheWrite5mTokens) * BigInt(p.cacheWrite5mMicrosPerMTok)
    + BigInt(u.cacheWrite1hTokens) * BigInt(p.cacheWrite1hMicrosPerMTok);
}

/** What a call costs at the tier its prompt is billed at, rounded up. */
export function callCostMicros(u: CallUsage, pricing: StagePricing): number {
  return ceilMicros(callCostExact(u, tierForPrompt(pricing, promptTokensOf(u)).prices));
}

/** The cost of a list of calls: the exact sum, rounded up once (never more than the reservation they ran in). */
export function callsCostMicros(calls: ReadonlyArray<Pick<CallRecord, 'exactCost'>>): number {
  return ceilMicros(calls.reduce((s, c) => s + BigInt(c.exactCost), 0n));
}

/**
 * The worst case of a stage with these ceilings at this pricing (REQ-TECH-53): every token of the ceiling at the
 * dearest rate any token kind can be billed at, in the dearest tier a prompt within the ceiling can reach. Rounded up.
 */
export function worstCaseForPricing(ceilings: Ceilings, pricing: StagePricing): number {
  assertValidCeilings(ceilings);
  return worstCaseLlmCostMicros({ inputTokens: 0, maxTokens: ceilings.maxTokens, inputMicrosPerMillionTokens: 0, outputMicrosPerMillionTokens: dearestReachableRate(pricing) });
}

/**
 * Reads a reported usage (see ReportedUsage). Null if it cannot be read. Cache writes with no duration are added to
 * the dearer write kind at the tier the whole prompt is billed at.
 */
export function readReportedUsage(raw: unknown, pricing: StagePricing): CallUsage | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const count = (v: unknown, optional: boolean): number | null => {
    if (v === undefined || v === null) return optional ? 0 : null;
    return Number.isSafeInteger(v) && (v as number) >= 0 ? (v as number) : null;
  };
  const u = {
    inputTokens: count(r.inputTokens, false), outputTokens: count(r.outputTokens, false),
    cacheReadTokens: count(r.cacheReadTokens, true), cacheWrite5mTokens: count(r.cacheWrite5mTokens, true),
    cacheWrite1hTokens: count(r.cacheWrite1hTokens, true),
  };
  const unsplit = count(r.cacheWriteUnsplitTokens, true);
  if (unsplit === null || Object.values(u).some((v) => v === null)) return null;
  const usage = u as CallUsage;
  if (unsplit > 0) {
    const prices = tierForPrompt(pricing, promptTokensOf(usage) + unsplit).prices;
    if (prices.cacheWrite1hMicrosPerMTok >= prices.cacheWrite5mMicrosPerMTok) usage.cacheWrite1hTokens += unsplit;
    else usage.cacheWrite5mTokens += unsplit;
  }
  if (!Number.isSafeInteger(promptTokensOf(usage) + usage.outputTokens)) return null;
  return usage;
}

const ZERO: UsageReport = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, rounds: 0 };

/** One run's ceilings and reservation, and what it has used and holds of them. */
export class RunBudget {
  readonly calls: CallRecord[] = [];
  readonly usage: UsageReport = { ...ZERO };
  readonly worstCaseMicros: number;
  readonly reservationMicros: number;
  readonly signal: AbortSignal;
  private spent = 0n;
  private roundPending = false;
  private inRound = false;
  private tokens = 0;
  private heldTokens = 0;
  private heldExact = 0n;
  private haltedBy: RunOutcome | null = null;

  constructor(readonly opts: {
    stage: AgentStage;
    ceilings: Ceilings;
    pricing: StagePricing;
    reservationMicros?: number;
    beforePaidCall?: (call: PaidCallIntent) => PaidCallDecision | Promise<PaidCallDecision>;
    signal?: AbortSignal;
    onCall?: (call: CallRecord) => void;
    onCallNotSent?: (callId: string) => void;
  }) {
    assertValidCeilings(opts.ceilings);
    this.worstCaseMicros = worstCaseForPricing(opts.ceilings, opts.pricing);
    const r = opts.reservationMicros ?? this.worstCaseMicros;
    if (!Number.isSafeInteger(r) || r < this.worstCaseMicros) {
      throw new RangeError(`the reservation (${r} micros) is less than the stage's worst case (${this.worstCaseMicros} micros)`);
    }
    this.reservationMicros = r;
    this.signal = opts.signal ?? new AbortController().signal;
  }

  /** Tokens billed so far (every kind), not counting calls in flight. */
  get tokensUsed(): number { return this.tokens; }
  /** What is left of the token ceiling for a new call: the ceiling less what is billed and what calls in flight hold. */
  get tokensLeft(): number { return this.opts.ceilings.maxTokens - this.tokens - this.heldTokens; }
  /**
   * Tokens held by calls in flight. A call refused `ceiling_reached: tokens` while this is above 0 may fit once those
   * calls end (they are billed less than they hold, or fail): the ceiling itself has not been used up.
   */
  get tokensHeld(): number { return this.heldTokens; }
  /** Spent so far, exact sum rounded up once (calls in flight not counted). */
  get spentMicros(): number { return ceilMicros(this.spent); }
  /** The outcome that halted the budget (a count mismatch), if any: no call is admitted after it. */
  get halted(): RunOutcome | null { return this.haltedBy; }

  /**
   * Before a round: the round ceiling. The round is counted when its first call is sent (or at endRound if it makes
   * none). Beginning a round while one is open ends that one first. Once this has said `ceiling_reached`, the gate
   * admits no call outside a round already open (I3).
   */
  beginRound(): RunOutcome | null {
    if (this.inRound) this.endRound();
    if (this.usage.rounds >= this.opts.ceilings.maxRounds) return { kind: 'ceiling_reached', ceiling: 'rounds' };
    this.roundPending = true;
    this.inRound = true;
    return null;
  }

  endRound(): void {
    if (this.roundPending) this.usage.rounds += 1;
    this.roundPending = false;
    this.inRound = false;
  }

  aborted(): RunOutcome | null {
    return this.signal.aborted ? { kind: 'failure', cause: 'aborted', message: `the run was stopped: ${String(this.signal.reason ?? 'aborted')}` } : null;
  }

  /** @internal used by gatedModelCall: a call with no round open opens one (the round ceiling is the gate's, I3). */
  ensureRound(): RunOutcome | null {
    return this.inRound ? null : this.beginRound();
  }

  /** @internal used by gatedModelCall */
  open(): number {
    if (this.roundPending) { this.usage.rounds += 1; this.roundPending = false; }
    return this.usage.rounds;
  }

  /** @internal used by gatedModelCall: holds a call's tokens and worst case until its answer is recorded. Returns the release. */
  hold(tokens: number, exact: bigint): () => void {
    this.heldTokens += tokens;
    this.heldExact += exact;
    let held = true;
    return () => {
      if (!held) return;
      held = false;
      this.heldTokens -= tokens;
      this.heldExact -= exact;
    };
  }

  /** @internal used by gatedModelCall */
  halt(outcome: RunOutcome): void {
    this.haltedBy ??= outcome;
  }

  /**
   * @internal used by gatedModelCall. A call with no usage is counted as having used all it was allowed:
   * `unknownPromptTokens` (its count, or its bound where the gate charged the bound) plus its output limit.
   */
  add(record: CallRecord, unknownPromptTokens = record.promptTokens): void {
    this.spent += BigInt(record.exactCost);
    if (record.usage) {
      const u = record.usage;
      this.tokens += promptTokensOf(u) + u.outputTokens;
      this.usage.inputTokens += u.inputTokens;
      this.usage.outputTokens += u.outputTokens;
      this.usage.cacheReadTokens += u.cacheReadTokens;
      this.usage.cacheWriteTokens += u.cacheWrite5mTokens + u.cacheWrite1hTokens;
    } else {
      this.tokens += unknownPromptTokens + record.maxOutputTokens;
    }
    this.calls.push(record);
    this.opts.onCall?.(record);
  }

  /** @internal what is left of the reservation, exact, less what calls in flight hold */
  leftExact(): bigint {
    return BigInt(this.reservationMicros) * MILLION - this.spent - this.heldExact;
  }
}

export type GatedCall =
  | { ok: true; reply: ModelReply; record: CallRecord }
  | { ok: false; outcome: RunOutcome };

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));
const failure = (cause: 'error' | 'not_permitted', text: string): GatedCall => ({ ok: false, outcome: { kind: 'failure', cause, message: text } });

/** The provider's request id on an error, if the client put one there. */
function requestIdOf(e: unknown): string | null {
  if (typeof e !== 'object' || e === null) return null;
  const o = e as Record<string, unknown>;
  for (const k of ['requestId', 'requestID', 'request_id']) if (typeof o[k] === 'string' && o[k]) return o[k] as string;
  return null;
}

/** Tells the control plane a call it said yes to was not sent (it cost nothing). A throwing callback is ignored. */
function notSent(budget: RunBudget, callId: string): void {
  try { budget.opts.onCallNotSent?.(callId); } catch { /* the call was not sent either way */ }
}

/** Races a promise against the signal: resolves to `aborted` if the signal fires first. */
function raceAbort<T>(p: Promise<T>, signal: AbortSignal): Promise<{ v: T } | 'aborted'> {
  if (signal.aborted) { p.catch(() => undefined); return Promise.resolve('aborted'); }
  return new Promise((resolve, reject) => {
    const on = () => resolve('aborted');
    signal.addEventListener('abort', on, { once: true });
    p.then((v) => { signal.removeEventListener('abort', on); resolve({ v }); }, (e) => { signal.removeEventListener('abort', on); if (signal.aborted) resolve('aborted'); else reject(e); });
  });
}

/** The tiers a prompt between `from` and `to` tokens can be billed at (cheapest first). */
function tiersBetween(pricing: StagePricing, from: number, to: number) {
  const a = pricing.tiers.indexOf(tierForPrompt(pricing, from));
  const b = pricing.tiers.indexOf(tierForPrompt(pricing, to));
  return pricing.tiers.slice(a, b + 1);
}

/** One model call, gated as the file's header says. The only way a runner may call the model. */
export async function gatedModelCall(budget: RunBudget, client: ModelClient, request: ModelCallRequest): Promise<GatedCall> {
  const { pricing, stage } = budget.opts;
  const stop = budget.aborted() ?? budget.halted;
  if (stop) return { ok: false, outcome: stop };
  assertBoundableRequest(request);
  if (request.model !== pricing.apiModel) throw new Error(`the request names model "${request.model}"; the stage was priced for "${pricing.apiModel}"`);

  // 3. the prompt's size, before sending
  let counted: { v: number } | 'aborted';
  try {
    counted = await raceAbort(Promise.resolve().then(() => client.countTokens(request, budget.signal)), budget.signal);
  } catch (e) {
    return failure('error', `the token count failed: ${message(e)}`);
  }
  if (counted === 'aborted') return { ok: false, outcome: budget.aborted()! };
  const prompt = counted.v;
  if (!Number.isSafeInteger(prompt) || prompt < 0) return failure('error', `the token count is not a whole, non-negative number: ${String(prompt)}`);
  if (budget.halted) return { ok: false, outcome: budget.halted };

  // From here until the hold there is no await: the checks and the hold are one step.
  // 4. the round ceiling
  const roundStop = budget.ensureRound();
  if (roundStop) return { ok: false, outcome: roundStop };

  // 5. the token ceiling and the context window
  const tokensLeft = budget.tokensLeft;
  if (prompt + 1 > tokensLeft) return { ok: false, outcome: { kind: 'ceiling_reached', ceiling: 'tokens' } };
  if (pricing.contextWindowTokens !== null && prompt + 1 > pricing.contextWindowTokens) {
    return failure('error', `the prompt (${prompt} tokens) does not fit the model's context window (${pricing.contextWindowTokens})`);
  }

  // 6. the count's bound and the tier it is checked at
  const bound = inflatedCount(prompt, pricing.countMargin ?? DEFAULT_COUNT_MARGIN);
  const tier = tierForPrompt(pricing, bound);
  if (!pricing.reachableTiers.includes(tier.priceKey)) return { ok: false, outcome: { kind: 'ceiling_reached', ceiling: 'tokens' } };
  const span = tiersBetween(pricing, prompt, bound);
  const inRate = BigInt(Math.max(...span.map((t) => highestPromptRateMicrosPerMTok(t.prices))));
  const outRate = BigInt(Math.max(...span.map((t) => t.prices.outputMicrosPerMTok)));
  // does the reservation's own price for the counted prompt (at R) pay for the bound at the prompt rate? if not,
  // the output limit and the hold are taken from the bound
  const covered = BigInt(bound) * inRate <= BigInt(prompt) * BigInt(dearestReachableRate(pricing));
  const charged = covered ? prompt : bound;
  if (charged + 1 > tokensLeft) return { ok: false, outcome: { kind: 'ceiling_reached', ceiling: 'tokens' } };

  // 7. the output limit, the call's worst case, the reservation, the hold
  const promptExact = BigInt(charged) * inRate;
  const left = budget.leftExact();
  let maxOut = tokensLeft - charged;
  if (pricing.maxOutputTokensPerCall !== null) maxOut = Math.min(maxOut, pricing.maxOutputTokensPerCall);
  if (pricing.contextWindowTokens !== null) maxOut = Math.min(maxOut, pricing.contextWindowTokens - charged);
  if (outRate > 0n) {
    const byMoney = left < promptExact ? -1n : (left - promptExact) / outRate;
    if (byMoney < BigInt(maxOut)) maxOut = Number(byMoney);
  }
  const worstExact = promptExact + BigInt(Math.max(maxOut, 0)) * outRate;
  if (maxOut < 1 || worstExact > left) {
    return failure('not_permitted', `the call's worst case does not fit what is left of the reservation (${budget.reservationMicros} micros)`);
  }
  const release = budget.hold(charged + maxOut, worstExact);
  const worstCaseMicros = ceilMicros(worstExact);
  const callId = randomUUID();

  // 8. the control plane, racing the signal (G5: a check that never answers must not keep a stopped run waiting)
  let saidYes = false;
  if (budget.opts.beforePaidCall) {
    let d: { v: PaidCallDecision } | 'aborted';
    const check = budget.opts.beforePaidCall;
    const asked = Promise.resolve().then(() => check({
      callId, stage, model: pricing.apiModel, priceKey: tier.priceKey, promptTokens: prompt, promptBoundTokens: bound, maxOutputTokens: maxOut,
      worstCaseMicros, spentMicros: budget.spentMicros, reservationMicros: budget.reservationMicros,
    }));
    try {
      d = await raceAbort(asked, budget.signal);
    } catch (e) {
      release();
      return failure('error', `the control plane's check before the call failed: ${message(e)}`);
    }
    if (d === 'aborted') {
      // The answer may still come (a yes may have recorded the call in flight): the call is not sent, so say so if it does.
      release();
      asked.then((v) => { if (v?.ok) notSent(budget, callId); }, () => undefined);
      return { ok: false, outcome: budget.aborted()! };
    }
    if (!d.v?.ok) {
      release();
      const v = d.v;
      return failure('not_permitted', `the control plane refused the call: ${v && 'reason' in v ? v.reason : 'no answer'}`);
    }
    saidYes = true;
  }
  const again = budget.aborted() ?? budget.halted;
  if (again) {
    release();
    if (saidYes) notSent(budget, callId);
    return { ok: false, outcome: again };
  }

  // 9. send
  const round = budget.open();
  const base = { callId, round, model: pricing.apiModel, promptTokens: prompt, promptBoundTokens: bound, maxOutputTokens: maxOut, priceKey: tier.priceKey, worstCaseMicros };
  const unknown = (requestId: string | null): CallRecord => ({ ...base, usage: null, nonTokenCosts: [], exactCost: worstExact.toString(), costMicros: worstCaseMicros, providerRequestId: requestId });
  const sent: SentModelCall = { ...request, maxOutputTokens: maxOut };
  let got: { v: ModelReply } | 'aborted';
  try {
    got = await raceAbort(Promise.resolve().then(() => client.send(sent, budget.signal)), budget.signal);
  } catch (e) {
    // the provider's answer is unknown: assume it billed the most it could
    release();
    budget.add(unknown(requestIdOf(e)), charged);
    return failure('error', `the model call failed: ${message(e)}`);
  }
  if (got === 'aborted') {
    release();
    budget.add(unknown(null), charged);
    return { ok: false, outcome: budget.aborted()! };
  }

  // 10. record. Reading the reply can throw (a getter, a usage whose cost is past a safe integer of micros): then the
  // sent call is recorded at its worst case and the run ends as a failure (G6), never thrown, never left unrecorded.
  release();
  let requestId: string | null = null;
  let record: CallRecord;
  let reply: ModelReply;
  let usage: CallUsage | null;
  let nonTokenCosts: NonTokenCost[];
  try {
    reply = got.v;
    requestId = typeof reply?.requestId === 'string' && reply.requestId ? reply.requestId : null;
    usage = readReportedUsage(reply?.usage, pricing);
    nonTokenCosts = Array.isArray(reply?.nonTokenCosts) ? [...reply.nonTokenCosts] : [];
    if (!usage) {
      let shown: string;
      try { shown = JSON.stringify(reply?.usage) ?? String(reply?.usage); } catch { shown = 'unprintable'; }
      budget.add(unknown(requestId), charged);
      return failure('error', `the provider's usage could not be read (${shown.slice(0, 200)}); the call is recorded at its worst case`);
    }
    const billedTier = tierForPrompt(pricing, promptTokensOf(usage));
    const exact = callCostExact(usage, billedTier.prices);
    record = {
      ...base, priceKey: billedTier.priceKey, usage, nonTokenCosts, exactCost: exact.toString(), costMicros: ceilMicros(exact), providerRequestId: requestId,
    };
  } catch (e) {
    budget.add(unknown(requestId), charged);
    const outcome: RunOutcome = { kind: 'failure', cause: 'error', message: `the provider's reply could not be read (${message(e).slice(0, 200)}); the call is recorded at its worst case` };
    budget.halt(outcome);
    return { ok: false, outcome };
  }
  const billedPrompt = promptTokensOf(usage);
  budget.add(record);
  if (billedPrompt > prompt || usage.outputTokens > maxOut || nonTokenCosts.length) {
    const outcome: RunOutcome = {
      kind: 'failure', cause: 'count_mismatch',
      message: `the provider billed ${billedPrompt} prompt and ${usage.outputTokens} output tokens${nonTokenCosts.length ? ' and a non-token cost' : ''}; ${prompt} and at most ${maxOut} were allowed`,
    };
    budget.halt(outcome);
    return { ok: false, outcome };
  }
  return { ok: true, reply: { ...reply, usage }, record };
}
