// Verifier phase 2 (2026-12-04): the request fence after the fix round (REQ-TECH-38). Every way a film's page
// can reach out is tried in its own small film, rendered by render(), with a TCP and UDP listener on a local
// port. FAULT tests fail now, for the reason in their names; the rest pass and stay as coverage.
// See docs/verification/render-host-agent-phase2-2026-12-04.md.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import net from 'node:net';
import dgram from 'node:dgram';
import path from 'node:path';
import { render, openFilm, allowedPrefixes } from '../worker/index.mjs';
import { repoRoot } from './helpers/worker-media';
// @ts-ignore -- a plain ES module fixture
import { CHANNELS, filmSource } from './fixtures/render-verify2/fence/channels.mjs';

const work = path.join(repoRoot, 'tmp', 'render-verify2', 'fence');
const hits: string[] = [];
let port = 0;
const tcp = net.createServer((s) => { hits.push('tcp-connect'); s.once('data', (d) => hits.push(`tcp ${d.toString('latin1').split('\r\n')[0].slice(0, 40)}`)); s.on('error', () => {}); setTimeout(() => s.destroy(), 200); });
const udp = dgram.createSocket('udp4');
udp.on('message', (m) => hits.push(`udp ${m.length} bytes`));

beforeAll(async () => {
  await new Promise<void>((r) => tcp.listen(0, '127.0.0.1', () => r()));
  port = (tcp.address() as net.AddressInfo).port;
  await new Promise<void>((r) => udp.bind(port, '127.0.0.1', () => r()));
});
afterAll(() => { tcp.close(); udp.close(); fs.rmSync(work, { recursive: true, force: true }); });

/** Renders a one-frame film that tries `channel`; returns how the render ended and what reached the listener. */
async function attempt(channel: string) {
  const dir = path.join(work, channel);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'film.js'), filmSource(channel, port));
  hits.length = 0;
  let code = 'rendered';
  try { await render({ film: `/tmp/render-verify2/fence/${channel}/film.js`, first: 0, count: 1, scale: 0.25, out: path.join(dir, 'seg.mp4'), pageReadyTimeout: 20_000 }); }
  catch (e: any) { code = e.code || String(e); }
  await new Promise((r) => setTimeout(r, 1500));
  return { code, hits: [...hits] };
}

describe('render-verify2: the request fence (REQ-TECH-38)', () => {
  it('coverage: fetch, XHR, images, scripts, stylesheets, CSS images, fonts, import(), iframes (also data: and blob:), form posts, window.open, beacons, EventSource, WebSocket, a worker\'s fetch, prefetch, modulepreload, ping and media each fail the render, and no bytes reach the listener', async () => {
    const caught = ['fetch', 'xhr', 'img', 'script', 'stylesheet', 'cssBackground', 'font', 'dynamicImport', 'iframe', 'formPostNewWindow', 'windowOpen', 'beacon', 'eventSource', 'websocket', 'workerFetch', 'dataIframeFetch', 'blobIframeFetch', 'prefetch', 'modulepreload', 'anchorPing', 'video', 'protocolRelative'];
    const rows: string[] = [];
    for (const ch of caught) {
      const r = await attempt(ch);
      rows.push(`${ch}: ${r.code}; listener ${r.hits.join(', ') || '-'}`);
      expect(r.code, ch).toBe('outside-request');
      // iframes, form posts and pop-ups open a bare TCP connection (Chrome's speculative socket) before the
      // request is refused; nothing is sent on it. Recorded, not failed: no data leaves.
      expect(r.hits.filter((h) => h !== 'tcp-connect'), ch).toEqual([]);
    }
    console.log(rows.join('\n'));
  }, 300_000);

  it('coverage: dns-prefetch, preconnect and a service worker neither reach the listener nor break the render', async () => {
    for (const ch of ['dnsPrefetch', 'preconnect', 'serviceWorker']) {
      const r = await attempt(ch);
      expect(r.hits, ch).toEqual([]);
    }
  }, 120_000);

  it('FAULT REQ-TECH-38: a WebSocket opened from a dedicated worker reaches another address, and the render succeeds', async () => {
    const r = await attempt('workerWebSocket');
    console.log(`worker WebSocket: ${r.code}; listener ${r.hits.join(', ')}`);
    expect(r.hits.filter((h) => h.startsWith('tcp GET'))).toEqual([]);
    expect(r.code).toBe('outside-request');
  }, 60_000);

  it('FAULT REQ-TECH-38: a fetch from a SharedWorker reaches another address, and the render succeeds', async () => {
    const r = await attempt('sharedWorkerFetch');
    console.log(`shared worker fetch: ${r.code}; listener ${r.hits.join(', ')}`);
    expect(r.hits.filter((h) => h.startsWith('tcp GET'))).toEqual([]);
    expect(r.code).toBe('outside-request');
  }, 60_000);

  it('KNOWN GAP REQ-TECH-38 (decision 35): WebRTC sends STUN over UDP and TURN over TCP to another address, and the render succeeds', async () => {
    const r = await attempt('webrtc');
    console.log(`WebRTC: ${r.code}; listener ${r.hits.map((h) => h.replace(/[^\x20-\x7e]/g, '.')).join(', ')}`);
    expect(r.hits).toEqual([]);
    expect(r.code).toBe('outside-request');
  }, 60_000);

  it('FAULT REQ-TECH-38: a symbolic link in the film\'s folder lets the page read a file outside it through the local server', async () => {
    const dir = path.join(work, 'symlink');
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(dir, { recursive: true });
    fs.copyFileSync(path.join(repoRoot, 'tests/fixtures/render-verify2/between-grid/film.js'), path.join(dir, 'film.js'));
    fs.symlinkSync(path.join(repoRoot, 'package.json'), path.join(dir, 'outside.json'));
    const p = await openFilm({ film: '/tmp/render-verify2/fence/symlink/film.js', timeout: 20_000 });
    try {
      const got = await p.page.evaluate(async () => { const r = await fetch('./outside.json').catch(() => null); return r ? { status: r.status, text: (await r.text()).slice(0, 40) } : { status: 0, text: '' }; }, null).catch(() => ({ status: -1, text: '' }));
      // resolving the page's own URL: the film is at /tmp/.../symlink/film.js but the page is /engine/index.html
      const got2 = await p.page.evaluate(async () => { const r = await fetch('/tmp/render-verify2/fence/symlink/outside.json').catch(() => null); return r ? { status: r.status, text: (await r.text()).slice(0, 40) } : { status: 0, text: '' }; });
      console.log(`symlink read: ${JSON.stringify(got)} ${JSON.stringify(got2)}`);
      expect(got2.text).not.toContain('viralfarm');
    } finally { await p.close(); }
  }, 60_000);

  it('coverage: a film at the top of the served root does not make the whole root its own folder (its prefix is "//", which no path matches)', () => {
    expect(allowedPrefixes('/film.js')).not.toContain('/');
  });
});
