// Verifier, phase 4 (docs/verification/ledger-jobs-ops-agent-phase4-2026-12-04.md): lib/agent after commit 17f5a73 (hold
// on admission, a margin on the provider's count, no unrecorded or thrown calls, validated resume, images, the gate's
// round ceiling). Attacked past the Implementer's tests: the hold under interleavings of every release path; the
// margin arithmetic and the tier choice at the boundaries; the "slack" argument in lib/agent/budget.ts's header, as a
// property over every price row the code carries, with counts under the billed prompt by up to the margin; hostile
// replies; resume state; image blocks; the round ceiling.
//
// Tests named FAULT fail now, for the reason in their title. Tests named RISK pass and record behaviour the report
// discusses. The rest pass. No provider is called; no database or Docker is needed.
import { describe, it, expect } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  RunBudget, ScriptedRunner, validateTimeline, gatedModelCall, loadAgentConfig, pricingForStage, worstCaseForPricing, inflatedCount, readReportedUsage,
  assertBoundableRequest, PRICE_TABLE_FROM_EVIDENCE,
  type CallUsage, type Ceilings, type ModelClient, type ModelCallRequest, type ModelReply, type SentModelCall, type StagePricing,
} from '../lib/agent';

const req = (model: string, extra: Partial<ModelCallRequest> = {}): ModelCallRequest => ({
  model, system: 's', messages: [{ role: 'user', content: [{ type: 'text', text: 'x' }] }], tools: [], ...extra,
});

function setup(model: string, ceilings: Ceilings, margin?: { ppm: number; tokens: number }) {
  const env: Record<string, string> = { AGENT_MODEL: model };
  if (margin) { env.AGENT_COUNT_MARGIN_PPM = String(margin.ppm); env.AGENT_COUNT_MARGIN_TOKENS = String(margin.tokens); }
  const config = loadAgentConfig(env);
  const pricing = pricingForStage('scene_code', config, ceilings);
  return { pricing, worst: worstCaseForPricing(ceilings, pricing) };
}

/** The budget's private holds (what calls in flight hold): both must be zero once every call has ended. */
const held = (b: RunBudget) => ({ tokens: (b as unknown as { heldTokens: number }).heldTokens, exact: (b as unknown as { heldExact: bigint }).heldExact });

/** The smallest count whose bound still covers `truth`: the provider's count as far under as the margin allows. */
function lowestCoveringCount(truth: number, pricing: StagePricing): number {
  const m = pricing.countMargin!;
  let lo = 0, hi = truth;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (inflatedCount(mid, m) >= truth) hi = mid; else lo = mid + 1;
  }
  return lo;
}

type Mode = 'ok' | 'throw' | 'unreadable' | 'lowCount';

/** A client driven per request by `plan`. */
function planClient(plan: Map<ModelCallRequest, { prompt: Omit<CallUsage, 'outputTokens'>; want: number; mode: Mode; delayMs: number }>, pricing: StagePricing) {
  const sent: SentModelCall[] = [];
  const find = (r: ModelCallRequest) => {
    for (const [k, v] of plan) if (k.messages === r.messages) return v;
    throw new Error('unknown request');
  };
  const client: ModelClient = {
    async countTokens(r) {
      const p = find(r);
      const truth = p.prompt.inputTokens + p.prompt.cacheReadTokens + p.prompt.cacheWrite5mTokens + p.prompt.cacheWrite1hTokens;
      await new Promise((res) => setTimeout(res, p.delayMs % 3));
      return p.mode === 'lowCount' ? lowestCoveringCount(truth, pricing) : truth;
    },
    async send(call) {
      sent.push(call);
      const p = find(call);
      await new Promise((res) => setTimeout(res, p.delayMs));
      if (p.mode === 'throw') throw Object.assign(new Error('overloaded'), { requestId: 'req_1' });
      const usage = p.mode === 'unreadable' ? { inputTokens: null, outputTokens: 1 } : { ...p.prompt, outputTokens: Math.min(p.want, call.maxOutputTokens) };
      return { content: [{ type: 'text', text: 'ok' }], stopReason: 'end_turn', usage: usage as CallUsage, requestId: 'req_x' } satisfies ModelReply;
    },
  };
  return { client, sent };
}

const MODELS = ['claude-fable-5-2', 'claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5', 'claude-haiku-5-5-long-prompt'];

