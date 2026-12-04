// REQ-TECH-71: at a balance of zero or below the gateway refuses a model request without forwarding it.
//
// RTM: "at a balance of zero the gateway forwards nothing and the project ends up paused, not failed and not
// retried; run once against the real Agent SDK to fix the refusal's form".
//
// Proven here: nothing is forwarded or recorded at zero or below; the refusal is one replaceable function whose
// default is an Anthropic-shaped error that says not to retry and carries a marker the host can recognise.
// NOT proven here (needs the real Agent SDK, which is not installed and needs a key): what the SDK reports to its
// host for this refusal, that it does not retry it, and that the host then pauses the project (REQ-PROD-63). Those
// are the test.todo entries at the end.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { query, type SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import { createGateway, CREDIT_REFUSAL_MARKER, defaultCreditRefusal, isCreditRefusal, type Gateway } from '../lib/gateway';
import { startUpstream, FakeCharger, send, jsonReply, messageJson, wireUsage, sleep, ANTHROPIC_HEADERS, requestBody, type Upstream } from './helpers/gateway';
import { startHarness, turn } from './helpers/runner-harness';

let up: Upstream;
let gw: Gateway;
let url: string;
let charger: FakeCharger;

beforeAll(async () => { up = await startUpstream(); });
afterAll(async () => { await gw?.close(); await up?.close(); });
beforeEach(async () => {
  await gw?.close();
  up.requests.length = 0;
  charger = new FakeCharger({ zero: 0, negative: -1_500, rich: 1_000_000, nearly: 1 });
  gw = createGateway({ upstreamBaseUrl: up.url, providerApiKey: 'sk-ant-test-71', charger });
  url = (await gw.listen(0, '127.0.0.1')).url;
  up.handle(jsonReply(messageJson('claude-sonnet-5-5', wireUsage({ input: 100, output: 100 }))));
});

