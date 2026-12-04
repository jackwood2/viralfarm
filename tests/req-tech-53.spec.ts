// REQ-TECH-53: the reservation for an agent stage equals the worst case computed from its ceilings
// and the price constants; a run reaching either ceiling stops there.
//
// Changed from the first Implementer's file (the interface changed, phase-2 faults N14 and N15): the token-ceiling
// test asserted that a round's prompt is cut short at the ceiling and billed in part, which no provider does; it
// now asserts the prompt is counted first and never sent. The 2,000-script test is replaced by one over many-call
// rounds, every token kind, every model and tier, random reservations and the control plane's check, priced here
// independently per call at the tier its prompt falls in. Every other test is as it was, with tests added.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { createLedgerTestDb, makeCreator, seeded, type LedgerTestDb } from './helpers/ledger-db';
import { reserve, creditsFromMicros } from '../lib/ledger';
import {
  AGENT_STAGES, HAIKU_5_5_SHORT_PROMPT_MAX_TOKENS, MODEL_LIMITS_FROM_EVIDENCE, PRICE_TABLE_FROM_EVIDENCE, PROMPT_TIERS_FROM_EVIDENCE,
  ScriptedRunner, loadAgentConfig, loadPriceTable, pricingForStage, promptTokensOf, totalTokens, worstCaseAgentStageCostMicros,
  worstCaseForStage, type AgentStage, type CallUsage, type Ceilings, type ModelPrices, type PaidCallIntent, type ScriptedCall, type ScriptedRound,
} from '../lib/agent';

let t: LedgerTestDb;
beforeAll(async () => (t = await createLedgerTestDb('tech53')));
afterAll(async () => t?.drop());

const SONNET = PRICE_TABLE_FROM_EVIDENCE['claude-sonnet-5-5'];

/** What a usage costs at the real per-kind rates, rounded up, computed here independently. */
function actualCostMicros(u: { inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number }, p: ModelPrices): number {
  const sum =
    BigInt(u.inputTokens) * BigInt(p.inputMicrosPerMTok) + BigInt(u.outputTokens) * BigInt(p.outputMicrosPerMTok) +
    BigInt(u.cacheReadTokens) * BigInt(p.cacheReadMicrosPerMTok) + BigInt(u.cacheWriteTokens) * BigInt(p.cacheWrite1hMicrosPerMTok);
  return Number((sum + 999_999n) / 1_000_000n);
}