describe('verify4: the hold on admission, under interleavings', () => {
  it('property, 1,500 seeded runs over every model and tier, margins from 0 to 300% plus 0 to 3,000 tokens, calls in parallel groups with every end (reply, send error, unreadable usage, refusal, control plane throwing, a count as low as the margin allows): money never passes the reservation, nothing stays held, the budget\'s books add up', async () => {
    let s = 20261204;
    const rnd = () => ((s = (s * 1103515245 + 12345) % 2147483648) / 2147483648);
    const int = (n: number) => Math.floor(rnd() * n);
    let mismatchRuns = 0, admitted = 0;
    for (let run = 0; run < 1500; run++) {
      const model = MODELS[int(MODELS.length)];
      const ceilings = { maxRounds: 1 + int(6), maxTokens: 1 + int(rnd() < 0.3 ? 250_000 : 20_000) };
      const margin = { ppm: [0, 20_000, 100_000, 1_500_000, 3_000_000][int(5)], tokens: [0, 0, 7, 3_000][int(4)] };
      const { pricing, worst } = setup(model, ceilings, margin);
      const plan = new Map<ModelCallRequest, { prompt: Omit<CallUsage, 'outputTokens'>; want: number; mode: Mode; delayMs: number }>();
      const { client, sent } = planClient(plan, pricing);
      const budget = new RunBudget({
        stage: 'scene_code', ceilings, pricing, reservationMicros: worst + (rnd() < 0.2 ? int(1000) : 0),
        beforePaidCall: () => {
          const pick = rnd();
          if (pick < 0.05) return { ok: false, reason: 'no' };
          if (pick < 0.08) throw new Error('control plane down');
          return pick < 0.5 ? Promise.resolve({ ok: true as const }) : { ok: true as const };
        },
      });
      const groups = 1 + int(4);
      let mismatch = false;
      for (let g = 0; g < groups; g++) {
        const n = 1 + int(4);
        const calls = Array.from({ length: n }, (_, j) => {
          const total = int(Math.max(1, Math.floor(ceilings.maxTokens / (1 + int(4)))));
          const a = int(total + 1), b = int(total - a + 1), c = int(total - a - b + 1);
          const prompt = { inputTokens: a, cacheWrite5mTokens: b, cacheWrite1hTokens: c, cacheReadTokens: total - a - b - c };
          const x = rnd();
          const mode: Mode = x < 0.65 ? 'ok' : x < 0.73 ? 'throw' : x < 0.8 ? 'unreadable' : x < 0.9 ? 'lowCount' : 'ok';
          const r = req(pricing.apiModel, { messages: [{ role: 'user', content: [{ type: 'text', text: `${run}.${g}.${j}` }] }] });
          plan.set(r, { prompt, want: int(ceilings.maxTokens + 1), mode, delayMs: int(4) });
          return gatedModelCall(budget, client, r);
        });
        const out = await Promise.all(calls);
        for (const o of out) {
          if (o.ok) admitted++;
          else if (o.outcome.kind === 'failure' && o.outcome.cause === 'count_mismatch') mismatch = true;
        }
      }
      if (mismatch) mismatchRuns++;
      const h = held(budget);
      const ctx = `run ${run}: ${model} ceiling ${ceilings.maxTokens} margin ${JSON.stringify(margin)} spent ${budget.spentMicros} reserved ${budget.reservationMicros} worst ${worst}`;
      expect(h, ctx).toEqual({ tokens: 0, exact: 0n });
      expect(budget.spentMicros, ctx).toBeLessThanOrEqual(budget.reservationMicros);
      expect(budget.tokensLeft, ctx).toBe(ceilings.maxTokens - budget.tokensUsed);
      if (!mismatch) expect(budget.tokensUsed, ctx).toBeLessThanOrEqual(ceilings.maxTokens);
      expect(sent.length, ctx).toBe(budget.calls.length);
    }
    console.log(`[agent-verify3] property: ${admitted} calls answered, ${mismatchRuns} runs with a count mismatch`);
    expect(mismatchRuns).toBeGreaterThan(50);
  }, 120_000);

  it('an abort while calls are in flight, while one waits on the control plane, and while one is counting: every sent call recorded at its worst case, nothing held, money inside the reservation', async () => {
    for (const model of MODELS) {
      // a ceiling large enough that each call's output limit is the model's own 128K, so all three are admitted at once
      const ceilings = { maxRounds: 3, maxTokens: 1_000_000 };
      const { pricing, worst } = setup(model, ceilings);
      const ac = new AbortController();
      let releaseCp: (() => void) | undefined;
      const plan = new Map<ModelCallRequest, { prompt: Omit<CallUsage, 'outputTokens'>; want: number; mode: Mode; delayMs: number }>();
      const { client, sent } = planClient(plan, pricing);
      const budget = new RunBudget({
        stage: 'scene_code', ceilings, pricing, signal: ac.signal,
        beforePaidCall: async (i) => {
          if (i.promptTokens === 2_000) await new Promise<void>((r) => (releaseCp = r));
          return { ok: true };
        },
      });
      const mk = (n: number, delayMs: number) => {
        const r = req(pricing.apiModel, { messages: [{ role: 'user', content: [{ type: 'text', text: `${model}${n}` }] }] });
        plan.set(r, { prompt: { inputTokens: n, cacheReadTokens: 0, cacheWrite5mTokens: 0, cacheWrite1hTokens: 0 }, want: 5_000, mode: 'ok', delayMs });
        return r;
      };
      const calls = [gatedModelCall(budget, client, mk(1_000, 50)), gatedModelCall(budget, client, mk(2_000, 0)), gatedModelCall(budget, client, mk(3_000, 50))];
      await new Promise((r) => setTimeout(r, 10));
      ac.abort('lost the claim');
      releaseCp?.();
      const out = await Promise.all(calls);
      expect(out.every((o) => !o.ok && o.outcome.kind === 'failure' && o.outcome.cause === 'aborted'), model).toBe(true);
      expect(held(budget)).toEqual({ tokens: 0, exact: 0n });
      expect(budget.calls.length).toBe(sent.length);
      expect(budget.calls.every((c) => c.usage === null && c.costMicros === c.worstCaseMicros)).toBe(true);
      expect(budget.spentMicros).toBeLessThanOrEqual(worst);
    }
  });

  // REQ-TECH-52: a runner honours the run's signal. The gate races the count and the send against the signal, but it
  // awaits the control plane's beforePaidCall with no race: a check that never answers keeps the gate (and the run)
  // waiting after the signal has fired, with the call's share still held.
  it('FAULT (low): an abort while the control plane\'s check before a call never answers leaves the gate waiting for ever', async () => {
    const ceilings = { maxRounds: 1, maxTokens: 10_000 };
    const { pricing } = setup('claude-sonnet-5-5', ceilings);
    const ac = new AbortController();
    const budget = new RunBudget({ stage: 'scene_code', ceilings, pricing, signal: ac.signal, beforePaidCall: () => new Promise(() => {}) });
    const plan = new Map();
    const { client } = planClient(plan, pricing);
    const r = req(pricing.apiModel);
    plan.set(r, { prompt: { inputTokens: 100, cacheReadTokens: 0, cacheWrite5mTokens: 0, cacheWrite1hTokens: 0 }, want: 10, mode: 'ok', delayMs: 0 });
    const call = gatedModelCall(budget, client, r);
    await new Promise((res) => setTimeout(res, 20));
    ac.abort('lost the claim');
    const outcome = await Promise.race([call.then((o) => (o.ok ? 'sent' : o.outcome.kind)), new Promise<string>((res) => setTimeout(() => res('still waiting 1 s after the abort'), 1000))]);
    expect(outcome).toBe('failure');
  });
});

