// REQ-TECH-70: the gateway measures and charges every model call from the provider's own reply.
//
// RTM: "for a plain and a streamed reply the deduction equals the reply's reported tokens at the price table's
// rates, whatever cost the SDK reports; a request whose reply is cut off stays open, unconfirmed, with one alert".
//
// "Stays open, unconfirmed, with one alert" is the gateway calling Charger.abandonCall exactly once for the call
// (the Charger is what keeps the record and raises it to the team; here an in-memory fake).
//
// Prices are lib/agent/prices.ts's (docs/evidence/provider-prices.md, 1.1). Sonnet 5.5 per token, in millionths of
// a dollar: input 2, output 10, cache read 0.1, 5-minute cache write 2.5, 1-hour cache write 4.
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import net from 'node:net';
import { createGateway, costUsdMicros, type Gateway } from '../lib/gateway';
import { scanJson, MAX_JSON_DEPTH } from '../lib/gateway/json';
import { PRICE_TABLE_FROM_EVIDENCE } from '../lib/agent/prices';
import {
  startUpstream, FakeCharger, send, jsonReply, sseReply, messageJson, wireUsage, sseEvents, chop, sleep,
  ANTHROPIC_HEADERS, requestBody, OVERLOADED_BODY, type Upstream,
} from './helpers/gateway';

const KEY = 'sk-ant-test-provider-key-70';
let up: Upstream;
let gw: Gateway;
let url: string;
let charger: FakeCharger;

beforeAll(async () => { up = await startUpstream(); });
afterAll(async () => { await gw?.close(); await up?.close(); });
beforeEach(async () => {
  await gw?.close();
  up.requests.length = 0;
  charger = new FakeCharger({ alice: 10_000_000, bob: 10_000_000 });
  gw = createGateway({ upstreamBaseUrl: up.url, providerApiKey: KEY, charger });
  url = (await gw.listen(0, '127.0.0.1')).url;
});

// input 1000 x 2 + cache read 20000 x 0.1 + 5m write 3000 x 2.5 + 1h write 500 x 4 + output 400 x 10 = 17,500
const MIXED = { input: 1000, cacheRead: 20_000, cache5m: 3000, cache1h: 500, output: 400 };
const MIXED_COST = 17_500;

const only = (c: FakeCharger) => { const l = c.list(); expect(l).toHaveLength(1); return l[0]; };

