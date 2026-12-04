// Verifier's attacks on lib/render's TEST-ONLY local-gpu mode (RENDER_MODE=local-gpu-test-only): can it be enabled by
// accident, and what can agent-written film code reach on the host? No Docker. The second part opens a film in the
// system Chrome exactly as the local box does (engine/tools/page.mjs openPage, mode chrome, fence on) and counts what
// reaches a server on this machine's loopback; it is skipped without the system Chrome.
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { describe, it, expect } from 'vitest';
import { readRenderConfig, renderMode, RenderConfigError } from '../lib/render';
import { gpuPresent, ROOT } from './helpers/render-fixtures';
import { openPage } from '../engine/tools/page.mjs';

const ENV: Record<string, string> = { RENDER_BLOCK_SECONDS: '10', RENDER_USD_MICROS_PER_SECOND: '300', LOOK_MAX_FRAMES: '3', MIN_VIDEO_SECONDS: '1', MAX_VIDEO_SECONDS: '90' };

describe('the local-gpu mode cannot be had by accident', () => {
  it('only the exact value selects it; a near miss throws rather than falling back', () => {
    for (const v of ['local-gpu-test-only ', ' local-gpu-test-only']) expect(renderMode({ RENDER_MODE: v })).toBe('local-gpu');   // trimmed
    for (const v of ['Local-gpu-test-only', 'local-gpu-test_only', 'local_gpu_test_only', 'local-gpu-test-only​', 'local‑gpu-test-only']) {
      expect(() => renderMode({ RENDER_MODE: v }), JSON.stringify(v)).toThrow(RenderConfigError);
    }
  });

  it('RISK: the production guard is NODE_ENV === "production" exactly: unset, "Production", "prod" or "staging" all allow the unsandboxed mode', () => {
    expect(() => renderMode({ RENDER_MODE: 'local-gpu-test-only', NODE_ENV: 'production' })).toThrow(/NODE_ENV is production/);
    expect(() => renderMode({ RENDER_MODE: 'local-gpu-test-only', NODE_ENV: ' production ' })).toThrow(/NODE_ENV is production/);
    for (const n of [undefined, '', 'Production', 'PRODUCTION', 'prod', 'staging']) {
      expect(readRenderConfig({ ...ENV, RENDER_MODE: 'local-gpu-test-only', ...(n === undefined ? {} : { NODE_ENV: n }) }).mode, String(n)).toBe('local-gpu');
    }
  });
});

const chrome = ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/opt/google/chrome/chrome'].some((p) => fs.existsSync(p));

describe.skipIf(!chrome)('FAULT (low; local-gpu, which the studio offers): film code in the host\'s Chrome sends requests past the render fence (sendBeacon, fetch keepalive) to loopback services', () => {
  it('requests from film code to a server on 127.0.0.1 (another port) and on this machine\'s LAN address through fetch, images, beacons, prefetch, CSS, EventSource, WebSocket, frames, forms, popups and navigation', async () => {
    const hits: string[] = [];
    const server = http.createServer((req, res) => { hits.push(`${req.method} ${req.url}`); res.writeHead(200, { 'access-control-allow-origin': '*' }); res.end('ok'); });
    await new Promise<void>((r) => server.listen(0, '0.0.0.0', () => r()));
    const port = (server.address() as { port: number }).port;
    // this machine's first address that is not loopback: an IP literal, which Chrome's host-resolver rules do not map
    const lan = Object.values(os.networkInterfaces()).flat().find((a) => a && a.family === 'IPv4' && !a.internal)?.address;
    const id = randomUUID();
    const folder = path.join(ROOT, 'tmp', 'vprr-render', `probe-${id}`);
    fs.mkdirSync(folder, { recursive: true });
    const T = `http://127.0.0.1:${port}`;
    fs.writeFileSync(path.join(folder, 'film.js'), `
const T = ${JSON.stringify(T)};
const tryIt = (name, f) => { try { const r = f(); if (r && r.catch) r.catch(() => {}); } catch (e) {} };
tryIt('fetch', () => fetch(T + '/fetch', { mode: 'no-cors' }));
const L = ${JSON.stringify(lan ? `http://${lan}:${port}` : '')};
if (L) { tryIt('lan-beacon', () => navigator.sendBeacon(L + '/lan-beacon', 'x')); tryIt('lan-keepalive', () => fetch(L + '/lan-keepalive', { mode: 'no-cors', keepalive: true, method: 'POST', body: 'secret' })); }
tryIt('fetch-keepalive', () => fetch(T + '/keepalive', { mode: 'no-cors', keepalive: true }));
tryIt('xhr', () => { const x = new XMLHttpRequest(); x.open('GET', T + '/xhr'); x.send(); });
tryIt('img', () => { const i = new Image(); i.src = T + '/img'; });
tryIt('beacon', () => navigator.sendBeacon(T + '/beacon', 'x'));
for (const rel of ['prefetch', 'preload', 'preconnect', 'dns-prefetch', 'stylesheet']) tryIt(rel, () => { const l = document.createElement('link'); l.rel = rel; l.as = 'image'; l.href = T + '/link-' + rel; document.head.appendChild(l); });
tryIt('css', () => { const s = document.createElement('style'); s.textContent = 'body{background:url(' + T + '/css)}'; document.head.appendChild(s); });
tryIt('es', () => new EventSource(T + '/eventsource'));
tryIt('ws', () => new WebSocket(T.replace('http', 'ws') + '/ws'));
tryIt('iframe', () => { const f = document.createElement('iframe'); f.src = T + '/iframe'; document.body.appendChild(f); });
tryIt('form', () => { const f = document.createElement('form'); f.method = 'POST'; f.action = T + '/form'; f.target = 'x'; const i = document.createElement('iframe'); i.name = 'x'; document.body.appendChild(i); document.body.appendChild(f); f.submit(); });
tryIt('open', () => window.open(T + '/popup'));
tryIt('import', () => import(T + '/import.js'));
tryIt('worklet', () => CSS.paintWorklet && CSS.paintWorklet.addModule(T + '/worklet.js'));
tryIt('audio', () => { const a = new Audio(T + '/audio'); a.play(); });
tryIt('video', () => { const v = document.createElement('video'); v.src = T + '/video'; document.body.appendChild(v); });
tryIt('svg', () => { const o = document.createElement('object'); o.data = T + '/object'; document.body.appendChild(o); });
setTimeout(() => tryIt('nav', () => { location.href = T + '/navigate'; }), 1500);
export async function build(E) { return {}; }
`);
    let opened: { close(): Promise<void>; blocked: string[] } | null = null;
    let err: unknown = null;
    try {
      opened = await (openPage as (o: Record<string, unknown>) => Promise<{ close(): Promise<void>; blocked: string[] }>)({ film: `/tmp/vprr-render/probe-${id}/film.js`, mode: 'chrome', timeout: 8_000 });
    } catch (e) { err = e; }
    await new Promise((r) => setTimeout(r, 3_000));
    await opened?.close().catch(() => {});
    server.close();
    fs.rmSync(folder, { recursive: true, force: true });
    const blocked = ((err as { blocked?: string[] })?.blocked ?? opened?.blocked ?? []).length;
    console.log(`[render-verify] local-gpu probe (gpu ${gpuPresent()}): ${hits.length} request(s) reached 127.0.0.1:${port}: ${JSON.stringify(hits)}; fence recorded ${blocked} refusal(s); open ${err ? `failed: ${String((err as Error).message).slice(0, 160)}` : 'succeeded'}`);
    expect(hits, 'requests from film code that reached a loopback server').toEqual([]);
  }, 60_000);
});
