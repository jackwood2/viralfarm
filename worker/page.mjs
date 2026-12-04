// Opens a film's page for the render pipeline through the engine's own openPage (engine/tools/page.mjs),
// adding what a render needs on top:
//   - REQ-TECH-38: the page may load only the engine (/engine/, and three.js, which the engine's page loads
//     from /node_modules/three/) and the film's own folder; every other request is refused before it
//     leaves the browser and fails the render, naming the address.
//   - REQ-TECH-37: the page-ready limit, with the page's own words in the error.
//   - REQ-TECH-36: the renderer the browser reports; in software mode it must really be SwiftShader.
import path from 'node:path';
import { openPage } from '../engine/tools/page.mjs';
import { RenderError } from './errors.mjs';

/** A film is a module path under the repository root, as the engine page takes it: /<folder>/<file>.js */
export function checkFilmPath(film) {
  if (typeof film !== 'string' || !/^\/[A-Za-z0-9._\-/]+\.m?js$/.test(film) || film.split('/').includes('..') || film.includes('//')) {
    throw new RenderError('bad-input', `film must be a module path under the repository root such as /engine/films/sample/film.js, not ${JSON.stringify(film)}`);
  }
  return film;
}

/** The URL paths a film's page may load: the engine, three.js, and the film's own folder. */
export function allowedPrefixes(film) {
  return ['/engine/', '/node_modules/three/', path.posix.dirname(film) + '/'];
}

/** Which renderer a mode must report, if any (a silent fallback to another renderer fails the render). */
function expectedRenderer(mode) {
  if (process.env.ENGINE_EXPECT_RENDERER) return new RegExp(process.env.ENGINE_EXPECT_RENDERER, 'i');
  if (mode === 'swiftshader') return /SwiftShader/i;
  return null;
}

/**
 * Opens the film. Returns { page, browser, renderer, browserVersion, end, shots, blocked, loaded,
 * pageLog, check(), close() }. `check()` throws if, since the last call, the page asked for something it
 * may not have or threw. Throws a RenderError if the page fails or is not ready within `timeout` ms.
 */
export async function openFilm({ film, mode = process.env.ENGINE_BROWSER || 'chrome', timeout = 60_000 }) {
  checkFilmPath(film);
  const allow = allowedPrefixes(film);
  const blocked = [], loaded = [], pageLog = [], thrown = [];
  let origin = '';
  const onPage = async (page, base) => {
    origin = base;
    await page.route('**/*', (route) => {
      const url = route.request().url();
      let ok = false;
      try {
        const u = new URL(url);
        ok = u.origin === origin && allow.some((p) => decodeURIComponent(u.pathname).startsWith(p)) && !decodeURIComponent(u.pathname).includes('..');
        if (ok && !(u.pathname === '/engine/index.html')) loaded.push(u.pathname);
      } catch { ok = false; }
      if (ok) return route.continue();
      blocked.push(url);
      return route.abort('blockedbyclient');
    });
    page.on('pageerror', (e) => thrown.push(e.message));
    page.on('console', (m) => { if (m.type() === 'error' || m.type() === 'warning') pageLog.push(`[${m.type()}] ${m.text()}`); });
  };
  const said = () => (pageLog.length ? ` The page said: ${pageLog.slice(-5).join(' | ')}` : '');
  const outside = () => new RenderError('outside-request', `the film asked for ${blocked[0]}, which is outside the job's folder and the engine (allowed: ${allow.join(', ')})${blocked.length > 1 ? `; also ${blocked.slice(1, 4).join(', ')}` : ''}`, { blocked: [...blocked] });

  let p;
  try {
    p = await openPage({ film, mode, timeout, onPage });
  } catch (e) {
    if (blocked.length) throw outside();
    const msg = String(e && e.message || e);
    if (/Timeout \d+ms exceeded/.test(msg)) throw new RenderError('page-not-ready', `the film's page was not ready within ${timeout} ms (PAGE_READY_TIMEOUT).${said()}`);
    throw new RenderError('page-error', `the film's page failed before it was ready: ${msg}`);
  }
  const close = p.close;
  try {
    if (blocked.length) throw outside();
    const want = expectedRenderer(mode);
    if (!p.renderer) throw new RenderError('renderer', 'the page has no WebGL renderer');
    if (want && !want.test(p.renderer)) throw new RenderError('renderer', `the browser is drawing with "${p.renderer}", not the renderer this mode needs (${want})`);
    const info = await p.page.evaluate(() => ({ end: window.filmEnd, shots: window.shotTimes }));
    let seenThrown = thrown.length;
    const check = () => {
      if (blocked.length) throw outside();
      if (thrown.length > seenThrown) { const m = thrown[seenThrown]; seenThrown = thrown.length; throw new RenderError('page-error', `the page threw: ${m}`); }
    };
    return { page: p.page, browser: p.browser, renderer: p.renderer, browserVersion: p.browser.version(), end: info.end, shots: info.shots, blocked, loaded, pageLog, said, check, close };
  } catch (e) {
    await close();
    throw e;
  }
}
