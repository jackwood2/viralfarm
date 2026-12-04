// Verifier's fuzz of lib/gateway (REQ-TECH-70; README "closeCall or abandonCall"): after openCall, every request
// ends in exactly one of closeCall or abandonCall, never both, never neither, and settled() resolves; a closed
// call's cost is the reply's usage at the table's price; nothing is opened for a refused request.
//
// Hostile providers (cut streams, garbage, compression good and bad, early resets, delays, errors) and hostile
// clients (aborts at random points), many at once, with a seeded generator so a failure can be replayed.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import zlib from 'node:zlib';
import http from 'node:http';
import { createGateway, type Charger, type ReportedUsage } from '../lib/gateway';
import { seeded } from './helpers/ledger-db';
import { startUpstream, send, messageJson, wireUsage, sseEvents, chop, sleep, ANTHROPIC_HEADERS, requestBody, type Upstream } from './helpers/gateway';

type Ev = { t: 'open' | 'close' | 'abandon'; callId: string; cost?: number };

class RecordingCharger implements Charger {
  events: Ev[] = [];
  creators = new Map<string, number>();
  constructor(private rnd: () => number) {}
  private async jitter() { const r = this.rnd(); if (r < 0.3) await sleep(Math.floor(r * 20)); }
  async canSpend(creatorId: string) { await this.jitter(); return (this.creators.get(creatorId) ?? 0) > 0; }
  async openCall(c: { callId: string }) { await this.jitter(); this.events.push({ t: 'open', callId: c.callId }); }
  async closeCall(c: { callId: string; costUsdMicros: number; usage: ReportedUsage }) { await this.jitter(); this.events.push({ t: 'close', callId: c.callId, cost: c.costUsdMicros }); }
  async abandonCall(c: { callId: string }) { await this.jitter(); this.events.push({ t: 'abandon', callId: c.callId }); }
}

const SCENARIOS = ['json', 'sse', 'sse-cut', 'sse-no-final', 'garbage', 'error-529', 'gzip-json', 'gzip-corrupt', 'reset-before-headers', 'slow-json', 'sse-error-event', 'headers-then-reset', 'sse-gzip-chunks', 'html-200'] as const;

let up: Upstream;
beforeAll(async () => {
  up = await startUpstream();
  up.handle(async (req, res) => {
    const m = /scenario:(\d+):(\d+)/.exec(req.body.toString());
    const sc = SCENARIOS[Number(m?.[1] ?? 0)];
    const rnd = seeded(Number(m?.[2] ?? 1));
    const json = messageJson('claude-sonnet-5-5', wireUsage({ input: 100, output: 10 }));
    const events = sseEvents('claude-sonnet-5-5', wireUsage({ input: 100, output: 1 }), 10);
    const stream = Buffer.from(events.join(''));
    const writeChunks = async (chunks: Buffer[], cutAt = -1) => {
      for (let i = 0; i < chunks.length; i++) {
        if (i === cutAt) { res.socket?.destroy(); return; }
        if (res.destroyed) return;
        res.write(chunks[i]);
        if (rnd() < 0.3) await sleep(1 + Math.floor(rnd() * 5));
      }
      res.end();
    };
    switch (sc) {
      case 'json': res.writeHead(200, ['content-type', 'application/json']); res.end(json); break;
      case 'sse': res.writeHead(200, ['content-type', 'text/event-stream']); await writeChunks(chop(stream, 1 + Math.floor(rnd() * 40))); break;
      case 'sse-cut': { res.writeHead(200, ['content-type', 'text/event-stream']); const c = chop(stream, 1 + Math.floor(rnd() * 40)); await writeChunks(c, Math.floor(rnd() * c.length)); break; }
      case 'sse-no-final': res.writeHead(200, ['content-type', 'text/event-stream']); res.end(events.filter((e) => !e.includes('message_delta')).join('')); break;
      case 'garbage': res.writeHead(200, ['content-type', 'application/json']); res.end(Buffer.from(Array.from({ length: 200 }, () => Math.floor(rnd() * 256)))); break;
      case 'error-529': res.writeHead(529, ['content-type', 'application/json', 'x-should-retry', 'true']); res.end('{"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}'); break;
      case 'gzip-json': { const z = zlib.gzipSync(json); res.writeHead(200, ['content-type', 'application/json', 'content-encoding', 'gzip']); await writeChunks(chop(z, 7)); break; }
      case 'gzip-corrupt': { const z = Buffer.from(zlib.gzipSync(json)); z[15] ^= 0xff; res.writeHead(200, ['content-type', 'application/json', 'content-encoding', 'gzip']); res.end(z); break; }
      case 'reset-before-headers': res.socket?.destroy(); break;
      case 'slow-json': await sleep(10 + Math.floor(rnd() * 40)); if (!res.destroyed) { res.writeHead(200, ['content-type', 'application/json']); res.end(json); } break;
      case 'sse-error-event': res.writeHead(200, ['content-type', 'text/event-stream']); res.end(events.slice(0, 3).join('') + 'event: error\ndata: {"type":"error","error":{"type":"overloaded_error"}}\n\n'); break;
      case 'headers-then-reset': res.writeHead(200, ['content-type', 'text/event-stream']); res.flushHeaders(); await sleep(Math.floor(rnd() * 10)); res.socket?.destroy(); break;
      case 'sse-gzip-chunks': { const z = zlib.gzipSync(stream); res.writeHead(200, ['content-type', 'text/event-stream', 'content-encoding', 'gzip']); await writeChunks(chop(z, 1 + Math.floor(rnd() * 20))); break; }
      case 'html-200': res.writeHead(200, ['content-type', 'text/html']); res.end('<html>oops</html>'); break;
    }
  });
});
afterAll(async () => { await up?.close(); });