describe('REQ-TECH-53 ceilings, worst case, reservation', () => {
  it('every agent stage has two ceilings from configuration, and the environment overrides the defaults', () => {
    const d = loadAgentConfig({});
    for (const s of AGENT_STAGES) {
      expect(Number.isSafeInteger(d.ceilings[s].maxRounds) && d.ceilings[s].maxRounds >= 1).toBe(true);
      expect(Number.isSafeInteger(d.ceilings[s].maxTokens) && d.ceilings[s].maxTokens >= 1).toBe(true);
    }
    const c = loadAgentConfig({ AGENT_SCENE_CODE_MAX_ROUNDS: '3', AGENT_SCENE_CODE_MAX_TOKENS: '12345', AGENT_MODEL: 'claude-opus-5-5' });
    expect(c.ceilings.scene_code).toEqual({ maxRounds: 3, maxTokens: 12345 });
    expect(c.ceilings.timeline).toEqual(d.ceilings.timeline);
    expect(c.model).toBe('claude-opus-5-5');
    expect(() => loadAgentConfig({ AGENT_CHECK_MAX_TOKENS: '1.5' })).toThrow(/AGENT_CHECK_MAX_TOKENS/);
    expect(() => loadAgentConfig({ AGENT_CHECK_MAX_ROUNDS: '0' })).toThrow();
  });

  it('price constants: each carries its evidence row, matches the evidence figures, and can be overridden', () => {
    for (const e of Object.values(PRICE_TABLE_FROM_EVIDENCE)) expect(e.evidenceRow).toMatch(/^1\.1, /);
    expect(SONNET).toMatchObject({ inputMicrosPerMTok: 2_000_000, outputMicrosPerMTok: 10_000_000, cacheReadMicrosPerMTok: 100_000, cacheWrite5mMicrosPerMTok: 2_500_000, cacheWrite1hMicrosPerMTok: 4_000_000 });
    expect(PRICE_TABLE_FROM_EVIDENCE['claude-fable-5-2']).toMatchObject({ inputMicrosPerMTok: 8_000_000, outputMicrosPerMTok: 40_000_000, cacheReadMicrosPerMTok: 200_000 });
    expect(PRICE_TABLE_FROM_EVIDENCE['claude-haiku-5-5'].cacheWrite5mMicrosPerMTok).toBe(125_000);
    const over = loadPriceTable({ PRICE_CLAUDE_SONNET_5_5_OUTPUT_MICROS_PER_MTOK: '12000000' });
    expect(over['claude-sonnet-5-5'].outputMicrosPerMTok).toBe(12_000_000);
    expect(over['claude-sonnet-5-5'].inputMicrosPerMTok).toBe(2_000_000);
    expect(over['claude-sonnet-5-5'].evidenceRow).toMatch(/overridden/);
    expect(() => loadPriceTable({ PRICE_CLAUDE_SONNET_5_5_OUTPUT_MICROS_PER_MTOK: '1.5' })).toThrow();
  });

  it('worst case: every token at the dearest rate, whole numbers, rounded up', () => {
    // Sonnet 5.5: dearest rate is output, $10 per million tokens.
    expect(worstCaseAgentStageCostMicros({ maxRounds: 4, maxTokens: 200_000 }, SONNET)).toBe(2_000_000); // $2.00
    expect(worstCaseAgentStageCostMicros({ maxRounds: 1, maxTokens: 1 }, SONNET)).toBe(10); // 10 micros, not 0
    expect(worstCaseAgentStageCostMicros({ maxRounds: 1, maxTokens: 3 }, PRICE_TABLE_FROM_EVIDENCE['claude-haiku-5-5'])).toBe(2); // 1.5 rounded up
    // Where a cache write is dearer than output the bound follows it.
    const odd: ModelPrices = { ...SONNET, cacheWrite1hMicrosPerMTok: 30_000_000 };
    expect(worstCaseAgentStageCostMicros({ maxRounds: 1, maxTokens: 1_000_000 }, odd)).toBe(30_000_000);
    // Rounds do not change it.
    expect(worstCaseAgentStageCostMicros({ maxRounds: 99, maxTokens: 200_000 }, SONNET)).toBe(2_000_000);
    // A stage of a configured agent.
    expect(worstCaseForStage('timeline', loadAgentConfig({ AGENT_TIMELINE_MAX_TOKENS: '100000' }))).toBe(1_000_000);
    expect(() => worstCaseForStage('timeline', loadAgentConfig({ AGENT_MODEL: 'no-such-model' }))).toThrow(/no prices/);
  });

  it('the reservation for an agent stage equals the computed worst case', async () => {
    const config = loadAgentConfig({ AGENT_SCENE_CODE_MAX_TOKENS: '137000', AGENT_SCENE_CODE_MAX_ROUNDS: '6' });
    const worst = worstCaseForStage('scene_code', config);
    expect(worst).toBe(1_370_000); // 137,000 tokens at $10 per million
    const { channelIds } = await makeCreator(t.pool, { manualCap: 1000 });
    const jobId = randomUUID();
    const r = await reserve(t.pool, { channelId: channelIds[0], capKind: 'manual', worstCaseCostMicros: worst, jobId, stage: 'scene_code' });
    expect(r.granted).toBe(true);
    const { rows } = await t.pool.query(`select credits::int as credits, state from reservations where job_id = $1 and stage = 'scene_code'`, [jobId]);
    expect(rows).toEqual([{ credits: creditsFromMicros(worst), state: 'open' }]);
    expect(rows[0].credits).toBe(137); // $1.37 at $0.01 a credit
  });

  it('a run reaching the round ceiling stops there, before starting another round', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'vf-agent-'));
    try {
      const rounds: ScriptedRound[] = Array.from({ length: 10 }, () => ({ usage: { outputTokens: 10 } }));
      const end = await new ScriptedRunner({ rounds, outcome: { kind: 'result', output: '' } }).run({
        stage: 'check', workDir: dir, guide: { kind: 'text', text: '' }, ceilings: { maxRounds: 4, maxTokens: 1_000_000 },
      });
      expect(end.outcome).toEqual({ kind: 'ceiling_reached', ceiling: 'rounds' });
      expect(end.usage.rounds).toBe(4);
      expect(end.usage.outputTokens).toBe(40);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('a run reaching the token ceiling stops there: a call whose counted prompt does not fit what is left is never sent, and nothing is billed for it', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'vf-agent-'));
    try {
      const rounds: ScriptedRound[] = [{ usage: { inputTokens: 600, outputTokens: 300 }, writes: { 'a.txt': 'kept' } }, { usage: { inputTokens: 500, outputTokens: 500 }, writes: { 'b.txt': 'cut' } }, { usage: { outputTokens: 5 } }];
      const runner = new ScriptedRunner({ rounds, outcome: { kind: 'result', output: '' } });
      const end = await runner.run({ stage: 'scene_code', workDir: dir, guide: { kind: 'text', text: '' }, ceilings: { maxRounds: 10, maxTokens: 1_200 } });
      expect(end.outcome).toEqual({ kind: 'ceiling_reached', ceiling: 'tokens' });
      // round 2's prompt (500) plus one output token does not fit the 300 left: it is not sent
      expect(runner.sent).toHaveLength(1);
      expect(totalTokens(end.usage)).toBe(900);
      expect(end.usage.rounds).toBe(1);
      expect((await readFile(join(dir, 'a.txt'))).toString()).toBe('kept');
      await expect(readFile(join(dir, 'b.txt'))).rejects.toThrow();
      // exactly at the ceiling on a round, with more rounds to go: stops before the next
      const exact = await new ScriptedRunner({ rounds: [{ usage: { outputTokens: 100 } }, { usage: { outputTokens: 1 } }], outcome: { kind: 'result', output: '' } }).run({
        stage: 'check', workDir: dir, guide: { kind: 'text', text: '' }, ceilings: { maxRounds: 10, maxTokens: 100 },
      });
      expect(exact.outcome).toEqual({ kind: 'ceiling_reached', ceiling: 'tokens' });
      expect(exact.usage.rounds).toBe(1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('the output limit given to each call is clamped to what is left of the ceiling and to the model\'s own limit; a call cut off at the ceiling ends the run there and writes nothing', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'vf-agent-'));
    try {
      const r = new ScriptedRunner({ rounds: [{ usage: { inputTokens: 1_000, outputTokens: 50_000 }, writes: { 'x.txt': 'x' } }, { usage: { outputTokens: 1 } }], outcome: { kind: 'result', output: '' } });
      const end = await r.run({ stage: 'check', workDir: dir, guide: { kind: 'text', text: '' }, ceilings: { maxRounds: 10, maxTokens: 5_000 } });
      expect(r.sent[0].maxOutputTokens).toBe(4_000);
      expect(end.usage).toMatchObject({ inputTokens: 1_000, outputTokens: 4_000 });
      expect(end.outcome).toEqual({ kind: 'ceiling_reached', ceiling: 'tokens' });
      await expect(readFile(join(dir, 'x.txt'))).rejects.toThrow();
      // evidence 1.2: 128K output per call; a big ceiling still hands a call at most that
      const big = new ScriptedRunner({ rounds: [{ usage: { inputTokens: 10, outputTokens: 500_000 } }], outcome: { kind: 'result', output: '' } });
      const e2 = await big.run({ stage: 'scene_code', workDir: dir, guide: { kind: 'text', text: '' }, ceilings: { maxRounds: 2, maxTokens: 400_000 } });
      expect(big.sent[0].maxOutputTokens).toBe(128_000);
      expect(e2.usage.outputTokens).toBe(128_000);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('a provider billing a larger prompt than was counted is caught and ends the run (the bound rests on the count)', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'vf-agent-'));
    try {
      const r = new ScriptedRunner({ rounds: [{ usage: { inputTokens: 1_000, outputTokens: 10 } }, { usage: { outputTokens: 10 } }] , outcome: { kind: 'result', output: '' } }, { countTokens: (_req, truth) => Math.floor(truth * 0.9) });
      const end = await r.run({ stage: 'check', workDir: dir, guide: { kind: 'text', text: '' }, ceilings: { maxRounds: 10, maxTokens: 100_000 } });
      expect(end.outcome).toMatchObject({ kind: 'failure', cause: 'count_mismatch' });
      expect(end.calls![0].usage!.inputTokens).toBe(1_000);   // recorded as billed, not as counted
      expect(r.sent).toHaveLength(1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('a reservation smaller than the worst case of the ceilings is refused before anything is sent', async () => {
    const r = new ScriptedRunner({ rounds: [{ usage: { outputTokens: 1 } }], outcome: { kind: 'result', output: '' } });
    const ceilings = { maxRounds: 1, maxTokens: 10_000 };
    const worst = worstCaseForStage('check', { ...loadAgentConfig({}), ceilings: { ...loadAgentConfig({}).ceilings, check: ceilings } });
    await expect(r.run({ stage: 'check', workDir: '.', guide: { kind: 'text', text: '' }, ceilings, reservationMicros: worst - 1 })).rejects.toThrow(/less than the stage's worst case/);
    expect(r.sent).toHaveLength(0);
  });

  it('price tiers and limits: the Haiku 5.5 long-prompt tier and the 128K/1M limits as the evidence gives them, each with its row', () => {
    // evidence 1.1 / 1.3: Haiku 5.5 "prompt up to 100,000 tokens" and "prompt over 100,000 tokens"
    expect(HAIKU_5_5_SHORT_PROMPT_MAX_TOKENS).toBe(100_000);
    expect(PROMPT_TIERS_FROM_EVIDENCE).toEqual({ 'claude-haiku-5-5': [{ priceKey: 'claude-haiku-5-5', maxPromptTokens: 100_000 }, { priceKey: 'claude-haiku-5-5-long-prompt', maxPromptTokens: null }] });
    expect(PRICE_TABLE_FROM_EVIDENCE['claude-haiku-5-5'].evidenceRow).toBe('1.1, Haiku 5.5, prompt up to 100,000 tokens');
    expect(PRICE_TABLE_FROM_EVIDENCE['claude-haiku-5-5-long-prompt'].evidenceRow).toBe('1.1, Haiku 5.5, prompt over 100,000 tokens');
    // evidence 1.2: "Fable 5.2, Opus 5.5, Sonnet 5.5, Haiku 5.5 | 1M tokens | 128K tokens"
    for (const m of ['claude-fable-5-2', 'claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5']) {
      expect(MODEL_LIMITS_FROM_EVIDENCE[m], m).toEqual({ maxOutputTokens: 128_000, contextWindowTokens: 1_000_000, evidenceRow: expect.stringMatching(/^1\.2, /) });
    }
  });

  it('worst case at the dearest tier the ceiling can reach (N14): a Haiku ceiling of at most 100,000 tokens at the short-prompt price, above it at the long-prompt price for every token', () => {
    const haiku = (maxTokens: number, model = 'claude-haiku-5-5') =>
      worstCaseForStage('scene_code', loadAgentConfig({ AGENT_MODEL: model, AGENT_SCENE_CODE_MAX_TOKENS: String(maxTokens) }));
    expect(haiku(100_000)).toBe(50_000);          // 100,000 at $0.50 (output, short tier)
    expect(haiku(100_001)).toBe(250_003);         // 100,001 at $2.50 (output, long tier), rounded up
    expect(haiku(400_000)).toBe(1_000_000);       // the default ceiling: $1.00
    expect(haiku(50_000, 'claude-haiku-5-5-long-prompt')).toBe(125_000); // the tier key reserves long whatever the ceiling
    expect(pricingForStage('scene_code', loadAgentConfig({ AGENT_MODEL: 'claude-haiku-5-5-long-prompt' })).apiModel).toBe('claude-haiku-5-5');
    // the N14 call: a 150,000-token prompt and 100,000 out, inside the 400,000 ceiling, billed at the long tier
    const L = PRICE_TABLE_FROM_EVIDENCE['claude-haiku-5-5-long-prompt'];
    expect(150_000 * L.inputMicrosPerMTok / 1e6 + 100_000 * L.outputMicrosPerMTok / 1e6).toBe(325_000);
    expect(haiku(400_000)).toBeGreaterThanOrEqual(325_000);
    // a short-tier Haiku stage can never send a prompt over 100,000: the token ceiling refuses it first
  });
});

// ---------------------------------------------------------------------------------------------------------------
// The bound, by property: priced here independently of lib/agent, from the evidence's figures
// ---------------------------------------------------------------------------------------------------------------

/** The price table entry a call is billed at, from its prompt (evidence 1.3: only Haiku 5.5 has a tier). */
function billedAt(model: string, prompt: number): ModelPrices {
  const api = model === 'claude-haiku-5-5-long-prompt' ? 'claude-haiku-5-5' : model;
  if (api === 'claude-haiku-5-5') return PRICE_TABLE_FROM_EVIDENCE[prompt > 100_000 ? 'claude-haiku-5-5-long-prompt' : 'claude-haiku-5-5'];
  return PRICE_TABLE_FROM_EVIDENCE[api];
}
function exactCost(u: CallUsage, p: ModelPrices): bigint {
  return BigInt(u.inputTokens) * BigInt(p.inputMicrosPerMTok) + BigInt(u.outputTokens) * BigInt(p.outputMicrosPerMTok)
    + BigInt(u.cacheReadTokens) * BigInt(p.cacheReadMicrosPerMTok) + BigInt(u.cacheWrite5mTokens) * BigInt(p.cacheWrite5mMicrosPerMTok)
    + BigInt(u.cacheWrite1hTokens) * BigInt(p.cacheWrite1hMicrosPerMTok);
}
const ceil6 = (x: bigint) => Number((x + 999_999n) / 1_000_000n);

describe('REQ-TECH-53 the worst case is an upper bound for every sequence the stand-in can play', () => {
  const MODELS = [...Object.keys(PRICE_TABLE_FROM_EVIDENCE)];

  it('3,000 seeded random runs: many-call rounds, every token kind, every model and tier, ceilings around the long-prompt line, random reservations and control-plane refusals', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'vf-agent-'));
    try {
      const rand = seeded(5353);
      const int = (lo: number, hi: number) => lo + Math.floor(rand() * (hi - lo + 1));
      const pick = <T,>(xs: readonly T[]) => xs[int(0, xs.length - 1)];
      const seen = { tokens: 0, rounds: 0, result: 0, refused: 0, longTier: 0, clampedAtModelLimit: 0 };
      let maxRatio = 0;
      for (let i = 0; i < 3000; i++) {
        const model = pick(MODELS);
        const stage = pick(AGENT_STAGES as readonly AgentStage[]);
        const maxTokens = pick([() => int(1, 5_000), () => int(90_000, 110_000), () => int(1, 5_000_000), () => int(100_000, 100_002)])();
        const ceilings: Ceilings = { maxRounds: int(1, 12), maxTokens };
        const config = loadAgentConfig({ AGENT_MODEL: model });
        config.ceilings[stage] = ceilings;
        const worst = worstCaseForStage(stage, config);
        const reservation = rand() < 0.5 ? worst : worst + int(0, 1_000_000);
        const mag = pick([5_000, 60_000, 300_000]);
        const call = (): ScriptedCall => {
          const k = () => (rand() < 0.4 ? 0 : int(0, mag));
          return { inputTokens: k(), cacheReadTokens: k(), cacheWrite5mTokens: k(), cacheWrite1hTokens: k(), outputTokens: int(0, rand() < 0.1 ? 200_000 : mag) };
        };
        const rounds: ScriptedRound[] = Array.from({ length: int(0, 15) }, () => ({ calls: Array.from({ length: int(1, 4) }, call) }));
        const asked: PaidCallIntent[] = [];
        const refuseAt = rand() < 0.05 ? int(0, 5) : -1;
        const runner = new ScriptedRunner({ rounds, outcome: { kind: 'result', output: '' } });
        const end = await runner.run({
          stage, workDir: dir, guide: { kind: 'text', text: '' }, ceilings, pricing: pricingForStage(stage, config), reservationMicros: reservation,
          beforePaidCall: (c) => { asked.push(c); return asked.length - 1 === refuseAt ? { ok: false, reason: 'no' } : { ok: true }; },
        });
        const calls = end.calls!;
        let tokens = 0, exact = 0n;
        for (const [j, c] of calls.entries()) {
          const u = c.usage!;
          expect(u, `run ${i} call ${j}: usage known`).not.toBeNull();
          expect(promptTokensOf(u), `run ${i} call ${j}: billed prompt = counted`).toBe(c.promptTokens);
          expect(u.outputTokens).toBeLessThanOrEqual(c.maxOutputTokens);
          expect(c.promptTokens + c.maxOutputTokens, `run ${i} call ${j}: sent only what fits`).toBeLessThanOrEqual(maxTokens - tokens);
          if (MODEL_LIMITS_FROM_EVIDENCE[runner.sent[j].model]) expect(c.maxOutputTokens).toBeLessThanOrEqual(128_000);
          if (c.maxOutputTokens === 128_000) seen.clampedAtModelLimit++;
          // the control plane was asked with this call's own worst case, and it fit what was left
          expect(asked[j].worstCaseMicros + asked[j].spentMicros).toBeLessThanOrEqual(reservation + 1);
          const p = billedAt(model, promptTokensOf(u));
          if (p === PRICE_TABLE_FROM_EVIDENCE['claude-haiku-5-5-long-prompt']) seen.longTier++;
          exact += exactCost(u, p);
          tokens += promptTokensOf(u) + u.outputTokens;
        }
        const cost = ceil6(exact);
        expect(tokens, `run ${i}: tokens`).toBeLessThanOrEqual(maxTokens);
        expect(end.usage.rounds).toBeLessThanOrEqual(ceilings.maxRounds);
        expect(end.costMicros, `run ${i}: the runner's cost = ours`).toBe(cost);
        expect(cost, `run ${i} (${model}, ${maxTokens} tokens): cost ${cost} against worst ${worst}`).toBeLessThanOrEqual(worst);
        expect(cost).toBeLessThanOrEqual(reservation);
        if (cost > 0) maxRatio = Math.max(maxRatio, cost / worst);
        const o = end.outcome;
        if (o.kind === 'ceiling_reached') seen[o.ceiling]++;
        else if (o.kind === 'result') seen.result++;
        else if (o.kind === 'failure' && o.cause === 'not_permitted') seen.refused++;
      }
      console.log(`REQ-TECH-53 property: ${JSON.stringify(seen)}; highest cost / worst case ${maxRatio.toFixed(3)}`);
      // every way a run ends, both tiers and the model's per-call limit were really exercised
      expect(seen.tokens).toBeGreaterThan(300);
      expect(seen.rounds).toBeGreaterThan(100);
      expect(seen.result).toBeGreaterThan(100);
      expect(seen.refused).toBeGreaterThan(20);
      expect(seen.longTier).toBeGreaterThan(50);
      expect(seen.clampedAtModelLimit).toBeGreaterThan(20);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it('a run stopped in the middle of a call still costs no more than the worst case (the call in flight counted at its own worst case): 100 seeded runs', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'vf-agent-'));
    try {
      const rand = seeded(5354);
      const int = (lo: number, hi: number) => lo + Math.floor(rand() * (hi - lo + 1));
      let inFlight = 0;
      for (let i = 0; i < 100; i++) {
        const model = MODELS[int(0, MODELS.length - 1)];
        const ceilings = { maxRounds: 10, maxTokens: int(1_000, 300_000) };
        const config = loadAgentConfig({ AGENT_MODEL: model });
        config.ceilings.scene_code = ceilings;
        const stopAt = int(0, 4);
        const rounds: ScriptedRound[] = Array.from({ length: 6 }, (_, k) => ({ calls: [{ inputTokens: int(0, 40_000), cacheWrite1hTokens: int(0, 20_000), outputTokens: int(0, 40_000), delayMs: k === stopAt ? 200 : 0 }] }));
        const ac = new AbortController();
        let n = 0;
        const end = await new ScriptedRunner({ rounds, outcome: { kind: 'result', output: '' } }).run({
          stage: 'scene_code', workDir: dir, guide: { kind: 'text', text: '' }, ceilings, pricing: pricingForStage('scene_code', config), signal: ac.signal,
          beforePaidCall: () => { if (n++ === stopAt) setTimeout(() => ac.abort('lost'), 5); return { ok: true }; },
        });
        const worst = worstCaseForStage('scene_code', config);
        let exact = 0n;
        for (const c of end.calls!) {
          exact += c.usage ? exactCost(c.usage, billedAt(model, promptTokensOf(c.usage))) : BigInt(c.exactCost);
          if (!c.usage) { inFlight++; expect(c.costMicros).toBe(c.worstCaseMicros); }
        }
        expect(ceil6(exact), `run ${i}`).toBeLessThanOrEqual(worst);
        expect(end.costMicros).toBe(ceil6(exact));
        if (end.outcome.kind === 'failure') expect(end.outcome.cause).toBe('aborted');
      }
      expect(inFlight, 'runs stopped with a call in flight').toBeGreaterThan(30);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it('the bound is tight in the worst case and is reported against a typical run (the default placeholder ceilings)', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'vf-agent-'));
    try {
      // tight: a run that is all output, at the dearest rate, costs exactly the worst case
      const config = loadAgentConfig({ AGENT_CHECK_MAX_TOKENS: '100000' });
      const all = await new ScriptedRunner({ rounds: [{ usage: { outputTokens: 100_000 } }], outcome: { kind: 'result', output: '' } })
        .run({ stage: 'check', workDir: dir, guide: { kind: 'text', text: '' }, ceilings: config.ceilings.check, pricing: pricingForStage('check', config) });
      expect(all.costMicros).toBe(worstCaseForStage('check', config));

      // typical (an assumption, not a measurement): an agent loop that re-sends its conversation every call, with
      // the guide and the conversation so far read from the cache, the new part written to the 5-minute cache, and
      // each call writing 1,500 tokens and getting 500 back from its tool. The guide is 8,000 tokens.
      const lines: string[] = [];
      for (const model of ['claude-sonnet-5-5', 'claude-opus-5-5', 'claude-haiku-5-5']) {
        const cfg = loadAgentConfig({ AGENT_MODEL: model });
        for (const stage of ['timeline', 'scene_code', 'check'] as const) {
          const calls: ScriptedCall[] = [];
          let convo = 0;
          for (let k = 0; k < 400; k++) {
            calls.push(k === 0 ? { cacheWrite5mTokens: 8_000, outputTokens: 1_500 } : { cacheReadTokens: 8_000 + convo, cacheWrite5mTokens: 2_000, outputTokens: 1_500 });
            if (k > 0) convo += 2_000;
          }
          const end = await new ScriptedRunner({ rounds: [{ calls }], outcome: { kind: 'result', output: '' } }).run({
            stage, workDir: dir, guide: { kind: 'text', text: '' }, ceilings: { ...cfg.ceilings[stage], maxRounds: 1 }, pricing: pricingForStage(stage, cfg),
          });
          const worst = worstCaseForStage(stage, cfg);
          const tokens = (end.calls ?? []).reduce((s, c) => s + promptTokensOf(c.usage!) + c.usage!.outputTokens, 0);
          lines.push(`${model} ${stage}: ceiling ${cfg.ceilings[stage].maxTokens} tokens, worst ${worst} micros; the loop used ${tokens} tokens in ${end.calls!.length} calls for ${end.costMicros} micros: worst / typical = ${(worst / Math.max(1, end.costMicros!)).toFixed(1)}x`);
          expect(end.costMicros!).toBeLessThanOrEqual(worst);
        }
      }
      console.log(`REQ-TECH-53 tightness (assumed loop):\n  ${lines.join('\n  ')}`);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
