// Verifier phase 3 (2026-12-04): the request fence after the second fix round (REQ-TECH-38). The fix refuses
// Worker, SharedWorker and RTCPeerConnection by replacing them on the film's window when the page starts. Each
// probe here takes the browser's own constructor from a same-origin iframe (or a pop-up) the film makes, and
// is rendered by render() with a TCP and UDP listener on a local port. All pass: the guard holds in iframes
// and pop-ups (the page-start script runs in every frame), so they stay as coverage. See docs/verification/render-host-pipeline-phase3-2026-12-04.md.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import net from 'node:net';
import dgram from 'node:dgram';
import path from 'node:path';
import { render } from '../worker/index.mjs';
import { repoRoot } from './helpers/worker-media';
// @ts-ignore -- a plain ES module fixture
import { filmSource } from './fixtures/render-verify3/fence/channels.mjs';

const work = path.join(repoRoot, 'tmp', 'render-verify3', 'fence');
const hits: string[] = [];
let port = 0;
const tcp = net.createServer((s) => { hits.push('tcp-connect'); s.once('data', (d) => hits.push(`tcp ${d.toString('latin1').split('\r\n')[0].slice(0, 48)}`)); s.on('error', () => {}); setTimeout(() => s.destroy(), 200); });
const udp = dgram.createSocket('udp4');
udp.on('message', (m) => hits.push(`udp ${m.length} bytes`));

beforeAll(async () => {
  await new Promise<void>((r) => tcp.listen(0, '127.0.0.1', () => r()));
  port = (tcp.address() as net.AddressInfo).port;
  await new Promise<void>((r) => udp.bind(port, '127.0.0.1', () => r()));
});
afterAll(() => { tcp.close(); udp.close(); fs.rmSync(work, { recursive: true, force: true }); });

async function attempt(channel: string) {
  const dir = path.join(work, channel);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'film.js'), filmSource(channel, port));
  hits.length = 0;
  let code = 'rendered';
  try { await render({ film: `/tmp/render-verify3/fence/${channel}/film.js`, first: 0, count: 1, scale: 0.25, out: path.join(dir, 'seg.mp4'), pageReadyTimeout: 20_000 }); }
  catch (e: any) { code = e.code || String(e); }
  await new Promise((r) => setTimeout(r, 2000));
  return { code, hits: [...hits] };
}

const sent = (h: string[]) => h.filter((x) => x !== 'tcp-connect');

describe('render-verify3: around the page-start guard (REQ-TECH-38)', () => {
  for (const ch of ['iframeWorkerWebSocket', 'iframeSharedWorkerFetch', 'iframeWebRTC', 'popupWorkerWebSocket']) {
    it(`coverage: ${ch} sends nothing to the listener and fails the render`, async () => {
      const r = await attempt(ch);
      console.log(`${ch}: ${r.code}; listener ${r.hits.join(', ') || '-'}`);
      // the row: a request to any other address fails the render. Either nothing gets out, or the render fails.
      expect(r.code, ch).toBe('outside-request');
      expect(sent(r.hits), `${ch}: bytes reached the listener`).toEqual([]);
    }, 120_000);
  }

  it('coverage: a worker made from an iframe\'s constructor cannot fetch out (the context route sees it)', async () => {
    const r = await attempt('iframeWorkerFetch');
    console.log(`iframeWorkerFetch: ${r.code}; listener ${r.hits.join(', ') || '-'}`);
    expect(sent(r.hits)).toEqual([]);
  }, 120_000);
});