describe('REQ-TECH-71 a request at zero balance is refused and not forwarded', () => {
  it('at zero and below: refused with the default form, nothing forwarded, nothing recorded', async () => {
    for (const creatorId of ['zero', 'negative']) {
      const token = gw.issueRunCredential({ creatorId, projectId: 'p' });
      for (const path of ['/v1/messages', '/v1/messages?beta=true']) {
        const r = await send(url, { path, headers: ANTHROPIC_HEADERS(token), body: requestBody('claude-sonnet-5-5', true) });
        expect(r.status).toBe(402);
        expect(r.headers['x-should-retry']).toBe('false');
        expect(r.headers['content-type']).toMatch(/^application\/json/);
        expect(JSON.parse(r.body.toString())).toEqual({ type: 'error', error: { type: 'billing_error', message: 'ViralFarm: credit balance exhausted' } });
        expect(r.body.toString()).toContain(CREDIT_REFUSAL_MARKER);
        expect(isCreditRefusal(r.body.toString())).toBe(true);
      }
    }
    await gw.settled();
    expect(up.requests).toHaveLength(0);
    expect(charger.list()).toHaveLength(0);
    expect(charger.balance('zero')).toBe(0);
    expect(charger.balance('negative')).toBe(-1_500);
  });

  it('a balance above zero is let through', async () => {
    const token = gw.issueRunCredential({ creatorId: 'rich', projectId: 'p' });
    const r = await send(url, { headers: ANTHROPIC_HEADERS(token), body: requestBody('claude-sonnet-5-5', false) });
    await gw.settled();
    expect(r.status).toBe(200);
    expect(up.requests).toHaveLength(1);
  });

  it('a call in flight may take the balance below zero; the next call is then refused (REQ-PROD-62)', async () => {
    const token = gw.issueRunCredential({ creatorId: 'nearly', projectId: 'p' });
    const first = await send(url, { headers: ANTHROPIC_HEADERS(token), body: requestBody('claude-sonnet-5-5', false) });
    await gw.settled();
    expect(first.status).toBe(200);
    expect(charger.balance('nearly')).toBe(1 - 1_200); // 100 x 2 + 100 x 10
    const second = await send(url, { headers: ANTHROPIC_HEADERS(token), body: requestBody('claude-sonnet-5-5', false) });
    expect(second.status).toBe(402);
    expect(up.requests).toHaveLength(1);
  });

  it('the balance is checked for each request, so a refused run goes on once credits are added', async () => {
    const token = gw.issueRunCredential({ creatorId: 'zero', projectId: 'p' });
    expect((await send(url, { headers: ANTHROPIC_HEADERS(token), body: requestBody('claude-sonnet-5-5', false) })).status).toBe(402);
    charger.balances.set('zero', 50_000);
    expect((await send(url, { headers: ANTHROPIC_HEADERS(token), body: requestBody('claude-sonnet-5-5', false) })).status).toBe(200);
    await gw.settled();
    expect(up.requests).toHaveLength(1);
  });

  it('count_tokens is forwarded at zero balance and not charged', async () => {
    up.handle(jsonReply(JSON.stringify({ input_tokens: 12 })));
    const token = gw.issueRunCredential({ creatorId: 'zero', projectId: 'p' });
    const r = await send(url, { path: '/v1/messages/count_tokens', headers: ANTHROPIC_HEADERS(token), body: requestBody('claude-sonnet-5-5', false) });
    await gw.settled();
    expect(r.status).toBe(200);
    expect(up.requests).toHaveLength(1);
    expect(charger.list()).toHaveLength(0);
    expect(charger.canSpendAsked).toEqual([]);
  });

  it('the refusal is one replaceable function', async () => {
    const custom = createGateway({
      upstreamBaseUrl: up.url, providerApiKey: 'k', charger,
      creditRefusal: () => ({ status: 429, headers: { 'content-type': 'application/json', 'retry-after': '3600' }, body: JSON.stringify({ type: 'error', error: { type: 'rate_limit_error', message: `${CREDIT_REFUSAL_MARKER} (custom)` } }) }),
    });
    const curl = (await custom.listen(0, '127.0.0.1')).url;
    const token = custom.issueRunCredential({ creatorId: 'zero', projectId: 'p' });
    const r = await send(curl, { headers: ANTHROPIC_HEADERS(token), body: requestBody('claude-sonnet-5-5', false) });
    await custom.close();
    expect(r.status).toBe(429);
    expect(r.headers['retry-after']).toBe('3600');
    expect(isCreditRefusal(r.body.toString())).toBe(true);
    expect(up.requests).toHaveLength(0);
    // the default, as a value
    expect(defaultCreditRefusal()).toEqual({
      status: 402,
      headers: { 'content-type': 'application/json', 'x-should-retry': 'false' },
      body: JSON.stringify({ type: 'error', error: { type: 'billing_error', message: 'ViralFarm: credit balance exhausted' } }),
    });
  });

  it('if the balance cannot be read, nothing is forwarded', async () => {
    const broken = new FakeCharger({ rich: 1_000_000 });
    broken.canSpend = async () => { throw new Error('database down'); };
    const g = createGateway({ upstreamBaseUrl: up.url, providerApiKey: 'k', charger: broken });
    const gurl = (await g.listen(0, '127.0.0.1')).url;
    const token = g.issueRunCredential({ creatorId: 'rich', projectId: 'p' });
    const r = await send(gurl, { headers: ANTHROPIC_HEADERS(token), body: requestBody('claude-sonnet-5-5', false) });
    await sleep(10);
    await g.close();
    expect(r.status).toBeGreaterThanOrEqual(500);
    expect(up.requests).toHaveLength(0);
    expect(broken.list()).toHaveLength(0);
  });

  // The three tests below were it.todo entries; lib/runner's Implementer filled them (2026-12-04). They run the REAL
  // Agent SDK (it spawns the `claude` CLI) against this gateway; nothing reaches a provider (the balance is zero, or the
  // upstream is the stand-in). Measured on SDK 0.3.336 (docs/research/agent-sdk-gateway-probe-2026-12-04.md, section 4);
  // the CLI changes often, so the version is pinned in the first test.
  it('against the real Agent SDK: what the SDK reports to its host for the default refusal (a result with api_error_status 402, not an SDKAssistantMessageError of billing_error), fixed in this file', async () => {
    expect(JSON.parse(fs.readFileSync(path.join(__dirname, '../node_modules/@anthropic-ai/claude-agent-sdk/package.json'), 'utf8')).version).toBe('0.3.336');
    const run = await refusedRun();
    // Only system messages (init, and the title we set) before the one synthetic assistant message, then the result.
    expect(run.messages.map((m) => m.type).filter((t) => t !== 'system')).toEqual(['assistant', 'result']);
    expect(run.messages.findIndex((m) => m.type === 'system' && (m as any).subtype === 'init')).toBeLessThan(run.messages.findIndex((m) => m.type === 'assistant'));
    const assistants = run.messages.filter((m) => m.type === 'assistant') as any[];
    expect(assistants).toHaveLength(1);
    expect(assistants[0].error).toBe('unknown');               // not 'billing_error'
    expect(assistants[0].message.model).toBe('<synthetic>');
    expect(JSON.stringify(assistants[0].message.content)).toContain(CREDIT_REFUSAL_MARKER);
    const result = run.messages.find((m) => m.type === 'result') as any;
    expect(result).toMatchObject({ subtype: 'success', is_error: true, terminal_reason: 'api_error', api_error_status: 402, total_cost_usd: 0 });
    expect(result.api_error_type).toBe('billing_error');      // on the wire, not typed by the SDK
    expect(isCreditRefusal(result.result)).toBe(true);
    // query() throws AFTER yielding the result: the host must catch it.
    expect(run.threw).toContain(CREDIT_REFUSAL_MARKER);
    expect(run.messages.at(-1)?.type).toBe('result');
  });

  it('against the real Agent SDK: the refused request is not retried (x-should-retry: false honoured for a 402)', async () => {
    const run = await refusedRun();
    expect(run.canSpendAsked).toBe(1);                          // one model request reached the gateway's check
    expect(run.upstreamRequests).toBe(0);                       // and none was forwarded
    expect(run.messages.some((m) => m.type === 'system' && (m as any).subtype === 'api_retry')).toBe(false);
    expect(run.ms).toBeLessThan(10_000);                        // 0.3 to 0.6 s measured; a retrying client takes minutes
  });

  it('the runner: a refusal mid-turn ends the turn as out_of_credits (a pause, not failed) and a resume after credits are added goes on (REQ-PROD-63; the host\'s paused state itself is lib/projects\')', async () => {
    const hz = await startHarness();
    try {
      hz.model.push(() => { hz.setBalance(0); return { tools: [{ name: 'write_file', input: { path: 'film/film.js', content: '// saved before the pause' } }] }; });
      const paused = await turn(hz, { kind: 'idea', text: 'A train that flies.', wants: 'intermediate' });
      expect(paused.outcome).toEqual({ kind: 'out_of_credits' });
      expect(hz.model.requests).toHaveLength(1);
      expect(hz.charger.canSpendAsked.length).toBe(2);         // the refused request was checked once, not retried
      hz.setBalance(20_000_000);
      hz.model.push((req) => {
        expect(JSON.stringify(req.body.messages)).toContain('A train that flies.');
        return { tools: [{ name: 'show_plan', input: { title: 'The flying train', markdown: '1. hook' } }] };
      });
      const resumed = await turn(hz, { kind: 'resume' }, { sessionId: paused.sessionId });
      expect(resumed.outcome).toEqual({ kind: 'intermediate', title: 'The flying train', markdown: '1. hook' });
      expect(resumed.sessionId).toBe(paused.sessionId);
    } finally { await hz.close(); }
  });
});

