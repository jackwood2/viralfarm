// The check stage's look inside the film's page (REQ-TECH-56), run in the job's container: the film is code an
// agent wrote, so its page is only ever opened there. The script is handed to `node` on its standard input (the
// container's file system is read-only outside the work folder, and nothing of the control plane's goes into the
// work folder the film is served from). It uses the engine's own page opener and its per-frame report
// (`renderAt`: the named things' boxes and the lettering drawn, engine/README.md), and prints one line of JSON.
//
// At every frame of the video it checks (frame n at t = n / fps, exactly the times the render draws: the draft's
// rate for the draft, the final's for the final) it poses the frame without drawing (cheap) and records the
// things; inside the `draw` windows (the hook beat) it draws every `drawEvery`-th of those frames, which is what
// reports the lettering. At every sample it also measures where the page's two canvases are, since the render
// captures the page's top-left frame-sized rectangle: a film that moves, shrinks, enlarges, hides or covers its
// canvases changes what is captured without any error. (Until 2026-12-04 it sampled every 0.1 s, so a film could
// move its subject away at the frames between: verification phase 4, P2.) Like the render's page
// (worker/page.mjs), the probe's page is refused every file of the film's folder that filmHash leaves out.
//
// Before opening the page it also hashes the film's folder with the worker's own `filmHash` (worker/render.mjs:
// every file of the film's folder and its word timings and beats), so the check stage can compare the films its
// probe looked at and its draft and final were drawn from, each hash taken in the container that used the files.
import type { JobContainer } from '../host';

export interface ProbeThing {
  name: string;
  frac: number;
  box: [number, number, number, number] | null;
  size: number;
  min: number;
  safe: boolean;
  big: boolean;
  ok: boolean;
}
export interface ProbeSample {
  t: number;
  shot: string;
  drawn: boolean;
  things: ProbeThing[];
  letters: { kind: string; text: string; box: number[] }[];
  /** Problems with where the picture is on the page; empty when it fills the captured frame exactly. */
  geometry: string[];
}
export interface ProbeResult {
  film: string;
  end: number;
  scale: number;
  frame: { width: number; height: number };
  renderer: string;
  /** The worker's filmHash of the film's folder, with its words.json and beats.json as the render's inputs (null if either is missing). */
  filmHash: string | null;
  samples: ProbeSample[];
}

