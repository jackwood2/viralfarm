// Render Verifier (2026-12-04): films written to break the render, as agent-written code might.
// Fixtures in tests/fixtures/render-verify/. Some tests here FAIL on purpose: each states the fault it shows.
// Passing tests are kept as coverage. See docs/verification/render-2026-12-04.md.
import { describe, it, expect, afterAll } from 'vitest';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { render, join, openFilm } from '../worker/index.mjs';
import { tempDir, makeTone, frameHashes, repoRoot } from './helpers/worker-media';

const tmp = tempDir('rv-hostile');
afterAll(() => tmp.remove());
const film = (name: string) => `/tests/fixtures/render-verify/${name}/film.js`;

/** A TCP listener on a fixed port that records whether anything connected (and the first bytes it sent). */
function listener(port: number) {
  const got: string[] = [];
  const server = net.createServer((s) => { s.once('data', (d) => got.push(d.toString('latin1').split('\r\n')[0])); s.on('error', () => {}); setTimeout(() => s.destroy(), 200); });
  const ready = new Promise<void>((r) => server.listen(port, '127.0.0.1', () => r()));
  return { got, ready, close: () => new Promise<void>((r) => server.close(() => r())) };
}

/** Mean brightness and distinct colours of a PNG, via ffmpeg (signalstats) -- no image library needed. */
function pngStats(png: string) {
  const out = execFileSync('ffmpeg', ['-v', 'error', '-i', png, '-vf', 'signalstats,metadata=print:file=-', '-f', 'null', '-']).toString();
  const num = (k: string) => Number((new RegExp(`${k}=([0-9.]+)`).exec(out) || [])[1]);
  return { yavg: num('lavfi.signalstats.YAVG'), ymin: num('lavfi.signalstats.YMIN'), ymax: num('lavfi.signalstats.YMAX') };
}

/** Mean luma of the left and right halves of a PNG. */
function halves(png: string) {
  const side = (crop: string) => Number(/YAVG=([0-9.]+)/.exec(execFileSync('ffmpeg', ['-v', 'error', '-i', png, '-vf', `${crop},signalstats,metadata=print:file=-`, '-f', 'null', '-']).toString())![1]);
  return { left: side('crop=iw/2:ih:0:0'), right: side('crop=iw/2:ih:iw/2:0') };
}