describe('REQ-TECH-70 the gateway measures and charges each call from the reply', () => {
  it('the price arithmetic: every billed kind at its own rate, summed, rounded up once', () => {
    const p = PRICE_TABLE_FROM_EVIDENCE['claude-sonnet-5-5'];
    const usage = { model: 'claude-sonnet-5-5', inputTokens: 1000, outputTokens: 400, cacheReadInputTokens: 20_000, cacheWrite5mInputTokens: 3000, cacheWrite1hInputTokens: 500 };
    expect(costUsdMicros(usage, PRICE_TABLE_FROM_EVIDENCE)).toEqual({ ok: true, costUsdMicros: MIXED_COST, priceKey: 'claude-sonnet-5-5' });
    expect(p.inputMicrosPerMTok).toBe(2_000_000);
    // 3 cache-read tokens cost 0.3 millionths: rounded up to 1
    expect(costUsdMicros({ ...usage, inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 3, cacheWrite5mInputTokens: 0, cacheWrite1hInputTokens: 0 }, PRICE_TABLE_FROM_EVIDENCE))
      .toMatchObject({ costUsdMicros: 1 });
    // Haiku 5.5 is billed at the long-prompt prices when the prompt (input of every kind) passes 100,000 tokens
    const h = { model: 'claude-haiku-5-5', inputTokens: 60_000, outputTokens: 1000, cacheReadInputTokens: 40_000, cacheWrite5mInputTokens: 0, cacheWrite1hInputTokens: 0 };
    expect(costUsdMicros(h, PRICE_TABLE_FROM_EVIDENCE)).toMatchObject({ priceKey: 'claude-haiku-5-5', costUsdMicros: 6_000 + 400 + 500 });
    expect(costUsdMicros({ ...h, inputTokens: 60_001 }, PRICE_TABLE_FROM_EVIDENCE)).toMatchObject({ priceKey: 'claude-haiku-5-5-long-prompt', costUsdMicros: Math.ceil(60_001 * 0.5) + 2_000 + 2_500 });
    expect(costUsdMicros({ ...usage, model: 'claude-made-up-9' }, PRICE_TABLE_FROM_EVIDENCE)).toMatchObject({ ok: false });
  });

  it('a plain reply: recorded before forwarding, then deducted at the reported tokens, whatever cost the client claims', async () => {
    let openWhenForwarded: string[] = [];
    up.handle((req, res) => {
      openWhenForwarded = charger.list().filter((c) => c.state === 'open').map((c) => `${c.creatorId}/${c.projectId}/${c.model}`);
      return jsonReply(messageJson('claude-sonnet-5-5', wireUsage(MIXED)))(req, res);
    });
    const token = gw.issueRunCredential({ creatorId: 'alice', projectId: 'proj-a' });
    const body = JSON.stringify({ model: 'claude-sonnet-5-5', max_tokens: 100, messages: [{ role: 'user', content: 'hi' }], metadata: { cost_usd: 0, total_cost_usd: 0 } });
    const r = await send(url, { headers: [...ANTHROPIC_HEADERS(token), 'x-claude-cost-usd', '0.000001', 'x-usage-input-tokens', '1'], body });
    await gw.settled();
    expect(r.status).toBe(200);
    expect(openWhenForwarded).toEqual(['alice/proj-a/claude-sonnet-5-5']);
    const call = only(charger);
    expect(call).toMatchObject({ state: 'closed', creatorId: 'alice', projectId: 'proj-a', costUsdMicros: MIXED_COST, providerRequestId: 'req_011CSHoEeqs5C35K2UUqR7Fy' });
    expect(call.usage).toEqual({ model: 'claude-sonnet-5-5', inputTokens: 1000, outputTokens: 400, cacheReadInputTokens: 20_000, cacheWrite5mInputTokens: 3000, cacheWrite1hInputTokens: 500 });
    expect(charger.balance('alice')).toBe(10_000_000 - MIXED_COST);
    expect(charger.alerts).toEqual([]);
  });

  it("a streamed reply: input and cache counts from message_start, the final output count from message_delta (not message_start's placeholder)", async () => {
    const events = sseEvents('claude-sonnet-5-5', wireUsage({ ...MIXED, output: 1 }), 400, { pings: 3 });
    up.handle(sseReply(events.map((e) => Buffer.from(e))));
    const token = gw.issueRunCredential({ creatorId: 'alice', projectId: 'proj-a' });
    const r = await send(url, { path: '/v1/messages?beta=true', headers: ANTHROPIC_HEADERS(token), body: requestBody('claude-sonnet-5-5', true) });
    await gw.settled();
    expect(r.status).toBe(200);
    expect(r.body.toString()).toBe(events.join(''));
    const call = only(charger);
    expect(call).toMatchObject({ state: 'closed', costUsdMicros: MIXED_COST, providerRequestId: 'req_018EeWyXxfu5pfWkrYcMdjWG' });
    expect(call.usage?.outputTokens).toBe(400);
    expect(charger.balance('alice')).toBe(10_000_000 - MIXED_COST);
  });

  it('a stream in awkward chunks (events and multi-byte characters split) is measured the same', async () => {
    const whole = Buffer.from(sseEvents('claude-sonnet-5-5', wireUsage({ ...MIXED, output: 1 }), 400).join(''));
    up.handle(sseReply(chop(whole, 7), { gapMs: 0 }));
    const token = gw.issueRunCredential({ creatorId: 'alice', projectId: 'p' });
    const r = await send(url, { headers: ANTHROPIC_HEADERS(token), body: requestBody('claude-sonnet-5-5', true) });
    await gw.settled();
    expect(r.body.equals(whole)).toBe(true);
    expect(only(charger)).toMatchObject({ state: 'closed', costUsdMicros: MIXED_COST });
  });

  it('message_delta usage that repeats the input counts (newer API versions) is taken as cumulative, not added', async () => {
    const events = sseEvents('claude-sonnet-5-5', wireUsage({ ...MIXED, output: 1 }), 400);
    const i = events.findIndex((e) => e.startsWith('event: message_delta'));
    events[i] = `event: message_delta\ndata: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { ...wireUsage(MIXED), output_tokens: 400 } })}\n\n`;
    up.handle(sseReply(events.map((e) => Buffer.from(e))));
    const token = gw.issueRunCredential({ creatorId: 'alice', projectId: 'p' });
    await send(url, { headers: ANTHROPIC_HEADERS(token), body: requestBody('claude-sonnet-5-5', true) });
    await gw.settled();
    expect(only(charger)).toMatchObject({ state: 'closed', costUsdMicros: MIXED_COST });
  });

  it('the price is the one for the model the reply names', async () => {
    up.handle(jsonReply(messageJson('claude-opus-5-5', wireUsage({ input: 1000, output: 100 }))));
    const token = gw.issueRunCredential({ creatorId: 'alice', projectId: 'p' });
    await send(url, { headers: ANTHROPIC_HEADERS(token), body: requestBody('claude-sonnet-5-5', false) });
    await gw.settled();
    // Opus 5.5: input 4, output 20 per token
    expect(only(charger)).toMatchObject({ state: 'closed', model: 'claude-sonnet-5-5', costUsdMicros: 4000 + 2000 });
  });

  it('a stream cut off by the provider stays open and unconfirmed, with exactly one alert, and nothing is deducted', async () => {
    const events = sseEvents('claude-sonnet-5-5', wireUsage({ ...MIXED, output: 1 }), 400);
    const upTo = events.findIndex((e) => e.startsWith('event: message_delta'));
    up.handle(sseReply(events.slice(0, upTo).map((e) => Buffer.from(e)), { endWith: 'destroy' }));
    const token = gw.issueRunCredential({ creatorId: 'alice', projectId: 'p' });
    const r = await send(url, { headers: ANTHROPIC_HEADERS(token), body: requestBody('claude-sonnet-5-5', true) });
    await gw.settled();
    expect(r.aborted).toBe(true); // the client sees the cut, it is not dressed up as a finished reply
    expect(only(charger).state).toBe('abandoned');
    expect(charger.alerts).toHaveLength(1);
    expect(charger.balance('alice')).toBe(10_000_000);
  });

  it('a stream that ends cleanly but without its final usage is unconfirmed too', async () => {
    const events = sseEvents('claude-sonnet-5-5', wireUsage({ ...MIXED, output: 1 }), 400).filter((e) => !e.startsWith('event: message_delta'));
    up.handle(sseReply(events.map((e) => Buffer.from(e))));
    const token = gw.issueRunCredential({ creatorId: 'alice', projectId: 'p' });
    await send(url, { headers: ANTHROPIC_HEADERS(token), body: requestBody('claude-sonnet-5-5', true) });
    await gw.settled();
    expect(only(charger).state).toBe('abandoned');
    expect(charger.alerts).toHaveLength(1);
  });

  it('a stream carrying an error event is unconfirmed', async () => {
    const events = sseEvents('claude-sonnet-5-5', wireUsage({ ...MIXED, output: 1 }), 400);
    const upTo = events.findIndex((e) => e.startsWith('event: content_block_stop'));
    const cut = [...events.slice(0, upTo), `event: error\ndata: ${JSON.stringify({ type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } })}\n\n`];
    up.handle(sseReply(cut.map((e) => Buffer.from(e))));
    const token = gw.issueRunCredential({ creatorId: 'alice', projectId: 'p' });
    await send(url, { headers: ANTHROPIC_HEADERS(token), body: requestBody('claude-sonnet-5-5', true) });
    await gw.settled();
    expect(only(charger).state).toBe('abandoned');
    expect(charger.alerts).toHaveLength(1);
  });

  it('a client that disconnects mid-stream: the provider\'s reply is still read to its end, measured and charged (REQ-PROD-58)', async () => {
    const events = sseEvents('claude-sonnet-5-5', wireUsage({ ...MIXED, output: 1 }), 400);
    let upstreamClosedEarly = false;
    up.handle(async (_req, res) => {
      res.writeHead(200, ['Content-Type', 'text/event-stream']);
      res.on('close', () => { if (!res.writableFinished) upstreamClosedEarly = true; });
      for (const e of events) {
        if (res.destroyed) return;
        res.write(e);
        await sleep(30);
      }
      res.end();
    });
    const token = gw.issueRunCredential({ creatorId: 'alice', projectId: 'p' });
    const r = await send(url, { headers: ANTHROPIC_HEADERS(token), body: requestBody('claude-sonnet-5-5', true), onChunk: (_d, n) => (n >= 2 ? 'abort' : undefined) });
    expect(r.aborted).toBe(true);
    await gw.settled();
    await sleep(50);
    expect(upstreamClosedEarly).toBe(false);
    expect(only(charger)).toMatchObject({ state: 'closed', confirmed: true, costUsdMicros: MIXED_COST });
    expect(charger.balance('alice')).toBe(10_000_000 - MIXED_COST);
    expect(charger.alerts).toEqual([]);
  });

  it('a client that disconnects before the reply\'s headers: the reply is read and charged all the same', async () => {
    up.handle(async (req, res) => { await sleep(150); jsonReply(messageJson('claude-sonnet-5-5', wireUsage(MIXED)))(req, res); });
    const token = gw.issueRunCredential({ creatorId: 'alice', projectId: 'p' });
    const http = await import('node:http');
    const u = new URL(url);
    const body = requestBody('claude-sonnet-5-5', false);
    await new Promise<void>((resolve) => {
      const req = http.request({ host: u.hostname, port: u.port, method: 'POST', path: '/v1/messages', headers: ['Host', u.host, ...ANTHROPIC_HEADERS(token), 'Content-Length', String(Buffer.byteLength(body))], agent: false });
      req.on('error', () => resolve());
      req.end(body, () => setTimeout(() => { req.destroy(); resolve(); }, 50));
    });
    await sleep(250);
    await gw.settled();
    expect(only(charger)).toMatchObject({ state: 'closed', costUsdMicros: MIXED_COST });
  });

  it('the provider unreachable: nothing deducted, the call unconfirmed with one alert, the client told', async () => {
    const dead = createGateway({ upstreamBaseUrl: 'http://127.0.0.1:1', providerApiKey: KEY, charger });
    const deadUrl = (await dead.listen(0, '127.0.0.1')).url;
    const token = dead.issueRunCredential({ creatorId: 'alice', projectId: 'p' });
    const r = await send(deadUrl, { headers: ANTHROPIC_HEADERS(token), body: requestBody('claude-sonnet-5-5', false) });
    await dead.settled();
    await dead.close();
    expect(r.status).toBe(502);
    expect(only(charger).state).toBe('abandoned');
    expect(charger.alerts).toHaveLength(1);
  });

  it('an error reply with no usage is closed at cost 0 and passed through unchanged', async () => {
    up.handle(jsonReply(OVERLOADED_BODY, 529, ['x-should-retry', 'true']));
    const token = gw.issueRunCredential({ creatorId: 'alice', projectId: 'p' });
    const r = await send(url, { headers: ANTHROPIC_HEADERS(token), body: requestBody('claude-sonnet-5-5', false) });
    await gw.settled();
    expect(r.status).toBe(529);
    expect(r.body.toString()).toBe(OVERLOADED_BODY);
    expect(only(charger)).toMatchObject({ state: 'closed', costUsdMicros: 0 });
    expect(charger.balance('alice')).toBe(10_000_000);
    expect(charger.alerts).toEqual([]);
  });

  it('web searches are priced (evidence 1.4: $10 per 1,000) on top of the tokens; zero searches cost nothing; web fetches cost only their tokens', async () => {
    const token = gw.issueRunCredential({ creatorId: 'alice', projectId: 'p' });
    for (const stu of [{ web_search_requests: 2 }, { web_search_requests: 0 }, { web_search_requests: 0, web_fetch_requests: 3 }] as Record<string, number>[]) {
      up.handle(jsonReply(messageJson('claude-sonnet-5-5', { ...wireUsage({ input: 100, output: 10 }), server_tool_use: stu })));
      await send(url, { headers: ANTHROPIC_HEADERS(token), body: requestBody('claude-sonnet-5-5', false) });
    }
    await gw.settled();
    expect(charger.list().map((c) => [c.state, c.confirmed, c.costUsdMicros])).toEqual([['closed', true, 300 + 20_000], ['closed', true, 300], ['closed', true, 300]]);
    expect(charger.list()[0].usage).toMatchObject({ webSearchRequests: 2 });
    expect(charger.floors).toEqual([]);
  });

  it('US-only inference is priced exactly (evidence 1.3: every token kind at 1.1 times)', async () => {
    up.handle(jsonReply(messageJson('claude-sonnet-5-5', { ...wireUsage(MIXED), inference_geo: 'us' })));
    const token = gw.issueRunCredential({ creatorId: 'alice', projectId: 'p' });
    await send(url, { headers: ANTHROPIC_HEADERS(token), body: requestBody('claude-sonnet-5-5', false) });
    await gw.settled();
    // 17,500 x 1.1 = 19,250
    expect(only(charger)).toMatchObject({ state: 'closed', confirmed: true, costUsdMicros: 19_250, usage: { inferenceGeo: 'us' } });
  });

  it('W1: usage the table cannot price exactly (fast mode, a priority tier, another geography, another server tool, an unknown count) is deducted at its standard floor, never zero, and raised', async () => {
    const token = gw.issueRunCredential({ creatorId: 'alice', projectId: 'p' });
    const extras = [{ speed: 'fast' }, { service_tier: 'priority' }, { inference_geo: 'eu' }, { server_tool_use: { web_search_requests: 1, code_execution_requests: 1 } }, { thinking_output_tokens: 900 }];
    for (const extra of extras) {
      up.handle(jsonReply(messageJson('claude-sonnet-5-5', { ...wireUsage({ input: 100, output: 10 }), ...extra })));
      await send(url, { headers: ANTHROPIC_HEADERS(token), body: requestBody('claude-sonnet-5-5', false) });
    }
    await gw.settled();
    // the standard price of 100 in, 10 out is 300; the web search that WAS reported is priced too
    expect(charger.list().map((c) => [c.state, c.confirmed, c.costUsdMicros])).toEqual([
      ['closed', false, 300], ['closed', false, 300], ['closed', false, 300], ['closed', false, 10_300], ['closed', false, 300],
    ]);
    expect(charger.floors.map((f) => f.unpricedReason)).toEqual([
      expect.stringContaining('speed'), expect.stringContaining('service_tier'), expect.stringContaining('inference_geo'),
      expect.stringContaining('code_execution_requests'), expect.stringContaining('thinking_output_tokens'),
    ]);
    expect(charger.alerts).toEqual([]);
    expect(charger.balance('alice')).toBe(10_000_000 - 4 * 300 - 10_300);
  });

  it('W1: a creator at 1 millionth whose call is priced only as a floor is stopped by the next check; a fast-mode reply is floored at evidence 1.3\'s fast price (risk b)', async () => {
    const c = new FakeCharger({ tiny: 1 });
    const g = createGateway({ upstreamBaseUrl: up.url, providerApiKey: KEY, charger: c });
    const gurl = (await g.listen(0, '127.0.0.1')).url;
    up.handle(jsonReply(messageJson('claude-opus-5-5', { ...wireUsage({ input: 50_000, output: 8_000 }), speed: 'fast' })));
    const token = g.issueRunCredential({ creatorId: 'tiny', projectId: 'p' });
    const first = await send(gurl, { headers: ANTHROPIC_HEADERS(token), body: requestBody('claude-opus-5-5', false) });
    await g.settled();
    const second = await send(gurl, { headers: ANTHROPIC_HEADERS(token), body: requestBody('claude-opus-5-5', false) });
    await g.close();
    expect([first.status, second.status]).toEqual([200, 402]);
    // Opus 5.5 fast mode: $8 / $40 per million (evidence 1.3), twice the standard $4 / $20
    expect(c.balance('tiny')).toBe(1 - (50_000 * 8 + 8_000 * 40));
    expect(c.floors).toHaveLength(1);
  });

  it('cache writes without the 5-minute / 1-hour split, or a split that does not add up, are deducted at a floor (the unsplit writes at the 5-minute rate) and raised', async () => {
    const token = gw.issueRunCredential({ creatorId: 'alice', projectId: 'p' });
    const noSplit = { ...wireUsage({ input: 100, output: 10 }), cache_creation_input_tokens: 500, cache_creation: undefined };
    const badSplit = { ...wireUsage({ input: 100, output: 10, cache5m: 100 }), cache_creation_input_tokens: 500 };
    for (const u of [noSplit, badSplit]) {
      up.handle(jsonReply(messageJson('claude-sonnet-5-5', u)));
      await send(url, { headers: ANTHROPIC_HEADERS(token), body: requestBody('claude-sonnet-5-5', false) });
    }
    await gw.settled();
    // 300 + 500 x 2.5 = 1,550
    expect(charger.list().map((c) => [c.state, c.confirmed, c.costUsdMicros])).toEqual([['closed', false, 1_550], ['closed', false, 1_550]]);
  });

  it('a reply naming a model the table lacks (a dated id) is priced at the requested model, as a floor, and raised', async () => {
    up.handle(jsonReply(messageJson('claude-sonnet-5-5-20261001', wireUsage({ input: 1000, output: 100 }))));
    const token = gw.issueRunCredential({ creatorId: 'alice', projectId: 'p' });
    await send(url, { headers: ANTHROPIC_HEADERS(token), body: requestBody('claude-sonnet-5-5', false) });
    await gw.settled();
    expect(only(charger)).toMatchObject({ state: 'closed', confirmed: false, costUsdMicros: 3000, usage: { model: 'claude-sonnet-5-5' } });
    expect(charger.floors[0].unpricedReason).toContain('claude-sonnet-5-5-20261001');
  });

  it('the usage fields real replies carry (output_tokens_details, iterations: the probe\'s shapes) are priced exactly, with no warning', async () => {
    const logs: string[] = [];
    const g = createGateway({ upstreamBaseUrl: up.url, providerApiKey: KEY, charger, log: (e) => { if (e.level !== 'info') logs.push(e.event); } });
    const gurl = (await g.listen(0, '127.0.0.1')).url;
    // docs/research/agent-sdk-gateway-probe-2026-12-04.md, section 2 (the streamed message_delta of the default run)
    const delta = { input_tokens: 414, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 4,
      output_tokens_details: { thinking_tokens: 0 },
      iterations: [{ input_tokens: 414, output_tokens: 4, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 0 }, type: 'message' }] };
    const start = { input_tokens: 414, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 0 }, output_tokens: 4, service_tier: 'standard', inference_geo: 'global', speed: 'standard' };
    const events = sseEvents('claude-haiku-5-5', start as never, 4);
    const i = events.findIndex((e) => e.startsWith('event: message_delta'));
    events[i] = `event: message_delta\ndata: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: delta })}\n\n`;
    up.handle(sseReply(events.map((e) => Buffer.from(e))));
    const token = g.issueRunCredential({ creatorId: 'alice', projectId: 'p' });
    await send(gurl, { headers: ANTHROPIC_HEADERS(token), body: requestBody('claude-haiku-5-5', true) });
    // the non-streamed shape (section 2)
    up.handle(jsonReply(messageJson('claude-haiku-5-5', { input_tokens: 38, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 0 }, output_tokens: 4, output_tokens_details: { thinking_tokens: 0 }, service_tier: 'standard', inference_geo: 'global', speed: 'standard' })));
    await send(gurl, { headers: ANTHROPIC_HEADERS(token), body: requestBody('claude-haiku-5-5', false) });
    await g.settled();
    await g.close();
    // Haiku 5.5: 414 x 0.1 + 4 x 0.5 = 43.4 -> 44; 38 x 0.1 + 4 x 0.5 = 5.8 -> 6 (the probe's gateway figure for the turn was 44)
    expect(charger.list().map((c) => [c.state, c.confirmed, c.costUsdMicros])).toEqual([['closed', true, 44], ['closed', true, 6]]);
    expect(logs).toEqual([]);
  });

  it('iterations that add up to more than the totals are deducted at their sums (risk b); output_tokens_details larger than the total, or unreadable iterations, at the totals; each raised', async () => {
    const token = gw.issueRunCredential({ creatorId: 'alice', projectId: 'p' });
    const base = wireUsage({ input: 100, output: 10 });
    for (const extra of [
      { iterations: [{ input_tokens: 100, output_tokens: 10, type: 'message' }, { input_tokens: 50, output_tokens: 5, type: 'advisor_message' }] },
      { output_tokens_details: { thinking_tokens: 11 } },
      { iterations: 'many' },
    ]) {
      up.handle(jsonReply(messageJson('claude-sonnet-5-5', { ...base, ...extra })));
      await send(url, { headers: ANTHROPIC_HEADERS(token), body: requestBody('claude-sonnet-5-5', false) });
    }
    await gw.settled();
    // the iterations: 150 in x 2 + 15 out x 10 = 450
    expect(charger.list().map((c) => [c.state, c.confirmed, c.costUsdMicros])).toEqual([['closed', false, 450], ['closed', false, 300], ['closed', false, 300]]);
  });

  it('risk b: fast mode on a model evidence 1.3 lists prices cache kinds at the same multiple; on a model it does not list, the standard price; an unknown cache-write kind is counted as 5-minute writes', async () => {
    const token = gw.issueRunCredential({ creatorId: 'alice', projectId: 'p' });
    const replies: [string, object][] = [
      ['claude-opus-5-5', { ...wireUsage({ input: 1000, output: 100, cacheRead: 1000, cache5m: 100, cache1h: 100 }), speed: 'fast' }],
      ['claude-sonnet-5-5', { ...wireUsage({ input: 1000, output: 100 }), speed: 'fast' }],
      ['claude-sonnet-5-5', { ...wireUsage({ input: 100, output: 10 }), cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 0, ephemeral_24h_input_tokens: 400 } }],
    ];
    for (const [model, u] of replies) {
      up.handle(jsonReply(messageJson(model, u as never)));
      await send(url, { headers: ANTHROPIC_HEADERS(token), body: requestBody(model, false) });
    }
    await gw.settled();
    // Opus 5.5 standard: 1000x4 + 1000x0.2 + 100x5 + 100x8 + 100x20 = 7,500; fast is twice: 15,000.
    // Sonnet 5.5 has no fast price in evidence: 3,000. The 24-hour kind: 300 + 400 x 2.5 = 1,300.
    expect(charger.list().map((c) => [c.confirmed, c.costUsdMicros])).toEqual([[false, 15_000], [false, 3_000], [false, 1_300]]);
    expect(charger.floors).toHaveLength(3);
  });

  it('W1: a request asking for something the gateway cannot price is refused before anything is recorded or forwarded: 400, x-should-retry false', async () => {
    const token = gw.issueRunCredential({ creatorId: 'alice', projectId: 'p' });
    const req = (extra: Record<string, unknown>) => JSON.stringify({ model: 'claude-opus-5-5', max_tokens: 100, messages: [{ role: 'user', content: 'go' }], ...extra });
    const refused = [
      { speed: 'fast' }, { speed: 'turbo' }, { service_tier: 'auto' }, { service_tier: 'priority' }, { inference_geo: 'eu' },
      { tools: [{ type: 'code_execution_20250825', name: 'code_execution' }] },
      { tools: [{ name: 'mine', input_schema: { type: 'object' } }, { type: 'tool_search_tool_regex_20251119', name: 'tool_search' }] },
      { tools: [{ type: 'some_new_server_tool_20270101', name: 'x' }] },
      { tools: [{ type: 7, name: 'x' }] },
      { mcp_servers: [{ type: 'url', url: 'https://example.invalid', name: 'x' }] },
    ];
    for (const extra of refused) {
      const r = await send(url, { headers: ANTHROPIC_HEADERS(token), body: req(extra) });
      expect(r.status, JSON.stringify(extra)).toBe(400);
      expect(r.headers['x-should-retry']).toBe('false');
      expect(JSON.parse(r.body.toString())).toMatchObject({ type: 'error', error: { type: 'invalid_request_error', message: expect.stringContaining('cannot price') } });
    }
    expect(up.requests).toHaveLength(0);
    expect(charger.list()).toHaveLength(0);
    expect(charger.canSpendAsked).toEqual([]);
    // what IS priced is forwarded and charged
    up.handle(jsonReply(messageJson('claude-opus-5-5', wireUsage({ input: 100, output: 10 }))));
    const allowed = [
      { speed: 'standard' }, { speed: null }, { service_tier: 'standard_only' }, { inference_geo: 'global' }, { inference_geo: 'us' }, { mcp_servers: [] },
      { tools: [{ name: 'mine', input_schema: { type: 'object' } }, { type: 'custom', name: 'c', input_schema: { type: 'object' } }, { type: 'bash_20250124', name: 'bash' }, { type: 'text_editor_20250728', name: 'str_replace_based_edit_tool' }] },
      { tools: [{ type: 'web_search_20250305', name: 'web_search' }, { type: 'web_fetch_20250910', name: 'web_fetch' }] },
    ];
    for (const extra of allowed) {
      const r = await send(url, { headers: ANTHROPIC_HEADERS(token), body: req(extra) });
      expect(r.status, JSON.stringify(extra)).toBe(200);
    }
    await gw.settled();
    expect(up.requests).toHaveLength(allowed.length);
    expect(charger.list().every((c) => c.state === 'closed')).toBe(true);
  });

  it('W2: a closeCall that keeps failing is retried a bounded number of times, then the call is abandoned with the measured cost and usage in a field', async () => {
    const logs: { event: string; costUsdMicros?: number }[] = [];
    const c = new FakeCharger({ alice: 10_000_000 });
    let tries = 0;
    c.closeCall = async () => { tries++; throw new Error('database unreachable'); };
    const g = createGateway({ upstreamBaseUrl: up.url, providerApiKey: KEY, charger: c, closeRetryDelaysMs: [5, 5, 5], log: (e) => logs.push(e) });
    const gurl = (await g.listen(0, '127.0.0.1')).url;
    up.handle(jsonReply(messageJson('claude-sonnet-5-5', wireUsage(MIXED))));
    const token = g.issueRunCredential({ creatorId: 'alice', projectId: 'p' });
    const r = await send(gurl, { headers: ANTHROPIC_HEADERS(token), body: requestBody('claude-sonnet-5-5', false) });
    await g.settled();
    await g.close();
    expect(r.status).toBe(200);
    expect(tries).toBe(4);
    expect(c.list()[0].state).toBe('abandoned');
    expect(c.alerts).toHaveLength(1);
    expect(c.alerts[0].measured).toMatchObject({ costUsdMicros: MIXED_COST, confirmed: true, usage: { inputTokens: 1000, outputTokens: 400 } });
    expect(logs.filter((l) => l.event === 'call.close_failed')).toHaveLength(4);
    expect(logs.some((l) => l.event === 'call.close_gave_up' && l.costUsdMicros === MIXED_COST)).toBe(true);
  });

  it('W3: hostile usage (deep nesting, huge numbers, strings, negatives, many values) never throws out of the meter: each call ends in exactly one of close or abandon', async () => {
    const unhandled: unknown[] = [];
    const onU = (e: unknown) => unhandled.push(e);
    process.on('unhandledRejection', onU);
    try {
      const deep = (n: number, leaf: string) => '{"a":'.repeat(n) + leaf + '}'.repeat(n);
      const usages = [
        `{"input_tokens":10,"output_tokens":1,"iterations":[${deep(50_000, '1')}]}`,
        `{"input_tokens":10,"output_tokens":1,"cache_creation":${deep(100_000, '0')}}`,
        `{"input_tokens":10,"output_tokens":1,"x":${'['.repeat(100_000)}${']'.repeat(100_000)}}`,
        `{"input_tokens":1e308,"output_tokens":1}`,
        `{"input_tokens":"10","output_tokens":1}`,
        `{"input_tokens":-10,"output_tokens":1}`,
        `{"input_tokens":10,"output_tokens":1,"cache_read_input_tokens":-5,"output_tokens_details":{"thinking_tokens":"x"}}`,
        `{"input_tokens":10,"output_tokens":1,"many":[${Array.from({ length: 20_000 }, () => '0').join(',')}]}`,
        `{"input_tokens":10,"output_tokens":1,"server_tool_use":{"web_search_requests":1e300}}`,
      ];
      const token = gw.issueRunCredential({ creatorId: 'alice', projectId: 'p' });
      for (const u of usages) {
        up.handle((_req, res) => { res.writeHead(200, ['content-type', 'application/json']); res.end(`{"model":"claude-sonnet-5-5","content":[],"usage":${u}}`); });
        const r = await send(url, { headers: ANTHROPIC_HEADERS(token), body: requestBody('claude-sonnet-5-5', false) });
        expect(r.status).toBe(200);
      }
      await gw.settled();
      await sleep(20);
      const states = charger.list().map((c) => c.state);
      expect(states).toHaveLength(usages.length);
      expect(states.every((s) => s === 'closed' || s === 'abandoned')).toBe(true);
      // unreadable shapes and unreadable input/output are abandoned; a readable floor is closed at its floor
      expect(states).toEqual(['abandoned', 'abandoned', 'abandoned', 'abandoned', 'abandoned', 'abandoned', 'closed', 'abandoned', 'closed']);
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onU);
    }
  });

  it('a provider that stalls is given up on after providerStallMs, and one that trickles past providerMaxMs too: the call is abandoned, the client told', async () => {
    const c = new FakeCharger({ alice: 10_000_000 });
    const g = createGateway({ upstreamBaseUrl: up.url, providerApiKey: KEY, charger: c, providerStallMs: 200, providerMaxMs: 600 });
    const gurl = (await g.listen(0, '127.0.0.1')).url;
    const token = g.issueRunCredential({ creatorId: 'alice', projectId: 'p' });
    // never answers
    up.handle(() => { /* silent */ });
    const t0 = Date.now();
    const a = await send(gurl, { headers: ANTHROPIC_HEADERS(token), body: requestBody('claude-sonnet-5-5', false) });
    expect(a.status).toBe(502);
    expect(Date.now() - t0).toBeLessThan(2_000);
    // headers, then a ping every 50 ms for ever: never stalled, but past the total deadline
    up.handle(async (_req, res) => {
      res.writeHead(200, ['content-type', 'text/event-stream']);
      while (!res.destroyed) { res.write('event: ping\ndata: {"type":"ping"}\n\n'); await sleep(50); }
    });
    const b = await send(gurl, { headers: ANTHROPIC_HEADERS(token), body: requestBody('claude-sonnet-5-5', true) });
    expect(b.aborted).toBe(true);
    await g.settled();
    await g.close();
    expect(c.list().map((x) => x.state)).toEqual(['abandoned', 'abandoned']);
    expect(c.alerts.map((x) => x.reason)).toEqual([expect.stringContaining('sent nothing for 200 ms'), expect.stringContaining('did not end within 600 ms')]);
  });

  it('a deadline that is not a whole number of milliseconds, at least 1, is refused when the gateway is made', () => {
    expect(() => createGateway({ upstreamBaseUrl: up.url, providerApiKey: KEY, charger, providerStallMs: 0 })).toThrow();
    expect(() => createGateway({ upstreamBaseUrl: up.url, providerApiKey: KEY, charger, providerMaxMs: 1.5 })).toThrow();
  });

  it('a model not in the price table is refused before anything is recorded or forwarded', async () => {
    const token = gw.issueRunCredential({ creatorId: 'alice', projectId: 'p' });
    for (const model of ['claude-made-up-9', 'claude-haiku-5-5-long-prompt']) {
      const r = await send(url, { headers: ANTHROPIC_HEADERS(token), body: requestBody(model, false) });
      expect(r.status).toBe(400);
      expect(JSON.parse(r.body.toString())).toMatchObject({ type: 'error', error: { type: 'invalid_request_error' } });
      expect(r.headers['x-should-retry']).toBe('false');
    }
    for (const bad of ['not json', JSON.stringify({ messages: [] }), JSON.stringify({ model: 7 })]) {
      const r = await send(url, { headers: ANTHROPIC_HEADERS(token), body: bad });
      expect(r.status).toBe(400);
    }
    expect(up.requests).toHaveLength(0);
    expect(charger.list()).toHaveLength(0);
  });

  it('two concurrent requests for different runs are charged to the right creators', async () => {
    // Each reply is held until both requests are at the provider, so the two are in flight together.
    const waiting: (() => void)[] = [];
    const bothIn = new Promise<void>((r) => { const t = setInterval(() => { if (waiting.length >= 2) { clearInterval(t); r(); } }, 2); });
    up.handle(async (req, res) => {
      await new Promise<void>((r) => { waiting.push(r); });
      const isBob = req.body.toString().includes('bob-prompt');
      const u = isBob ? wireUsage({ input: 1000, output: 0 }) : wireUsage({ input: 0, output: 1000 });
      if (isBob) await sseReply(sseEvents('claude-sonnet-5-5', u, 0).map((e) => Buffer.from(e)))(req, res);
      else jsonReply(messageJson('claude-sonnet-5-5', u))(req, res);
    });
    const ta = gw.issueRunCredential({ creatorId: 'alice', projectId: 'pa' });
    const tb = gw.issueRunCredential({ creatorId: 'bob', projectId: 'pb' });
    const pa = send(url, { headers: ANTHROPIC_HEADERS(ta), body: requestBody('claude-sonnet-5-5', false, 'alice-prompt') });
    const pb = send(url, { headers: ANTHROPIC_HEADERS(tb), body: requestBody('claude-sonnet-5-5', true, 'bob-prompt') });
    await bothIn;
    expect(charger.list().filter((c) => c.state === 'open')).toHaveLength(2);
    for (const w of waiting) w();
    await Promise.all([pa, pb]);
    await gw.settled();
    expect(charger.balance('alice')).toBe(10_000_000 - 10_000); // 1000 output tokens x 10
    expect(charger.balance('bob')).toBe(10_000_000 - 2_000); // 1000 input tokens x 2
    expect(charger.list().map((c) => `${c.creatorId}/${c.projectId}/${c.state}`).sort()).toEqual(['alice/pa/closed', 'bob/pb/closed']);
  });

  it('count_tokens is not recorded or charged', async () => {
    up.handle(jsonReply(JSON.stringify({ input_tokens: 99 })));
    const token = gw.issueRunCredential({ creatorId: 'alice', projectId: 'p' });
    const r = await send(url, { path: '/v1/messages/count_tokens', headers: ANTHROPIC_HEADERS(token), body: requestBody('claude-sonnet-5-5', false) });
    await gw.settled();
    expect(r.status).toBe(200);
    expect(charger.list()).toHaveLength(0);
    expect(charger.balance('alice')).toBe(10_000_000);
  });
});

