// The inner step of every run: one model call, inside the stage's ceilings and reservation (REQ-TECH-53,
// REQ-PROD-44, REQ-PROD-48). A runner (the real one and the scripted stand-in alike) makes a model call only
// through `gatedModelCall`, which, in this order:
//   1. stops if the run's signal has fired;
//   2. refuses a request that could ask for anything the worst case does not bound (./request.ts);
//   3. counts the prompt with the client's counting call, BEFORE sending it (a provider bills a whole prompt or none);
//   4. refuses the call if the prompt plus one output token does not fit what is left of the token ceiling
//      (the run ends `ceiling_reached: tokens`), or the model's context window;
//   5. prices the call at the tier its prompt falls in, clamps the output limit to what is left (of the token
//      ceiling, of the model's own output limit, of the reservation in money), and computes the call's own worst
//      case: prompt x the dearest rate a prompt token can be billed at (input, 5-minute or 1-hour cache write,
//      cache read) + output limit x the output rate;
//   6. checks that worst case fits what is left of the reservation, then asks the control plane (beforePaidCall)
//      and obeys a no;
//   7. sends it, with the output limit it computed, racing the signal;
//   8. records what the provider reports, every kind apart; a billed prompt larger than was counted, or more output
//      than the limit, ends the run as a `count_mismatch` failure (the bound rests on the count).
// So whatever sequence of calls a runner makes, its tokens never pass the ceiling and its cost never passes the
// reservation, which is at least the stage's worst case (./ceilings.ts).
import { assertBoundableRequest, type ContentBlock, type ModelCallRequest, type SentModelCall } from './request';
import {
  dearestReachableRate, highestPromptRateMicrosPerMTok, tierForPrompt, type ModelPrices, type StagePricing,
} from './prices';
import {
  assertValidCeilings, promptTokensOf,
  type AgentStage, type CallRecord, type CallUsage, type Ceilings, type NonTokenCost, type PaidCallDecision, type PaidCallIntent,
  type RunOutcome, type UsageReport,
} from './runner';
import { worstCaseLlmCostMicros } from '../ledger';

/** What the provider answered. */
export interface ModelReply {
  content: ContentBlock[];
  /** The provider's stop reason (e.g. end_turn, tool_use, max_tokens). */
  stopReason: string;
  usage: CallUsage;
  /** Always empty today (see ./request.ts). */
  nonTokenCosts?: NonTokenCost[];
}

/**
 * The provider, as a runner sees it. The real Claude runner implements this with the provider's token-counting
 * call and its message call; the stand-in with its script. Both must honour `signal`.
 */
export interface ModelClient {
  /** The prompt's size in tokens as the provider will bill it (every input kind, tools included). */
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

const ZERO: UsageReport = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, rounds: 0 };

/** One run's ceilings and reservation, and what it has used of them. */
export class RunBudget {
  readonly calls: CallRecord[] = [];
  readonly usage: UsageReport = { ...ZERO };
  readonly worstCaseMicros: number;
  readonly reservationMicros: number;
  readonly signal: AbortSignal;
  private spent = 0n;
  private roundPending = false;
  private tokens = 0;