/** The script run in the container (ES module, read from standard input). Arguments: film, scale, fps, draw windows, drawEvery. */
export const PROBE_SCRIPT = String.raw`
import fs from 'node:fs';
import path from 'node:path';
import { openPage, framePixels, repoRoot } from '/app/engine/tools/page.mjs';
import { filmHash } from '/app/worker/render.mjs';
import { unhashedPath } from '/app/worker/page.mjs';
const [film, scaleArg, fpsArg, windowsArg, everyArg] = process.argv.slice(2);
const scale = Number(scaleArg), fps = Number(fpsArg), windows = JSON.parse(windowsArg), drawEvery = Math.max(1, Number(everyArg) || 1);
const frame = framePixels(scale);
// the render's inputs as worker/plan.mjs hashes them: { words, beats }, each parsed from its file
const dir = path.resolve(repoRoot, '.' + path.posix.dirname(film));
const read = (f) => { try { return JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')); } catch { return undefined; } };
const words = read('words.json'), beats = read('beats.json');
const hash = words !== undefined && beats !== undefined ? filmHash(film, { words, beats }) : null;
const unhashed = [];
const onPage = (page, base) => page.route('**/*', (route) => {
  let u = null;
  try { u = new URL(route.request().url()); } catch {}
  if (u && u.origin === base && unhashedPath(u.pathname, film)) { unhashed.push(u.pathname); return route.abort('blockedbyclient'); }
  return route.fallback();
});
const p = await openPage({ film, scale, onPage });
try {
  const end = await p.page.evaluate(() => window.filmEnd);
  const inWindow = (t) => windows.some(([a, b]) => t >= a - 1e-9 && t < b);
  const samples = [];
  let inside = 0;
  for (let i = 0; i / fps < end - 1e-9; i++) {
    // the render's own frame time (worker/render.mjs: t = n / fps), so the probe sees exactly the frames drawn
    const t = i / fps;
    const draw = inWindow(t) && inside++ % drawEvery === 0;
    const s = await p.page.evaluate(([t, draw, fw, fh]) => {
      const r = window.renderAt({ t, noDraw: !draw });
      const geometry = [];
      const near = (a, b) => Math.abs(a - b) < 0.75;
      for (const id of ['stage', 'c', 'o']) {
        const el = document.getElementById(id);
        if (!el) { geometry.push('#' + id + ' is gone from the page'); continue; }
        const b = el.getBoundingClientRect(), cs = getComputedStyle(el);
        if (!(near(b.left, 0) && near(b.top, 0) && near(b.width, fw) && near(b.height, fh))) {
          geometry.push('#' + id + ' covers x ' + b.left.toFixed(1) + ' y ' + b.top.toFixed(1) + ' w ' + b.width.toFixed(1) + ' h ' + b.height.toFixed(1) + ', not the frame (0, 0, ' + fw + ' x ' + fh + ')');
        }
        if (cs.display === 'none' || cs.visibility !== 'visible' || Number(cs.opacity) < 1) geometry.push('#' + id + ' is hidden or see-through (display ' + cs.display + ', visibility ' + cs.visibility + ', opacity ' + cs.opacity + ')');
      }
      for (const fx of [0.05, 0.5, 0.95]) for (const fy of [0.05, 0.5, 0.95]) {
        const el = document.elementFromPoint(fx * fw, fy * fh);
        if (!el || el.id !== 'o') geometry.push('at (' + Math.round(fx * fw) + ', ' + Math.round(fy * fh) + ') the top element is ' + (el ? el.tagName.toLowerCase() + (el.id ? '#' + el.id : '') : 'nothing') + ', not the picture');
      }
      return { t, shot: r.shot, drawn: r.drawn, things: r.things, letters: r.letters, geometry };
    }, [t, draw, frame.width, frame.height]);
    if (unhashed.length) throw new Error('the film asked for ' + unhashed[0] + ', a file the film hash leaves out (worker/render.mjs, filmHash)');
    if (p.blocked.length || p.failed.length) throw new Error('the film asked for something outside its folder: ' + JSON.stringify([...p.blocked, ...p.failed]).slice(0, 300));
    samples.push(s);
  }
  process.stdout.write(JSON.stringify({ film, end, scale, frame, renderer: p.renderer, filmHash: hash, samples }) + '\n');
} finally {
  await p.close();
}
`;

/**
 * Runs the probe on the film at `film` (a URL path such as /job/film.js) in the container: every frame at `fps`
 * posed (things, geometry), every `drawEvery`-th frame inside `drawWindows` drawn (lettering).
 */
export async function probeFilm(
  c: JobContainer,
  opts: { film: string; scale: number; fps: number; drawWindows: [number, number][]; drawEvery?: number; timeoutMs: number },
): Promise<ProbeResult> {
  if (!(opts.fps > 0)) throw new Error(`the probe's frame rate must be above 0, not ${opts.fps}`);
  const r = await c.run(['node', '--input-type=module', '-', opts.film, String(opts.scale), String(opts.fps), JSON.stringify(opts.drawWindows), String(opts.drawEvery ?? 1)], {
    timeoutMs: opts.timeoutMs, stdin: PROBE_SCRIPT, cwd: '/app', maxOutputBytes: 256 * 1024 * 1024,
  });
  if (r.timedOut) throw new Error(`the page probe took longer than ${opts.timeoutMs} ms`);
  if (r.outputTruncated) throw new Error('the page probe printed more than 256 MiB');
  if (r.exitCode !== 0) throw new Error(`the page probe failed (exit ${r.exitCode}): ${r.stderr.trim().split('\n').slice(-3).join(' ')}`);
  const line = r.stdout.trim().split('\n').pop() ?? '';
  try {
    return JSON.parse(line) as ProbeResult;
  } catch {
    throw new Error('the page probe printed no result');
  }
}