describe('verify4: what a second concurrent call is told', () => {
  // The hold gives the first call every token left (its output limit is clamped only by what is left, the model's
  // own limit, the context window and the money), so a second call made at the same time is refused, and the outcome
  // it gets is `ceiling_reached: tokens`, though the ceiling has not been reached: 1,000 tokens of 10,000 were billed.
  // A runner that fans out ends its run "at the ceiling" with most of the budget unused.
  it('RISK: a call refused because another call in flight holds the rest is reported as ceiling_reached, and the run ends there with most of its tokens unused', async () => {
    const ceilings = { maxRounds: 5, maxTokens: 10_000 };
    const { pricing } = setup('claude-sonnet-5-5', ceilings);
    const b = new RunBudget({ stage: 'scene_code', ceilings, pricing });
    const client: ModelClient = {
      async countTokens() { return 1_000; },
      async send() { await new Promise((r) => setTimeout(r, 10)); return { content: [], stopReason: 'end_turn', usage: { inputTokens: 1_000, outputTokens: 50, cacheReadTokens: 0, cacheWrite5mTokens: 0, cacheWrite1hTokens: 0 } }; },
    };
    const [x, y] = await Promise.all([gatedModelCall(b, client, req(pricing.apiModel)), gatedModelCall(b, client, req(pricing.apiModel))]);
    expect(x.ok).toBe(true);
    expect(y).toEqual({ ok: false, outcome: { kind: 'ceiling_reached', ceiling: 'tokens' } });
    expect(b.tokensUsed).toBe(1_050);
  });
});

