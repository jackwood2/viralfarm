// REQ-TECH-38: while rendering, the film's page can load files only from the job's own folder and the
// engine; a request to any other address fails the render.
// RTM: a film that fetches an outside address fails the render and names the address.
import { describe, it, expect, afterAll } from 'vitest';
import fs from 'node:fs';
import net from 'node:net';
import { openPage, launchOptions, FENCE_ARGS } from '../engine/tools/page.mjs';
import { chromium } from 'playwright-core';
import { render } from '../worker/index.mjs';
import { SAMPLE, fixtureFilm, tempDir } from './helpers/worker-media';

const tmp = tempDir('tech38');
afterAll(() => tmp.remove());

describe('REQ-TECH-38 no requests outside the job folder and the engine', () => {
  it('a film that fetches an outside address fails and names the address, even though it caught the error', async () => {
    const out = tmp.file('o.mp4');
    const err = await render({ film: fixtureFilm('fetches-outside'), first: 0, count: 2, scale: 0.25, out }).catch((e: any) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err.code).toBe('outside-request');
    expect(err.message).toContain('https://example.com/viralfarm-fixture.json');
    expect(fs.existsSync(out)).toBe(false);
  });

  it('a film that asks the local server for a file outside its folder and the engine fails too', async () => {
    const err = await render({ film: fixtureFilm('reads-outside-folder'), first: 0, count: 2, scale: 0.25, out: tmp.file('l.mp4') }).catch((e: any) => e);
    expect(err.code).toBe('outside-request');
    expect(err.message).toMatch(/\/package\.json/);
  });

  it('a film that opens a WebSocket to another address fails the render, and nothing reaches that address', async () => {
    const got: string[] = [];
    const server = net.createServer((sock) => { sock.once('data', (d) => got.push(d.toString('latin1').split('\r\n')[0])); sock.on('error', () => {}); setTimeout(() => sock.destroy(), 200); });
    await new Promise<void>((r) => server.listen(47401, '127.0.0.1', () => r()));
    try {
      const out = tmp.file('ws.mp4');
      const err = await render({ film: fixtureFilm('websocket-outside'), first: 0, count: 2, scale: 0.25, out }).catch((e: any) => e);
      expect(err).toBeInstanceOf(Error);
      expect(err.code).toBe('outside-request');
      expect(err.message).toContain('ws://127.0.0.1:47401/leak');
      expect(got).toEqual([]);
      expect(fs.existsSync(out)).toBe(false);
    } finally { await new Promise<void>((r) => server.close(() => r())); }
  });

  it('the engine\'s own page opener is fenced by default: its server serves nothing outside the engine, three.js and the film\'s folder', async () => {
    const p = await openPage({ film: SAMPLE });
    try {
      const status = async (u: string) => (await fetch(p.base + u)).status;
      expect(await status('/engine/films/sample/words.json')).toBe(200);
      expect(await status('/node_modules/three/package.json')).toBe(200);
      expect(await status('/package.json')).toBe(404);
      expect(await status('/docs/REQUIREMENTS.md')).toBe(404);
      expect(await status('/engine/..%2fpackage.json')).toBe(404);
      expect(await status('/node_modules/playwright-core/package.json')).toBe(404);
    } finally { await p.close(); }
  });

  it('workers, shared workers, service workers and WebRTC are refused in the page; a film that makes one fails the render', async () => {
    const p = await openPage({ film: SAMPLE });
    try {
      const got = await p.page.evaluate(() => {
        const tryIt = (f: () => unknown) => { try { f(); return 'made'; } catch (e: any) { return e.name; } };
        return {
          worker: tryIt(() => new Worker('data:text/javascript,')),
          shared: tryIt(() => new (window as any).SharedWorker('data:text/javascript,')),
          rtc: tryIt(() => new RTCPeerConnection()),
          sw: tryIt(() => navigator.serviceWorker),
        };
      });
      expect(got).toEqual({ worker: 'SecurityError', shared: 'SecurityError', rtc: 'SecurityError', sw: 'SecurityError' });
      await new Promise((r) => setTimeout(r, 300));                         // the reports travel to Node
      expect(p.blocked.length).toBe(4);                                     // each refusal is reported
    } finally { await p.close(); }
  });

  it('the second line of defence, without any request interception: the browser resolves no host name', async () => {
    const got: string[] = [];
    const server = net.createServer((sock) => { got.push('connected'); sock.destroy(); });
    await new Promise<void>((r) => server.listen(47402, '127.0.0.1', () => r()));
    const o = launchOptions();
    const browser = await chromium.launch({ ...o, args: [...o.args, ...FENCE_ARGS] });
    try {
      const page = await browser.newPage();
      const r = await page.evaluate(async () => { try { await fetch('http://localhost:47402/'); return 'reached'; } catch (e: any) { return 'failed'; } });
      expect(r).toBe('failed');
      expect(got).toEqual([]);
    } finally { await browser.close(); await new Promise<void>((r) => server.close(() => r())); }
  });

  it('the sample film, which loads only the engine, three.js and its own folder, renders and records what it loaded', async () => {
    const rec = await render({ film: SAMPLE, first: 0, count: 2, scale: 0.25, out: tmp.file('s.mp4') });
    expect(rec.blocked).toEqual([]);
    expect(rec.loaded.length).toBeGreaterThan(5);
    for (const p of rec.loaded) expect(p).toMatch(/^\/(engine\/|node_modules\/three\/)/);
  });
});
