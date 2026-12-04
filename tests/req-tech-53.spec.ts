// REQ-TECH-53: the reservation for an agent stage equals the worst case computed from its ceilings
// and the price constants; a run reaching either ceiling stops there.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { createLedgerTestDb, makeCreator, seeded, type LedgerTestDb } from './helpers/ledger-db';
import { reserve, creditsFromMicros } from '../lib/ledger';
import {
  AGENT_STAGES, PRICE_TABLE_FROM_EVIDENCE, ScriptedRunner, loadAgentConfig, loadPriceTable, totalTokens,
  worstCaseAgentStageCostMicros, worstCaseForStage, type AgentStage, type ModelPrices, type ScriptedRound,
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

  it('a run reaching the token ceiling stops there: a round that would pass it is cut off at it', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'vf-agent-'));
    try {
      const rounds: ScriptedRound[] = [{ usage: { inputTokens: 600, outputTokens: 300 }, writes: { 'a.txt': 'kept' } }, { usage: { inputTokens: 500, outputTokens: 500 }, writes: { 'b.txt': 'cut' } }, { usage: { outputTokens: 5 } }];
      const end = await new ScriptedRunner({ rounds, outcome: { kind: 'result', output: '' } }).run({
        stage: 'scene_code', workDir: dir, guide: { kind: 'text', text: '' }, ceilings: { maxRounds: 10, maxTokens: 1_200 },
      });
      expect(end.outcome).toEqual({ kind: 'ceiling_reached', ceiling: 'tokens' });
      expect(totalTokens(end.usage)).toBe(1_200);
      expect(end.usage.rounds).toBe(2);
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

  it('no script the stand-in can play within the ceilings costs more than the worst case (2,000 seeded random scripts)', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'vf-agent-'));
    try {
      const rand = seeded(53);
      const int = (lo: number, hi: number) => lo + Math.floor(rand() * (hi - lo + 1));
      const models = Object.keys(PRICE_TABLE_FROM_EVIDENCE);
      const stages = AGENT_STAGES as readonly AgentStage[];
      let hitTokens = 0, hitRounds = 0, finished = 0;
      for (let i = 0; i < 2000; i++) {
        const prices = PRICE_TABLE_FROM_EVIDENCE[models[int(0, models.length - 1)]];
        const ceilings = { maxRounds: int(1, 12), maxTokens: int(1, 5_000_000) };
        const big = rand() < 0.5 ? 2_000_000 : 5_000;
        const rounds: ScriptedRound[] = Array.from({ length: int(0, 20) }, () => ({
          usage: { inputTokens: int(0, big), outputTokens: int(0, big), cacheReadTokens: int(0, big), cacheWriteTokens: int(0, big) },
        }));
        const end = await new ScriptedRunner({ rounds, outcome: { kind: 'result', output: '' } }).run({
          stage: stages[int(0, 3)], workDir: dir, guide: { kind: 'text', text: '' }, ceilings,
        });
        const worst = worstCaseAgentStageCostMicros(ceilings, prices);
        expect(totalTokens(end.usage)).toBeLessThanOrEqual(ceilings.maxTokens);
        expect(end.usage.rounds).toBeLessThanOrEqual(ceilings.maxRounds);
        expect(actualCostMicros(end.usage, prices), `script ${i}`).toBeLessThanOrEqual(worst);
        if (end.outcome.kind === 'ceiling_reached') end.outcome.ceiling === 'tokens' ? hitTokens++ : hitRounds++;
        else finished++;
      }
      // the random scripts really did exercise every way a run ends
      expect(hitTokens).toBeGreaterThan(100);
      expect(hitRounds).toBeGreaterThan(100);
      expect(finished).toBeGreaterThan(100);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
