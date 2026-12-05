// Opens a film's page for the render pipeline through the engine's own openPage (engine/tools/page.mjs),
// whose fence (on by default) limits the page to the engine, three.js and the film's own folder and refuses
// every other request and every WebSocket (REQ-TECH-38). On top of it:
//   - REQ-TECH-37: the page-ready limit, with the page's own words in the error;
//   - REQ-TECH-36: the renderer the browser reports; in software mode it must really be SwiftShader;
//   - a check after every frame: anything refused or thrown since the last one fails the render;
//   - fresh(): the film in a new browser context, for frames drawn by a really fresh page (REQ-TECH-33);
//   - REQ-TECH-57: the page may not load a file of its folder that the film hash (worker/render.mjs, filmHash)
//     leaves out (the render's own outputs, node_modules, .git): every file the page can load is in the hash.
import path from 'node:path';
import { openPage, filmPrefixes } from '../engine/tools/page.mjs';
import { RenderError } from './errors.mjs';

/**
 * The names filmHash leaves out of a film's folder: the render's own outputs (videos, audio, records, temporary
 * files; frame, part and join folders), which change while chunks are drawn, and node_modules and .git folders.
 */
export function isRenderOutput(name, isDir, ignoreCase = false) {
  const n = ignoreCase ? name.toLowerCase() : name;
  return isDir ? /\.(frames|parts|join)$/.test(n) || n === 'node_modules' || n === '.git' : /\.(mp4|wav|png\.tmp|tmp)$|\.mp4\.json(\.tmp)?$/.test(n);
}

/**
 * True if a URL path is in the film's folder but names a file filmHash leaves out (isRenderOutput, on the file's
 * name or any folder on the way). Compared without regard to case: a file system that ignores case would serve
 * look.TMP from look.tmp.
 */
export function unhashedPath(pathname, film) {
  let p;
  try { p = decodeURIComponent(pathname); } catch { return true; }
  const dir = path.posix.dirname(String(film).split('?')[0]) + '/';
  if (!p.startsWith(dir)) return false;
  const parts = p.slice(dir.length).split('/');
  return parts.slice(0, -1).some((d) => isRenderOutput(d, true, true)) || isRenderOutput(parts[parts.length - 1], false, true);
}

/** A film is a module path under the repository root, as the engine page takes it: /<folder>/<file>.js */
export function checkFilmPath(film) {
  if (typeof film !== 'string' || !/^\/[A-Za-z0-9._\-/]+\.m?js$/.test(film) || film.split('/').includes('..') || film.includes('//')) {
    throw new RenderError('bad-input', `film must be a module path under the repository root such as /engine/films/sample/film.js, not ${JSON.stringify(film)}`);
  }
  return film;
}

/** The URL paths a film's page may load: the engine, three.js, and the film's own folder. */
export const allowedPrefixes = (film) => filmPrefixes(film);

/** Which renderer a mode must report, if any (a silent fallback to another renderer fails the render). */
function expectedRenderer(mode) {
  if (process.env.ENGINE_EXPECT_RENDERER) return new RegExp(process.env.ENGINE_EXPECT_RENDERER, 'i');
  if (mode === 'swiftshader') return /SwiftShader/i;
  return null;
}

/** Names in a WebGL renderer string that mean software drawing: never accepted in `gpu` mode, whatever the setting. */
export const SOFTWARE_RENDERERS = /swiftshader|llvmpipe|lavapipe|softpipe|software|subzero|\bwarp\b/i;
/** ENGINE_GPU_RENDERER's default: the substrings, one of which a `gpu` mode renderer must contain. */
export const DEFAULT_GPU_RENDERERS = ['NVIDIA'];

