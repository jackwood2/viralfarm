// Verifier (phase 3) attacks on the agent's model-call gate (REQ-TECH-52, REQ-TECH-53, REQ-PROD-44, REQ-PROD-48).
// A test whose title starts with FAULT fails now, for the reason in its title, and stays failing until the code is
// fixed. The rest pass and stay as coverage (several of them are what kills a mutant no Implementer test killed).
// Nothing here calls a provider or needs Docker or a database.
import { describe, it, expect } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  RunBudget, ScriptedRunner, gatedModelCall, loadAgentConfig, pricingForStage, worstCaseForStage, callsCostMicros,
  type CallUsage, type Ceilings, type ModelClient, type ModelCallRequest, type ModelReply, type SentModelCall,
} from '../lib/agent';
import { creditsFromMicros } from '../lib/ledger';

const req = (model: string): ModelCallRequest => ({ model, system: 's', messages: [{ role: 'user', content: [{ type: 'text', text: 'x' }] }], tools: [] });

/** A client whose prompt is `prompt` (split as given) and that writes `want` output tokens (capped at the limit unless `overrun`). */
function client(o: {
  prompt: Omit<CallUsage, 'outputTokens'>; count?: (truth: number) => number | Promise<number>; want?: number; overrun?: number;
  delayMs?: number; sendError?: Error; rawUsage?: unknown;
}): ModelClient & { sent: SentModelCall[] } {
  const sent: SentModelCall[] = [];
  const truth = o.prompt.inputTokens + o.prompt.cacheReadTokens + o.prompt.cacheWrite5mTokens + o.prompt.cacheWrite1hTokens;
  return {
    sent,
    async countTokens() { return o.count ? o.count(truth) : truth; },
    async send(call, signal) {
      sent.push(call);
      if (o.delayMs) await new Promise<void>((res, rej) => { const t = setTimeout(res, o.delayMs); signal.addEventListener('abort', () => { clearTimeout(t); rej(new Error('aborted')); }); });
      if (o.sendError) throw o.sendError;
      const out = o.overrun !== undefined ? call.maxOutputTokens + o.overrun : Math.min(o.want ?? call.maxOutputTokens, call.maxOutputTokens);
      return { content: [{ type: 'text', text: 'ok' }], stopReason: 'end_turn', usage: (o.rawUsage ?? { ...o.prompt, outputTokens: out }) as CallUsage } satisfies ModelReply;
    },
  };
}
const P = (inputTokens: number, extra: Partial<Omit<CallUsage, 'outputTokens'>> = {}) => ({ inputTokens, cacheReadTokens: 0, cacheWrite5mTokens: 0, cacheWrite1hTokens: 0, ...extra });

function budgetFor(model: string, ceilings: Ceilings, extra: Partial<ConstructorParameters<typeof RunBudget>[0]> = {}) {
  const config = loadAgentConfig({ AGENT_MODEL: model });
  const pricing = pricingForStage('scene_code', config, ceilings);
  config.ceilings.scene_code = ceilings;
  const worst = worstCaseForStage('scene_code', config);
  return { budget: new RunBudget({ stage: 'scene_code', ceilings, pricing, ...extra }), pricing, worst };
}

