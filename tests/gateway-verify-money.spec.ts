// Verifier's attacks on lib/gateway: the money paths (REQ-TECH-70, 71; REQ-PROD-58, 62 as the gateway serves them).
//
// FAULT tests fail now and show a row's words broken; RISK tests pass and record behaviour that breaks no row's
// words. See docs/verification/credits-gateway-2026-12-04.md.
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { createGateway, type Gateway, type GatewayLogEntry, type ReportedUsage } from '../lib/gateway';
import {
  startUpstream, FakeCharger, send, jsonReply, sseReply, messageJson, wireUsage, sseEvents, sleep,
  ANTHROPIC_HEADERS, requestBody, type Upstream,
} from './helpers/gateway';

const KEY = 'sk-ant-verify-money-0000000000';
let up: Upstream;
let gw: Gateway;
let url: string;
let charger: FakeCharger;
let logs: GatewayLogEntry[];

beforeAll(async () => { up = await startUpstream(); });
afterAll(async () => { await gw?.close(); await up?.close(); });
beforeEach(async () => {
  await gw?.close();
  up.requests.length = 0;
  logs = [];
  charger = new FakeCharger({ alice: 10_000_000, tiny: 1, zero: 0 });
  gw = createGateway({ upstreamBaseUrl: up.url, providerApiKey: KEY, charger, log: (e) => logs.push(e) });
  url = (await gw.listen(0, '127.0.0.1')).url;
});

