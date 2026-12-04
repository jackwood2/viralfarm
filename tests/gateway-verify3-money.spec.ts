// Verifier (docs/ORCHESTRATION.md, role 3), third pass, 2026-12-04: lib/gateway after c503753 (a reply read to its end
// whatever the client does, slow clients buffered then dropped, close() with a grace, duplicate keys refused).
// Report: docs/verification/credits-gateway-3-2026-12-04.md.
//
// FAULT tests fail now and show a row's words broken. RISK tests pass and record behaviour that breaks no row's
// words. The rest pass and record attacks that were refused. Nothing here talks to a real provider.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { createGateway } from '../lib/gateway';
import { startUpstream, FakeCharger, sseEvents, wireUsage, sleep, send, ANTHROPIC_HEADERS, requestBody, type Upstream } from './helpers/gateway';

const KEY = 'sk-ant-verify3-gateway-000000';
let up: Upstream;
beforeAll(async () => { up = await startUpstream(); });
afterAll(async () => { await up?.close(); });

const ev = (name: string, data: unknown) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`;
const FILLER = ev('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'x'.repeat(16_000) } });

/** An upstream that streams `metadata.user_id` MiB of text (as a number), with back-pressure, then the usage. */
function bigStreams() {
  up.handle(async (req, res) => {
    const mib = Number(JSON.parse(req.body.toString()).metadata?.user_id ?? '1');
    const events = sseEvents('claude-sonnet-5-5', wireUsage({ input: 1000, output: 1 }), 100);
    res.writeHead(200, ['content-type', 'text/event-stream']);
    res.write(events.slice(0, 2).join(''));
    const n = Math.round((mib * 1048576) / FILLER.length);
    for (let i = 0; i < n; i++) { if (res.destroyed) return; if (!res.write(FILLER)) await new Promise((r) => res.once('drain', r)); }
    res.end(events.slice(2).join(''));
  });
}
const bodyOf = (mib: number) => JSON.stringify({ model: 'claude-sonnet-5-5', max_tokens: 10, stream: true, metadata: { user_id: String(mib) }, messages: [{ role: 'user', content: 'x' }] });

/** A client that never reads its reply. */
function stalledClient(gurl: string, token: string, b: string): http.ClientRequest {
  const u = new URL(gurl);
  const req = http.request({ host: u.hostname, port: u.port, method: 'POST', path: '/v1/messages', headers: ['Host', u.host, ...ANTHROPIC_HEADERS(token), 'Content-Length', String(Buffer.byteLength(b))], agent: false }, (res) => { res.pause(); });
  req.on('error', () => {});
  req.end(b);
  return req;
}

/** A client that waits `pauseMs`, then reads (each chunk after `perChunkMs`); reports what it got and whether the stream ended properly. */
function readingClient(gurl: string, token: string, b: string, pauseMs: number, perChunkMs = 0): Promise<{ status: number; got: number; messageStop: boolean; cut: boolean }> {
  const u = new URL(gurl);
  return new Promise((resolve) => {
    const req = http.request({ host: u.hostname, port: u.port, method: 'POST', path: '/v1/messages', headers: ['Host', u.host, ...ANTHROPIC_HEADERS(token), 'Content-Length', String(Buffer.byteLength(b))], agent: false }, (res) => {
      let got = 0; let tail = ''; let settled = false;
      const fin = (cut: boolean) => { if (settled) return; settled = true; resolve({ status: res.statusCode ?? 0, got, messageStop: tail.includes('message_stop'), cut }); };
      res.pause();
      setTimeout(() => res.resume(), pauseMs);
      res.on('data', (d: Buffer) => {
        got += d.length; tail = (tail + d.toString('latin1')).slice(-300);
        if (perChunkMs) { res.pause(); setTimeout(() => res.resume(), perChunkMs); }
      });
      res.on('end', () => fin(false));
      res.on('aborted', () => fin(true));
      res.on('error', () => fin(true));
      res.on('close', () => fin(!res.complete));
    });
    req.on('error', () => resolve({ status: -1, got: 0, messageStop: false, cut: true }));
    req.end(b);
  });
}

describe('gateway third pass: one request can kill the gateway', () => {
  it('G3-1, closed in 4a63054 (was FAULT (medium); retitled by the fourth pass, assertions unchanged; the scan now refuses nesting past 64 levels before JSON.parse, but see the fourth pass\'s held-uploads FAULT): one request body of nested arrays (57 MiB, under the 64 MiB request limit) runs the gateway out of heap at Node\'s default 4 GiB: the duplicate-key scan keeps a frame and a path string per level on top of JSON.parse\'s result; the gateway dies and another creator\'s call in flight is cut and left open, paid and never deducted. The same request was survived before c503753', async () => {
    // REQ-PROD-58 (ViralFarm absorbs no provider cost), REQ-TECH-70 (a call is measured and charged when its reply has
    // been read). The request costs its sender nothing (it is never forwarded before the crash) and can be repeated.
    // Measured: JSON.parse of it, 9 s and 1.7 GB of heap; json.ts's duplicateKey on it, 8.6 s and a further 4.4 GB.
    const child = spawn(process.execPath, ['--max-old-space-size=4096', '--import', 'tsx', 'tests/helpers/gateway-verify3-child.ts'], { stdio: ['pipe', 'pipe', 'pipe'] });
    try {
      let out = '';
      const lines: string[] = [];
      const waiters: ((l: string) => void)[] = [];
      child.stdout.on('data', (d) => {
        out += d;
        let i;
        while ((i = out.indexOf('\n')) >= 0) { const l = out.slice(0, i); out = out.slice(i + 1); const w = waiters.shift(); if (w) w(l); else lines.push(l); }
      });
      child.stderr.on('data', () => {});
      const nextLine = () => new Promise<string>((r) => { const l = lines.shift(); if (l !== undefined) r(l); else waiters.push(r); });
      let alive = true;
      child.on('exit', () => { alive = false; });
      const { url, token, bobToken } = JSON.parse(await nextLine());
      const bob = send(url, { headers: ANTHROPIC_HEADERS(bobToken), body: requestBody('claude-sonnet-5-5', true) }).catch(() => null);
      const depth = 30_000_000;
      const hostile = '{"model":"claude-sonnet-5-5","max_tokens":5,"messages":[{"role":"user","content":"x"}],"a":' + '['.repeat(depth) + ']'.repeat(depth) + '}';
      const r = await send(url, { headers: ANTHROPIC_HEADERS(token), body: hostile }).catch(() => ({ status: -1 }));
      await bob;
      await sleep(500);
      expect(alive, 'the gateway process is still running').toBe(true);
      expect(r.status).toBeGreaterThan(0);
      child.stdin.write('state\n');
      const calls = JSON.parse(await nextLine()) as { creator: string; state: string }[];
      expect(calls.find((c) => c.creator === 'bob')?.state).toBe('closed');
    } finally {
      child.kill('SIGKILL');
    }
  }, 180_000);
});

describe('gateway third pass: slow and stalled clients (F1 as fixed)', () => {
  it('G3-2, closed in 4a63054 (was FAULT (medium); rewritten by the fourth pass: the old precondition, more than 3 MiB still held a second after the calls settled, no longer arises, since a dropped client\'s bytes leave the count; on this machine a 3 MiB reply leaves almost nothing waiting in the gateway, so the bounds themselves are attacked in gateway-verify4-money): one creator\'s 20 stalled connections hold no more than clientBufferTotalBytes, and another creator\'s streamed reply then passes whole and is charged once', async () => {
    // REQ-TECH-72: the gateway passes a streamed reply through as it arrives. Here a second creator's reply is dropped
    // because of the first creator's connections, and the second creator is charged for a reply their agent never
    // received (the CLI has a non-streaming fallback, so its likely next step is to send the request again, billed
    // again: not measured). Small bounds here (1 MiB per client, 4 MiB in all); at the defaults (8 MiB, 256 MiB) the
    // same needs about 200 stalled maximum-length replies, each paid by the stalling creator.
    bigStreams();
    const c = new FakeCharger({ mallory: 1e12, alice: 1e12 });
    const g = createGateway({ upstreamBaseUrl: up.url, providerApiKey: KEY, charger: c, clientBufferBytes: 1048576, clientBufferTotalBytes: 4 * 1048576 });
    const gurl = (await g.listen(0, '127.0.0.1')).url;
    const m = g.issueRunCredential({ creatorId: 'mallory', projectId: 'p' });
    const a = g.issueRunCredential({ creatorId: 'alice', projectId: 'q' });
    const stalled = Array.from({ length: 20 }, () => stalledClient(gurl, m, bodyOf(3)));
    try {
      while (c.list().filter((x) => x.state !== 'open').length < 20) await sleep(50);
      await g.settled();
      expect(g.stats().clientBufferedBytes).toBeLessThanOrEqual(4 * 1048576);
      await sleep(1000);
      expect(g.stats().clientBufferedBytes).toBeLessThanOrEqual(4 * 1048576);
      expect(g.stats().peakClientBufferedBytes).toBeLessThanOrEqual(4 * 1048576 + 65536);
      const r = await readingClient(gurl, a, bodyOf(3), 200);
      await g.settled();
      expect(c.list().filter((x) => x.creatorId === 'alice').map((x) => [x.state, x.costUsdMicros])).toEqual([['closed', 3000]]);
      expect({ messageStop: r.messageStop, cut: r.cut }).toEqual({ messageStop: true, cut: false });
    } finally {
      for (const s of stalled) s.destroy();
      await g.close();
    }
  }, 60_000);

  it('RISK: a client that reads steadily but slower than the provider, on a reply larger than clientBufferBytes, is dropped mid-stream (no message_stop); the call is charged once. Real replies are far below the 8 MiB default (128,000 output tokens is a few MB of events)', async () => {
    bigStreams();
    const c = new FakeCharger({ alice: 1e12 });
    const g = createGateway({ upstreamBaseUrl: up.url, providerApiKey: KEY, charger: c, clientBufferBytes: 1048576 });
    const gurl = (await g.listen(0, '127.0.0.1')).url;
    const a = g.issueRunCredential({ creatorId: 'alice', projectId: 'q' });
    const r = await readingClient(gurl, a, bodyOf(12), 0, 5);
    await g.settled();
    await g.close();
    expect(r.status).toBe(200);
    expect(r.messageStop).toBe(false);
    expect(r.got).toBeLessThan(12 * 1048576);
    expect(g.stats().droppedClients).toBe(1);
    expect(c.list().map((x) => [x.state, x.costUsdMicros])).toEqual([['closed', 3000]]);
  }, 60_000);

  it('1,000 clients that never read, each sent a 3 MiB stream, at the default bounds: every call charged exactly once, what is held for clients never past 256 MiB plus one chunk, settled in seconds; the buffer is freed when they go', async () => {
    bigStreams();
    const c = new FakeCharger({ m: 1e15 });
    const g = createGateway({ upstreamBaseUrl: up.url, providerApiKey: KEY, charger: c });
    const gurl = (await g.listen(0, '127.0.0.1')).url;
    const tok = g.issueRunCredential({ creatorId: 'm', projectId: 'p' });
    const t0 = Date.now();
    const reqs = Array.from({ length: 1000 }, () => stalledClient(gurl, tok, bodyOf(3)));
    try {
      while (c.list().filter((x) => x.state !== 'open').length < 1000 && Date.now() - t0 < 90_000) await sleep(100);
      await g.settled();
      const calls = c.list();
      expect(calls).toHaveLength(1000);
      expect(calls.every((x) => x.state === 'closed' && x.costUsdMicros === 3000)).toBe(true);
      expect(c.balance('m')).toBe(1e15 - 1000 * 3000);
      expect(g.stats().peakClientBufferedBytes).toBeLessThanOrEqual(256 * 1048576 + 65536);
      expect(g.stats().droppedClients).toBeGreaterThan(0);
    } finally {
      for (const r of reqs) r.destroy();
    }
    await sleep(500);
    expect(g.stats().clientBufferedBytes).toBe(0);
    await g.close();
  }, 120_000);

  it('with a client that never reads, a provider that falls silent is still given up on after providerStallMs, and one that trickles past providerMaxMs too: abandoned and raised, nothing deducted', async () => {
    const c = new FakeCharger({ alice: 1e12 });
    const g = createGateway({ upstreamBaseUrl: up.url, providerApiKey: KEY, charger: c, providerStallMs: 300, providerMaxMs: 900 });
    const gurl = (await g.listen(0, '127.0.0.1')).url;
    const tok = g.issueRunCredential({ creatorId: 'alice', projectId: 'p' });
    const events = sseEvents('claude-sonnet-5-5', wireUsage({ input: 1000, output: 1 }), 100);
    up.handle(async (_req, res) => { res.writeHead(200, ['content-type', 'text/event-stream']); res.write(events[0]); res.write(FILLER.repeat(200)); });
    const s1 = stalledClient(gurl, tok, requestBody('claude-sonnet-5-5', true));
    await sleep(100);
    up.handle(async (_req, res) => { res.writeHead(200, ['content-type', 'text/event-stream']); res.write(events[0]); for (let i = 0; i < 50 && !res.destroyed; i++) { res.write(FILLER); await sleep(100); } });
    const s2 = stalledClient(gurl, tok, requestBody('claude-sonnet-5-5', true));
    await sleep(1500);
    await g.settled();
    s1.destroy(); s2.destroy();
    await g.close();
    const calls = c.list();
    expect(calls.map((x) => x.state)).toEqual(['abandoned', 'abandoned']);
    expect(calls[0].reason).toMatch(/sent nothing for 300 ms/);
    expect(calls[1].reason).toMatch(/did not end within 900 ms/);
    expect(c.alerts).toHaveLength(2);
    expect(c.balance('alice')).toBe(1e12);
  }, 30_000);
});

describe('gateway third pass: close()', () => {
  it('RISK: a request still at its balance check when close() starts is forwarded after the grace has run out and its cut has passed, so close() waits for that call until a provider deadline (here the stall limit), not the grace', async () => {
    class SlowCharger extends FakeCharger {
      async canSpend(id: string) { await sleep(400); return super.canSpend(id); }
    }
    const c = new SlowCharger({ alice: 1e12 });
    const g = createGateway({ upstreamBaseUrl: up.url, providerApiKey: KEY, charger: c, closeGraceMs: 100, providerStallMs: 1500 });
    const gurl = (await g.listen(0, '127.0.0.1')).url;
    const tok = g.issueRunCredential({ creatorId: 'alice', projectId: 'p' });
    up.handle(async (_req, res) => { res.writeHead(200, ['content-type', 'text/event-stream']); res.write(sseEvents('claude-sonnet-5-5', wireUsage({ input: 1, output: 1 }), 1)[0]); });
    const r = send(gurl, { headers: ANTHROPIC_HEADERS(tok), body: requestBody('claude-sonnet-5-5', true) }).catch(() => null);
    await sleep(50);
    const t0 = Date.now();
    await g.close();
    const took = Date.now() - t0;
    await r;
    expect(took).toBeGreaterThanOrEqual(1400);
    expect(c.list().map((x) => x.state)).toEqual(['abandoned']);
    expect(c.list()[0].reason).toMatch(/sent nothing/);
  }, 30_000);

  it('requests that arrive while close() runs are answered 503 with x-should-retry: true; nothing is forwarded or recorded for them', async () => {
    const c = new FakeCharger({ alice: 1e12 });
    const g = createGateway({ upstreamBaseUrl: up.url, providerApiKey: KEY, charger: c, closeGraceMs: 2000 });
    const gurl = (await g.listen(0, '127.0.0.1')).url;
    const tok = g.issueRunCredential({ creatorId: 'alice', projectId: 'p' });
    up.handle(async (_req, res) => {
      res.writeHead(200, ['content-type', 'text/event-stream']);
      for (const e of sseEvents('claude-sonnet-5-5', wireUsage({ input: 1000, output: 1 }), 100)) { res.write(e); await sleep(80); }
      res.end();
    });
    // A keep-alive connection that is busy when close() starts, then sends a second request on it.
    const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
    const u = new URL(gurl);
    const ask = () => new Promise<{ status: number; retry: string | undefined }>((resolve) => {
      const b = requestBody('claude-sonnet-5-5', true);
      const req = http.request({ host: u.hostname, port: u.port, method: 'POST', path: '/v1/messages', agent, headers: { ...Object.fromEntries(ANTHROPIC_HEADERS(tok).reduce((a: string[][], v, i, arr) => (i % 2 ? a : [...a, [v, arr[i + 1]]]), [])), 'content-length': String(Buffer.byteLength(b)) } }, (res) => {
        res.resume(); res.on('end', () => resolve({ status: res.statusCode ?? 0, retry: res.headers['x-should-retry'] as string | undefined }));
      });
      req.on('error', () => resolve({ status: -1, retry: undefined }));
      req.end(b);
    });
    const first = ask();
    await sleep(150);
    const closing = g.close();
    const second = ask();
    expect(await first).toMatchObject({ status: 200 });
    const s = await second;
    await closing;
    agent.destroy();
    expect(s.status === 503 || s.status === -1).toBe(true);
    if (s.status === 503) expect(s.retry).toBe('true');
    expect(c.list().map((x) => x.state)).toEqual(['closed']);
  }, 30_000);
});