/** A client that aborts at a random moment: before the reply, after k chunks, or never. */
function client(url: string, token: string, body: string, rnd: () => number): Promise<string> {
  const mode = rnd();
  if (mode < 0.6) return send(url, { headers: ANTHROPIC_HEADERS(token), body }).then((r) => `status ${r.status}`, () => 'error');
  if (mode < 0.8) {
    const k = 1 + Math.floor(rnd() * 6);
    return send(url, { headers: ANTHROPIC_HEADERS(token), body, onChunk: (_d, n) => (n >= k ? 'abort' : undefined) }).then(() => 'aborted', () => 'error');
  }
  const u = new URL(url);
  const wait = Math.floor(rnd() * 25);
  return new Promise((resolve) => {
    const req = http.request({ host: u.hostname, port: u.port, method: 'POST', path: '/v1/messages', agent: false,
      headers: ['Host', u.host, ...ANTHROPIC_HEADERS(token), 'Content-Length', String(Buffer.byteLength(body))] });
    req.on('error', () => resolve('destroyed'));
    req.on('response', (res) => res.resume());
    req.end(body);
    setTimeout(() => { req.destroy(); resolve('destroyed'); }, wait);
  });
}

describe('gateway: exactly one of closeCall or abandonCall per opened call (Verifier fuzz)', () => {
  for (const seed of [1, 2, 3, 4, 5]) {
    it(`seed ${seed}: 120 requests in waves of 12, hostile providers and clients`, async () => {
      const rnd = seeded(seed * 7919);
      const charger = new RecordingCharger(seeded(seed));
      charger.creators.set('rich', 1e12);
      charger.creators.set('broke', 0);
      const unhandled: unknown[] = [];
      const onU = (e: unknown) => unhandled.push(e);
      process.on('unhandledRejection', onU);
      const gw = createGateway({ upstreamBaseUrl: up.url, providerApiKey: 'sk-ant-verify-fuzz', charger });
      const url = (await gw.listen(0, '127.0.0.1')).url;
      const rich = gw.issueRunCredential({ creatorId: 'rich', projectId: 'p' });
      const broke = gw.issueRunCredential({ creatorId: 'broke', projectId: 'p' });
      const outcomes: string[] = [];
      try {
        for (let wave = 0; wave < 10; wave++) {
          await Promise.all(Array.from({ length: 12 }, () => {
            const sc = Math.floor(rnd() * SCENARIOS.length);
            const stream = rnd() < 0.5;
            const token = rnd() < 0.1 ? broke : rich;
            const body = requestBody('claude-sonnet-5-5', stream, `scenario:${sc}:${Math.floor(rnd() * 1e9)}`);
            return client(url, token, body, rnd).then((o) => { outcomes.push(`${SCENARIOS[sc]} ${o}`); });
          }));
        }
        const settled = await Promise.race([gw.settled().then(() => true), sleep(15_000).then(() => false)]);
        expect(settled, 'settled() resolved').toBe(true);
      } finally {
        await gw.close();
        process.off('unhandledRejection', onU);
      }
      const opened = new Set(charger.events.filter((e) => e.t === 'open').map((e) => e.callId));
      const ends = new Map<string, Ev[]>();
      for (const e of charger.events) if (e.t !== 'open') ends.set(e.callId, [...(ends.get(e.callId) ?? []), e]);
      const bad: string[] = [];
      for (const id of opened) if ((ends.get(id) ?? []).length !== 1) bad.push(`${id}: ${(ends.get(id) ?? []).map((e) => e.t).join(',') || 'neither'}`);
      for (const id of ends.keys()) if (!opened.has(id)) bad.push(`${id}: ended but never opened`);
      expect(bad).toEqual([]);
      // a closed call is charged at the usage's price or 0 (an error reply): Sonnet 100 in x 2 + 10 out x 10 = 300
      const costs = new Set(charger.events.filter((e) => e.t === 'close').map((e) => e.cost));
      for (const c of costs) expect([0, 300]).toContain(c);
      expect(unhandled).toEqual([]);
      expect(opened.size).toBeGreaterThan(50);
    });
  }
});