/** ENGINE_GPU_RENDERER (comma-separated substrings, compared without regard to case) as a list; the default if unset. */
export function gpuRenderers(raw = process.env.ENGINE_GPU_RENDERER) {
  const list = String(raw ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  return list.length ? list : [...DEFAULT_GPU_RENDERERS];
}

/**
 * Why `renderer` is not an accepted graphics card, or null if it is: in `gpu` mode (worker/Dockerfile.gpu) the
 * browser can fall back to software with no error (no card: Mesa's llvmpipe; wrong flags: SwiftShader), so the
 * renderer string must name one of `accepted` and nothing that is software.
 */
export function gpuRendererProblem(renderer, accepted = gpuRenderers()) {
  const r = String(renderer ?? '');
  if (!r) return 'the page reports no WebGL renderer';
  if (SOFTWARE_RENDERERS.test(r)) return `the browser is drawing in software ("${r}"), not on the graphics card`;
  if (!accepted.some((a) => r.toLowerCase().includes(a.toLowerCase()))) return `the browser is drawing with "${r}", which names none of the accepted graphics cards (ENGINE_GPU_RENDERER: ${accepted.join(', ')})`;
  return null;
}

/**
 * Opens the film at `scale`. Returns { page, browser, renderer, browserVersion, end, shots, kinds, width,
 * height, blocked, loaded, pageLog, said(), check(), fresh(), close() }. Throws a RenderError if the page
 * fails, asks for anything outside its fence, or is not ready within `timeout` ms.
 */
export async function openFilm({ film, mode = process.env.ENGINE_BROWSER || 'chrome', timeout = 60_000, scale = 1 }) {
  checkFilmPath(film);
  const allow = allowedPrefixes(film);
  const loaded = [], pageLog = [], thrown = [], unhashed = [];
  let base = '';
  const onPage = async (page, b) => {
    base = b;
    // before the engine's fence (a page's routes come before its context's): a file the film hash leaves out is refused
    await page.route('**/*', (route) => {
      let u = null;
      try { u = new URL(route.request().url()); } catch { /* not a URL: the fence decides */ }
      if (u && u.origin === b && unhashedPath(u.pathname, film)) { unhashed.push(u.pathname); return route.abort('blockedbyclient'); }
      return route.fallback();
    });
    page.on('request', (r) => { try { const u = new URL(r.url()); if (u.origin === base && u.pathname !== '/engine/index.html') loaded.push(u.pathname); } catch { /* not a URL */ } });
    page.on('pageerror', (e) => thrown.push(e.message));
    page.on('console', (m) => { if (m.type() === 'error' || m.type() === 'warning') pageLog.push(`[${m.type()}] ${m.text()}`); });
  };
  const said = () => (pageLog.length ? ` The page said: ${pageLog.slice(-5).join(' | ')}` : '');
  const notHashed = () => new RenderError('outside-request', `the film asked for ${unhashed[0]}, a file the film's hash leaves out (the render's own outputs, node_modules and .git: worker/render.mjs, filmHash); a film may load only files that are part of it`, { blocked: [...unhashed] });
  const outside = (blocked) => new RenderError('outside-request', `the film asked for ${blocked[0]}, which is outside the job's folder and the engine (allowed: ${allow.join(', ')})${blocked.length > 1 ? `; also ${blocked.slice(1, 4).join(', ')}` : ''}`, { blocked: [...blocked] });

  let p;
  try {
    p = await openPage({ film, mode, timeout, onPage, scale });
  } catch (e) {
    if (unhashed.length) throw notHashed();
    if (e && e.blocked && e.blocked.length) throw outside(e.blocked);
    const msg = String(e && e.message || e);
    if (/Timeout \d+ms exceeded/.test(msg)) throw new RenderError('page-not-ready', `the film's page was not ready within ${timeout} ms (PAGE_READY_TIMEOUT).${said()}`);
    throw new RenderError('page-error', `the film's page failed before it was ready: ${msg}`);
  }
  const { page, blocked, close } = p;
  try {
    if (unhashed.length) throw notHashed();
    if (blocked.length) throw outside(blocked);
    const want = expectedRenderer(mode);
    // p.renderer is the browser process's own word (engine/tools/page.mjs browserRenderer), not the page's global
    if (!p.renderer) throw new RenderError('renderer', 'the browser reports no WebGL renderer');
    if (p.webgl && !/^enabled/.test(p.webgl)) throw new RenderError('renderer', `the browser reports WebGL as "${p.webgl}", not enabled`);
    if (want && !want.test(p.renderer)) throw new RenderError('renderer', `the browser is drawing with "${p.renderer}", not the renderer this mode needs (${want})`);
    if (mode === 'gpu') { const why = gpuRendererProblem(p.renderer); if (why) throw new RenderError('renderer', `${why}: gpu mode never falls back to software`); }
    const info = await page.evaluate(() => ({ end: window.filmEnd, shots: window.shotTimes, kinds: window.shotKinds || {} }));
    let seenThrown = thrown.length;
    const check = () => {
      if (unhashed.length) throw notHashed();
      if (blocked.length) throw outside(blocked);
      if (thrown.length > seenThrown) { const m = thrown[seenThrown]; seenThrown = thrown.length; throw new RenderError('page-error', `the page threw: ${m}`); }
    };
    /**
     * The film loaded in a new browser context (no storage, no history, nothing shared with the run), at `scale`
     * (default the run's): a fresh page, ready, nothing drawn but its own frame 0. Returns { page, close, check, said }.
     */
    const fresh = async ({ scale: sc = scale } = {}) => {
      let q;
      try {
        q = await p.fresh({ scale: sc });
      } catch (e) {
        if (unhashed.length) throw notHashed();
        if (e && e.blocked && e.blocked.length) throw outside(e.blocked);
        const msg = String(e && e.message || e);
        if (/Timeout \d+ms exceeded/.test(msg)) throw new RenderError('page-not-ready', `a fresh page of the film was not ready within ${timeout} ms (PAGE_READY_TIMEOUT).${said()}`);
        throw new RenderError('page-error', `a fresh page of the film failed before it was ready: ${msg}`);
      }
      seenThrown = thrown.length;
      check();
      // in gpu mode every fresh page's renderer is checked too: a graphics process that crashed and came back in
      // software would otherwise draw the time check's frames in software, unnoticed
      if (mode === 'gpu') {
        const b = await p.browserRenderer();
        const why = b && b.webgl && !/^enabled/.test(b.webgl) ? `the browser reports WebGL as "${b.webgl}"` : gpuRendererProblem(b?.renderer);
        if (why) { await q.close(); throw new RenderError('renderer', `a fresh page: ${why}: gpu mode never falls back to software`); }
      }
      return { page: q.page, close: q.close, check, said };
    };
    return { page, browser: p.browser, renderer: p.renderer, browserVersion: p.browser.version(), end: info.end, shots: info.shots, kinds: info.kinds,
      width: p.width, height: p.height, blocked, loaded, pageLog, said, check, fresh, close };
  } catch (e) {
    await close();
    throw e;
  }
}
