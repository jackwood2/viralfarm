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
import os from 'node:os';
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
export async function serve(root = repoRoot, prefixes = null, onOutside = null) {
  const base = path.resolve(root), realBase = fs.realpathSync(base);
  const server = http.createServer((req, res) => {
    // as the browser's proxy (`onOutside` given, see openPage): a request in absolute form names its target; only this
    // server's own origin is served, anything else is refused here and reported, whatever API in the page sent it
    let url = req.url || '/';
    if (/^[a-z][a-z0-9+.-]*:/i.test(url)) {
      let u = null;
      try { u = new URL(url); } catch { u = null; }
      const self = `127.0.0.1:${server.address().port}`;
      if (!u || u.protocol !== 'http:' || u.host !== self) { onOutside?.(url); res.writeHead(403); res.end(); return; }
      url = u.pathname + u.search;
    }
    const rel = decoded(url.split('?')[0]);
    const file = rel === null ? '' : path.resolve(base, '.' + rel);
    // the file's real path (links followed) must itself lie under root and inside an allowed folder's real path:
    // a symbolic link in a film's folder must not serve a file from outside it
    let real = '';
    try { real = fs.realpathSync(file); } catch { real = ''; }
    const inside = (p) => p.startsWith(realBase + path.sep);
    const allowedReal = !prefixes || prefixes.some((x) => { try { const d = fs.realpathSync(path.resolve(base, '.' + x)); return real === d || real.startsWith(d + path.sep); } catch { return false; } });
    if (rel === null || !real || (prefixes && !pathAllowed(url.split('?')[0], prefixes)) || !file.startsWith(base + path.sep) || !inside(real) || !allowedReal || fs.statSync(real).isDirectory()) { res.writeHead(404); res.end(); return; }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-store' });
    fs.createReadStream(real).pipe(res);
  });
  // a tunnel (https, a WebSocket through the proxy) is never opened
  server.on('connect', (req, socket) => { onOutside?.(`CONNECT ${req.url}`); socket.destroy(); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { server, base: `http://127.0.0.1:${server.address().port}` };
}

/** Playwright launch options for a mode ('chrome' or 'swiftshader'; default from ENGINE_BROWSER). */
export function launchOptions(mode = process.env.ENGINE_BROWSER || 'chrome') {
  if (mode === 'swiftshader') {
    return { headless: true, args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist', '--no-sandbox'] };
  }
  if (mode === 'gpu') {
    // the Chromium bundled with Playwright on the graphics card, through ANGLE on OpenGL ES (EGL): for the worker image
    // started with the card (worker/Dockerfile.gpu, lib/host's `gpu` option). Measured 2026-12-04 in that container:
    // without --use-angle=gl-egl headless Chromium draws in SwiftShader even with the card present; without the card
    // these flags fall back to Mesa's llvmpipe with no error. So the caller must check the renderer string
    // (worker/page.mjs does, and refuses anything that is not the card).
    return { headless: true, args: ['--enable-gpu', '--ignore-gpu-blocklist', '--use-gl=angle', '--use-angle=gl-egl', '--no-sandbox'] };
  }
  if (mode === 'chrome') {
    const args = ['--enable-gpu', '--ignore-gpu-blocklist'];
    if (process.platform === 'darwin') args.push('--use-angle=metal');
    // on Linux, Chrome's default (headless) falls back to SwiftShader even with a graphics card (measured 2026-12-04
    // on an NVIDIA RTX 2060, Chrome 158). ANGLE on OpenGL ES (EGL) reaches the card. ANGLE on Vulkan reaches it too,
    // but with two browsers at once (renderFilm's concurrency) their WebGL contexts were lost, every time
    if (process.platform === 'linux') args.push('--use-gl=angle', '--use-angle=gl-egl');
    return { channel: 'chrome', headless: true, args };
  }
  throw new Error(`ENGINE_BROWSER must be "chrome", "swiftshader" or "gpu", not "${mode}"`);
}

/**
 * Chromium flags that keep a film's browser off the network without relying on intercepting each channel (the
 * second line of defence behind the request fence): every host name resolves to nothing (`~NOTFOUND`; the local
 * server is reached by its IP literal), no proxy is used, and WebRTC may use no UDP that is not proxied (there
 * is no proxy). IP literals other than the local server's are not stopped by these flags: they are stopped by
 * the request fence, the refusal of WebRTC and workers in the page, and the container's lack of a network.
 */
/** The worker image's own font configuration (worker/Dockerfile): the system's, without any user source. */
export const IMAGE_FONTCONFIG = '/opt/viralfarm/fontconfig/fonts.conf';

export const FENCE_ARGS = ['--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1', '--no-proxy-server', '--force-webrtc-ip-handling-policy=disable_non_proxied_udp', '--webrtc-ip-handling-policy=disable_non_proxied_udp', '--disable-background-networking', '--disable-domain-reliability', '--disable-component-update'];

/**
 * The page-start script that refuses what a film never needs and the request fence cannot follow everywhere:
 * dedicated and shared workers, service workers and WebRTC (each refused at construction, and reported as a
 * fence refusal), and every kind of storage (localStorage, sessionStorage, IndexedDB, the Cache API, cookies:
 * unavailable, so no state can outlive a page).
 */
const PAGE_GUARD = `(() => {
  const refuse = (what) => { try { window.__vfRefuse && window.__vfRefuse(what); } catch (e) {} return new DOMException(what + ' is not allowed in a film (the render fence)', 'SecurityError'); };
  const block = (obj, name) => { try { if (!(name in obj)) return; Object.defineProperty(obj, name, { value: function () { throw refuse(name); }, writable: false, configurable: false }); } catch (e) {} };
  for (const n of ['Worker', 'SharedWorker', 'RTCPeerConnection', 'webkitRTCPeerConnection', 'RTCIceTransport', 'RTCSctpTransport']) block(window, n);
  try { Object.defineProperty(Navigator.prototype, 'serviceWorker', { get() { throw refuse('ServiceWorker'); }, configurable: false }); } catch (e) {}
  for (const n of ['localStorage', 'sessionStorage', 'indexedDB', 'caches', 'cookieStore']) {
    try { Object.defineProperty(window, n, { get() { throw new DOMException(n + ' is not available to a film: a frame may depend only on its time', 'SecurityError'); }, configurable: false }); } catch (e) {}
  }
  try { Object.defineProperty(Document.prototype, 'cookie', { get() { return ''; }, set() {}, configurable: false }); } catch (e) {}
})();`;

/**
 * What the BROWSER process says it draws with (the DevTools protocol's SystemInfo.getInfo): the GL renderer string
 * (with the driver's version) and WebGL's status. The film's code runs in the page and cannot reach this (it can
 * assign `window.engineRenderer`, which the engine's driver sets: F2 of docs/verification/sandbox-gpu-2026-12-04.md).
 * Null if the browser does not say.
 */
export async function browserRenderer(browser) {
  let s;
  try {
    s = await browser.newBrowserCDPSession();
    const i = await s.send('SystemInfo.getInfo');
    const renderer = i?.gpu?.auxAttributes?.glRenderer;
    return typeof renderer === 'string' && renderer ? { renderer, webgl: String(i?.gpu?.featureStatus?.webgl ?? '') } : null;
  } catch {
    return null;
  } finally {
    await s?.detach().catch(() => {});
  }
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
 * Returns { page, browser, base, renderer, pageRenderer, webgl, browserRenderer(), requests, failed, blocked, scale,
 * width, height, close }. `renderer` is the browser process's (browserRenderer), never the page's.
 */
export async function openPage({ film = '/engine/films/sample/film.js', root = repoRoot, mode, timeout = 60_000, log = null, onPage = null, fence = true, scale = 1 } = {}) {
  const { width, height } = framePixels(scale);
  const prefixes = fence ? filmPrefixes(film) : null;
  // the launch options first: a mode this engine does not know throws here, before anything is started (an error
  // after the page server was listening left it open and kept the caller's process alive: F3 of
  // docs/verification/sandbox-gpu-2026-12-04.md)
  const opts = launchOptions(mode);
  // In `chrome` mode (the system Chrome on this machine, RENDER_MODE=local-gpu-test-only: no container around it) the
  // page server is also the browser's only proxy, loopback included: a request the request fence cannot see
  // (navigator.sendBeacon, fetch with keepalive: measured reaching another port on 127.0.0.1, tests/
  // render-verify-tool-localgpu.spec.ts) still reaches nothing but this server, which serves its own origin only.
  const proxied = fence && (mode ?? process.env.ENGINE_BROWSER ?? 'chrome') === 'chrome';
  // Refused there without being reported: the browser's own background requests (measured: Chrome opens a tunnel to
  // its own services at start) come the same way and are not the film's.
  const { server, base } = await serve(root, prefixes, proxied ? () => {} : null);
  // fontconfig and the browser's caches read nothing a job can write: in the image the browser uses the image's
  // own font configuration (IMAGE_FONTCONFIG, or ENGINE_FONTCONFIG if set), and HOME and the XDG folders point at
  // a fresh empty folder made for this browser and removed with it
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-browser-'));
  const env = { ...process.env, HOME: home, XDG_CONFIG_HOME: path.join(home, 'config'), XDG_CACHE_HOME: path.join(home, 'cache'), XDG_DATA_HOME: path.join(home, 'data') };
  const fontconfig = process.env.ENGINE_FONTCONFIG || (fs.existsSync(IMAGE_FONTCONFIG) ? IMAGE_FONTCONFIG : '');
  if (fontconfig) env.FONTCONFIG_FILE = fontconfig;
  let browser;
  try {
    const proxyArgs = proxied ? [`--proxy-server=${base}`, '--proxy-bypass-list=<-loopback>'] : [];
    const fenceArgs = !fence ? [] : proxied ? FENCE_ARGS.filter((a) => a !== '--no-proxy-server') : FENCE_ARGS;
    browser = await chromium.launch({ ...opts, env, args: [...opts.args, ...fenceArgs, ...proxyArgs] });
  } catch (e) {
    server.close(); fs.rmSync(home, { recursive: true, force: true });
    throw e;
  }
  const close = async () => {
    await Promise.race([browser.close(), new Promise((r) => setTimeout(r, 5000))]).catch(() => {});
    server.close();
    fs.rmSync(home, { recursive: true, force: true });
  };
  const requests = [], failed = [], blocked = [];
  let reject = () => {};
  const outside = (url) => {
    blocked.push(url);
    reject(Object.assign(new Error(`the film asked for ${url}, which is outside the film's folder and the engine (allowed: ${prefixes.join(', ')} on ${base})`), { blocked }));
  };

  /** A page in a new browser context (nothing shared with any other: no storage, no cache), fenced, not yet loaded. */
  const newPage = async () => {
    const ctx = await browser.newContext({ viewport: { width: W, height: H }, deviceScaleFactor: 1, serviceWorkers: fence ? 'block' : 'allow' });
    if (fence) {
      await ctx.route('**/*', (route) => {
        const url = route.request().url();
        let ok = false;
        try { const u = new URL(url); ok = u.origin === base && pathAllowed(u.pathname, prefixes); } catch { ok = false; }
        if (ok) return route.continue();
        outside(url);
        return route.abort('blockedbyclient');
      });
      await ctx.routeWebSocket(() => true, (ws) => { outside(ws.url()); ws.close({ code: 1008, reason: 'refused by the render fence' }); });
      await ctx.exposeBinding('__vfRefuse', (_src, what) => outside(`${what} (refused in the page)`));
      await ctx.addInitScript(PAGE_GUARD);
    }
    const page = await ctx.newPage();
    page.on('request', (req) => requests.push(req.url()));
    page.on('requestfailed', (req) => { failed.push(req.url()); reject(new Error(`the page could not load ${req.url()}: ${req.failure()?.errorText}`)); });
    page.on('response', (res) => { if (res.status() >= 400) { failed.push(res.url()); reject(new Error(`the page asked for a file the server does not have: ${res.url()} (${res.status()})`)); } });
    page.on('pageerror', (e) => reject(new Error(`the page threw: ${e.message}`)));
    page.on('console', (m) => {
      if (m.type() === 'error' && m.text().startsWith('[engine]')) reject(new Error(m.text()));
      if (log && (m.type() === 'error' || m.type() === 'warning')) log(`[${m.type()}] ${m.text()}`);
    });
    if (onPage) await onPage(page, base);
    return page;
  };

  /** Loads the film into `page` and waits until it is ready; fails at once on the page's own error. */
  const load = async (page, sc = scale) => {
    const broken = new Promise((_, r) => { reject = r; });
    broken.catch(() => {});
    await Promise.race([page.goto(`${base}/engine/index.html?film=${encodeURIComponent(film)}${sc === 1 ? '' : `&scale=${sc}`}`), broken]);
    const ready = page.waitForFunction('window.ready === true || !!window.engineError', null, { timeout, polling: 100 })
      .then(() => page.evaluate(() => window.engineError || null))
      .then((err) => { if (err) throw new Error(`[engine] ${err}`); });
    await Promise.race([ready, broken]);
    // from here a failed or refused request is recorded, not thrown: the caller checks `failed` and `blocked`
    reject = () => {};
  };

  try {
    const page = await newPage();
    await load(page);
    // the renderer is the browser's own word, read where the film cannot write (F2); the page's string, which the
    // film can assign, is kept beside it only for comparison
    const pageRenderer = await page.evaluate(() => window.engineRenderer).catch(() => null);
    const fromBrowser = await browserRenderer(browser);
    const renderer = fromBrowser?.renderer ?? null;
    /**
     * The film loaded again in a new browser context: a really fresh page (no storage, no history), in the same
     * browser, at `scale` (default: this page's). Returns { page, close }. Refusals and failures go to the same lists.
     */
    const fresh = async ({ scale: sc = scale } = {}) => {
      framePixels(sc);
      const p2 = await newPage();
      try { await load(p2, sc); } catch (e) { await p2.context().close().catch(() => {}); throw e; }
      return { page: p2, close: () => p2.context().close().catch(() => {}) };
    };
    return { page, browser, base, renderer, pageRenderer, webgl: fromBrowser?.webgl ?? null, browserRenderer: () => browserRenderer(browser), requests, failed, blocked, scale, width, height, fresh, close };
  } catch (e) {
    await close();
    if (blocked.length && !e.blocked) e.blocked = blocked;
    throw e;
  }
}

/**
 * The frame on screen as PNG bytes (to `file` too, if given): the drawing-size rectangle at the page's top-left
 * corner, where the stage and its canvases are laid out (the window itself stays 1080 x 1920 at every scale). No
 * time limit: a frame in software can take many seconds.
 */
export async function still(page, file = undefined) {
  const scale = await page.evaluate(() => window.engineScale ?? 1);
  const { width, height } = framePixels(scale);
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
