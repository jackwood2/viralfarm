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
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { createGateway, CREDIT_REFUSAL_MARKER, defaultCreditRefusal, isCreditRefusal, type Gateway } from '../lib/gateway';
import { startUpstream, FakeCharger, send, jsonReply, messageJson, wireUsage, sleep, ANTHROPIC_HEADERS, requestBody, type Upstream } from './helpers/gateway';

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

  it.todo('against the real Agent SDK: what the SDK reports to its host for the default refusal (an SDKAssistantMessageError of billing_error?), fixed in this file');
  it.todo('against the real Agent SDK: the refused request is not retried (x-should-retry: false honoured for a 402)');
  it.todo('with the host built: the project ends up paused, not failed, and goes on after credits are added (REQ-PROD-63)');
});