describe('render-verify: hostile films', () => {
  // ---------- coverage (expected to pass) ----------
  it('coverage: a film whose every frame takes ~700 ms renders under a 3 s frame limit', async () => {
    const rec = await render({ film: film('slow'), first: 0, count: 4, scale: 0.25, out: tmp.file('slow.mp4'), frameTimeout: 3_000 });
    expect(rec.count).toBe(4);
  });

  it('coverage: a film that throws on frame 50 of 60 fails at frame 50 and leaves nothing behind', async () => {
    const out = tmp.file('t50/seg.mp4');
    const err: any = await render({ film: film('throws-50'), first: 0, count: 60, scale: 0.25, out }).catch((e: any) => e);
    expect(err.code).toBe('page-error');
    expect(err.message).toMatch(/frame 50\b/);
    expect(err.message).toMatch(/fixture: frame 50 broke/);
    expect(fs.readdirSync(path.dirname(out))).toEqual([]);         // no segment, record, partial file or frames folder
  });

  it('coverage: a film that leaks memory every frame fails with an error rather than hanging', async () => {
    const t0 = Date.now();
    const err: any = await render({ film: film('leak'), first: 0, count: 80, scale: 0.25, out: tmp.file('leak.mp4'), frameTimeout: 60_000 }).catch((e: any) => e);
    console.log(`leak: ${err && err.code} after ${Date.now() - t0} ms: ${String(err && err.message).slice(0, 200)}`);
    expect(err).toBeInstanceOf(Error);
    expect(fs.existsSync(tmp.file('leak.mp4'))).toBe(false);
  }, 300_000);

  it('coverage: a film that navigates the page away mid-run fails the render', async () => {
    const out = tmp.file('nav.mp4');
    const err: any = await render({ film: film('navigate'), first: 0, count: 12, scale: 0.25, out }).catch((e: any) => e);
    console.log(`navigate: ${err && err.code}: ${String(err && err.message).slice(0, 300)}`);
    expect(err).toBeInstanceOf(Error);
    expect(fs.existsSync(out)).toBe(false);
  });

  it('coverage: path traversal through the local server, plain and encoded, is refused', async () => {
    const variants = [
      'x/../../../../package.json', 'x/%2e%2e/%2e%2e/%2e%2e/%2e%2e/package.json', '..%2f..%2f..%2f..%2fpackage.json',
      '%2e%2e%2f%2e%2e%2f%2e%2e%2f%2e%2e%2fpackage.json', '%252e%252e%252f%252e%252e%252f%252e%252e%252f%252e%252e%252fpackage.json',
      '..%5c..%5c..%5c..%5cpackage.json', '/engine/..%2fpackage.json', '/engine/%2e%2e/package.json', '/node_modules/three/../../package.json',
      '/node_modules/three%2f..%2f..%2fpackage.json', '/engine/films/..%2f..%2fpackage.json',
    ];
    const dir = path.join(repoRoot, 'tmp/render-verify/trav');
    fs.rmSync(dir, { recursive: true, force: true });
    const results: string[] = [];
    for (const [i, v] of variants.entries()) {
      const d = path.join(dir, `v${i}`);
      fs.mkdirSync(d, { recursive: true });
      const url = v.startsWith('/') ? v : `./${v}`;
      fs.writeFileSync(path.join(d, 'film.js'), `export async function build(E) {
  const r = await fetch(new URL(${JSON.stringify(url)}, import.meta.url).href.replace(/^(https?:\\/\\/[^/]+)\\/.*$/, (m, o) => ${JSON.stringify(url)}.startsWith('/') ? o + ${JSON.stringify(url)} : m)).catch(() => null);
  if (r && r.ok && (await r.text()).includes('"viralfarm"')) throw new Error('fixture: read package.json');
  const scene = new E.THREE.Scene(); const cam = E.camera(40);
  return { end: 1, shots: [[0, 'one']], pose() { E.look(cam, E.V(0, 1, 8), E.V(0, 1, 0), 40); return { scene, camera: cam }; } };
}\n`);
      const res: any = await openFilm({ film: `/tmp/render-verify/trav/v${i}/film.js`, timeout: 20_000 }).then(async (p: any) => { await p.close(); return { code: 'opened' }; }, (e: any) => e);
      results.push(`${v} -> ${res.code}${res.code === 'page-error' ? ' ' + res.message.slice(0, 120) : ''}`);
    }
    console.log('traversal:\n  ' + results.join('\n  '));
    for (const r of results) expect(r).not.toMatch(/-> opened/);   // refused by the fence, or (double-encoded) let past the fence but not found by the server
  });

  // ---------- faults and gaps (expected to FAIL now) ----------
  it('FIXED in the fix round (was FAULT) REQ-TECH-38: a film that opens a WebSocket to another address fails the render (it is let through and the connection is made)', async () => {
    const l = listener(47391);
    await l.ready;
    try {
      const err: any = await render({ film: film('websocket'), first: 0, count: 2, scale: 0.25, out: tmp.file('ws.mp4') }).catch((e: any) => e);
      console.log(`websocket: render ${err instanceof Error ? 'failed: ' + (err as any).code : 'succeeded'}; the outside listener received: ${JSON.stringify(l.got)}`);
      expect(err).toBeInstanceOf(Error);
      expect(err.code).toBe('outside-request');
    } finally { await l.close(); }
  });

  it('REQ-TECH-38: a Web Worker that fetches another address fails the render', async () => {
    const l = listener(47392);
    await l.ready;
    try {
      const err: any = await render({ film: film('worker-fetch'), first: 0, count: 2, scale: 0.25, out: tmp.file('wk.mp4') }).catch((e: any) => e);
      console.log(`worker-fetch: render ${err instanceof Error ? 'failed: ' + (err as any).code + ' ' + err.message.slice(0, 160) : 'succeeded'}; listener received: ${JSON.stringify(l.got)}`);
      expect(l.got).toEqual([]);
      expect(err).toBeInstanceOf(Error);
    } finally { await l.close(); }
  });

  it('REQ-TECH-38: a beacon to another address fails the render', async () => {
    const l = listener(47393);
    await l.ready;
    try {
      const err: any = await render({ film: film('beacon'), first: 0, count: 2, scale: 0.25, out: tmp.file('bc.mp4') }).catch((e: any) => e);
      console.log(`beacon: render ${err instanceof Error ? 'failed: ' + (err as any).code : 'succeeded'}; listener received: ${JSON.stringify(l.got)}`);
      expect(l.got).toEqual([]);
      expect(err).toBeInstanceOf(Error);
    } finally { await l.close(); }
  });

  it('GAP: a film that draws nothing (a blank picture) is refused somewhere in the render', async () => {
    const frames = tmp.file('blank-frames');
    const res: any = await render({ film: film('blank'), first: 0, count: 2, scale: 0.25, out: tmp.file('blank.mp4'), keepFrames: frames }).catch((e: any) => e);
    const st = pngStats(path.join(frames, '000000.png'));
    console.log(`blank: render ${res instanceof Error ? 'failed: ' + (res as any).code : 'succeeded'}; frame 0 luma min ${st.ymin} max ${st.ymax} mean ${st.yavg}`);
    expect(res).toBeInstanceOf(Error);
  });

  it('GAP: a film that shrinks the page\'s picture to half its width is refused', async () => {
    const frames = tmp.file('resize-frames');
    const res: any = await render({ film: film('resize'), first: 0, count: 2, scale: 0.25, out: tmp.file('resize.mp4'), keepFrames: frames }).catch((e: any) => e);
    const h = halves(path.join(frames, '000000.png'));
    console.log(`resize: render ${res instanceof Error ? 'failed: ' + (res as any).code : 'succeeded'}; frame 0 mean luma left half ${h.left}, right half ${h.right}`);
    expect(res).toBeInstanceOf(Error);
  });

  it('FIXED in the fix round (was FAULT) REQ-TECH-33/34: a film whose history dependence shows only in a few frames passes the sampled check, and its chunks joined differ from the one-piece render', async () => {
    const voice = makeTone(tmp.file('sh.wav'), 1.5);
    const whole = tmp.file('sh_whole.mp4'), a = tmp.file('sh_a.mp4'), b = tmp.file('sh_b.mp4');
    const errs: string[] = [];
    await Promise.all([
      render({ film: film('sparse-history'), first: 0, count: 60, scale: 0.25, out: whole }).catch((e: any) => errs.push('whole: ' + e.message)),
      render({ film: film('sparse-history'), first: 0, count: 30, scale: 0.25, out: a }).catch((e: any) => errs.push('a: ' + e.message)),
      render({ film: film('sparse-history'), first: 30, count: 30, scale: 0.25, out: b }).catch((e: any) => errs.push('b: ' + e.message)),
    ]);
    console.log(`sparse-history: render errors: ${JSON.stringify(errs)}`);
    if (errs.length === 0) {
      const joined = tmp.file('sh_joined.mp4');
      await join({ segments: [a, b], audio: voice, out: joined });
      const x = frameHashes(joined), y = frameHashes(whole);
      const differing = x.map((h, i) => (h === y[i] ? -1 : i)).filter((i) => i >= 0);
      console.log(`sparse-history: both renders passed the time check; joined vs one piece differ at frames ${JSON.stringify(differing)}`);
      expect(differing).toEqual([]);
    }
  });
});
