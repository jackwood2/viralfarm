// Opens a film's page in headless Chrome and hands back the page, ready to draw.
// Shared by the still tool, the tests and the render pipeline (worker/).
//
// Which browser is chosen by ENGINE_BROWSER:
//   chrome      (default) the system's Chrome through Playwright's `channel: 'chrome'`, drawing on the
//               graphics card when there is one. For a developer's machine.
//   swiftshader the Chromium bundled with Playwright, drawing in software (SwiftShader). For the
//               Linux image mcr.microsoft.com/playwright:v1.63.0-noble, which has no graphics card.
// One film must be drawn by one kind of browser from start to end: the two kinds differ slightly in
// lettering edges and fine textures (docs/research/render-benchmark-2026-12-04.md).
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

export const W = 1080, H = 1920;
// Where a film's subject must stay while lettering shows: clear of the hook and readout band at the
// top, the caption band and the bottom fifth, and the platforms' buttons on the right. Same numbers as
// engine/src/things.js.
export const SAFE = { x0: 90, y0: 360, x1: 950, y1: 1330 };

/** The repository root: the server serves the parts of it a film needs (the engine, three.js, the film's folder). */
export const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.json': 'application/json', '.png': 'image/png', '.jpg': 'image/jpeg', '.glb': 'model/gltf-binary', '.hdr': 'application/octet-stream', '.woff2': 'font/woff2' };

/** The frame's size in pixels when drawn at `scale` (1 = 1080 x 1920), rounded to even numbers. */
export function framePixels(scale = 1) {
  if (!(typeof scale === 'number' && scale > 0 && scale <= 1)) throw new Error(`scale must be a number above 0 and at most 1, not ${scale}`);
  return { width: Math.round((W * scale) / 2) * 2, height: Math.round((H * scale) / 2) * 2 };
}

/** The URL paths a film's page may load: the engine, three.js, and the film's own folder (its URL path's folder). */
export function filmPrefixes(film) {
  const p = String(film).split('?')[0];
  if (!p.startsWith('/') || p.split('/').includes('..')) throw new Error(`film must be a module path under the repository root, such as /engine/films/sample/film.js, not ${film}`);
  return ['/engine/', '/node_modules/three/', path.posix.dirname(p) + '/'];
}

const decoded = (p) => { try { return decodeURIComponent(p); } catch { return null; } };
/** True if a URL path is inside one of the prefixes, with no way of climbing out of it. */
export function pathAllowed(pathname, prefixes) {
  const p = decoded(pathname);
  return p !== null && !p.includes('\\') && !p.split('/').includes('..') && prefixes.some((x) => p.startsWith(x));
}

/**
 * A static file server over `root` on a free local port. Only paths under `prefixes` are served (null: the
 * whole root); anything else, and anything resolving outside root, is answered 404.
 */