  constructor(readonly opts: {
    stage: AgentStage;
    ceilings: Ceilings;
    pricing: StagePricing;
    reservationMicros?: number;
    beforePaidCall?: (call: PaidCallIntent) => PaidCallDecision | Promise<PaidCallDecision>;
    signal?: AbortSignal;
    onCall?: (call: CallRecord) => void;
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

  /** Tokens billed so far (every kind). */
  get tokensUsed(): number { return this.tokens; }
  get tokensLeft(): number { return this.opts.ceilings.maxTokens - this.tokens; }
  /** Spent so far, exact sum rounded up once. */
  get spentMicros(): number { return ceilMicros(this.spent); }

  /** Before a round: the round ceiling. The round is counted when its first call is sent (or at endRound if it makes none). */
  beginRound(): RunOutcome | null {
    if (this.usage.rounds >= this.opts.ceilings.maxRounds) return { kind: 'ceiling_reached', ceiling: 'rounds' };
    this.roundPending = true;
    return null;
  }

  endRound(): void {
    if (this.roundPending) this.usage.rounds += 1;
    this.roundPending = false;
  }

  aborted(): RunOutcome | null {
    return this.signal.aborted ? { kind: 'failure', cause: 'aborted', message: `the run was stopped: ${String(this.signal.reason ?? 'aborted')}` } : null;
  }

  /** @internal used by gatedModelCall */
  open(): number {
    if (this.roundPending) { this.usage.rounds += 1; this.roundPending = false; }
    return this.usage.rounds;
  }

  /** @internal used by gatedModelCall */
  add(record: CallRecord): void {
    this.spent += BigInt(record.exactCost);
    if (record.usage) {
      const u = record.usage;
      this.tokens += promptTokensOf(u) + u.outputTokens;
      this.usage.inputTokens += u.inputTokens;
      this.usage.outputTokens += u.outputTokens;
      this.usage.cacheReadTokens += u.cacheReadTokens;
      this.usage.cacheWriteTokens += u.cacheWrite5mTokens + u.cacheWrite1hTokens;
    } else {
      this.tokens += record.promptTokens + record.maxOutputTokens; // unknown: assume the call used all it was allowed
    }
    this.calls.push(record);
    this.opts.onCall?.(record);
  }

  /** @internal what is left of the reservation, exact */
  leftExact(): bigint {
    return BigInt(this.reservationMicros) * MILLION - this.spent;
  }
}

export type GatedCall =
  | { ok: true; reply: ModelReply; record: CallRecord }
  | { ok: false; outcome: RunOutcome };

function assertUsage(u: CallUsage): void {
  for (const k of ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWrite5mTokens', 'cacheWrite1hTokens'] as const) {
    if (!Number.isSafeInteger(u?.[k]) || u[k] < 0) throw new RangeError(`the provider's usage ${k} is not a whole, non-negative number`);
  }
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

/** One model call, gated as the file's header says. The only way a runner may call the model. */
export async function gatedModelCall(budget: RunBudget, client: ModelClient, request: ModelCallRequest): Promise<GatedCall> {
  const { pricing, stage } = budget.opts;
  const stop = budget.aborted();
  if (stop) return { ok: false, outcome: stop };
  assertBoundableRequest(request);
  if (request.model !== pricing.apiModel) throw new Error(`the request names model "${request.model}"; the stage was priced for "${pricing.apiModel}"`);

  // 3. the prompt's size, before sending
  const counted = await raceAbort(client.countTokens(request, budget.signal), budget.signal);
  if (counted === 'aborted') return { ok: false, outcome: budget.aborted()! };
  const prompt = counted.v;
  if (!Number.isSafeInteger(prompt) || prompt < 0) throw new RangeError(`the token count is not a whole, non-negative number: ${prompt}`);

  // 4. the token ceiling and the context window
  if (prompt + 1 > budget.tokensLeft) return { ok: false, outcome: { kind: 'ceiling_reached', ceiling: 'tokens' } };
  if (pricing.contextWindowTokens !== null && prompt + 1 > pricing.contextWindowTokens) {
    return { ok: false, outcome: { kind: 'failure', cause: 'error', message: `the prompt (${prompt} tokens) does not fit the model's context window (${pricing.contextWindowTokens})` } };
  }

  // 5. the tier, the output limit, the call's worst case
  const tier = tierForPrompt(pricing, prompt);
  if (!pricing.reachableTiers.includes(tier.priceKey)) return { ok: false, outcome: { kind: 'ceiling_reached', ceiling: 'tokens' } };
  const inRate = BigInt(highestPromptRateMicrosPerMTok(tier.prices));
  const outRate = BigInt(tier.prices.outputMicrosPerMTok);
  const promptExact = BigInt(prompt) * inRate;
  const left = budget.leftExact();
  let maxOut = budget.tokensLeft - prompt;
  if (pricing.maxOutputTokensPerCall !== null) maxOut = Math.min(maxOut, pricing.maxOutputTokensPerCall);
  if (pricing.contextWindowTokens !== null) maxOut = Math.min(maxOut, pricing.contextWindowTokens - prompt);
  if (outRate > 0n) {
    const byMoney = left < promptExact ? -1n : (left - promptExact) / outRate;
    if (byMoney < BigInt(maxOut)) maxOut = Number(byMoney);
  }
  const worstExact = promptExact + BigInt(Math.max(maxOut, 0)) * outRate;
  // 6. the reservation, then the control plane
  if (maxOut < 1 || worstExact > left) {
    return { ok: false, outcome: { kind: 'failure', cause: 'not_permitted', message: `the call's worst case does not fit what is left of the reservation (${budget.reservationMicros} micros)` } };
  }
  const worstCaseMicros = ceilMicros(worstExact);
  if (budget.opts.beforePaidCall) {
    const d = await budget.opts.beforePaidCall({
      stage, model: pricing.apiModel, priceKey: tier.priceKey, promptTokens: prompt, maxOutputTokens: maxOut, worstCaseMicros,
      spentMicros: budget.spentMicros, reservationMicros: budget.reservationMicros,
    });
    if (!d.ok) return { ok: false, outcome: { kind: 'failure', cause: 'not_permitted', message: `the control plane refused the call: ${d.reason}` } };
  }
  const again = budget.aborted();
  if (again) return { ok: false, outcome: again };

  // 7. send
  const round = budget.open();
  const base = { round, model: pricing.apiModel, promptTokens: prompt, maxOutputTokens: maxOut, priceKey: tier.priceKey, worstCaseMicros };
  const unknown = (): CallRecord => ({ ...base, usage: null, nonTokenCosts: [], exactCost: worstExact.toString(), costMicros: worstCaseMicros });
  const sent: SentModelCall = { ...request, maxOutputTokens: maxOut };
  let got: { v: ModelReply } | 'aborted';
  try {
    got = await raceAbort(client.send(sent, budget.signal), budget.signal);
  } catch (e) {
    // the provider's answer is unknown: assume it billed the most it could
    budget.add(unknown());
    return { ok: false, outcome: { kind: 'failure', cause: 'error', message: `the model call failed: ${e instanceof Error ? e.message : String(e)}` } };
  }
  if (got === 'aborted') {
    budget.add(unknown());
    return { ok: false, outcome: budget.aborted()! };
  }

  // 8. record
  const reply = got.v;
  assertUsage(reply.usage);
  const billedPrompt = promptTokensOf(reply.usage);
  const billedTier = tierForPrompt(pricing, billedPrompt);
  const exact = callCostExact(reply.usage, billedTier.prices);
  const record: CallRecord = {
    ...base, priceKey: billedTier.priceKey, usage: { ...reply.usage }, nonTokenCosts: reply.nonTokenCosts ?? [],
    exactCost: exact.toString(), costMicros: ceilMicros(exact),
  };
  budget.add(record);
  if (billedPrompt > prompt || reply.usage.outputTokens > maxOut || record.nonTokenCosts.length) {
    return {
      ok: false,
      outcome: {
        kind: 'failure', cause: 'count_mismatch',
        message: `the provider billed ${billedPrompt} prompt and ${reply.usage.outputTokens} output tokens${record.nonTokenCosts.length ? ' and a non-token cost' : ''}; ${prompt} and at most ${maxOut} were allowed`,
      },
    };
  }
  return { ok: true, reply, record };
}