describe('agent-verify2: faults in the gate', () => {
  // Rewritten in phase 4 (docs/verification/ledger-jobs-ops-agent-phase4-2026-12-04.md). The first assertion here was
  // `toEqual([9_000, 9_000])`: it recorded the fault (each call given everything left) as the expected outcome, so it
  // could only pass while P1 was present. Commit 17f5a73 holds a call's tokens when it is admitted: the first call
  // holds its 1,000-token prompt and 9,000 output tokens, which is the whole ceiling, so the second is refused at the
  // token ceiling and never sent. The two bound assertions below (the ones that state REQ-TECH-53) are unchanged.
  it('(was FAULT P1, fixed in 17f5a73) two model calls made at the same time through one run\'s gate are not both admitted against the same remaining budget', async () => {
    const ceilings = { maxRounds: 5, maxTokens: 10_000 };
    const { budget, worst } = budgetFor('claude-sonnet-5-5', ceilings);
    const c = client({ prompt: P(1_000), delayMs: 20 });
    // a runner that fans out two calls at once (parallel subagents, or a parallel review of two files)
    const [a, b] = await Promise.all([gatedModelCall(budget, c, req('claude-sonnet-5-5')), gatedModelCall(budget, c, req('claude-sonnet-5-5'))]);
    expect(c.sent.map((s) => s.maxOutputTokens)).toEqual([9_000]); // only the first is sent; it held the rest
    expect(a.ok).toBe(true);
    expect(b.ok).toBe(false); // what it is told is discussed in agent-verify3-gate (RISK: reported as ceiling_reached)
    expect(budget.tokensUsed, `tokens used ${budget.tokensUsed} against a ceiling of 10,000`).toBeLessThanOrEqual(10_000);
    expect(budget.spentMicros, `spent ${budget.spentMicros} against a reservation of ${worst}`).toBeLessThanOrEqual(worst);
  });

  it('FAULT REQ-TECH-53: a token count a few tokens under the billed prompt (the provider calls its count "an estimate") at the Haiku 5.5 tier line costs more than the reservation', async () => {
    // ceiling 100,000: the stage is reserved at Haiku's short-prompt price (worst 50,000 micros)
    const ceilings = { maxRounds: 1, maxTokens: 100_000 };
    const { budget, worst } = budgetFor('claude-haiku-5-5', ceilings);
    expect(worst).toBe(50_000);
    // the prompt is really 100,001 tokens (long tier); the count says 99,999 (short tier); the gate gives 1 output token
    const c = client({ prompt: P(100_001), count: (t) => t - 2 });
    const r = await gatedModelCall(budget, c, req('claude-haiku-5-5'));
    expect(r.ok).toBe(false); // caught after the fact as count_mismatch ...
    // ... but it was billed: 100,001 x $0.50 + 1 x $2.50 per MTok = 50,003 micros
    expect(budget.spentMicros, `spent ${budget.spentMicros}, reserved ${worst}`).toBeLessThanOrEqual(worst);
  });

  it('FAULT REQ-TECH-53: a provider reply whose usage cannot be read (the API documents cache_read_input_tokens as "number or null") makes the gate throw, and the call, which was sent and billed, is not recorded', async () => {
    const { budget } = budgetFor('claude-sonnet-5-5', { maxRounds: 1, maxTokens: 10_000 });
    const c = client({ prompt: P(1_000), rawUsage: { inputTokens: 1_000, outputTokens: 10, cacheReadTokens: null, cacheWrite5mTokens: 0, cacheWrite1hTokens: 0 } });
    let threw: unknown = null;
    try { await gatedModelCall(budget, c, req('claude-sonnet-5-5')); } catch (e) { threw = e; }
    expect(c.sent).toHaveLength(1);
    expect(budget.calls, 'the sent call is in the run\'s record (at its worst case, as for a call whose answer never came)').toHaveLength(1);
    expect(threw, 'reported as a failure, not thrown').toBeNull();
  });

  it('FAULT REQ-TECH-52: when the counting call fails, the run throws instead of ending in a failure (runner.ts: "Errors inside the run are reported as a failure, not thrown")', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'vf-agentv2-'));
    try {
      const r = new ScriptedRunner({ rounds: [{ usage: { inputTokens: 10, outputTokens: 10 } }], outcome: { kind: 'result', output: '' } }, {
        countTokens: () => { throw new Error('count_tokens: 529 overloaded'); },
      });
      const end = await r.run({ stage: 'timeline', workDir: dir, guide: { kind: 'text', text: '' }, ceilings: { maxRounds: 1, maxTokens: 1_000 } }).catch((e) => ({ thrown: String(e) }));
      expect(end).toMatchObject({ outcome: { kind: 'failure' } });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('FAULT REQ-TECH-52: resume state is trusted as given: a tampered roundsPlayed skips every round and the run ends in "result" with no model call', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'vf-agentv2-'));
    try {
      const script = { rounds: [{ usage: { outputTokens: 10 }, writes: { 'film.js': 'x' } }], outcome: { kind: 'result' as const, output: 'done' } };
      for (const data of [{ roundsPlayed: 99 }, { roundsPlayed: 'NaN' }]) {
        const r = new ScriptedRunner(script);
        const end = await r.run({ stage: 'scene_code', workDir: dir, guide: { kind: 'text', text: '' }, ceilings: { maxRounds: 3, maxTokens: 1_000 }, resume: { runner: 'scripted', version: 1, data } });
        expect(end.outcome.kind === 'result' && r.sent.length === 0, `resume ${JSON.stringify(data)}: ended ${end.outcome.kind} after ${r.sent.length} calls`).toBe(false);
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('agent-verify2: coverage the Implementer tests do not give', () => {
  it('the Haiku 5.5 tier line: a 100,000-token prompt is billed short, 100,001 long ("over 100,000"); a ceiling of 100,000 cannot send a 100,000 prompt; a ceiling of 100,001 is reserved long', async () => {
    const exact = budgetFor('claude-haiku-5-5', { maxRounds: 1, maxTokens: 100_001 });
    const r1 = await gatedModelCall(exact.budget, client({ prompt: P(100_000), want: 1 }), req('claude-haiku-5-5'));
    expect(r1.ok && r1.record.priceKey).toBe('claude-haiku-5-5');
    expect(r1.ok && r1.record.exactCost).toBe(String(100_000 * 100_000 + 1 * 500_000));
    expect(exact.worst).toBe(Math.ceil(100_001 * 2.5)); // reserved at the long tier's output rate
    const big = budgetFor('claude-haiku-5-5', { maxRounds: 1, maxTokens: 200_000 });
    const r2 = await gatedModelCall(big.budget, client({ prompt: P(100_001), want: 1 }), req('claude-haiku-5-5'));
    expect(r2.ok && r2.record.priceKey).toBe('claude-haiku-5-5-long-prompt');
    const small = budgetFor('claude-haiku-5-5', { maxRounds: 1, maxTokens: 100_000 });
    const c3 = client({ prompt: P(100_000) });
    const r3 = await gatedModelCall(small.budget, c3, req('claude-haiku-5-5'));
    expect(r3).toEqual({ ok: false, outcome: { kind: 'ceiling_reached', ceiling: 'tokens' } });
    expect(c3.sent).toHaveLength(0);
  });

  it('a prompt that is all 1-hour cache writes is checked at the 1-hour rate, the dearest prompt rate', async () => {
    const intents: number[] = [];
    const { budget } = budgetFor('claude-opus-5-5', { maxRounds: 1, maxTokens: 10_000 }, { beforePaidCall: (i) => { intents.push(i.worstCaseMicros); return { ok: true }; } });
    const r = await gatedModelCall(budget, client({ prompt: P(0, { cacheWrite1hTokens: 4_000 }), want: 10 }), req('claude-opus-5-5'));
    expect(intents).toEqual([4_000 * 8 + 6_000 * 20]); // Opus 5.5: $8 1h write, $20 out
    expect(r.ok && r.record.exactCost).toBe(String(4_000 * 8_000_000 + 10 * 20_000_000));
  });

  it('a provider that bills more output than the limit it was given is caught as count_mismatch and recorded as billed', async () => {
    const { budget } = budgetFor('claude-sonnet-5-5', { maxRounds: 1, maxTokens: 10_000 });
    const r = await gatedModelCall(budget, client({ prompt: P(1_000), overrun: 5 }), req('claude-sonnet-5-5'));
    expect(r).toMatchObject({ ok: false, outcome: { kind: 'failure', cause: 'count_mismatch' } });
    expect(budget.calls[0].usage!.outputTokens).toBe(9_005);
  });

  it('a send that errors is recorded at the call\'s worst case (the provider may have billed it); a stop during the count sends nothing and records nothing', async () => {
    const { budget } = budgetFor('claude-sonnet-5-5', { maxRounds: 1, maxTokens: 10_000 });
    const r = await gatedModelCall(budget, client({ prompt: P(1_000), sendError: new Error('socket hang up') }), req('claude-sonnet-5-5'));
    expect(r).toMatchObject({ ok: false, outcome: { kind: 'failure', cause: 'error' } });
    expect(budget.calls).toHaveLength(1);
    expect(budget.calls[0].usage).toBeNull();
    expect(budget.calls[0].costMicros).toBe(1_000 * 4 + 9_000 * 10);
    const ac = new AbortController();
    const b2 = budgetFor('claude-sonnet-5-5', { maxRounds: 1, maxTokens: 10_000 }, { signal: ac.signal }).budget;
    const c2 = client({ prompt: P(1_000), count: () => new Promise((res) => { setTimeout(() => res(1_000), 50); ac.abort('lost'); }) });
    const r2 = await gatedModelCall(b2, c2, req('claude-sonnet-5-5'));
    expect(r2).toMatchObject({ ok: false, outcome: { kind: 'failure', cause: 'aborted' } });
    expect(c2.sent).toHaveLength(0);
    expect(b2.calls).toHaveLength(0);
  });

  it('a stop that comes while the control plane is being asked: the call is not sent', async () => {
    const ac = new AbortController();
    const { budget } = budgetFor('claude-sonnet-5-5', { maxRounds: 1, maxTokens: 10_000 }, { signal: ac.signal, beforePaidCall: () => { ac.abort('lost'); return { ok: true }; } });
    const c = client({ prompt: P(100) });
    const r = await gatedModelCall(budget, c, req('claude-sonnet-5-5'));
    expect(r).toMatchObject({ ok: false, outcome: { kind: 'failure', cause: 'aborted' } });
    expect(c.sent).toHaveLength(0);
  });

  it('the output limit is clamped to what is left of the context window (evidence 1.2: 1M) when the token ceiling is larger', async () => {
    const { budget } = budgetFor('claude-sonnet-5-5', { maxRounds: 1, maxTokens: 2_000_000 });
    const c = client({ prompt: P(950_000), want: 1 });
    await gatedModelCall(budget, c, req('claude-sonnet-5-5'));
    expect(c.sent[0].maxOutputTokens).toBe(50_000);
  });

  it('a mismatched call is priced at the tier of the prompt the provider billed, not the one counted', async () => {
    const { budget } = budgetFor('claude-haiku-5-5', { maxRounds: 1, maxTokens: 300_000 });
    await gatedModelCall(budget, client({ prompt: P(100_001), count: (t) => t - 2, want: 0 }), req('claude-haiku-5-5'));
    expect(budget.calls[0].priceKey).toBe('claude-haiku-5-5-long-prompt');
    expect(budget.calls[0].exactCost).toBe(String(100_001 * 500_000));
  });

  it('a call naming another model than the stage was priced for is refused before counting', async () => {
    const { budget } = budgetFor('claude-haiku-5-5', { maxRounds: 1, maxTokens: 10_000 });
    const c = client({ prompt: P(10) });
    await expect(gatedModelCall(budget, c, req('claude-fable-5-2'))).rejects.toThrow(/priced for/);
    expect(c.sent).toHaveLength(0);
  });

  it('rounding: costs are summed exactly and rounded up once; one micro of cost is one credit, never zero', () => {
    const calls = Array.from({ length: 3 }, () => ({ exactCost: '400000' })); // 0.4 micros each
    expect(callsCostMicros(calls)).toBe(2); // ceil(1.2), not 3 (3 x ceil(0.4)) and not 1
    expect(creditsFromMicros(1)).toBe(1);
    expect(creditsFromMicros(0)).toBe(0);
  });

  it('a seeded random sequence of calls, sent one after another, never passes the token ceiling or the reservation (500 runs, every model, counts at or above the truth)', async () => {
    let s = 0x5eed2;
    const rand = () => { s = (s + 0x6d2b79f5) | 0; let t = Math.imul(s ^ (s >>> 15), 1 | s); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
    const int = (lo: number, hi: number) => lo + Math.floor(rand() * (hi - lo + 1));
    const models = ['claude-fable-5-2', 'claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5', 'claude-haiku-5-5-long-prompt'];
    for (let i = 0; i < 500; i++) {
      const model = models[int(0, models.length - 1)];
      const ceilings = { maxRounds: 1, maxTokens: int(1, 2) === 1 ? int(1, 5_000) : int(90_000, 300_000) };
      const { budget, worst, pricing } = budgetFor(model, ceilings);
      for (let k = 0; k < int(1, 8); k++) {
        const split = P(int(0, 60_000), { cacheReadTokens: int(0, 60_000), cacheWrite5mTokens: int(0, 30_000), cacheWrite1hTokens: int(0, 30_000) });
        const r = await gatedModelCall(budget, client({ prompt: split, count: (t) => t + int(0, 3), want: int(0, 200_000) }), req(pricing.apiModel));
        if (!r.ok) break;
      }
      expect(budget.tokensUsed, `run ${i}`).toBeLessThanOrEqual(ceilings.maxTokens);
      expect(budget.spentMicros, `run ${i} ${model}`).toBeLessThanOrEqual(worst);
    }
  }, 60_000);
});
