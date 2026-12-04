// Verifier (phase 2) attacks on the agent stage's worst case (REQ-TECH-53, REQ-PROD-44, REQ-PROD-48).
// A FAULT test fails now, for the reason in its name; the rest pass and stay as coverage. Both FAULT tests passed
// after commit c46a6bc and were renamed FIXED by the phase-3 Verifier, assertions unchanged.
import { describe, it, expect } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  PRICE_TABLE_FROM_EVIDENCE, ScriptedRunner, loadAgentConfig, worstCaseForStage, worstCaseAgentStageCostMicros,
  type ModelPrices,
} from '../lib/agent';

/** Cost of one provider call, rounded up, every kind at its own rate (cache writes at the 1-hour rate). */
function callCost(u: { input: number; output: number; cacheRead?: number; cacheWrite?: number }, p: ModelPrices): number {
  const s = BigInt(u.input) * BigInt(p.inputMicrosPerMTok) + BigInt(u.output) * BigInt(p.outputMicrosPerMTok)
    + BigInt(u.cacheRead ?? 0) * BigInt(p.cacheReadMicrosPerMTok) + BigInt(u.cacheWrite ?? 0) * BigInt(p.cacheWrite1hMicrosPerMTok);
  return Number((s + 999_999n) / 1_000_000n);
}

describe('agent-verify: is the worst case a true upper bound?', () => {
  it('coverage: the price constants equal docs/evidence/provider-prices.md section 1.1, digit by digit', () => {
    const M = 1_000_000;
    const want: Record<string, [number, number, number, number, number]> = {
      // input, 5m write, 1h write, cache read, output (dollars per MTok, as the evidence table prints them)
      'claude-fable-5-2': [8, 10, 16, 0.2, 40],
      'claude-opus-5-5': [4, 5, 8, 0.2, 20],
      'claude-sonnet-5-5': [2, 2.5, 4, 0.1, 10],
      'claude-haiku-5-5': [0.1, 0.125, 0.2, 0.01, 0.5],
      'claude-haiku-5-5-long-prompt': [0.5, 0.625, 1, 0.05, 2.5],
    };
    for (const [k, v] of Object.entries(want)) {
      const p = PRICE_TABLE_FROM_EVIDENCE[k];
      expect([p.inputMicrosPerMTok, p.cacheWrite5mMicrosPerMTok, p.cacheWrite1hMicrosPerMTok, p.cacheReadMicrosPerMTok, p.outputMicrosPerMTok], k)
        .toEqual(v.map((d) => Math.round(d * M)));
    }
    expect(Object.keys(PRICE_TABLE_FROM_EVIDENCE).sort()).toEqual(Object.keys(want).sort());
  });

  it('coverage: very large ceilings do not overflow silently: the cost is exact, or the call throws', () => {
    const fable = PRICE_TABLE_FROM_EVIDENCE['claude-fable-5-2'];
    // 2^53 - 1 tokens at $40 per MTok is far past a safe integer of micros: must throw, never wrap or round
    expect(() => worstCaseAgentStageCostMicros({ maxRounds: 1, maxTokens: Number.MAX_SAFE_INTEGER }, fable)).toThrow();
    // the largest token count whose cost is still a safe integer is exact
    const n = Math.floor(Number.MAX_SAFE_INTEGER / 40);
    expect(BigInt(worstCaseAgentStageCostMicros({ maxRounds: 1, maxTokens: n }, fable))).toBe((BigInt(n) * 40_000_000n + 999_999n) / 1_000_000n);
  });

  it('FIXED in commit c46a6bc, confirmed by the phase-3 Verifier (was FAULT REQ-TECH-53, N14): with AGENT_MODEL=claude-haiku-5-5 and a token ceiling over 100,000, one call within the ceilings costs more than the reserved worst case (the long-prompt price tier)', () => {
    // loadAgentConfig accepts this: the short-prompt Haiku entry with the default scene_code ceiling (400,000)
    const config = loadAgentConfig({ AGENT_MODEL: 'claude-haiku-5-5' });
    expect(config.ceilings.scene_code.maxTokens).toBeGreaterThan(100_000);
    const worst = worstCaseForStage('scene_code', config);
    // One round, 250,000 tokens in all (inside the 400,000 ceiling): a 150,000-token prompt and 100,000 out.
    // evidence 1.3: "a request whose prompt is over 100,000 tokens pays higher prices" (the second Haiku row)
    const billed = callCost({ input: 150_000, output: 100_000 }, PRICE_TABLE_FROM_EVIDENCE['claude-haiku-5-5-long-prompt']);
    expect(billed, `reserved ${worst} micros, billed ${billed} micros`).toBeLessThanOrEqual(worst);
  });

  it('FIXED in commit c46a6bc, confirmed by the phase-3 Verifier (was FAULT REQ-TECH-53, N15): the stand-in that proves the bound cuts a prompt short, which a real call cannot do (a provider bills the whole prompt or none of it)', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'vf-agentv-'));
    try {
      // round 1 uses 900 of 1,200; round 2's prompt alone is 1,500 tokens (the conversation so far plus the new
      // look): a real runner must either not send it (ceiling_reached, usage 900) or be billed for all 1,500
      const end = await new ScriptedRunner({
        rounds: [{ usage: { inputTokens: 600, outputTokens: 300 } }, { usage: { inputTokens: 1_500, outputTokens: 200 } }],
        outcome: { kind: 'result', output: '' },
      }).run({ stage: 'scene_code', workDir: dir, guide: { kind: 'text', text: '' }, ceilings: { maxRounds: 10, maxTokens: 1_200 } });
      expect(end.outcome).toEqual({ kind: 'ceiling_reached', ceiling: 'tokens' });
      // a usage a provider could really report: round 2 either absent (600 input) or whole (2,100 input)
      expect([600, 2_100], `the stand-in reported ${end.usage.inputTokens} input tokens`).toContain(end.usage.inputTokens);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
