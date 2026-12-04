// Verifier's attack on lib/gateway: a reply whose usage the meter cannot read without throwing (REQ-TECH-70;
// README "every path ends in closeCall or abandonCall"). In its own file because the fault is an unhandled promise
// rejection, which vitest also reports as an error of the run.
//
// See docs/verification/credits-gateway-2026-12-04.md.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createGateway, type Gateway } from '../lib/gateway';
import { startUpstream, FakeCharger, send, ANTHROPIC_HEADERS, requestBody, sleep, type Upstream } from './helpers/gateway';

let up: Upstream;
let gw: Gateway;
let url: string;
let charger: FakeCharger;
const unhandled: unknown[] = [];
const onUnhandled = (e: unknown) => { unhandled.push(e); };

beforeAll(async () => {
  process.on('unhandledRejection', onUnhandled);
  up = await startUpstream();
  charger = new FakeCharger({ alice: 10_000_000 });
  gw = createGateway({ upstreamBaseUrl: up.url, providerApiKey: 'sk-ant-verify-crash', charger });
  url = (await gw.listen(0, '127.0.0.1')).url;
});
afterAll(async () => { await gw?.close(); await up?.close(); process.off('unhandledRejection', onUnhandled); });

describe('a reply the meter throws on (Verifier)', () => {
  it('FAULT (low): a 200 reply whose usage.server_tool_use is nested 200,000 deep makes the meter throw (stack overflow in anyPositive): an unhandled rejection, and the call is neither closed nor abandoned', async () => {
    const N = 200_000;
    const deep = '{"a":'.repeat(N) + '1' + '}'.repeat(N);
    const body = `{"id":"msg_x","type":"message","role":"assistant","model":"claude-sonnet-5-5","content":[],"usage":{"input_tokens":1000,"output_tokens":100,"server_tool_use":${deep}}}`;
    up.handle((_req, res) => { res.writeHead(200, ['content-type', 'application/json']); res.end(body); });
    const token = gw.issueRunCredential({ creatorId: 'alice', projectId: 'p' });
    const r = await send(url, { headers: ANTHROPIC_HEADERS(token), body: requestBody('claude-sonnet-5-5', false) });
    await gw.settled();
    await sleep(50);
    expect(r.status).toBe(200);
    const states = charger.list().map((c) => c.state);
    // The README: "The call is left open and unconfirmed (abandonCall, once) when ... the reply cannot be parsed".
    expect({ states, unhandled: unhandled.map((e) => String(e).slice(0, 80)) }).toEqual({ states: ['abandoned'], unhandled: [] });
  });
});
