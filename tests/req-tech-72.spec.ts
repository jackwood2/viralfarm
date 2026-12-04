// REQ-TECH-72: the gateway changes nothing the agent's client depends on.
//
// RTM: "beta and version headers, an error body, the retry headers and a stream's keep-alive events pass through
// the gateway byte for byte".
//
// One deliberate change is made to the request: Accept-Encoding is replaced by `identity` so the reply reaches the
// gateway uncompressed and its usage can be read without re-encoding anything (lib/gateway/README.md). A reply
// that is compressed anyway is passed on as it came and a decoded copy is measured.
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import zlib from 'node:zlib';
import { createGateway, type Gateway } from '../lib/gateway';
import {
  startUpstream, FakeCharger, send, jsonReply, sseReply, messageJson, wireUsage, sseEvents, chop, rawValues,
  ANTHROPIC_HEADERS, requestBody, OVERLOADED_BODY, type Upstream,
} from './helpers/gateway';

let up: Upstream;
let gw: Gateway;
let url: string;
let charger: FakeCharger;
let token: string;

beforeAll(async () => { up = await startUpstream(); });
afterAll(async () => { await gw?.close(); await up?.close(); });
beforeEach(async () => {
  await gw?.close();
  up.requests.length = 0;
  charger = new FakeCharger({ alice: 10_000_000 });
  gw = createGateway({ upstreamBaseUrl: up.url, providerApiKey: 'sk-ant-test-72', charger });
  url = (await gw.listen(0, '127.0.0.1')).url;
  token = gw.issueRunCredential({ creatorId: 'alice', projectId: 'p' });
});

/** The raw header pairs, lower-cased names, without the ones the gateway is allowed to set or drop. */
const endToEnd = (raw: string[]) => {
  const dropped = new Set(['host', 'content-length', 'connection', 'keep-alive', 'transfer-encoding', 'x-api-key', 'authorization', 'accept-encoding', 'te', 'upgrade', 'proxy-authorization', 'x-hop']);
  const out: [string, string][] = [];
  for (let i = 0; i < raw.length; i += 2) if (!dropped.has(raw[i].toLowerCase())) out.push([raw[i].toLowerCase(), raw[i + 1]]);
  return out;
};