describe('REQ-TECH-70, REQ-PROD-58: whatever the client does, the reply is read to its end and charged (F1); the request check judges what the provider reads (risk a); close lets calls finish (risk c)', () => {
  const big = (model: string) => {
    const events = sseEvents(model, wireUsage({ input: 1000, output: 1 }), 100);
    const filler = `event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'x'.repeat(16_000) } })}\n\n`;
    return { head: events.slice(0, 2).join(''), filler, tail: events.slice(2).join('') };
  };

  it('F1: 20 clients that never read, each sent 4 MB: every call charged, each client dropped past its bound, and what the gateway holds for them never passes the stated bound', async () => {
    const c = new FakeCharger({ alice: 1e12 });
    // bounds: 256 KiB a client, 1 MiB for all; a chunk from the provider socket is at most 64 KiB
    const g = createGateway({ upstreamBaseUrl: up.url, providerApiKey: KEY, charger: c, clientBufferBytes: 256 * 1024, clientBufferTotalBytes: 1024 * 1024, providerStallMs: 2_000 });
    const gurl = new URL((await g.listen(0, '127.0.0.1')).url);
    const { head, filler, tail } = big('claude-sonnet-5-5');
    up.handle(async (_req, res) => { res.writeHead(200, ['content-type', 'text/event-stream']); res.write(head); for (let i = 0; i < 250; i++) res.write(filler); res.end(tail); });
    const token = g.issueRunCredential({ creatorId: 'alice', projectId: 'p' });
    const http = await import('node:http');
    const body = requestBody('claude-sonnet-5-5', true);
    const held: import('node:http').ClientRequest[] = [];
    for (let i = 0; i < 20; i++) {
      const req = http.request({ host: gurl.hostname, port: gurl.port, method: 'POST', path: '/v1/messages', headers: ['Host', gurl.host, ...ANTHROPIC_HEADERS(token), 'Content-Length', String(Buffer.byteLength(body))], agent: false }, (res) => res.pause());
      req.on('error', () => {});
      req.end(body);
      held.push(req);
    }
    while (c.list().filter((x) => x.state !== 'open').length < 20 || c.list().length < 20) await sleep(20);
    await g.settled();
    const st = g.stats();
    for (const r of held) r.destroy();
    await g.close();
    expect(c.list().map((x) => [x.state, x.costUsdMicros])).toEqual(Array(20).fill(['closed', 3000]));
    expect(st.droppedClients).toBe(20);
    expect(st.peakClientBufferedBytes).toBeLessThanOrEqual(1024 * 1024 + 20 * 64 * 1024);
    expect(g.stats().clientBufferedBytes).toBe(0);
  });

  it('F1: a client slower than the provider but within its bound gets the whole reply byte for byte, and the call is charged when the provider ends, not when the client catches up', async () => {
    const c = new FakeCharger({ alice: 1e12 });
    const g = createGateway({ upstreamBaseUrl: up.url, providerApiKey: KEY, charger: c, providerStallMs: 300 });
    const gurl = (await g.listen(0, '127.0.0.1')).url;
    const { head, filler, tail } = big('claude-sonnet-5-5');
    const sent = head + filler.repeat(100) + tail; // about 1.6 MB, under the default 8 MiB
    up.handle(async (_req, res) => { res.writeHead(200, ['content-type', 'text/event-stream']); res.end(sent); });
    const token = g.issueRunCredential({ creatorId: 'alice', projectId: 'p' });
    const http = await import('node:http');
    const u = new URL(gurl);
    const body = requestBody('claude-sonnet-5-5', true);
    let chargedBeforeRead = false;
    const got = await new Promise<string>((resolve) => {
      const req = http.request({ host: u.hostname, port: u.port, method: 'POST', path: '/v1/messages', headers: ['Host', u.host, ...ANTHROPIC_HEADERS(token), 'Content-Length', String(Buffer.byteLength(body))], agent: false }, (res) => {
        res.pause();
        setTimeout(() => {
          chargedBeforeRead = c.list()[0]?.state === 'closed';
          const chunks: Buffer[] = [];
          res.on('data', (d: Buffer) => chunks.push(d));
          res.on('end', () => resolve(Buffer.concat(chunks).toString()));
          res.resume();
        }, 800);
      });
      req.end(body);
    });
    await g.settled();
    await g.close();
    const r = { body: Buffer.from(got) };
    expect(r.body.toString()).toBe(sent);
    expect(chargedBeforeRead).toBe(true);
    expect(c.list().map((x) => [x.state, x.costUsdMicros])).toEqual([['closed', 3000]]);
  });

  it('risk a: a key given twice in any object (escaped or not) is refused before forwarding; a key differing only in case from a checked one; container; a context edit that is not a clearing edit', async () => {
    const token = gw.issueRunCredential({ creatorId: 'alice', projectId: 'p' });
    const refused = [
      '{"model":"claude-opus-5-5","max_tokens":100,"speed":"fast","messages":[{"role":"user","content":"go"}],"speed":"standard"}',
      '{"model":"claude-opus-5-5","max_tokens":100,"sp\\u0065ed":"fast","messages":[],"speed":"standard"}',
      '{"model":"claude-opus-5-5","max_tokens":100,"tools":[{"type":"code_execution_20250825","name":"c","type":"custom","input_schema":{"type":"object"}}],"messages":[]}',
      '{"model":"claude-opus-5-5","max_tokens":100,"messages":[{"role":"user","content":[{"type":"text","text":"a","text":"b"}]}]}',
      JSON.stringify({ model: 'claude-opus-5-5', max_tokens: 100, messages: [], Speed: 'fast' }),
      JSON.stringify({ model: 'claude-opus-5-5', max_tokens: 100, messages: [], tools: [{ Type: 'code_execution_20250825', name: 'c' }] }),
      JSON.stringify({ model: 'claude-opus-5-5', max_tokens: 100, messages: [], container: { skills: [] } }),
      JSON.stringify({ model: 'claude-opus-5-5', max_tokens: 100, messages: [], context_management: { edits: [{ type: 'compact_20260112' }] } }),
      JSON.stringify({ model: 'claude-opus-5-5', max_tokens: 100, messages: [], context_management: { edits: [], compaction: true } }),
    ];
    for (const b of refused) {
      const r = await send(url, { headers: ANTHROPIC_HEADERS(token), body: b });
      expect(r.status, b).toBe(400);
      expect(r.headers['x-should-retry'], b).toBe('false');
    }
    expect(up.requests).toHaveLength(0);
    expect(charger.list()).toHaveLength(0);
  });

  it('risk a: a body with no duplicate is forwarded byte for byte, whitespace and escapes as sent; clearing context edits (what the SDK sends) are allowed', async () => {
    up.handle(jsonReply(messageJson('claude-opus-5-5', wireUsage({ input: 10, output: 1 }))));
    const token = gw.issueRunCredential({ creatorId: 'alice', projectId: 'p' });
    const allowed = [
      '{ "model" : "claude-opus-5-5", "max_tokens":100, "messages":[{"role":"user","content":"caf\\u00e9 \\"q\\" a,b"}], "metadata":{"user_id":"u"} }',
      JSON.stringify({ model: 'claude-opus-5-5', max_tokens: 100, messages: [{ role: 'user', content: 'go' }], context_management: { edits: [{ type: 'clear_thinking_20251015', keep: 'all' }, { type: 'clear_tool_uses_20250919' }] } }),
      JSON.stringify({ model: 'claude-opus-5-5', max_tokens: 100, messages: [{ role: 'user', content: [{ type: 'text', text: 'a' }, { type: 'text', text: 'a' }] }], container: null }),
    ];
    for (const b of allowed) expect((await send(url, { headers: ANTHROPIC_HEADERS(token), body: b })).status, b).toBe(200);
    await gw.settled();
    expect(up.requests.map((r) => r.body.toString())).toEqual(allowed);
  });

  it('risk c: close() lets the calls in flight finish and be charged, refuses new requests meanwhile (503), and cuts what is still running after its grace', async () => {
    const c = new FakeCharger({ alice: 1e12 });
    const g = createGateway({ upstreamBaseUrl: up.url, providerApiKey: KEY, charger: c });
    const gurl = (await g.listen(0, '127.0.0.1')).url;
    up.handle(async (_req, res) => {
      res.writeHead(200, ['content-type', 'text/event-stream']);
      for (const e of sseEvents('claude-sonnet-5-5', wireUsage({ input: 1000, output: 1 }), 100)) { res.write(e); await sleep(60); }
      res.end();
    });
    const token = g.issueRunCredential({ creatorId: 'alice', projectId: 'p' });
    const replies = Array.from({ length: 5 }, () => send(gurl, { headers: ANTHROPIC_HEADERS(token), body: requestBody('claude-sonnet-5-5', true) }));
    await sleep(150);
    const closing = g.close();
    const late = await send(gurl, { headers: ANTHROPIC_HEADERS(token), body: requestBody('claude-sonnet-5-5', true) }).catch(() => null);
    await closing;
    const done = await Promise.all(replies);
    expect(done.map((r) => r.status)).toEqual(Array(5).fill(200));
    expect(c.list().map((x) => [x.state, x.costUsdMicros])).toEqual(Array(5).fill(['closed', 3000]));
    expect(late === null || late.status === 503).toBe(true);

    // a provider that never answers: cut after the grace, abandoned and raised
    const c2 = new FakeCharger({ alice: 1e12 });
    const g2 = createGateway({ upstreamBaseUrl: up.url, providerApiKey: KEY, charger: c2 });
    const g2url = (await g2.listen(0, '127.0.0.1')).url;
    up.handle(() => { /* never answers */ });
    const t2 = g2.issueRunCredential({ creatorId: 'alice', projectId: 'p' });
    void send(g2url, { headers: ANTHROPIC_HEADERS(t2), body: requestBody('claude-sonnet-5-5', false) }).catch(() => null);
    await sleep(100);
    const started = Date.now();
    await g2.close({ graceMs: 300 });
    expect(Date.now() - started).toBeGreaterThanOrEqual(290);
    expect(c2.list().map((x) => x.state)).toEqual(['abandoned']);
    expect(c2.alerts[0].reason).toMatch(/shut down/);
  });
});