/** One single-shot query() of the real SDK through a gateway whose creator is at zero balance. */
async function refusedRun(): Promise<{ messages: SDKMessage[]; threw: string | null; ms: number; canSpendAsked: number; upstreamRequests: number }> {
  const zeroCharger = new FakeCharger({ broke: 0 });
  const g = createGateway({ upstreamBaseUrl: up.url, providerApiKey: 'sk-ant-test-71-sdk', charger: zeroCharger });
  await g.listen(0, '127.0.0.1');
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-71-'));
  const token = g.issueRunCredential({ creatorId: 'broke', projectId: 'p' });
  const before = up.requests.length;
  const messages: SDKMessage[] = [];
  let threw: string | null = null;
  const t0 = Date.now();
  try {
    const env = g.agentEnvironment(token, { PATH: process.env.PATH, LANG: 'C.UTF-8' }, { HOME: scratch, CLAUDE_CONFIG_DIR: scratch });
    for await (const m of query({ prompt: 'Reply with the single word: ok', options: { model: 'claude-haiku-5-5', systemPrompt: 'You are terse.', tools: [], settingSources: [], strictMcpConfig: true, title: 't', env, cwd: scratch, maxTurns: 2 } })) messages.push(m);
  } catch (e) { threw = String((e as Error)?.message ?? e); }
  const ms = Date.now() - t0;
  await g.settled();
  g.endRun(token);
  await g.close();
  fs.rmSync(scratch, { recursive: true, force: true });
  return { messages, threw, ms, canSpendAsked: zeroCharger.canSpendAsked.length, upstreamRequests: up.requests.length - before };
}
