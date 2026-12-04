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
import http from 'node:http';
import readline from 'node:readline';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawn } from 'node:child_process';
import { createGateway, type Gateway } from '../lib/gateway';
import {
  startUpstream, FakeCharger, send, jsonReply, sseReply, messageJson, wireUsage, sseEvents, chop, rawValues,
  ANTHROPIC_HEADERS, requestBody, OVERLOADED_BODY, sleep, type Upstream,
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


// ---------------------------------------------------------------------------------------------------------------
// G3-2 of docs/verification/credits-gateway-3-2026-12-04.md: one creator's stalled connections must not cut another
// creator's reply. What is held for clients is bounded per connection, per creator and in all; a dropped client's
// bytes leave the totals at once; a client that takes nothing for clientStallMs is dropped. Whatever happens to the
// client, the provider's reply is read to its end and charged once.
// ---------------------------------------------------------------------------------------------------------------
describe('REQ-TECH-72 (G3-2): what is held for slow clients is bounded per creator; one creator\'s stalled connections never cut another\'s reply', () => {
  const MiB = 1048576;
  const ev = (name: string, data: unknown) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`;
  const FILLER = ev('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'x'.repeat(16_000) } });
  /** The upstream streams `metadata.user_id` MiB, with back-pressure, then the usage (3,000 millionths of a dollar). */
  const bigStreams = () => up.handle(async (req, res) => {
    const mib = Number(JSON.parse(req.body.toString()).metadata?.user_id ?? '1');
    const events = sseEvents('claude-sonnet-5-5', wireUsage({ input: 1000, output: 1 }), 100);
    res.writeHead(200, ['content-type', 'text/event-stream']);
    res.write(events.slice(0, 2).join(''));
    const n = Math.round((mib * MiB) / FILLER.length);
    for (let i = 0; i < n; i++) { if (res.destroyed) return; if (!res.write(FILLER)) await new Promise((r) => res.once('drain', r)); }
    res.end(events.slice(2).join(''));
  });
  const bodyOf = (mib: number) => JSON.stringify({ model: 'claude-sonnet-5-5', max_tokens: 10, stream: true, metadata: { user_id: String(mib) }, messages: [{ role: 'user', content: 'x' }] });
  const stalled = (gurl: string, tok: string, b: string) => {
    const u = new URL(gurl);
    const req = http.request({ host: u.hostname, port: u.port, method: 'POST', path: '/v1/messages', headers: ['Host', u.host, ...ANTHROPIC_HEADERS(tok), 'Content-Length', String(Buffer.byteLength(b))], agent: false }, (res) => { res.pause(); });
    req.on('error', () => {});
    req.end(b);
    return req;
  };
  const reader = (gurl: string, tok: string, b: string, pauseMs: number) => new Promise<{ got: number; stop: boolean; cut: boolean }>((resolve) => {
    const u = new URL(gurl);
    const req = http.request({ host: u.hostname, port: u.port, method: 'POST', path: '/v1/messages', headers: ['Host', u.host, ...ANTHROPIC_HEADERS(tok), 'Content-Length', String(Buffer.byteLength(b))], agent: false }, (res) => {
      let got = 0; let tail = ''; let done = false;
      const fin = (cut: boolean) => { if (!done) { done = true; resolve({ got, stop: tail.includes('message_stop'), cut }); } };
      res.pause(); setTimeout(() => res.resume(), pauseMs);
      res.on('data', (d: Buffer) => { got += d.length; tail = (tail + d.toString('latin1')).slice(-300); });
      res.on('end', () => fin(false)); res.on('error', () => fin(true)); res.on('close', () => fin(!res.complete));
    });
    req.on('error', () => resolve({ got: 0, stop: false, cut: true }));
    req.end(b);
  });
  const waitFor = async (f: () => boolean, ms = 30_000) => { const t0 = Date.now(); while (!f() && Date.now() - t0 < ms) await new Promise((r) => setTimeout(r, 50)); };

  it('a creator\'s connections together are held to clientBufferCreatorBytes (the largest dropped first, its bytes released at once); another creator\'s reply passes whole; every call is charged once', async () => {
    bigStreams();
    const log: { event: string; creatorId?: string }[] = [];
    const c = new FakeCharger({ mallory: 1e12, alice: 1e12 });
    const g = createGateway({ upstreamBaseUrl: up.url, providerApiKey: 'sk-ant-test-72', charger: c, clientBufferBytes: MiB, clientBufferTotalBytes: 4 * MiB, clientBufferCreatorBytes: 2 * MiB, log: (e) => log.push(e) });
    const gurl = (await g.listen(0, '127.0.0.1')).url;
    const m = g.issueRunCredential({ creatorId: 'mallory', projectId: 'p' });
    const a = g.issueRunCredential({ creatorId: 'alice', projectId: 'q' });
    const reqs = Array.from({ length: 20 }, () => stalled(gurl, m, bodyOf(3)));
    try {
      await waitFor(() => c.list().filter((x) => x.state !== 'open').length >= 20);
      await g.settled();
      expect(g.stats().clientBufferedBytes).toBeLessThanOrEqual(2 * MiB);
      expect(g.stats().peakClientBufferedBytes).toBeLessThanOrEqual(2 * MiB + 65536);
      const r = await reader(gurl, a, bodyOf(3), 200);
      await g.settled();
      expect({ stop: r.stop, cut: r.cut }).toEqual({ stop: true, cut: false });
      expect(log.filter((e) => e.event === 'call.client_dropped').every((e) => e.creatorId === 'mallory')).toBe(true);
      expect(c.list().map((x) => [x.creatorId, x.state, x.costUsdMicros]).sort()).toEqual([...Array(20).fill(['mallory', 'closed', 3000]), ['alice', 'closed', 3000]].sort());
    } finally {
      for (const r of reqs) r.destroy();
    }
    await waitFor(() => g.stats().clientBufferedBytes === 0, 2_000);
    expect(g.stats().clientBufferedBytes).toBe(0);
    await g.close();
  }, 60_000);

  it('when all clients together pass clientBufferTotalBytes, the connections dropped are those of the creator holding the most, never the creator being written to who holds less', async () => {
    bigStreams();
    const log: { event: string; creatorId?: string }[] = [];
    const c = new FakeCharger({ mallory: 1e12, alice: 1e12 });
    // the creator bound equals the total: mallory alone may fill it
    const g = createGateway({ upstreamBaseUrl: up.url, providerApiKey: 'sk-ant-test-72', charger: c, clientBufferBytes: MiB, clientBufferTotalBytes: 3 * MiB, clientBufferCreatorBytes: 3 * MiB, log: (e) => log.push(e) });
    const gurl = (await g.listen(0, '127.0.0.1')).url;
    const m = g.issueRunCredential({ creatorId: 'mallory', projectId: 'p' });
    const a = g.issueRunCredential({ creatorId: 'alice', projectId: 'q' });
    const reqs = Array.from({ length: 20 }, () => stalled(gurl, m, bodyOf(3)));
    try {
      await waitFor(() => c.list().filter((x) => x.state !== 'open').length >= 20);
      await g.settled();
      const before = log.filter((e) => e.event === 'call.client_dropped').length;
      const rs = await Promise.all([reader(gurl, a, bodyOf(3), 200), reader(gurl, a, bodyOf(2), 100)]);
      await g.settled();
      expect(rs.map((r) => ({ stop: r.stop, cut: r.cut }))).toEqual([{ stop: true, cut: false }, { stop: true, cut: false }]);
      const dropped = log.filter((e) => e.event === 'call.client_dropped').slice(before);
      expect(dropped.every((e) => e.creatorId === 'mallory')).toBe(true);
      expect(g.stats().peakClientBufferedBytes).toBeLessThanOrEqual(3 * MiB + 65536);
      expect(c.list().filter((x) => x.creatorId === 'alice').map((x) => [x.state, x.costUsdMicros])).toEqual([['closed', 3000], ['closed', 3000]]);
    } finally {
      for (const r of reqs) r.destroy();
      await g.close();
    }
  }, 60_000);

  it('a client that takes nothing for clientStallMs is dropped, its bytes released, the call charged once; a client that pauses less than that keeps its reply', async () => {
    bigStreams();
    const c = new FakeCharger({ mallory: 1e12, alice: 1e12 });
    const g = createGateway({ upstreamBaseUrl: up.url, providerApiKey: 'sk-ant-test-72', charger: c, clientStallMs: 400 });
    const gurl = (await g.listen(0, '127.0.0.1')).url;
    const m = g.issueRunCredential({ creatorId: 'mallory', projectId: 'p' });
    const a = g.issueRunCredential({ creatorId: 'alice', projectId: 'q' });
    const s1 = stalled(gurl, m, bodyOf(6));
    try {
      await waitFor(() => c.list().length === 1 && c.list()[0].state !== 'open');
      await g.settled();
      await waitFor(() => g.stats().stalledClients === 1, 5_000);
      expect(g.stats().stalledClients).toBe(1);
      expect(g.stats().clientBufferedBytes).toBe(0);
      const r = await reader(gurl, a, bodyOf(3), 150);
      expect({ stop: r.stop, cut: r.cut }).toEqual({ stop: true, cut: false });
      await g.settled();
      expect(g.stats().stalledClients).toBe(1);
      expect(c.list().map((x) => [x.creatorId, x.state, x.costUsdMicros])).toEqual([['mallory', 'closed', 3000], ['alice', 'closed', 3000]]);
    } finally {
      s1.destroy();
      await g.close();
    }
  }, 60_000);
});

// ---------------------------------------------------------------------------------------------------------------
// The fourth report (docs/verification/credits-gateway-4-2026-12-04.md): G4-2, large bodies off the event loop; the
// client write deadline while the provider streams.
// ---------------------------------------------------------------------------------------------------------------
describe('REQ-TECH-72 (G4-2): a stream is passed on as it arrives while other creators send the largest bodies; a client that stops reading is dropped while the provider still streams', () => {
  it('8 bodies of the largest size (just under 64 MiB, escaped quotes: the costliest to scan) sent at once by one creator: another creator\'s stream, a ping every 20 ms, never waits more than 100 ms between two events, and the gateway\'s event loop is never held 100 ms; every body is answered 200 (a gateway in its own process)', async () => {
    // The gateway in a process of its own, with a stand-in provider that discards request bodies as they arrive (the
    // Verifier's child joins each 64 MiB body on the gateway's thread, about 36 ms a body, which is the test's cost, not
    // the gateway's). Written to a temporary folder; it imports lib/gateway and the test helpers by absolute path.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-g42-'));
    const childFile = path.join(dir, 'child.mts');
    const imp = (rel: string) => JSON.stringify(pathToFileURL(path.resolve(rel)).href);
    fs.writeFileSync(childFile, `
      import http from 'node:http';
      import { monitorEventLoopDelay } from 'node:perf_hooks';
      const { createGateway } = await import(${imp('lib/gateway/index.ts')});
      const { FakeCharger, sseEvents, wireUsage, messageJson, sleep } = await import(${imp('tests/helpers/gateway.ts')});
      const up = http.createServer((req, res) => {
        let n = 0;
        req.on('data', (c) => { n += c.length; });
        req.on('end', async () => {
          if (n < 4096) {
            res.writeHead(200, ['content-type', 'text/event-stream']);
            for (const e of sseEvents('claude-sonnet-5-5', wireUsage({ input: 1000, output: 1 }), 100, { pings: 200 })) { if (res.destroyed) return; res.write(e); await sleep(20); }
            res.end();
          } else {
            res.writeHead(200, ['content-type', 'application/json']);
            res.end(messageJson('claude-sonnet-5-5', wireUsage({ input: 10, output: 1 })));
          }
        });
      });
      await new Promise((r) => up.listen(0, '127.0.0.1', r));
      const charger = new FakeCharger({ alice: 1e12, bob: 1e12 });
      const gw = createGateway({ upstreamBaseUrl: 'http://127.0.0.1:' + up.address().port, providerApiKey: 'sk-ant-test-72-child', charger });
      const { url } = await gw.listen(0, '127.0.0.1');
      const token = gw.issueRunCredential({ creatorId: 'alice', projectId: 'p' });
      const bobToken = gw.issueRunCredential({ creatorId: 'bob', projectId: 'q' });
      const lag = monitorEventLoopDelay({ resolution: 10 });
      lag.enable();
      process.stdout.write(JSON.stringify({ url, token, bobToken }) + '\\n');
      process.stdin.setEncoding('utf8');
      process.stdin.on('data', (d) => {
        if (!d.includes('mem')) return;
        process.stdout.write(JSON.stringify({ lagMaxMs: Math.round(lag.max / 1e6), stats: gw.stats(), calls: charger.list().length }) + '\\n');
        lag.reset();
      });
    `);
    const proc = spawn(process.execPath, ['--import', 'tsx', childFile], { stdio: ['pipe', 'pipe', 'inherit'] });
    const rl = readline.createInterface({ input: proc.stdout! });
    const lines: string[] = [];
    let waiter: ((l: string) => void) | null = null;
    rl.on('line', (l) => { if (waiter) { const w = waiter; waiter = null; w(l); } else lines.push(l); });
    const next = () => new Promise<string>((r) => { const l = lines.shift(); if (l !== undefined) r(l); else waiter = r; });
    try {
      const c = JSON.parse(await next()) as { url: string; token: string; bobToken: string };
      const mem = async () => { proc.stdin!.write('mem\n'); return JSON.parse(await next()) as { lagMaxMs: number; stats: { bodiesCheckedOffThread: number; peakRequestBodyBytes: number } }; };
      const post = (tok: string, body: Buffer) => new Promise<{ status: number; maxGapMs: number; events: number }>((resolve) => {
        const u = new URL('/v1/messages', c.url);
        const req = http.request({ host: u.hostname, port: u.port, method: 'POST', path: u.pathname, agent: false, headers: { 'x-api-key': tok, 'anthropic-version': '2023-06-01', 'content-type': 'application/json', 'content-length': String(body.length) } }, (res) => {
          let last = 0;
          let maxGapMs = 0;
          let events = 0;
          res.on('data', () => { const n = Date.now(); if (last) maxGapMs = Math.max(maxGapMs, n - last); last = n; events++; });
          res.on('end', () => resolve({ status: res.statusCode ?? 0, maxGapMs, events }));
          res.on('error', () => resolve({ status: -1, maxGapMs, events }));
        });
        req.on('error', () => resolve({ status: -2, maxGapMs: 0, events: 0 }));
        req.end(body);
      });
      const MiB = 2 ** 20;
      const head = '{"model":"claude-sonnet-5-5","max_tokens":5,"messages":[{"role":"user","content":"';
      const tail = '"}]}';
      const quotes = Math.floor((64 * MiB - head.length - tail.length) / 2);
      const body = Buffer.from(head + '\\"'.repeat(quotes) + tail);
      expect(body.length).toBeLessThanOrEqual(64 * MiB);
      expect(body.length).toBeGreaterThan(64 * MiB - 8);
      // the victim's stream starts first (200 pings, 20 ms apart: about 4 s)
      const victim = post(c.bobToken, Buffer.from(requestBody('claude-sonnet-5-5', true)));
      await sleep(200);
      await mem();
      const t0 = Date.now();
      const bodies = Promise.all(Array.from({ length: 8 }, () => post(c.token, body)));
      const v = await victim;
      const during = await mem();
      const rs = await bodies;
      const after = await mem();
      const seen = JSON.stringify({ victimMaxGapMs: v.maxGapMs, lagDuring: during.lagMaxMs, lagAfter: after.lagMaxMs, allBodiesMs: Date.now() - t0, stats: after.stats });
      console.log(`G4-2: ${seen}`);
      expect(v.status).toBe(200);
      expect(v.events).toBeGreaterThan(50);
      expect(v.maxGapMs, seen).toBeLessThan(100);
      expect(during.lagMaxMs, seen).toBeLessThan(100);
      expect(rs.map((r) => r.status)).toEqual(Array(8).fill(200));
      expect(after.stats.bodiesCheckedOffThread).toBe(8);
      expect(after.stats.peakRequestBodyBytes).toBeLessThanOrEqual(128 * MiB); // two at a time: the per-creator bound
    } finally {
      proc.kill('SIGKILL');
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 180_000);

  it('the fourth report\'s RISK, closed: a client that takes nothing for clientStallMs is dropped WHILE the provider still streams (progress is what the socket has handed on, not what is queued for it); the reply is read to its end and charged once', async () => {
    const evs = sseEvents('claude-sonnet-5-5', wireUsage({ input: 1000, output: 1 }), 100);
    const filler = Buffer.from('event: ping\ndata: {"type": "ping"}\n\n'.repeat(1700)); // about 60 KB
    let providerDoneAt = 0;
    up.handle(async (_req, res) => {
      res.writeHead(200, ['content-type', 'text/event-stream']);
      res.write(evs[0]);
      const end = Date.now() + 4000;
      while (Date.now() < end) { res.write(filler); await sleep(10); }
      for (const e of evs.slice(1)) res.write(e);
      res.end();
      providerDoneAt = Date.now();
    });
    const c = new FakeCharger({ alice: 1e12 });
    const g = createGateway({ upstreamBaseUrl: up.url, providerApiKey: 'sk-ant-test-72', charger: c, clientStallMs: 500, clientBufferBytes: 256 * 2 ** 20, clientBufferCreatorBytes: 256 * 2 ** 20, clientBufferTotalBytes: 512 * 2 ** 20 });
    const u = new URL('/v1/messages', (await g.listen(0, '127.0.0.1')).url);
    const tok = g.issueRunCredential({ creatorId: 'alice', projectId: 'p' });
    const body = Buffer.from(requestBody('claude-sonnet-5-5', true));
    const req = http.request({ host: u.hostname, port: u.port, method: 'POST', path: u.pathname, agent: false, headers: { 'x-api-key': tok, 'anthropic-version': '2023-06-01', 'content-type': 'application/json', 'content-length': String(body.length) } }, (res) => { res.pause(); });
    req.on('error', () => {});
    req.end(body);
    const start = Date.now();
    let droppedAt = 0;
    try {
      while (Date.now() - start < 6000) { await sleep(50); if (!droppedAt && g.stats().stalledClients === 1) droppedAt = Date.now(); }
      await g.settled();
      expect(droppedAt).toBeGreaterThan(0);
      expect(droppedAt).toBeLessThan(providerDoneAt); // dropped while the provider was still sending
      expect(droppedAt - start).toBeLessThan(3000); // about clientStallMs after the kernel's buffers filled
      expect(g.stats().clientBufferedBytes).toBe(0);
      expect(c.list().map((x) => [x.state, x.costUsdMicros])).toEqual([['closed', 3000]]);
    } finally {
      req.destroy();
      await g.close();
    }
  }, 30_000);
});