describe('verify4: the count margin and the tier at the boundaries', () => {
  it('inflatedCount: exact integer rounding at 0, 1, the Haiku line and the safe-integer edge', () => {
    const m = { ppm: 20_000, tokens: 0 };
    expect(inflatedCount(0, m)).toBe(0);
    expect(inflatedCount(1, m)).toBe(2); // ceil(1.02)
    expect(inflatedCount(50, m)).toBe(51);
    expect(inflatedCount(98_039, m)).toBe(100_000);
    expect(inflatedCount(98_040, m)).toBe(100_001);
    expect(inflatedCount(100, { ppm: 0, tokens: 5 })).toBe(105);
    expect(() => inflatedCount(Number.MAX_SAFE_INTEGER, m)).toThrow(RangeError);
  });

  it('Haiku, ceiling 100,000 (short tier only): a count of 98,039 is admitted at the short tier; 98,040 is refused at the token ceiling, never sent', async () => {
    const ceilings = { maxRounds: 2, maxTokens: 100_000 };
    const { pricing, worst } = setup('claude-haiku-5-5', ceilings);
    expect(pricing.reachableTiers).toEqual(['claude-haiku-5-5']);
    for (const [count, ok] of [[98_039, true], [98_040, false]] as const) {
      const b = new RunBudget({ stage: 'scene_code', ceilings, pricing });
      const plan = new Map();
      const { client, sent } = planClient(plan, pricing);
      const r = req(pricing.apiModel);
      plan.set(r, { prompt: { inputTokens: count, cacheReadTokens: 0, cacheWrite5mTokens: 0, cacheWrite1hTokens: 0 }, want: 1, mode: 'ok', delayMs: 0 });
      const o = await gatedModelCall(b, client, r);
      expect(o.ok, `count ${count}`).toBe(ok);
      if (!ok) { expect(o).toEqual({ ok: false, outcome: { kind: 'ceiling_reached', ceiling: 'tokens' } }); expect(sent).toHaveLength(0); }
      expect(b.spentMicros).toBeLessThanOrEqual(worst);
    }
  });

  it('Haiku, ceiling 200,000: a prompt counted 98,040 that is really 100,001 (inside the 2% margin) is billed long; the run ends count_mismatch and the money stays inside the reservation', async () => {
    const ceilings = { maxRounds: 1, maxTokens: 200_000 };
    const { pricing, worst } = setup('claude-haiku-5-5', ceilings);
    const b = new RunBudget({ stage: 'scene_code', ceilings, pricing });
    const client: ModelClient & { sent: SentModelCall[] } = {
      sent: [],
      async countTokens() { return 98_040; },
      async send(call) { this.sent.push(call); return { content: [], stopReason: 'end_turn', usage: { inputTokens: 0, cacheWrite1hTokens: 100_001, cacheReadTokens: 0, cacheWrite5mTokens: 0, outputTokens: call.maxOutputTokens } }; },
    };
    const o = await gatedModelCall(b, client, req(pricing.apiModel));
    expect(o.ok).toBe(false);
    expect(b.calls[0].priceKey).toBe('claude-haiku-5-5-long-prompt');
    expect(b.spentMicros).toBeLessThanOrEqual(worst);
    expect(held(b)).toEqual({ tokens: 0, exact: 0n });
  });

  it('where the reservation has no slack for the margin (a fixed margin of 3,000 tokens on a 100-token count), the output limit is taken from the bound: a prompt billed at the bound still keeps the money inside the reservation (mutant B9)', async () => {
    const ceilings = { maxRounds: 1, maxTokens: 10_000 };
    const { pricing, worst } = setup('claude-sonnet-5-5', ceilings, { ppm: 0, tokens: 3_000 });
    const b = new RunBudget({ stage: 'scene_code', ceilings, pricing });
    const client: ModelClient & { sent: SentModelCall[] } = {
      sent: [],
      async countTokens() { return 100; },
      async send(c) { this.sent.push(c); return { content: [], stopReason: 'end_turn', usage: { inputTokens: 0, cacheWrite1hTokens: 3_100, cacheReadTokens: 0, cacheWrite5mTokens: 0, outputTokens: c.maxOutputTokens } }; },
    };
    await gatedModelCall(b, client, req(pricing.apiModel));
    expect(client.sent[0].maxOutputTokens).toBe(10_000 - 3_100);
    expect(b.spentMicros).toBeLessThanOrEqual(worst);
  });

  it('the header\'s claim "every prompt rate is at most 0.4 of the output rate" holds for every price row in the table (so the slack covers margins up to 150%)', () => {
    for (const [k, p] of Object.entries(PRICE_TABLE_FROM_EVIDENCE)) {
      const prompt = Math.max(p.inputMicrosPerMTok, p.cacheWrite5mMicrosPerMTok, p.cacheWrite1hMicrosPerMTok, p.cacheReadMicrosPerMTok);
      expect(prompt * 10, k).toBeLessThanOrEqual(p.outputMicrosPerMTok * 4);
    }
  });
});