export async function serve(root = repoRoot, prefixes = null) {
  const base = path.resolve(root);
  const server = http.createServer((req, res) => {
    const rel = decoded((req.url || '/').split('?')[0]);
    const file = rel === null ? '' : path.resolve(base, '.' + rel);
    if (rel === null || (prefixes && !pathAllowed((req.url || '/').split('?')[0], prefixes)) || !file.startsWith(base + path.sep) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) { res.writeHead(404); res.end(); return; }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-store' });
    fs.createReadStream(file).pipe(res);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { server, base: `http://127.0.0.1:${server.address().port}` };
}

/** Playwright launch options for a mode ('chrome' or 'swiftshader'; default from ENGINE_BROWSER). */
export function launchOptions(mode = process.env.ENGINE_BROWSER || 'chrome') {
  if (mode === 'swiftshader') {
    return { headless: true, args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist', '--no-sandbox'] };
  }
  if (mode === 'chrome') {
    const args = ['--enable-gpu', '--ignore-gpu-blocklist'];
    if (process.platform === 'darwin') args.push('--use-angle=metal');
    return { channel: 'chrome', headless: true, args };
  }
  throw new Error(`ENGINE_BROWSER must be "chrome" or "swiftshader", not "${mode}"`);
}

/**
 * Opens `/engine/index.html?film=<film>` and waits until the page says it is ready.
 * Fails at once, with the page's own message, if the page reports an error, throws, or asks for a file
 * the server does not have; fails after `timeout` ms if it simply never becomes ready.
 *
 * The fence (on unless `fence: false`; REQ-TECH-38): the page may load only the engine, three.js and the
 * film's own folder, from the local server, which serves nothing else. Every other request (pages, workers,
 * fetch, beacons, EventSource) is refused before it leaves the browser; every WebSocket is refused (the
 * local server speaks none); service workers are blocked. A refusal before the page is ready fails the
 * open; after it, the address is added to `blocked` for the caller to check. Not covered: WebRTC (peer
 * connections and their STUN/TURN traffic do not pass through the browser tool's interception); the
 * worker container's lack of any network (REQ-TECH-43) is what closes that.
 *
 * `scale` (0 < scale <= 1) draws the frame at that share of 1080 x 1920: the canvas, the finishing pass and
 * the lettering are all drawn smaller, the composition is the same (engine/README.md).
 * `onPage(page, base)`, if given, runs after the page is made and before it loads anything.
 * Returns { page, browser, base, renderer, requests, failed, blocked, scale, width, height, close }.
 */
export async function openPage({ film = '/engine/films/sample/film.js', root = repoRoot, mode, timeout = 60_000, log = null, onPage = null, fence = true, scale = 1 } = {}) {
  const { width, height } = framePixels(scale);
  const prefixes = fence ? filmPrefixes(film) : null;
  const { server, base } = await serve(root, prefixes);
  let browser;
  try {
    browser = await chromium.launch(launchOptions(mode));
  } catch (e) {
    server.close();
    throw e;
  }
  const close = async () => {
    await Promise.race([browser.close(), new Promise((r) => setTimeout(r, 5000))]).catch(() => {});
    server.close();
  };
  const requests = [], failed = [], blocked = [];
  try {
    const page = await browser.newPage({ viewport: { width, height }, deviceScaleFactor: 1, serviceWorkers: fence ? 'block' : 'allow' });
    let reject;
    const broken = new Promise((_, r) => { reject = r; });
    broken.catch(() => {});
    const outside = (url) => {
      blocked.push(url);
      reject(Object.assign(new Error(`the film asked for ${url}, which is outside the film's folder and the engine (allowed: ${prefixes.join(', ')} on ${base})`), { blocked }));
    };
    if (fence) {
      const ctx = page.context();
      await ctx.route('**/*', (route) => {
        const url = route.request().url();
        let ok = false;
        try { const u = new URL(url); ok = u.origin === base && pathAllowed(u.pathname, prefixes); } catch { ok = false; }
        if (ok) return route.continue();
        outside(url);
        return route.abort('blockedbyclient');
      });
      await ctx.routeWebSocket(() => true, (ws) => { outside(ws.url()); ws.close({ code: 1008, reason: 'refused by the render fence' }); });
    }
    page.on('request', (req) => requests.push(req.url()));
    page.on('requestfailed', (req) => { failed.push(req.url()); reject(new Error(`the page could not load ${req.url()}: ${req.failure()?.errorText}`)); });
    page.on('response', (res) => { if (res.status() >= 400) { failed.push(res.url()); reject(new Error(`the page asked for a file the server does not have: ${res.url()} (${res.status()})`)); } });
    page.on('pageerror', (e) => reject(new Error(`the page threw: ${e.message}`)));
    page.on('console', (m) => {
      if (m.type() === 'error' && m.text().startsWith('[engine]')) reject(new Error(m.text()));
      if (log && (m.type() === 'error' || m.type() === 'warning')) log(`[${m.type()}] ${m.text()}`);
    });
    if (onPage) await onPage(page, base);
    await page.goto(`${base}/engine/index.html?film=${encodeURIComponent(film)}${scale === 1 ? '' : `&scale=${scale}`}`);
    const ready = page.waitForFunction('window.ready === true || !!window.engineError', null, { timeout, polling: 100 })
      .then(() => page.evaluate(() => window.engineError || null))
      .then((err) => { if (err) throw new Error(`[engine] ${err}`); });
    await Promise.race([ready, broken]);
    // from here a failed or refused request is recorded, not thrown: the caller checks `failed` and `blocked`
    reject = () => {};
    const renderer = await page.evaluate(() => window.engineRenderer);
    return { page, browser, base, renderer, requests, failed, blocked, scale, width, height, close };
  } catch (e) {
    await close();
    if (blocked.length && !e.blocked) e.blocked = blocked;
    throw e;
  }
}

/** The frame on screen as PNG bytes (to `file` too, if given), at the page's drawing size. No time limit: a frame in software can take many seconds. */
export async function still(page, file = undefined) {
  const { width, height } = page.viewportSize() || { width: W, height: H };
  return page.screenshot({ path: file, type: 'png', clip: { x: 0, y: 0, width, height }, timeout: 0 });
}

/**
 * Compares two PNGs pixel by pixel, decoded inside the page (no image library needed in Node).
 * Returns { total, differing, maxDelta, box: [x0, y0, x1, y1] | null, distinctColoursA }.
 */
export async function diffPngs(page, a, b) {
  return page.evaluate(async ([a64, b64]) => {
    const load = async (s) => { const bm = await createImageBitmap(await (await fetch(`data:image/png;base64,${s}`)).blob(), { colorSpaceConversion: 'none', premultiplyAlpha: 'none' });
      const c = new OffscreenCanvas(bm.width, bm.height), g = c.getContext('2d'); g.drawImage(bm, 0, 0); return g.getImageData(0, 0, bm.width, bm.height); };
    const A = await load(a64), B = await load(b64);
    if (A.width !== B.width || A.height !== B.height) return { total: A.width * A.height, differing: A.width * A.height, maxDelta: 255, box: [0, 0, A.width, A.height], distinctColoursA: 0 };
    let differing = 0, maxDelta = 0, x0 = 1e9, y0 = 1e9, x1 = -1, y1 = -1; const colours = new Set();
    for (let i = 0, p = 0; i < A.data.length; i += 4, p++) {
      if ((p & 15) === 0) colours.add((A.data[i] << 16) | (A.data[i + 1] << 8) | A.data[i + 2]);
      const d = Math.max(Math.abs(A.data[i] - B.data[i]), Math.abs(A.data[i + 1] - B.data[i + 1]), Math.abs(A.data[i + 2] - B.data[i + 2]));
      if (d) { differing++; maxDelta = Math.max(maxDelta, d); const x = p % A.width, y = (p / A.width) | 0; x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y); }
    }
    return { total: A.width * A.height, differing, maxDelta, box: differing ? [x0, y0, x1, y1] : null, distinctColoursA: colours.size };
  }, [Buffer.from(a).toString('base64'), Buffer.from(b).toString('base64')]);
}
