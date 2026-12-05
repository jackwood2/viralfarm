// Chaos finding 3 (model-hang-one-creator): a hung provider was given up on only after providerStallMs (10 minutes),
// meant for a non-streamed reply; one creator's hung calls held places that long. A request for a STREAMED reply (as
// the Agent SDK sends) is now given providerFirstByteMs for its headers and providerStreamStallMs of silence after them;
// the call is cut, answered 502 (the SDK tries again), abandoned with nothing charged (the provider sent no reply), and
// counted in providerHealth (chaos finding 5).
import http from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { createGateway, type Gateway } from '../lib/gateway';
import { ANTHROPIC_HEADERS, FakeCharger, requestBody, send, sseEvents, startUpstream, wireUsage, type Upstream } from './helpers/gateway';

const MODEL = 'claude-haiku-5-5';
const CREATOR = '00000000-0000-4000-8000-000000000001';
const PROJECT = '00000000-0000-4000-8000-000000000002';
let up: Upstream | null = null;
let gw: Gateway | null = null;
const held: http.ServerResponse[] = [];

afterEach(async () => {
  for (const r of held.splice(0)) r.destroy();
  await gw?.close({ graceMs: 10 });
  await up?.close();
  gw = null; up = null;
});

async function setup(o: { firstByteMs?: number; streamStallMs?: number; stallMs?: number; slowMs?: number }) {
  up = await startUpstream();
  const charger = new FakeCharger({ [CREATOR]: 1_000_000 });
  gw = createGateway({ upstreamBaseUrl: up.url, providerApiKey: 'sk-ant-stall-test', charger, providerFirstByteMs: o.firstByteMs, providerStreamStallMs: o.streamStallMs, providerStallMs: o.stallMs, providerSlowMs: o.slowMs });
  const { url } = await gw.listen(0, '127.0.0.1');
  const token = gw.issueRunCredential({ creatorId: CREATOR, projectId: PROJECT });
  return { url, token, charger, up };
}

describe('the provider hung: given up on in a time that fits a request to a model', () => {
  it('a streamed request whose headers never come is cut at providerFirstByteMs: 502, the call abandoned and charged nothing, counted as failed', async () => {
    const s = await setup({ firstByteMs: 300, stallMs: 5_000 });
    s.up.handle((_req, res) => { held.push(res); }); // never answers
    const t0 = Date.now();
    const r = await send(s.url, { headers: ANTHROPIC_HEADERS(s.token), body: requestBody(MODEL, true) });
    const took = Date.now() - t0;
    expect(r.status).toBe(502);
    expect(took).toBeGreaterThanOrEqual(250);
    expect(took).toBeLessThan(3_000);
    await gw!.settled();
    const calls = s.charger.list();
    expect(calls).toHaveLength(1);
    expect(calls[0].state).toBe('abandoned');
    expect(calls[0].reason).toMatch(/no headers of a streamed reply/);
    expect(s.charger.balance(CREATOR)).toBe(1_000_000);
    expect(gw!.providerHealth()).toMatchObject({ requests: 1, failed: 1 });
  });

  it('a NON-streamed request is still given providerStallMs (it sends nothing until it is complete)', async () => {
    const s = await setup({ firstByteMs: 300, stallMs: 1_500 });
    s.up.handle((_req, res) => { held.push(res); });
    const t0 = Date.now();
    const r = await send(s.url, { headers: ANTHROPIC_HEADERS(s.token), body: requestBody(MODEL, false) });
    expect(r.status).toBe(502);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(1_400);
  });

  it('a stream that goes silent after its headers is cut at providerStreamStallMs; a stream with its events in time is not', async () => {
    const s = await setup({ firstByteMs: 2_000, streamStallMs: 400, stallMs: 10_000 });
    const events = sseEvents(MODEL, wireUsage({ input: 10, output: 1 }), 5);
    s.up.handle(async (_req, res) => {
      held.push(res);
      res.writeHead(200, { 'content-type': 'text/event-stream', 'request-id': 'req_stall' });
      res.write(events[0]);
      // then silence
    });
    const r = await send(s.url, { headers: ANTHROPIC_HEADERS(s.token), body: requestBody(MODEL, true) });
    expect(r.status).toBe(200);
    await gw!.settled();
    expect(s.charger.list()[0].state).toBe('abandoned');
    expect(s.charger.list()[0].reason).toMatch(/streamed reply/);
  });

  it('a reply whose headers come late is counted as slow; a provider answering 529 is counted as failed', async () => {
    const s = await setup({ firstByteMs: 5_000, slowMs: 200 });
    let n = 0;
    const events = sseEvents(MODEL, wireUsage({ input: 10, output: 1 }), 5);
    s.up.handle(async (_req, res) => {
      n += 1;
      if (n === 1) { await new Promise((r) => setTimeout(r, 350)); res.writeHead(200, { 'content-type': 'text/event-stream', 'request-id': 'req_slow' }); for (const e of events) res.write(e); res.end(); return; }
      res.writeHead(529, { 'content-type': 'application/json' }); res.end(JSON.stringify({ type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } }));
    });
    expect((await send(s.url, { headers: ANTHROPIC_HEADERS(s.token), body: requestBody(MODEL, true) })).status).toBe(200);
    expect((await send(s.url, { headers: ANTHROPIC_HEADERS(s.token), body: requestBody(MODEL, true) })).status).toBe(529);
    await gw!.settled();
    expect(gw!.providerHealth()).toEqual({ windowMs: 60_000, requests: 2, failed: 1, slow: 1 });
  });
});
