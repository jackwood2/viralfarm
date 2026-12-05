// AGENT_THINKING (lib/runner/config.ts): how the agent's thinking is bounded apart from the output cap, a setting with
// no product value whose default is the behaviour before it existed (nothing passed to the SDK). From the first real
// video (docs/research/first-real-video-2026-12-05.md, fault 1): a request cut at AGENT_MAX_OUTPUT_TOKENS with all of it
// spent on thinking was charged and kept nothing.
//
// On the REAL Agent SDK through the REAL gateway to the scripted stand-in Messages API: what reaches the Messages API
// with each value. No cost. Not proven: what the real API does with a request that asks for no thinking on these
// models (no request to Anthropic was made).
import { describe, it, expect, afterEach } from 'vitest';
import { readRunnerConfig } from '../lib/runner';
import { startHarness, turn, type Harness } from './helpers/runner-harness';

const base = { AGENT_MODEL: 'claude-haiku-5-5', LOW_CREDITS_THRESHOLD: '1' };

describe('AGENT_THINKING: the setting', () => {
  it('unset is null (nothing passed: the SDK\'s default, as before); adaptive or disabled; a token budget is refused', () => {
    expect(readRunnerConfig(base).thinking).toBeNull();
    expect(readRunnerConfig({ ...base, AGENT_THINKING: '' }).thinking).toBeNull();
    expect(readRunnerConfig({ ...base, AGENT_THINKING: 'adaptive' }).thinking).toEqual({ type: 'adaptive' });
    expect(readRunnerConfig({ ...base, AGENT_THINKING: 'disabled' }).thinking).toEqual({ type: 'disabled' });
    expect(() => readRunnerConfig({ ...base, AGENT_THINKING: '4000' })).toThrow(/token budget for thinking is not offered/);
    expect(() => readRunnerConfig({ ...base, AGENT_THINKING: 'lots' })).toThrow(/AGENT_THINKING/);
  });
});

describe('AGENT_THINKING: what the Messages API receives (the production model id)', () => {
  let h: Harness;
  afterEach(async () => { await h?.close(); });

  const sent = async (settings: Record<string, string>) => {
    h = await startHarness({ settings: { AGENT_MODEL: 'claude-sonnet-5-5', AGENT_MAX_OUTPUT_TOKENS: '16000', ...settings } });
    h.model.push(() => ({ tools: [{ name: 'show_plan', input: { title: 'P', markdown: 'm' } }] }));
    const r = await turn(h, { kind: 'idea', text: 'a cat', wants: 'intermediate' });
    expect(r.outcome).toMatchObject({ kind: 'intermediate' });
    expect(h.model.requests.length).toBeGreaterThan(0);
    return { bodies: h.model.requests.map((q) => ({ thinking: q.body.thinking, max_tokens: q.body.max_tokens, output_config: q.body.output_config })), env: h.envs[0] };
  };

  it('unset: adaptive thinking, as before this setting existed; adaptive asks for the same', async () => {
    const unset = await sent({});
    await h.close();
    const adaptive = await sent({ AGENT_THINKING: 'adaptive' });
    console.log(`AGENT_THINKING unset sends ${JSON.stringify(unset.bodies[0])}; adaptive sends ${JSON.stringify(adaptive.bodies[0])}`);
    for (const q of [...unset.bodies, ...adaptive.bodies]) {
      expect(q.thinking).toMatchObject({ type: 'adaptive' });
      expect(q.max_tokens).toBe(16000); // thinking and the answer share the one output cap
    }
    expect(unset.env.CLAUDE_CODE_DISABLE_THINKING).toBeUndefined();
  }, 120_000);

  it('disabled: no thinking is asked for (the CLI\'s own switch is set)', async () => {
    const r = await sent({ AGENT_THINKING: 'disabled' });
    console.log(`AGENT_THINKING=disabled sends ${JSON.stringify(r.bodies[0])}`);
    expect(r.env.CLAUDE_CODE_DISABLE_THINKING).toBe('1');
    for (const q of r.bodies) expect(q.thinking === undefined || (q.thinking as { type?: string }).type === 'disabled').toBe(true);
  }, 120_000);
});