describe('verify4: hostile replies and readReportedUsage', () => {
  it('readReportedUsage returns null (never throws, never a wrong number) for every malformed shape tried', () => {
    const { pricing } = setup('claude-sonnet-5-5', { maxRounds: 1, maxTokens: 1000 });
    const bad: unknown[] = [
      null, undefined, 5, 'x', [], [1, 2], { inputTokens: 1 }, { outputTokens: 1 }, { inputTokens: -1, outputTokens: 1 },
      { inputTokens: 1.5, outputTokens: 1 }, { inputTokens: NaN, outputTokens: 1 }, { inputTokens: Infinity, outputTokens: 1 },
      { inputTokens: '1', outputTokens: 1 }, { inputTokens: 1n, outputTokens: 1 }, { inputTokens: 1, outputTokens: 1, cacheReadTokens: -1 },
      { inputTokens: 1, outputTokens: 1, cacheWriteUnsplitTokens: 0.5 }, { inputTokens: Number.MAX_SAFE_INTEGER, outputTokens: 1 },
      { inputTokens: 1, outputTokens: 1, cacheWrite1hTokens: '2' }, Object.assign(Object.create(null), { inputTokens: 1 }),
    ];
    for (const b of bad) expect(readReportedUsage(b, pricing), String(JSON.stringify(b, (_, v) => (typeof v === 'bigint' ? `${v}n` : v)))).toBeNull();
    expect(readReportedUsage({ inputTokens: 1, outputTokens: 2, cacheReadTokens: null, cacheWrite5mTokens: undefined, cacheWrite1hTokens: null, cacheWriteUnsplitTokens: 3 }, pricing))
      .toEqual({ inputTokens: 1, outputTokens: 2, cacheReadTokens: 0, cacheWrite5mTokens: 0, cacheWrite1hTokens: 3 });
  });

  it('cache writes with no duration at the Haiku line are priced at the tier the whole prompt reaches', () => {
    const { pricing } = setup('claude-haiku-5-5', { maxRounds: 1, maxTokens: 300_000 });
    const u = readReportedUsage({ inputTokens: 99_999, outputTokens: 0, cacheWriteUnsplitTokens: 2 }, pricing)!;
    expect(u.cacheWrite1hTokens).toBe(2);
  });

  // budget.ts's header: "Every error after step 2 is returned as a failure outcome, never thrown". The send has
  // happened (and may be billed); then reading the reply throws: a reply whose `usage` is a getter that throws, or a
  // usage that is readable but whose cost does not fit a safe integer of micros (ceilMicros throws). In both the
  // gate throws, the call is in neither `calls` nor the money, and the hold has already been released.
  it('FAULT (low): a reply that throws when read, or reports a usage whose cost is past a safe integer of micros, makes the gate throw and the sent call is not recorded', async () => {
    const { pricing } = setup('claude-sonnet-5-5', { maxRounds: 1, maxTokens: 10_000 });
    const replies: (() => ModelReply)[] = [
      () => ({ content: [], stopReason: 'end_turn', get usage(): CallUsage { throw new Error('getter'); } }) as ModelReply,
      () => ({ content: [], stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 1e15, cacheReadTokens: 0, cacheWrite5mTokens: 0, cacheWrite1hTokens: 0 } }),
    ];
    const lost: string[] = [];
    for (const [i, reply] of replies.entries()) {
      const b = new RunBudget({ stage: 'scene_code', ceilings: { maxRounds: 1, maxTokens: 10_000 }, pricing });
      let sent = 0;
      const client: ModelClient = { async countTokens() { return 10; }, async send() { sent++; return reply(); } };
      let threw = false;
      try { await gatedModelCall(b, client, req(pricing.apiModel)); } catch { threw = true; }
      if (threw || b.calls.length !== sent) lost.push(`reply ${i}: threw ${threw}, sent ${sent}, recorded ${b.calls.length}`);
    }
    expect(lost).toEqual([]);
  });
});

