// Opens a film's page for the render pipeline through the engine's own openPage (engine/tools/page.mjs),
// whose fence (on by default) limits the page to the engine, three.js and the film's own folder and refuses
// every other request and every WebSocket (REQ-TECH-38). On top of it:
//   - REQ-TECH-37: the page-ready limit, with the page's own words in the error;
//   - REQ-TECH-36: the renderer the browser reports; in software mode it must really be SwiftShader;
//   - a check after every frame: anything refused or thrown since the last one fails the render;
//   - fresh(): the film in a new browser context, for frames drawn by a really fresh page (REQ-TECH-33).
import { openPage, filmPrefixes } from '../engine/tools/page.mjs';
import { RenderError } from './errors.mjs';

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

/**
 * Opens the film at `scale`. Returns { page, browser, renderer, browserVersion, end, shots, kinds, width,
 * height, blocked, loaded, pageLog, said(), check(), fresh(), close() }. Throws a RenderError if the page
 * fails, asks for anything outside its fence, or is not ready within `timeout` ms.
 */
export async function openFilm({ film, mode = process.env.ENGINE_BROWSER || 'chrome', timeout = 60_000, scale = 1 }) {
  checkFilmPath(film);
  const allow = allowedPrefixes(film);
  const loaded = [], pageLog = [], thrown = [];
  let base = '';
  const onPage = async (page, b) => {
    base = b;
    page.on('request', (r) => { try { const u = new URL(r.url()); if (u.origin === base && u.pathname !== '/engine/index.html') loaded.push(u.pathname); } catch { /* not a URL */ } });
    page.on('pageerror', (e) => thrown.push(e.message));
    page.on('console', (m) => { if (m.type() === 'error' || m.type() === 'warning') pageLog.push(`[${m.type()}] ${m.text()}`); });
  };
  const said = () => (pageLog.length ? ` The page said: ${pageLog.slice(-5).join(' | ')}` : '');
  const outside = (blocked) => new RenderError('outside-request', `the film asked for ${blocked[0]}, which is outside the job's folder and the engine (allowed: ${allow.join(', ')})${blocked.length > 1 ? `; also ${blocked.slice(1, 4).join(', ')}` : ''}`, { blocked: [...blocked] });

  let p;
  try {
    p = await openPage({ film, mode, timeout, onPage, scale });
  } catch (e) {
    if (e && e.blocked && e.blocked.length) throw outside(e.blocked);
    const msg = String(e && e.message || e);
    if (/Timeout \d+ms exceeded/.test(msg)) throw new RenderError('page-not-ready', `the film's page was not ready within ${timeout} ms (PAGE_READY_TIMEOUT).${said()}`);
    throw new RenderError('page-error', `the film's page failed before it was ready: ${msg}`);
  }
  const { page, blocked, close } = p;
  try {
    if (blocked.length) throw outside(blocked);
    const want = expectedRenderer(mode);
    if (!p.renderer) throw new RenderError('renderer', 'the page has no WebGL renderer');
    if (want && !want.test(p.renderer)) throw new RenderError('renderer', `the browser is drawing with "${p.renderer}", not the renderer this mode needs (${want})`);
    const info = await page.evaluate(() => ({ end: window.filmEnd, shots: window.shotTimes, kinds: window.shotKinds || {} }));
    let seenThrown = thrown.length;
    const check = () => {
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
        if (e && e.blocked && e.blocked.length) throw outside(e.blocked);
        const msg = String(e && e.message || e);
        if (/Timeout \d+ms exceeded/.test(msg)) throw new RenderError('page-not-ready', `a fresh page of the film was not ready within ${timeout} ms (PAGE_READY_TIMEOUT).${said()}`);
        throw new RenderError('page-error', `a fresh page of the film failed before it was ready: ${msg}`);
      }
      seenThrown = thrown.length;
      check();
      return { page: q.page, close: q.close, check, said };
    };
    return { page, browser: p.browser, renderer: p.renderer, browserVersion: p.browser.version(), end: info.end, shots: info.shots, kinds: info.kinds,
      width: p.width, height: p.height, blocked, loaded, pageLog, said, check, fresh, close };
  } catch (e) {
    await close();
    throw e;
  }
}