// ---------------------------------------------------------------------------------------------------------------
// G3-1 of docs/verification/credits-gateway-3-2026-12-04.md: no one request may take the gateway down.
// ---------------------------------------------------------------------------------------------------------------
describe('REQ-TECH-70 (G3-1): a request body is bounded before it is parsed; a fault in one request is that request\'s alone', () => {
  const body = (extra: string) => `{"model":"claude-sonnet-5-5","max_tokens":5,"messages":[{"role":"user","content":"x"}],"a":${extra}}`;

  it('nesting past 64 levels is refused 400 before anything is parsed, recorded or forwarded; 64 levels pass', async () => {
    const token = gw.issueRunCredential({ creatorId: 'alice', projectId: 'p' });
    up.handle(jsonReply(messageJson('claude-sonnet-5-5', wireUsage({ input: 1, output: 1 }))));
    // the top-level object is level 1; 63 arrays inside it make 64
    const ok = await send(url, { headers: ANTHROPIC_HEADERS(token), body: body('['.repeat(MAX_JSON_DEPTH - 1) + ']'.repeat(MAX_JSON_DEPTH - 1)) });
    expect(ok.status).toBe(200);
    const deep = await send(url, { headers: ANTHROPIC_HEADERS(token), body: body('['.repeat(MAX_JSON_DEPTH) + ']'.repeat(MAX_JSON_DEPTH)) });
    expect(deep.status).toBe(400);
    expect(JSON.parse(deep.body.toString()).error.message).toMatch(/nested deeper than 64 levels/);
    expect(deep.headers['x-should-retry']).toBe('false');
    await gw.settled();
    expect(up.requests).toHaveLength(1);
    expect(charger.list()).toHaveLength(1);
  });

  it('the Verifier\'s 57 MiB body nested 30 million deep is refused in well under a second, in little memory, while another creator\'s stream in flight is charged', async () => {
    const tA = gw.issueRunCredential({ creatorId: 'alice', projectId: 'p' });
    const tB = gw.issueRunCredential({ creatorId: 'bob', projectId: 'q' });
    up.handle(sseReply(sseEvents('claude-sonnet-5-5', wireUsage({ input: 1000, output: 1 }), 100).map((e) => Buffer.from(e)), { gapMs: 30 }));
    const bob = send(url, { headers: ANTHROPIC_HEADERS(tB), body: requestBody('claude-sonnet-5-5', true) });
    const depth = 30_000_000;
    const hostile = body('['.repeat(depth) + ']'.repeat(depth));
    const heap0 = process.memoryUsage().heapUsed;
    const t0 = Date.now();
    const r = await send(url, { headers: ANTHROPIC_HEADERS(tA), body: hostile });
    const ms = Date.now() - t0;
    const grew = process.memoryUsage().heapUsed - heap0;
    expect(r.status).toBe(400);
    expect(ms).toBeLessThan(3_000);
    expect(grew).toBeLessThan(400 * 1024 * 1024);
    expect((await bob).status).toBe(200);
    await gw.settled();
    expect(charger.list().map((c) => [c.creatorId, c.state])).toEqual([['bob', 'closed']]);
  }, 60_000);

  it('more keys and values than maxJsonValues is refused 400 (64 MiB of "{}," would be 21 million objects); the scan counts keys, strings, numbers, literals, objects and arrays', async () => {
    const g = createGateway({ upstreamBaseUrl: up.url, providerApiKey: KEY, charger, maxJsonValues: 1000 });
    const gurl = (await g.listen(0, '127.0.0.1')).url;
    try {
      const token = g.issueRunCredential({ creatorId: 'alice', projectId: 'p' });
      const wide = await send(gurl, { headers: ANTHROPIC_HEADERS(token), body: body('[' + Array(1000).fill('{}').join(',') + ']') });
      expect(wide.status).toBe(400);
      expect(JSON.parse(wide.body.toString()).error.message).toMatch(/more than 1000 keys and values/);
      expect(up.requests).toHaveLength(0);
      expect(charger.list()).toHaveLength(0);
    } finally {
      await g.close();
    }
    expect(scanJson('{"a":[1,true,null,"s",{"b":-2.5e3}]}', { maxValues: 10 })).toEqual({ ok: true, duplicate: null });
    expect(scanJson('{"a":[1,true,null,"s",{"b":-2.5e3}]}', { maxValues: 9 })).toMatchObject({ ok: false, reason: 'values' });
    expect(scanJson('{"a":{"b":1,"c":[{"d":1,"d":2}]}}')).toEqual({ ok: true, duplicate: 'a.c[0].d' });
    expect(scanJson('{"a":"\\q"}')).toMatchObject({ ok: true });
    expect(scanJson('{"a\\q":1}')).toMatchObject({ ok: false, reason: 'invalid' });
  });

  it('the third report\'s RISK: a body that is not valid UTF-8, or whose top-level keys are not printable ASCII (the long s, "ſpeed"), is refused 400: the check and the provider can then only read the same text', async () => {
    const token = gw.issueRunCredential({ creatorId: 'alice', projectId: 'p' });
    const M = `"model":"claude-sonnet-5-5","max_tokens":5,"messages":[{"role":"user","content":"x"}]`;
    const overlong = Buffer.concat([Buffer.from(`{${M},"spe`), Buffer.from([0xc1, 0xa5]), Buffer.from('d":"fast"}')]);
    const lone = Buffer.concat([Buffer.from(`{${M},"metadata":{"user_id":"`), Buffer.from([0xff]), Buffer.from('"}}')]);
    for (const b of [overlong, lone, Buffer.from(`{${M},"ſpeed":"fast"}`), Buffer.from(`{${M},"speed\u0000":"fast"}`)]) {
      const r = await send(url, { headers: ANTHROPIC_HEADERS(token), body: b });
      expect(r.status, b.toString()).toBe(400);
    }
    // non-ASCII text inside values (a prompt in any language) is untouched
    up.handle(jsonReply(messageJson('claude-sonnet-5-5', wireUsage({ input: 1, output: 1 }))));
    const ok = Buffer.from(`{"model":"claude-sonnet-5-5","max_tokens":5,"messages":[{"role":"user","content":"ſ é 漢字 🎬"}],"metadata":{"user_id":"ünï"}}`);
    expect((await send(url, { headers: ANTHROPIC_HEADERS(token), body: ok })).status).toBe(200);
    await gw.settled();
    expect(up.requests.map((r) => r.body.equals(ok))).toEqual([true]);
  });

  it('a fault while relaying one reply (the provider\'s status text holds a character Node will not write: it used to throw out of an event listener and kill the process) is caught: the reply goes on without the text, the call is charged once, the gateway serves the next request', async () => {
    const raw = net.createServer((sock) => {
      let got = '';
      sock.on('data', (d) => {
        got += d.toString('latin1');
        const end = got.indexOf('\r\n\r\n');
        if (end < 0) return;
        const len = Number(/content-length: (\d+)/i.exec(got)?.[1] ?? 0);
        if (got.length - end - 4 < len) return;
        const b = messageJson('claude-sonnet-5-5', wireUsage({ input: 1000, output: 100 }));
        sock.end(`HTTP/1.1 200 OK\x7fX\r\ncontent-type: application/json\r\ncontent-length: ${Buffer.byteLength(b)}\r\n\r\n${b}`);
      });
    });
    await new Promise<void>((r) => raw.listen(0, '127.0.0.1', r));
    const g = createGateway({ upstreamBaseUrl: `http://127.0.0.1:${(raw.address() as net.AddressInfo).port}`, providerApiKey: KEY, charger });
    const gurl = (await g.listen(0, '127.0.0.1')).url;
    try {
      const token = g.issueRunCredential({ creatorId: 'alice', projectId: 'p' });
      const r = await send(gurl, { headers: ANTHROPIC_HEADERS(token), body: requestBody('claude-sonnet-5-5', false) });
      expect(r.status).toBe(200);
      expect(JSON.parse(r.body.toString()).usage.input_tokens).toBe(1000);
      const r2 = await send(gurl, { headers: ANTHROPIC_HEADERS(token), body: requestBody('claude-sonnet-5-5', false) });
      expect(r2.status).toBe(200);
      await g.settled();
      expect(charger.list().map((c) => [c.state, c.costUsdMicros])).toEqual([['closed', 3000], ['closed', 3000]]);
    } finally {
      await g.close();
      await new Promise<void>((r) => raw.close(() => r()));
    }
  });

  it('a fault in handling one request (here the price table throws) is answered 500 and counted; nothing is recorded or forwarded for it; the next request is served and charged', async () => {
    const armed = { on: false };
    const trap = <T,>(f: () => T): T => { if (armed.on) throw new Error('a fault injected by the test'); return f(); };
    const table = new Proxy({ ...PRICE_TABLE_FROM_EVIDENCE } as Record<string, unknown>, {
      get: (o, k, r) => trap(() => Reflect.get(o, k, r)),
      has: (o, k) => trap(() => Reflect.has(o, k)),
      getOwnPropertyDescriptor: (o, k) => trap(() => Reflect.getOwnPropertyDescriptor(o, k)),
    });
    const g = createGateway({ upstreamBaseUrl: up.url, providerApiKey: KEY, charger, priceTable: table as never });
    const gurl = (await g.listen(0, '127.0.0.1')).url;
    try {
      const token = g.issueRunCredential({ creatorId: 'alice', projectId: 'p' });
      up.handle(jsonReply(messageJson('claude-sonnet-5-5', wireUsage({ input: 1000, output: 100 }))));
      armed.on = true;
      const bad = await send(gurl, { headers: ANTHROPIC_HEADERS(token), body: requestBody('claude-sonnet-5-5', false) });
      armed.on = false;
      expect(bad.status).toBe(500);
      expect(g.stats().faults).toBe(1);
      expect(up.requests).toHaveLength(0);
      const good = await send(gurl, { headers: ANTHROPIC_HEADERS(token), body: requestBody('claude-sonnet-5-5', false) });
      expect(good.status).toBe(200);
      await g.settled();
      expect(charger.list().map((c) => [c.state, c.costUsdMicros])).toEqual([['closed', 3000]]);
    } finally {
      await g.close();
    }
  });
});