describe('verify4: resume state (P5)', () => {
  const script = { rounds: [{ usage: { inputTokens: 10, outputTokens: 10 } }, { usage: { inputTokens: 10, outputTokens: 10 } }], outcome: { kind: 'result' as const, output: 'done' } };
  const run = async (resume: unknown) => {
    const dir = await mkdtemp(join(tmpdir(), 'vf-agentv3-'));
    try {
      const r = new ScriptedRunner(script);
      const end = await r.run({ stage: 'scene_code', workDir: dir, guide: { kind: 'text', text: '' }, ceilings: { maxRounds: 3, maxTokens: 10_000 }, resume: resume as never });
      return { end, sent: r.sent.length };
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  };
  const model = loadAgentConfig({}).model;
  const good = (data: Record<string, unknown>) => ({ runner: 'scripted', version: 2, data: { roundsPlayed: 1, stage: 'scene_code', model, ...data } });

  it('every malformed state is refused as invalid_resume before any call', async () => {
    const bads: unknown[] = [
      null, 'x', [], {}, { runner: 'scripted', version: 2 }, { ...good({}), extra: 1 }, { ...good({}), version: 1 }, { ...good({}), runner: 'claude' },
      good({ roundsPlayed: -1 }), good({ roundsPlayed: 1.5 }), good({ roundsPlayed: '1' }), good({ roundsPlayed: 3 }), good({ roundsPlayed: 1e300 }),
      good({ roundsPlayed: NaN }), good({ stage: 'timeline' }), good({ model: 'claude-opus-4' }), good({ extra: true }),
      { runner: 'scripted', version: 2, data: [] }, JSON.parse(`{"runner":"scripted","version":2,"data":{"roundsPlayed":1,"stage":"scene_code","model":"${model}","__proto__":{"x":1}}}`),
    ];
    for (const b of bads) {
      const { end, sent } = await run(b);
      expect(end.outcome, JSON.stringify(b)).toMatchObject({ kind: 'failure', cause: 'invalid_resume' });
      expect(sent).toBe(0);
    }
  });

  it('RISK: a well-formed state is trusted as to how much was done: one claiming every round played ends in "result" with no call (no integrity check of what produced it)', async () => {
    const { end, sent } = await run(good({ roundsPlayed: 2 }));
    expect(end.outcome.kind).toBe('result');
    expect(sent).toBe(0);
  });
});

describe('verify4: image blocks (I1)', () => {
  const img = (data: string, mediaType = 'image/png', extra: Record<string, unknown> = {}) =>
    ({ model: 'm', system: '', tools: [], messages: [{ role: 'user', content: [{ type: 'image', source: { type: 'base64', mediaType, data, ...extra } }] }] });
  it('only base64, only the four media types, only in a user message, only well-formed base64; no url or file source; a large image is accepted (it is counted)', () => {
    expect(() => assertBoundableRequest(img('iVBORw0KGgo='))).not.toThrow();
    expect(() => assertBoundableRequest(img('AAAA'.repeat(2_000_000)))).not.toThrow();
    for (const d of ['', 'A', 'AB=', 'A===', '====', 'AB=C', 'AB C', 'AB\nCD==', 'ÀBCD', 'AB-_', 'ABC=D===']) expect(() => assertBoundableRequest(img(d)), JSON.stringify(d)).toThrow();
    for (const mt of ['image/svg+xml', 'application/pdf', 'IMAGE/PNG', '']) expect(() => assertBoundableRequest(img('AAAA', mt)), mt).toThrow();
    expect(() => assertBoundableRequest(img('AAAA', 'image/png', { url: 'https://x' }))).toThrow();
    expect(() => assertBoundableRequest({ model: 'm', system: '', tools: [], messages: [{ role: 'user', content: [{ type: 'image', source: { type: 'url', mediaType: 'image/png', data: 'AAAA' } }] }] })).toThrow();
    expect(() => assertBoundableRequest({ model: 'm', system: '', tools: [], messages: [{ role: 'user', content: [{ type: 'image', source: { type: 'url', url: 'https://x' } }] }] })).toThrow();
    expect(() => assertBoundableRequest({ model: 'm', system: '', tools: [], messages: [{ role: 'user', content: [{ type: 'image', source: { type: 'file', fileId: 'f' } }] }] })).toThrow();
    expect(() => assertBoundableRequest({ model: 'm', system: '', tools: [], messages: [{ role: 'assistant', content: [{ type: 'image', source: { type: 'base64', mediaType: 'image/png', data: 'AAAA' } }] }] })).toThrow();
    expect(() => assertBoundableRequest({ model: 'm', system: '', tools: [], messages: [{ role: 'user', content: [{ type: 'document', source: { type: 'base64', mediaType: 'application/pdf', data: 'AAAA' } }] }] })).toThrow();
  });

  // request.ts: "assertBoundableRequest refuses at run time any other field at any level". The tool_result block's
  // `content` is typed `string` but not checked: a list of blocks of any shape inside it passes, including an image with
  // a url source and a document, the two things the image rule exists to keep out ("those sources could not be counted
  // and are refused"). A runner mapping the shape "field for field" would send them.
  it('FAULT (low): a tool_result whose content is a list of blocks (an image from a url, a document, an unknown field) passes the request check', () => {
    const tr = (content: unknown) => ({ model: 'm', system: '', tools: [], messages: [{ role: 'user', content: [{ type: 'tool_result', toolUseId: 't', content }] }] });
    const passed: string[] = [];
    for (const content of [
      [{ type: 'image', source: { type: 'url', url: 'https://example.com/x.png' } }],
      [{ type: 'document', source: { type: 'url', url: 'https://example.com/x.pdf' } }],
      { anything: true },
      42,
    ]) {
      try { assertBoundableRequest(tr(content)); passed.push(JSON.stringify(content)); } catch { /* refused, as it should be */ }
    }
    expect(passed).toEqual([]);
  });
});

describe('verify4: the gate\'s round ceiling (I3)', () => {
  it('a runner that marks rounds is stopped at the ceiling by the gate, even if it ignores beginRound\'s answer', async () => {
    const ceilings = { maxRounds: 2, maxTokens: 100_000 };
    const { pricing } = setup('claude-sonnet-5-5', ceilings);
    const b = new RunBudget({ stage: 'scene_code', ceilings, pricing });
    const client: ModelClient = { async countTokens() { return 10; }, async send(c) { return { content: [], stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: Math.min(5, c.maxOutputTokens), cacheReadTokens: 0, cacheWrite5mTokens: 0, cacheWrite1hTokens: 0 } }; } };
    const results: string[] = [];
    for (let i = 0; i < 4; i++) {
      b.beginRound(); // answer ignored
      const o = await gatedModelCall(b, client, req(pricing.apiModel));
      results.push(o.ok ? 'ok' : o.outcome.kind);
    }
    expect(results).toEqual(['ok', 'ok', 'ceiling_reached', 'ceiling_reached']);
  });

  it('RISK: a runner that never marks a round makes any number of calls in "round 1": the gate cannot see a round it is not told of', async () => {
    const ceilings = { maxRounds: 1, maxTokens: 1_000_000 };
    const { pricing } = setup('claude-sonnet-5-5', ceilings);
    const b = new RunBudget({ stage: 'scene_code', ceilings, pricing });
    const client: ModelClient = { async countTokens() { return 10; }, async send(c) { return { content: [], stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: Math.min(5, c.maxOutputTokens), cacheReadTokens: 0, cacheWrite5mTokens: 0, cacheWrite1hTokens: 0 } }; } };
    let ok = 0;
    for (let i = 0; i < 25; i++) if ((await gatedModelCall(b, client, req(pricing.apiModel))).ok) ok++;
    expect(ok).toBe(25);
    expect(b.usage.rounds).toBe(1);
  });
});

