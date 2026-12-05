// Run with tsx (tests/commands-verify6-container.spec.ts). Starts a turn's command session on the local Docker host, as
// lib/projects' worker does, runs a command that would last 10 minutes, prints the container's name, and waits to be
// killed. Blocks are charged to nothing (counted only): what is attacked is the container outliving this process.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DockerHost, type WorkerHost } from '../../lib/host';
import { CommandSession } from '../../lib/commands';

const [prefix, image] = process.argv.slice(2);
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'v6c-child-'));
const ws = path.join(root, 'ws');
fs.mkdirSync(path.join(ws, 'film'), { recursive: true });
fs.writeFileSync(path.join(ws, 'film', 'film.js'), 'export async function build(E) {}');
fs.mkdirSync(path.join(root, 'scratch'));
const d = new DockerHost();
const host: WorkerHost = {
  kind: 'child',
  async start(o) {
    const c = await d.start({ ...o, namePrefix: prefix });
    process.stdout.write(`BOX ${c.name}\n`);
    return c;
  },
};
const ac = new AbortController();
const s = new CommandSession({
  host,
  config: { image, timeoutSeconds: 600, maxOutputBytes: 1024, idleSeconds: 600, blockSeconds: 60, usdMicrosPerSecond: 1, blockUsdMicros: 60 },
  chargeBlock: async () => ({ ok: true, microCredits: 1 }),
  turn: { projectId: 'p', creatorId: 'c', turnId: 't', workspaceDir: ws, scratchDir: path.join(root, 'scratch'), signal: ac.signal, record: async () => {} },
});
void s.run({ command: 'sleep 600', signal: ac.signal });
