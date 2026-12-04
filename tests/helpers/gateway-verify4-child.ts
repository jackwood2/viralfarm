// Verifier, fourth pass (docs/verification/credits-gateway-4-2026-12-04.md): a gateway in a process of its own, so a
// test can measure its memory and how long its event loop is held. Starts a stand-in upstream (a stream of 200 pings
// 20 ms apart when the request asks for a stream, else one JSON message), a gateway with an in-memory Charger, and
// prints one JSON line: { url, token, bobToken }. On a line "mem" on stdin it prints one JSON line: its resident and
// heap memory in MiB, the longest event-loop delay since the last "mem" (ms), the gateway's stats and how many calls
// were recorded. Nothing here talks to a real provider.
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { createGateway } from '../../lib/gateway';
import { startUpstream, FakeCharger, sseEvents, wireUsage, sleep, messageJson } from './gateway';

async function main() {
  const up = await startUpstream();
  up.handle(async (req, res) => {
    if (req.body.includes('"stream":true')) {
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
  const charger = new FakeCharger({ alice: 1e12, bob: 1e12 });
  const gw = createGateway({ upstreamBaseUrl: up.url, providerApiKey: 'sk-ant-verify4-child-0000', charger });
  const { url } = await gw.listen(0, '127.0.0.1');
  const token = gw.issueRunCredential({ creatorId: 'alice', projectId: 'p' });
  const bobToken = gw.issueRunCredential({ creatorId: 'bob', projectId: 'q' });
  const lag = monitorEventLoopDelay({ resolution: 10 });
  lag.enable();
  process.stdout.write(JSON.stringify({ url, token, bobToken }) + '\n');
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (d: string) => {
    if (!d.includes('mem')) return;
    const m = process.memoryUsage();
    process.stdout.write(JSON.stringify({ rssMiB: Math.round(m.rss / 2 ** 20), heapMiB: Math.round(m.heapUsed / 2 ** 20), lagMaxMs: Math.round(lag.max / 1e6), stats: gw.stats(), calls: charger.list().length }) + '\n');
    lag.reset();
  });
}
void main();