describe('verify4: smaller gaps mutation testing found', () => {
  it('a send that fails is counted against the token ceiling at its whole prompt plus its output limit (mutant B17)', async () => {
    const ceilings = { maxRounds: 1, maxTokens: 10_000 };
    const { pricing, worst } = setup('claude-sonnet-5-5', ceilings);
    const b = new RunBudget({ stage: 'scene_code', ceilings, pricing });
    const client: ModelClient = { async countTokens() { return 1_000; }, async send() { throw new Error('connection reset'); } };
    const o = await gatedModelCall(b, client, req(pricing.apiModel));
    expect(o.ok).toBe(false);
    expect(b.calls).toHaveLength(1);
    expect(b.tokensUsed).toBe(1_000 + b.calls[0].maxOutputTokens);
    expect(b.tokensUsed).toBe(10_000);
    expect(b.spentMicros).toBeLessThanOrEqual(worst);
  });

  it('a call whose count comes back after another call halted the budget never reaches the control plane (mutant B14)', async () => {
    const ceilings = { maxRounds: 1, maxTokens: 1_000_000 };
    const { pricing } = setup('claude-sonnet-5-5', ceilings);
    const asked: number[] = [];
    const b = new RunBudget({ stage: 'scene_code', ceilings, pricing, beforePaidCall: (i) => { asked.push(i.promptTokens); return { ok: true }; } });
    const client: ModelClient = {
      async countTokens(r) {
        const slow = (r.messages[0].content[0] as { text: string }).text === 'slow';
        if (slow) await new Promise((res) => setTimeout(res, 50));
        return slow ? 500 : 100; // the fast one is counted low: the provider bills 200
      },
      async send(c) { return { content: [], stopReason: 'end_turn', usage: { inputTokens: c.messages[0].content[0].type === 'text' && (c.messages[0].content[0] as { text: string }).text === 'slow' ? 500 : 200, outputTokens: 1, cacheReadTokens: 0, cacheWrite5mTokens: 0, cacheWrite1hTokens: 0 } }; },
    };
    const mk = (text: string) => req(pricing.apiModel, { messages: [{ role: 'user', content: [{ type: 'text', text }] }] });
    const [fast, slow] = await Promise.all([gatedModelCall(b, client, mk('fast')), gatedModelCall(b, client, mk('slow'))]);
    expect(fast).toMatchObject({ ok: false, outcome: { cause: 'count_mismatch' } });
    expect(slow).toMatchObject({ ok: false, outcome: { cause: 'count_mismatch' } });
    expect(asked).toEqual([100]);
  });

  it('timeline totals that are exact in tenths but not as float micros: 8.3 + 32.2 + 19.5 = 60 and 4.1 + 8.2 + 2.7 = 15 are accepted at the bounds (mutant B28)', () => {
    const beats = (xs: number[]) => xs.map((seconds, i) => ({ type: i === 0 ? 'hook' : i === xs.length - 1 ? 'cta' : 'body', text: 'x', seconds }));
    expect(validateTimeline(beats([8.3, 32.2, 19.5]), { minSeconds: 15, maxSeconds: 60 }).valid).toBe(true);
    expect(validateTimeline(beats([4.1, 8.2, 2.7]), { minSeconds: 15, maxSeconds: 60 }).valid).toBe(true);
  });

  it('RISK: lengths are compared after rounding each to the microsecond, so sub-microsecond excesses are accepted: 59.9999996 + 0.0000004 + 0.0000004 (0.4 microseconds over 60) passes', () => {
    const r = validateTimeline([{ type: 'hook', text: 'x', seconds: 59.9999996 }, { type: 'body', text: 'x', seconds: 0.0000004 }, { type: 'cta', text: 'x', seconds: 0.0000004 }], { minSeconds: 15, maxSeconds: 60 });
    expect(r.valid).toBe(true);
  });
});
