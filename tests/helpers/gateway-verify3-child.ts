// Verifier, third pass (docs/verification/credits-gateway-3-2026-12-04.md): a gateway in a process of its own, so a
// test can see whether a request kills it. Starts a stand-in upstream that streams slowly (one event every 200 ms),
// a gateway with an in-memory Charger, and prints one JSON line: { url, token, bobToken }. On a line "state" on
// stdin it prints the Charger's calls as one JSON line. Nothing here talks to a real provider.
import { createGateway } from '../../lib/gateway';
import { startUpstream, FakeCharger, sseEvents, wireUsage, sleep } from './gateway';

async function main() {
  const up = await startUpstream();
  up.handle(async (_req, res) => {
    res.writeHead(200, ['content-type', 'text/event-stream']);
    for (const e of sseEvents('claude-sonnet-5-5', wireUsage({ input: 1000, output: 1 }), 100)) { if (res.destroyed) return; res.write(e); await sleep(200); }
    res.end();
  });
  const charger = new FakeCharger({ alice: 1e12, bob: 1e12 });
  const gw = createGateway({ upstreamBaseUrl: up.url, providerApiKey: 'sk-ant-verify3-child-0000', charger });
  const { url } = await gw.listen(0, '127.0.0.1');
  const token = gw.issueRunCredential({ creatorId: 'alice', projectId: 'p' });
  const bobToken = gw.issueRunCredential({ creatorId: 'bob', projectId: 'q' });
  process.stdout.write(JSON.stringify({ url, token, bobToken }) + '\n');
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (d: string) => {
    if (d.includes('state')) process.stdout.write(JSON.stringify(charger.list().map((c) => ({ creator: c.creatorId, state: c.state }))) + '\n');
  });
}
void main();