describe('gateway money paths (Verifier)', () => {
  it('FAULT (medium): a call the agent asks to run in fast mode, US-only or with a server tool is read to its end, never deducted, and never stops the work: a creator at 1 millionth makes 20 such calls', async () => {
    // The agent's process controls the request body; the gateway forwards it as it is. The provider's reply reports
    // the usage (its tokens are known), the gateway declines to price it and abandons the call, so the balance never
    // moves and the zero-balance refusal (REQ-TECH-71, REQ-PROD-62) is never reached. REQ-TECH-70: "when the reply has
    // been read, the token counts ... of every kind that is billed; from those ... it computes the call's cost and
    // deducts it". REQ-PROD-58: "ViralFarm absorbs no provider cost".
    const modifiers = [{ speed: 'fast' }, { inference_geo: 'us' }, { server_tool_use: { web_search_requests: 1 } }, { service_tier: 'priority' }];
    let i = 0;
    up.handle((req, res) => {
      const extra = modifiers[i++ % modifiers.length];
      return jsonReply(messageJson('claude-opus-5-5', { ...wireUsage({ input: 50_000, output: 8_000 }), ...extra }))(req, res);
    });
    const token = gw.issueRunCredential({ creatorId: 'tiny', projectId: 'p' });
    const statuses: number[] = [];
    for (let n = 0; n < 20; n++) {
      const body = JSON.stringify({ model: 'claude-opus-5-5', max_tokens: 8000, speed: 'fast', messages: [{ role: 'user', content: 'go' }] });
      statuses.push((await send(url, { headers: ANTHROPIC_HEADERS(token), body })).status);
    }
    await gw.settled();
    // Each forwarded call cost at least the standard price: Opus 5.5, 50,000 in x 4 + 8,000 out x 20 = 360,000 micros.
    // Either fix passes: refuse such a request before forwarding it, or price it and deduct it (the next is then
    // refused at a deficit). Today all 20 are forwarded, answered 200, and nothing is deducted.
    const forwarded = up.requests.length;
    const deducted = 1 - charger.balance('tiny');
    expect({ forwarded, ok: statuses.filter((s) => s === 200).length, deducted }).toEqual({ forwarded, ok: statuses.filter((s) => s === 200).length, deducted: Math.max(deducted, forwarded * 360_000) });
  });

  it('FAULT (low): a closeCall that fails is not retried and not raised (no abandonCall): the measured cost is only in an error log line, and the call stays open with no alert', async () => {
    // REQ-TECH-70 "computes the call's cost and deducts it"; the Charger contract makes abandonCall the way a call
    // is "raised to the team". A transient failure of the balance's database at the moment of closing loses the charge.
    up.handle(jsonReply(messageJson('claude-sonnet-5-5', wireUsage({ input: 1000, output: 100 }))));
    let closeAttempts = 0;
    const realClose = charger.closeCall.bind(charger);
    charger.closeCall = async (c) => { closeAttempts++; if (closeAttempts === 1) throw new Error('connection reset'); return realClose(c); };
    const token = gw.issueRunCredential({ creatorId: 'alice', projectId: 'p' });
    const r = await send(url, { headers: ANTHROPIC_HEADERS(token), body: requestBody('claude-sonnet-5-5', false) });
    await gw.settled();
    expect(r.status).toBe(200);
    expect(logs.some((l) => l.event === 'call.close_failed' && l.costUsdMicros === 3000)).toBe(true);
    const call = charger.list()[0];
    // Either the close is retried (and the call is closed, 3,000 deducted) or the call is raised to the team.
    const handled = call.state === 'closed' || charger.alerts.length === 1;
    expect(handled, `state ${call.state}, alerts ${charger.alerts.length}, close attempts ${closeAttempts}`).toBe(true);
  });

  it('RISK: concurrent calls at a balance of 1 millionth all pass the check; the deficit is bounded only by how many the agent sends at once (REQ-PROD-62 allows "the calls that were in flight")', async () => {
    const hold: (() => void)[] = [];
    up.handle(async (req, res) => {
      await new Promise<void>((r) => hold.push(r));
      jsonReply(messageJson('claude-opus-5-5', wireUsage({ input: 10_000, output: 1_000 })))(req, res);
    });
    const token = gw.issueRunCredential({ creatorId: 'tiny', projectId: 'p' });
    const N = 40;
    const replies = Array.from({ length: N }, () => send(url, { headers: ANTHROPIC_HEADERS(token), body: requestBody('claude-opus-5-5', false) }));
    while (hold.length < N) await sleep(5);
    for (const h of hold) h();
    const rs = await Promise.all(replies);
    await gw.settled();
    expect(rs.every((r) => r.status === 200)).toBe(true);
    expect(charger.balance('tiny')).toBe(1 - N * 60_000);
    // the next is refused
    up.handle(jsonReply(messageJson('claude-opus-5-5', wireUsage({ input: 1, output: 1 }))));
    expect((await send(url, { headers: ANTHROPIC_HEADERS(token), body: requestBody('claude-opus-5-5', false) })).status).toBe(402);
  });

  it('concurrent calls at zero: all refused, none forwarded or recorded', async () => {
    up.handle(jsonReply(messageJson('claude-sonnet-5-5', wireUsage({ input: 1, output: 1 }))));
    const token = gw.issueRunCredential({ creatorId: 'zero', projectId: 'p' });
    const rs = await Promise.all(Array.from({ length: 30 }, () => send(url, { headers: ANTHROPIC_HEADERS(token), body: requestBody('claude-sonnet-5-5', true) })));
    await gw.settled();
    expect(rs.map((r) => r.status)).toEqual(Array(30).fill(402));
    expect(up.requests).toHaveLength(0);
    expect(charger.list()).toHaveLength(0);
  });

  it('the balance changing between the check and the reply: the call is charged in full (a deficit), whatever the balance became', async () => {
    up.handle(async (req, res) => {
      charger.balances.set('alice', 5); // spent elsewhere meanwhile
      jsonReply(messageJson('claude-sonnet-5-5', wireUsage({ input: 1000, output: 100 })))(req, res);
    });
    const token = gw.issueRunCredential({ creatorId: 'alice', projectId: 'p' });
    await send(url, { headers: ANTHROPIC_HEADERS(token), body: requestBody('claude-sonnet-5-5', false) });
    await gw.settled();
    expect(charger.balance('alice')).toBe(5 - 3000);
  });

  it('an ended run\'s request already in flight is still measured and charged to that run\'s creator', async () => {
    const events = sseEvents('claude-sonnet-5-5', wireUsage({ input: 1000, output: 1 }), 100);
    const token = gw.issueRunCredential({ creatorId: 'alice', projectId: 'p' });
    up.handle(sseReply(events.map((e) => Buffer.from(e)), { gapMs: 10, beforeChunk: async (i) => { if (i === 3) gw.endRun(token); } }));
    const r = await send(url, { headers: ANTHROPIC_HEADERS(token), body: requestBody('claude-sonnet-5-5', true) });
    await gw.settled();
    expect(r.status).toBe(200);
    expect(charger.list()[0]).toMatchObject({ state: 'closed', creatorId: 'alice', costUsdMicros: 3000 });
    expect((await send(url, { headers: ANTHROPIC_HEADERS(token), body: requestBody('claude-sonnet-5-5', true) })).status).toBe(401);
  });

  it('RISK: a client that drops the connection after the last content but before message_delta gets the work unmeasured: the gateway cuts the provider off rather than reading the reply to its end (REQ-TECH-70 allows "a dropped connection"; REQ-PROD-58 wants no cost absorbed)', async () => {
    const events = sseEvents('claude-opus-5-5', wireUsage({ input: 50_000, output: 1 }), 8_000);
    const iDelta = events.findIndex((e) => e.startsWith('event: message_delta'));
    const sentAll: boolean[] = [];
    up.handle(async (_req, res) => {
      const n = sentAll.push(false) - 1;
      res.writeHead(200, ['Content-Type', 'text/event-stream']);
      for (let i = 0; i < events.length; i++) {
        if (res.destroyed) return;
        res.write(events[i]);
        await sleep(i === iDelta - 1 ? 80 : 2);
      }
      sentAll[n] = !res.destroyed;
      res.end();
    });
    const token = gw.issueRunCredential({ creatorId: 'alice', projectId: 'p' });
    // a client that reads to the end: charged
    const r = await send(url, { headers: ANTHROPIC_HEADERS(token), body: requestBody('claude-opus-5-5', true) });
    // a second client that aborts once it has seen content_block_stop
    let seen = '';
    const r2 = await send(url, {
      headers: ANTHROPIC_HEADERS(token), body: requestBody('claude-opus-5-5', true),
      onChunk: (d) => { seen += d.toString(); return seen.includes('content_block_stop') ? 'abort' : undefined; },
    });
    await gw.settled();
    await sleep(100);
    expect(r.status).toBe(200);
    expect(r2.aborted).toBe(true);
    expect(sentAll).toEqual([true, false]); // the provider was cut off on the second; its usage never arrived
    const states = charger.list().map((c) => c.state);
    expect(states).toEqual(['closed', 'abandoned']);
    expect(charger.balance('alice')).toBe(10_000_000 - (50_000 * 4 + 8_000 * 20));
  });

  it('RISK: a client that leaves while the balance is being checked still has its request forwarded (the provider is paid), then the call is abandoned', async () => {
    const slow = new FakeCharger({ alice: 10_000_000 });
    const realCan = slow.canSpend.bind(slow);
    slow.canSpend = async (c) => { await sleep(150); return realCan(c); };
    const g = createGateway({ upstreamBaseUrl: up.url, providerApiKey: KEY, charger: slow });
    const gurl = (await g.listen(0, '127.0.0.1')).url;
    up.handle(jsonReply(messageJson('claude-sonnet-5-5', wireUsage({ input: 1000, output: 100 }))));
    const token = g.issueRunCredential({ creatorId: 'alice', projectId: 'p' });
    const http = await import('node:http');
    const u = new URL(gurl);
    const body = requestBody('claude-sonnet-5-5', false);
    await new Promise<void>((resolve) => {
      const req = http.request({ host: u.hostname, port: u.port, method: 'POST', path: '/v1/messages', headers: ['Host', u.host, ...ANTHROPIC_HEADERS(token), 'Content-Length', String(Buffer.byteLength(body))], agent: false });
      req.on('error', () => resolve());
      req.end(body, () => setTimeout(() => { req.destroy(); resolve(); }, 30));
    });
    await sleep(300);
    await g.settled();
    await g.close();
    expect(up.requests).toHaveLength(1); // forwarded after the client had gone
    expect(slow.list().map((c) => c.state)).toEqual(['abandoned']);
  });

  it('RISK: an upstream that never answers, with a client that keeps waiting, is never given up on: no deadline, no abandonCall, settled() does not resolve', async () => {
    up.handle(() => { /* never answers */ });
    const token = gw.issueRunCredential({ creatorId: 'alice', projectId: 'p' });
    let clientDone = false;
    void send(url, { headers: ANTHROPIC_HEADERS(token), body: requestBody('claude-sonnet-5-5', false) }).then(() => { clientDone = true; }, () => { clientDone = true; });
    await sleep(100);
    const settled = await Promise.race([gw.settled().then(() => true), sleep(1500).then(() => false)]);
    expect(settled).toBe(false);
    expect(clientDone).toBe(false);
    expect(charger.list().map((c) => c.state)).toEqual(['open']);
    expect(charger.alerts).toEqual([]);
    await gw.close(); // closing destroys the sockets: the call is then abandoned
    expect(charger.list().map((c) => c.state)).toEqual(['abandoned']);
  });

  it('RISK: a usage field the gateway does not know is priced at nothing, with only a warning (a new billed kind would go uncharged)', async () => {
    up.handle(jsonReply(messageJson('claude-sonnet-5-5', { ...wireUsage({ input: 1000, output: 100 }), thinking_output_tokens: 50_000, web_fetch_requests: 3 })));
    const token = gw.issueRunCredential({ creatorId: 'alice', projectId: 'p' });
    await send(url, { headers: ANTHROPIC_HEADERS(token), body: requestBody('claude-sonnet-5-5', false) });
    await gw.settled();
    expect(charger.list()[0]).toMatchObject({ state: 'closed', costUsdMicros: 3000 });
    expect(logs.some((l) => l.event === 'usage.unknown_fields' && /thinking_output_tokens/.test(l.reason ?? ''))).toBe(true);
  });

  it('RISK: a reply naming a dated or other model id than the table\'s is left unconfirmed; a request naming one is refused (every call fails if the SDK sends a dated id)', async () => {
    up.handle(jsonReply(messageJson('claude-sonnet-5-5-20261001', wireUsage({ input: 1000, output: 100 }))));
    const token = gw.issueRunCredential({ creatorId: 'alice', projectId: 'p' });
    await send(url, { headers: ANTHROPIC_HEADERS(token), body: requestBody('claude-sonnet-5-5', false) });
    const refused = await send(url, { headers: ANTHROPIC_HEADERS(token), body: requestBody('claude-sonnet-5-5-20261001', false) });
    await gw.settled();
    expect(charger.list().map((c) => c.state)).toEqual(['abandoned']);
    expect(refused.status).toBe(400);
  });

  it('a closeCall that never answers keeps settled() waiting, but nothing else is held up', async () => {
    let hang!: () => void;
    charger.closeCall = (c: { callId: string; costUsdMicros: number; usage: ReportedUsage; providerRequestId: string | null; confirmed: true }) =>
      new Promise<void>((r) => { hang = () => { FakeCharger.prototype.closeCall.call(charger, c).then(r); }; });
    up.handle(jsonReply(messageJson('claude-sonnet-5-5', wireUsage({ input: 1000, output: 100 }))));
    const token = gw.issueRunCredential({ creatorId: 'alice', projectId: 'p' });
    const r = await send(url, { headers: ANTHROPIC_HEADERS(token), body: requestBody('claude-sonnet-5-5', false) });
    expect(r.status).toBe(200);
    expect(await Promise.race([gw.settled().then(() => true), sleep(200).then(() => false)])).toBe(false);
    hang();
    await gw.settled();
    expect(charger.list()[0].state).toBe('closed');
  });
});