describe('REQ-TECH-72 the gateway is transparent to the client', () => {
  it('beta, version and every other end-to-end request header are forwarded verbatim, in order, repeats kept', async () => {
    up.handle(jsonReply(messageJson('claude-sonnet-5-5', wireUsage({ input: 1, output: 1 }))));
    const headers = [
      'x-api-key', token,
      'Anthropic-Version', '2023-06-01',
      'anthropic-beta', 'claude-code-20250219,oauth-2025-04-20,interleaved-thinking-2025-05-14',
      'anthropic-beta', 'some-future-beta-2027-01-01, extended-cache-ttl-2025-04-11',
      'content-type', 'application/json',
      'User-Agent', 'claude-cli/2.1.300 (external, sdk-ts)',
      'x-stainless-retry-count', '0',
      'x-stainless-timeout', '600',
      'x-claude-code-session-id', '5b0c1d3e-session',
      'x-claude-code-agent-id', 'agent-7',
      'X-Custom-From-ANTHROPIC_CUSTOM_HEADERS', 'Value With  Spaces',
      'accept', 'application/json',
      'Connection', 'keep-alive, x-hop',
      'x-hop', 'named in Connection, so hop-by-hop',
      'TE', 'trailers',
      'accept-encoding', 'gzip, deflate, br, zstd',
    ];
    const r = await send(url, { path: '/v1/messages?beta=true', headers, body: requestBody('claude-sonnet-5-5', false) });
    await gw.settled();
    expect(r.status).toBe(200);
    const got = up.requests[0].rawHeaders;
    const sentNames = endToEnd(['Host', 'x', ...headers]);
    expect(endToEnd(got)).toEqual(sentNames.map(([k, v]) => [k, v]));
    expect(rawValues(got, 'anthropic-beta')).toEqual(['claude-code-20250219,oauth-2025-04-20,interleaved-thinking-2025-05-14', 'some-future-beta-2027-01-01, extended-cache-ttl-2025-04-11']);
    expect(rawValues(got, 'anthropic-version')).toEqual(['2023-06-01']);
    expect(rawValues(got, 'x-hop')).toEqual([]);
    expect(rawValues(got, 'te')).toEqual([]);
    expect(rawValues(got, 'accept-encoding')).toEqual(['identity']);
    expect(up.requests[0].body.toString()).toBe(requestBody('claude-sonnet-5-5', false));
  });

  it('an error reply: status, status text, body bytes and the retry headers come back unmodified', async () => {
    const extra = ['x-should-retry', 'true', 'retry-after', '30', 'anthropic-ratelimit-requests-remaining', '0', 'X-Odd-Case', 'Kept'];
    up.handle((_req, res) => {
      res.writeHead(529, 'Site Overloaded', ['Content-Type', 'application/json', 'request-id', 'req_011CSHoEeqs5C35K2UUqR7Fy', ...extra]);
      res.end(OVERLOADED_BODY);
    });
    const r = await send(url, { headers: ANTHROPIC_HEADERS(token), body: requestBody('claude-sonnet-5-5', false) });
    await gw.settled();
    expect(r.status).toBe(529);
    expect(r.statusMessage).toBe('Site Overloaded');
    expect(r.body.toString()).toBe(OVERLOADED_BODY);
    for (const [n, v] of [['x-should-retry', 'true'], ['retry-after', '30'], ['request-id', 'req_011CSHoEeqs5C35K2UUqR7Fy'], ['anthropic-ratelimit-requests-remaining', '0']]) {
      expect(rawValues(r.rawHeaders, n), n).toEqual([v]);
    }
    expect(r.rawHeaders).toContain('X-Odd-Case');
  });

  it('a non-JSON error body and a 400 with a `false` retry header are passed through as they are', async () => {
    const weird = Buffer.from([0x3c, 0x68, 0x31, 0x3e, 0xff, 0xfe, 0x00, 0x0a, 0x42, 0x61, 0x64]); // "<h1>" + bytes that are not UTF-8
    up.handle((_req, res) => { res.writeHead(400, ['content-type', 'text/html', 'x-should-retry', 'false']); res.end(weird); });
    const r = await send(url, { headers: ANTHROPIC_HEADERS(token), body: requestBody('claude-sonnet-5-5', false) });
    await gw.settled();
    expect(r.status).toBe(400);
    expect(r.body.equals(weird)).toBe(true);
    expect(r.headers['x-should-retry']).toBe('false');
    expect(charger.list()[0]).toMatchObject({ state: 'closed', costUsdMicros: 0 });
  });

  it('a stream arriving in awkward chunks (an event and a multi-byte character split) passes byte for byte, pings included', async () => {
    const whole = Buffer.from(sseEvents('claude-sonnet-5-5', wireUsage({ input: 10, output: 1 }), 20, { pings: 4 }).join(''));
    for (const size of [1, 7, 13, 64]) {
      up.handle(sseReply(chop(whole, size), { gapMs: 0 }));
      const r = await send(url, { headers: ANTHROPIC_HEADERS(token), body: requestBody('claude-sonnet-5-5', true) });
      expect(r.body.equals(whole), `chunk size ${size}`).toBe(true);
      expect(r.body.toString().match(/event: ping\ndata: \{"type":"ping"\}\n\n/g)).toHaveLength(4);
      expect(r.headers['content-type']).toBe('text/event-stream; charset=utf-8');
      expect(r.headers['cache-control']).toBe('no-cache');
    }
    await gw.settled();
    expect(charger.list().map((c) => c.costUsdMicros)).toEqual([220, 220, 220, 220]);
  });

  it('a stream is passed on as it arrives: the first event and each ping reach the client before the provider sends the last', async () => {
    const events = sseEvents('claude-sonnet-5-5', wireUsage({ input: 10, output: 1 }), 20, { pings: 2 });
    const parts = events.map((e) => Buffer.from(e));
    // The provider sends one event, then waits until the client has received every byte so far before sending the
    // next. Were the gateway to hold back any part of the reply, the provider would wait and the race below fails.
    const upTo = parts.map((_p, i) => parts.slice(0, i + 1).reduce((s, b) => s + b.length, 0));
    let bytes = 0;
    let waiters: { need: number; go: () => void }[] = [];
    up.handle(sseReply(parts, {
      gapMs: 0,
      beforeChunk: (i) => (i === 0 ? Promise.resolve() : new Promise<void>((go) => {
        if (bytes >= upTo[i - 1]) go(); else waiters.push({ need: upTo[i - 1], go });
      })),
    }));
    const reply = send(url, {
      headers: ANTHROPIC_HEADERS(token), body: requestBody('claude-sonnet-5-5', true),
      onChunk: (d) => {
        bytes += d.length;
        const still: typeof waiters = [];
        for (const w of waiters) (bytes >= w.need ? w.go() : still.push(w));
        waiters = still;
      },
    });
    const r = await Promise.race([reply, new Promise<never>((_r, no) => setTimeout(() => no(new Error(`stalled: the client had ${bytes} bytes`)), 5000))]);
    await gw.settled();
    expect(r.body.toString()).toBe(events.join(''));
    expect(r.chunks.length).toBeGreaterThanOrEqual(events.length);
    expect(r.chunks[0].data.toString()).toContain('event: message_start');
  });

  it('a reply compressed anyway is passed on compressed, unchanged, and still measured', async () => {
    const plain = messageJson('claude-sonnet-5-5', wireUsage({ input: 100, output: 10 }));
    const gz = zlib.gzipSync(plain);
    up.handle((_req, res) => { res.writeHead(200, ['content-type', 'application/json', 'content-encoding', 'gzip', 'content-length', String(gz.length)]); res.end(gz); });
    const r = await send(url, { headers: ANTHROPIC_HEADERS(token), body: requestBody('claude-sonnet-5-5', false) });
    await gw.settled();
    expect(r.headers['content-encoding']).toBe('gzip');
    expect(r.headers['content-length']).toBe(String(gz.length));
    expect(r.body.equals(gz)).toBe(true);
    expect(charger.list()[0]).toMatchObject({ state: 'closed', costUsdMicros: 300 });

    const sse = Buffer.from(sseEvents('claude-sonnet-5-5', wireUsage({ input: 10, output: 1 }), 20).join(''));
    const br = zlib.brotliCompressSync(sse);
    up.handle(async (req, res) => {
      res.writeHead(200, ['content-type', 'text/event-stream', 'content-encoding', 'br']);
      for (const c of chop(br, 5)) res.write(c);
      res.end();
    });
    const s = await send(url, { headers: ANTHROPIC_HEADERS(token), body: requestBody('claude-sonnet-5-5', true) });
    await gw.settled();
    expect(s.body.equals(br)).toBe(true);
    expect(charger.list()[1]).toMatchObject({ state: 'closed', costUsdMicros: 220 });
  });

  it('a reply in an encoding the gateway cannot read is passed on unchanged, and the call is unconfirmed', async () => {
    const body = Buffer.from('opaque bytes');
    up.handle((_req, res) => { res.writeHead(200, ['content-type', 'application/json', 'content-encoding', 'x-unknown']); res.end(body); });
    const r = await send(url, { headers: ANTHROPIC_HEADERS(token), body: requestBody('claude-sonnet-5-5', false) });
    await gw.settled();
    expect(r.body.equals(body)).toBe(true);
    expect(charger.list()[0].state).toBe('abandoned');
  });
});
