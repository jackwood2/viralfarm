// Verifier, fix-rounds pass (docs/verification/fix-rounds-2026-12-04.md): a gateway in a process of its own, to measure
// its memory, threads and event loop while request bodies arrive. Its stand-in upstream DISCARDS what it receives
// (counting bytes and checking a sha256 when asked), so the measure is the gateway's, not the stand-in's. A request
// with the query `?victim=1` gets a stream of 200 pings 20 ms apart; any other gets one JSON message.
// Prints one JSON line { url, tokens: [...] } (`TOKENS` credentials, creators c0..cN-1). On "mem" on stdin: one JSON
// line with its resident memory (MiB), its thread count, the longest event-loop delay since the last "mem", the
// gateway's stats and the upstream's counts. Nothing here talks to a real provider.
import http from 'node:http';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import type { AddressInfo } from 'node:net';
import { createGateway } from '../../lib/gateway';
import { FakeCharger, sseEvents, wireUsage, sleep, messageJson } from './gateway';

async function main() {
  const n = Number(process.env.TOKENS ?? '2');
  const upstream = { requests: 0, bytes: 0, hashes: [] as string[] };
  const server = http.createServer((req, res) => {
    const h = createHash('sha256');
    req.on('data', (c: Buffer) => { upstream.bytes += c.length; h.update(c); });
    req.on('end', async () => {
      upstream.requests++;
      upstream.hashes.push(h.digest('hex'));
      if (req.url?.includes('victim=1')) {
        res.writeHead(200, ['content-type', 'text/event-stream']);
        for (const e of sseEvents('claude-sonnet-5-5', wireUsage({ input: 1000, output: 1 }), 100, { pings: 200 })) {
          if (res.destroyed) return;
          res.write(e);
          await sleep(20);
        }
        res.end();
      } else {
        res.writeHead(200, ['content-type', 'application/json']);
        res.end(messageJson('claude-sonnet-5-5', wireUsage({ input: 10, output: 1 })));
      }
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const upUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const balances: Record<string, number> = {};
  for (let i = 0; i < n; i++) balances[`c${i}`] = 1e15;
  const charger = new FakeCharger(balances);
  const more = process.env.GW_OPTIONS ? JSON.parse(process.env.GW_OPTIONS) : {};
  const gw = createGateway({ upstreamBaseUrl: upUrl, providerApiKey: 'sk-ant-verify5-child-0000', charger, ...more });
  const { url } = await gw.listen(0, '127.0.0.1');
  const tokens = Array.from({ length: n }, (_, i) => gw.issueRunCredential({ creatorId: `c${i}`, projectId: `p${i}` }));
  const lag = monitorEventLoopDelay({ resolution: 10 });
  lag.enable();
  process.stdout.write(JSON.stringify({ url, tokens }) + '\n');
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (d: string) => {
    if (!d.includes('mem')) return;
    const m = process.memoryUsage();
    const threads = Number(/Threads:\s+(\d+)/.exec(fs.readFileSync('/proc/self/status', 'utf8'))?.[1] ?? -1);
    process.stdout.write(JSON.stringify({ rssMiB: Math.round(m.rss / 2 ** 20), heapMiB: Math.round(m.heapUsed / 2 ** 20), threads, lagMaxMs: Math.round(lag.max / 1e6), stats: gw.stats(), calls: charger.list().length, upstream: { requests: upstream.requests, bytes: upstream.bytes } }) + '\n');
    lag.reset();
  });
}
void main();