// ---------------------------------------------------------------------------------------------------------------
// G4-1 of docs/verification/credits-gateway-4-2026-12-04.md: request bodies being received are bounded per request,
// per creator and in all, and a body is not read until there is room for it.
// ---------------------------------------------------------------------------------------------------------------
describe('REQ-TECH-70 (G4-1): bytes of request bodies being received are bounded per request, per creator and in all; nothing is buffered before the credential is checked', () => {
  /** A raw request: headers declaring `declared` bytes (or chunked), then `first` bytes of body; the rest held back. */
  function hold(base: string, token: string | null, opts: { declared?: number; first?: number; chunked?: boolean } = {}) {
    const u = new URL('/v1/messages', base);
    const s = net.connect(Number(u.port), u.hostname);
    let out = '';
    s.on('data', (d) => { out += d.toString('latin1'); });
    s.on('error', () => {});
    const closed = new Promise<void>((r) => s.on('close', () => r()));
    const lines = ['POST /v1/messages HTTP/1.1', `Host: ${u.host}`, 'content-type: application/json', 'anthropic-version: 2023-06-01'];
    if (token) lines.push(`x-api-key: ${token}`);
    if (opts.chunked) lines.push('transfer-encoding: chunked'); else lines.push(`content-length: ${opts.declared ?? 0}`);
    s.write(lines.join('\r\n') + '\r\n\r\n');
    const first = opts.first ?? 0;
    if (first > 0) s.write(opts.chunked ? `${first.toString(16)}\r\n${'a'.repeat(first)}\r\n` : 'a'.repeat(first));
    return {
      socket: s,
      /** The status line's code once a reply has begun, else null. */
      status: () => (/^HTTP\/1\.1 (\d{3})/.exec(out)?.[1] ? Number(/^HTTP\/1\.1 (\d{3})/.exec(out)![1]) : null),
      reply: () => out,
      closed,
      write: (data: string) => s.write(data),
      destroy: () => s.destroy(),
    };
  }
  const waitFor = async (f: () => boolean, ms = 5000) => { const end = Date.now() + ms; while (!f() && Date.now() < end) await sleep(10); return f(); };
  const small = () => requestBody('claude-sonnet-5-5', false);

  it('a body declaring more than maxRequestBytes is refused 413 (x-should-retry: false, Connection: close) before any of it is read; a body sent without a length is refused as soon as it passes the bound; a request with no valid credential is refused 401 and none of its body is held', async () => {
    const g = createGateway({ upstreamBaseUrl: up.url, providerApiKey: KEY, charger, maxRequestBytes: 64 * 1024 });
    const base = (await g.listen(0, '127.0.0.1')).url;
    const token = g.issueRunCredential({ creatorId: 'alice', projectId: 'p' });
    try {
      const big = hold(base, token, { declared: 64 * 1024 + 1 });
      expect(await waitFor(() => big.status() !== null)).toBe(true);
      expect(big.status()).toBe(413);
      expect(big.reply()).toMatch(/x-should-retry: false/i);
      expect(big.reply()).toMatch(/connection: close/i);
      expect(JSON.parse(big.reply().slice(big.reply().indexOf('\r\n\r\n') + 4)).error.type).toBe('request_too_large');
      await big.closed; // the gateway closed the connection: nothing more of the body is read
      const chunked = hold(base, token, { chunked: true, first: 40 * 1024 });
      chunked.write(`${(40 * 1024).toString(16)}\r\n${'a'.repeat(40 * 1024)}\r\n`);
      expect(await waitFor(() => chunked.status() !== null)).toBe(true);
      expect(chunked.status()).toBe(413);
      const anon = hold(base, null, { declared: 50 * 1024 * 1024, first: 1024 });
      const forged = hold(base, 'vfrun_forged', { declared: 50 * 1024 * 1024, first: 1024 });
      expect(await waitFor(() => anon.status() !== null && forged.status() !== null)).toBe(true);
      expect([anon.status(), forged.status()]).toEqual([401, 401]);
      // not read: the gateway closes the connection after the 401 rather than taking the rest of the 50 MiB
      expect(anon.reply()).toMatch(/connection: close/i);
      await Promise.all([anon.closed, forged.closed]);
      const st = g.stats();
      // only the chunked body was ever held, and never more of it than the bound (the 413 came as it passed it)
      expect(st.peakRequestBodyBytes).toBeGreaterThanOrEqual(40 * 1024);
      expect(st.peakRequestBodyBytes).toBeLessThanOrEqual(64 * 1024);
      expect(st.requestBodyBytes).toBe(0);
      expect(st.bodiesRefused).toBe(2);
      expect(up.requests).toHaveLength(0);
      expect(charger.list()).toHaveLength(0);
      for (const h of [chunked, anon, forged]) h.destroy();
    } finally {
      await g.close();
    }
  });

  it('per creator: one creator\'s bodies still arriving hold at most requestBodyCreatorBytes; a further body of that creator is not read and waits for room, is let in when room is made, and is refused 429 (rate_limit_error, x-should-retry: false: the probe found the SDK does not retry it) past requestBodyWaitMs; another creator is served meanwhile; past requestBodyTotalBytes all creators wait', async () => {
    const MiB = 1024 * 1024;
    const g = createGateway({
      upstreamBaseUrl: up.url, providerApiKey: KEY, charger,
      maxRequestBytes: MiB, requestBodyCreatorBytes: 2 * MiB, requestBodyTotalBytes: 3 * MiB, requestBodyWaitMs: 400,
    });
    const base = (await g.listen(0, '127.0.0.1')).url;
    const tA = g.issueRunCredential({ creatorId: 'alice', projectId: 'p' });
    const tB = g.issueRunCredential({ creatorId: 'bob', projectId: 'q' });
    up.handle(jsonReply(messageJson('claude-sonnet-5-5', wireUsage({ input: 10, output: 1 }))));
    try {
      // alice: two bodies of 1 MiB declared, half sent, the rest held back: 2 MiB taken, her bound
      const a1 = hold(base, tA, { declared: MiB, first: MiB / 2 });
      const a2 = hold(base, tA, { declared: MiB, first: MiB / 2 });
      expect(await waitFor(() => g.stats().requestBodyBytes === 2 * MiB)).toBe(true);
      // a third body of alice's waits, nothing of it read, and is refused 429 after the wait
      const t0 = Date.now();
      const a3 = send(base, { headers: ANTHROPIC_HEADERS(tA), body: small() });
      await sleep(100);
      expect(g.stats().bodiesWaiting).toBe(1);
      // bob is served meanwhile
      expect((await send(base, { headers: ANTHROPIC_HEADERS(tB), body: small() })).status).toBe(200);
      const r3 = await a3;
      expect(r3.status).toBe(429);
      expect(Date.now() - t0).toBeGreaterThanOrEqual(380);
      expect(r3.headers['x-should-retry']).toBe('false');
      expect(JSON.parse(r3.body.toString()).error.type).toBe('rate_limit_error');
      // a fourth waits, and is let in as soon as one of alice's held bodies goes away
      const a4 = send(base, { headers: ANTHROPIC_HEADERS(tA), body: small() });
      await sleep(100);
      expect(g.stats().bodiesWaiting).toBe(1);
      a1.destroy();
      expect((await a4).status).toBe(200);
      // total: bob holds 1 MiB as well (alice 1 MiB + bob 1 MiB + ... ), then carol's body waits for the total
      const b1 = hold(base, tB, { declared: MiB, first: 1000 });
      const a5 = hold(base, tA, { declared: MiB, first: 1000 });
      expect(await waitFor(() => g.stats().requestBodyBytes === 3 * MiB)).toBe(true);
      charger.balances.set('carol', 1e9);
      const tC = g.issueRunCredential({ creatorId: 'carol', projectId: 'r' });
      const c1 = await send(base, { headers: ANTHROPIC_HEADERS(tC), body: small() });
      expect(c1.status).toBe(429); // carol holds nothing, but all creators together are at requestBodyTotalBytes
      for (const h of [a2, b1, a5]) h.destroy();
      expect(await waitFor(() => g.stats().requestBodyBytes === 0)).toBe(true);
      expect((await send(base, { headers: ANTHROPIC_HEADERS(tC), body: small() })).status).toBe(200);
      await g.settled();
      // nothing of a refused or abandoned body was forwarded or recorded
      expect(up.requests.map((r) => r.body.toString())).toEqual([small(), small(), small()]);
      expect(charger.list().map((c) => c.state)).toEqual(['closed', 'closed', 'closed']);
    } finally {
      await g.close();
    }
  });

  it('a body that does not arrive within requestBodyTimeoutMs is refused 408 and its bytes are released; the bounds are checked when the gateway is made', async () => {
    const g = createGateway({ upstreamBaseUrl: up.url, providerApiKey: KEY, charger, requestBodyTimeoutMs: 300 });
    const base = (await g.listen(0, '127.0.0.1')).url;
    const token = g.issueRunCredential({ creatorId: 'alice', projectId: 'p' });
    try {
      const h = hold(base, token, { declared: 10_000, first: 5_000 });
      expect(await waitFor(() => g.stats().requestBodyBytes === 10_000)).toBe(true);
      expect(await waitFor(() => h.status() !== null, 3000)).toBe(true);
      expect(h.status()).toBe(408);
      expect(g.stats().requestBodyBytes).toBe(0);
      h.destroy();
    } finally {
      await g.close();
    }
    const o = { upstreamBaseUrl: up.url, providerApiKey: KEY, charger };
    expect(() => createGateway({ ...o, maxRequestBytes: 2048, requestBodyCreatorBytes: 1024 })).toThrow(/requestBodyCreatorBytes/);
    expect(() => createGateway({ ...o, requestBodyCreatorBytes: 512 * 1024 * 1024, requestBodyTotalBytes: 256 * 1024 * 1024 })).toThrow(/requestBodyTotalBytes/);
    expect(() => createGateway({ ...o, requestBodyWaitMs: 0 })).toThrow(/requestBodyWaitMs/);
  });

  it('close() refuses a body still waiting for room at once (503), not after its wait', async () => {
    const MiB = 1024 * 1024;
    const g = createGateway({ upstreamBaseUrl: up.url, providerApiKey: KEY, charger, maxRequestBytes: MiB, requestBodyCreatorBytes: MiB, requestBodyWaitMs: 60_000 });
    const base = (await g.listen(0, '127.0.0.1')).url;
    const token = g.issueRunCredential({ creatorId: 'alice', projectId: 'p' });
    const h = hold(base, token, { declared: MiB, first: 10 });
    expect(await waitFor(() => g.stats().requestBodyBytes === MiB)).toBe(true);
    const waiting = send(base, { headers: ANTHROPIC_HEADERS(token), body: small() });
    expect(await waitFor(() => g.stats().bodiesWaiting === 1)).toBe(true);
    const t0 = Date.now();
    const closing = g.close({ graceMs: 200 });
    expect((await waiting).status).toBe(503);
    expect(Date.now() - t0).toBeLessThan(5_000);
    h.destroy();
    await closing;
  });
});
