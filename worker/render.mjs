// The render command (REQ-TECH-32): draws frames `first` .. `first + count - 1` of a film, frame n at time
// n / fps and nothing else, and writes one video-only segment holding exactly `count` frames, with a JSON
// record beside it (`<out>.json`) naming the renderer, the image and the encoder settings (REQ-TECH-36).
//
// Library:  import { render } from './worker/render.mjs'
//           await render({ film: '/engine/films/sample/film.js', first: 0, count: 60, scale: 1, fps: 30, out: 'seg_000000.mp4' })
// Command:  node worker/render.mjs --film /engine/films/sample/film.js --first 0 --count 60 [--scale 1] [--fps 30]
//             --out seg_000000.mp4 [--keep-frames dir] [--time-check-frames 2] [--page-ready-timeout ms] [--frame-timeout ms]
//           prints the record as one line of JSON; on failure prints the error to stderr and exits 1.
//
// The render fails, leaving no segment and no record behind, if the page is not ready in time or a frame
// is not captured in time (REQ-TECH-37), if the page asks for anything outside the film's folder and the
// engine (REQ-TECH-38), or if a frame drawn again by a fresh browser differs from the same frame drawn
// mid-run (REQ-TECH-33).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import crypto from 'node:crypto';
import { still, diffPngs } from '../engine/tools/page.mjs';
import { config } from './config.mjs';
import { RenderError } from './errors.mjs';
import { openFilm } from './page.mjs';
import { encodeFrames, ffmpegVersion, probe, pictTypes, sizeFor, gopFor, sha256File, decodeProblems } from './ffmpeg.mjs';
import { imageIdentity } from './identity.mjs';

export const recordPath = (segment) => path.resolve(segment) + '.json';

/** The record written beside a segment (or a joined film). Throws if there is none. */
export function readRecord(file) {
  const p = recordPath(file);
  if (!fs.existsSync(p)) throw new RenderError('join-mismatch', `${file} has no record (${path.basename(p)}); only segments written by render() can be joined`);
  return JSON.parse(fs.readFileSync(p, 'utf8'));
}

const isWhole = (n) => Number.isInteger(n);

/** Which frames of a segment are drawn again by a fresh browser: the last, then evenly back towards the first. */
export function timeCheckSamples(first, count, k) {
  const out = new Set();
  for (let i = 0; i < k; i++) out.add(first + Math.floor(((count - 1) * (k - i)) / k));
  return [...out].sort((a, b) => b - a);
}

/** Resolves with fn()'s value, or rejects with onTimeout() after `ms`. */
function withTimeout(fn, ms, onTimeout) {
  let timer;
  return Promise.race([
    Promise.resolve().then(fn).finally(() => clearTimeout(timer)),
    new Promise((_, reject) => { timer = setTimeout(() => reject(onTimeout()), ms); }),
  ]);
}

/** Draws frame n on an open film page and captures it, within the frame limit. */
async function drawFrame(p, n, fps, frameTimeout) {
  const t = n / fps;
  return withTimeout(async () => {
    try {
      await p.page.evaluate((t) => { window.renderAt({ t }); }, t);
    } catch (e) {
      const msg = String(e && e.message || e).replace(/^page\.evaluate:\s*/, '').split('\n')[0];
      throw new RenderError('page-error', `frame ${n} (t = ${t.toFixed(3)} s): the page threw: ${msg}`);
    }
    p.check();
    const png = await still(p.page);
    p.check();
    return png;
  }, frameTimeout, () => new RenderError('frame-timeout', `frame ${n} was not captured within ${frameTimeout} ms (FRAME_TIMEOUT).${p.said()}`));
}

/**
 * The frames of a segment that are drawn again by a fresh page and compared with the run (REQ-TECH-33):
 *   - every frame on the keyframe grid inside the segment (n % gop = 0, after its first frame): each is
 *     where some chunking of the film could start a chunk, and a chunk's first frame is drawn fresh, so
 *     these are exactly the frames a join could expose;
 *   - the tail: the frame just after the segment (if the film has one), drawn at the end of the run, so the
 *     frame the next chunk starts with fresh is compared with it drawn after this chunk's frames;
 *   - `k` sampled frames (the last, then evenly back), as before.
 * The segment's own first frame is drawn fresh by the run itself (the page has drawn only its frame 0).
 */
export function checkedFrames(first, count, k, gop, filmN) {
  const out = new Set(timeCheckSamples(first, count, k));
  for (let n = Math.ceil((first + 1) / gop) * gop; n < first + count; n += gop) out.add(n);
  const tail = first + count < filmN ? first + count : null;
  if (tail !== null) out.add(tail);
  out.delete(first);
  return { frames: [...out].sort((a, b) => b - a), tail };
}

const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

/**
 * Renders one segment. Returns its record (also written to `<out>.json`).
 * Options: film, first, count, scale (default 1: drawn at 1080 x 1920; a draft draws smaller), fps
 * (default FINAL_FPS), out, mode (ENGINE_BROWSER), pageReadyTimeout, frameTimeout, timeCheckFrames
 * (defaults from config), keepFrames (a folder to keep the PNGs in, named by frame number), log.
 */
export async function render(opts) {
  const c = config();
  const {
    film, first, count, scale = 1, fps = c.FINAL_FPS, out, mode = process.env.ENGINE_BROWSER || 'chrome',
    pageReadyTimeout = c.PAGE_READY_TIMEOUT, frameTimeout = c.FRAME_TIMEOUT, timeCheckFrames = c.TIME_CHECK_FRAMES,
    keepFrames = null, log = null,
  } = opts || {};
  if (!isWhole(first) || first < 0) throw new RenderError('bad-input', `first must be a whole frame number of 0 or more, not ${first}`);
  if (!isWhole(count) || count < 1) throw new RenderError('bad-input', `count must be a whole number of frames, at least 1, not ${count}`);
  if (!isWhole(fps) || fps < 1) throw new RenderError('bad-input', `fps must be a whole number, not ${fps}`);
  if (!(typeof scale === 'number' && scale > 0 && scale <= 1)) throw new RenderError('bad-input', `scale must be in (0, 1], not ${scale}`);
  if (!isWhole(timeCheckFrames) || timeCheckFrames < 1) throw new RenderError('bad-input', `timeCheckFrames must be at least 1 (the check of REQ-TECH-33 cannot be switched off), not ${timeCheckFrames}`);
  if (!out || !/\.mp4$/.test(out)) throw new RenderError('bad-input', `out must be a .mp4 path, not ${out}`);

  const outAbs = path.resolve(out), record = recordPath(outAbs), partial = outAbs.replace(/\.mp4$/, '.partial.mp4');
  const frames = keepFrames ? path.resolve(keepFrames) : outAbs.replace(/\.mp4$/, '.frames');
  // an older segment at this path must never stand in for this one if this render fails
  for (const f of [outAbs, record, partial]) fs.rmSync(f, { force: true });
  fs.mkdirSync(path.dirname(outAbs), { recursive: true });
  fs.mkdirSync(frames, { recursive: true });

  const started = Date.now();
  let p = null;
  try {
    p = await openFilm({ film, mode, timeout: pageReadyTimeout, scale });
    const filmN = Math.ceil(p.end * fps - 1e-6);
    if (first + count > filmN) throw new RenderError('bad-input', `frame ${first + count - 1} (t = ${((first + count - 1) / fps).toFixed(3)} s) is past the film's end (${p.end} s, ${filmN} frames at ${fps} fps)`);
    const gop = gopFor(fps);
    const { frames: checks, tail } = checkedFrames(first, count, timeCheckFrames, gop, filmN);
    const midRun = new Map();
    let head = null;
    const t0 = Date.now();
    for (let n = first; n < first + count; n++) {
      const png = await drawFrame(p, n, fps, frameTimeout);
      fs.writeFileSync(path.join(frames, `${String(n).padStart(6, '0')}.png`), png);
      if (n === first) head = png;
      if (checks.includes(n)) midRun.set(n, png);
      if (log) log(`frame ${n} drawn`);
    }
    const drawMs = (Date.now() - t0) / count;
    // the next chunk's first frame, drawn after this chunk's frames (not part of this segment)
    if (tail !== null) midRun.set(tail, await drawFrame(p, tail, fps, frameTimeout));

    // REQ-TECH-33: each checked frame again, drawn first by a fresh page (the film reloaded), latest first;
    // it must be identical to the same frame drawn mid-run
    const timeCheck = [];
    for (const n of checks) {
      await p.refresh();
      const again = await drawFrame(p, n, fps, frameTimeout);
      const d = await diffPngs(p.page, midRun.get(n), again);
      timeCheck.push({ frame: n, differing: d.differing, why: n === tail ? 'tail' : n % gop === 0 ? 'keyframe grid' : 'sample' });
      if (d.differing) {
        throw new RenderError('time-dependence', `frame ${n} drawn by a fresh browser differs from the same frame drawn mid-run in ${d.differing} pixels (box ${JSON.stringify(d.box)}, largest difference ${d.maxDelta} of 255): the film carries state from frame to frame, so a frame does not depend only on its time${n === tail ? ' (the next chunk would start with a different picture)' : n % gop === 0 ? ' (a chunk starting here would differ from the film drawn in one piece)' : ''}`, { frame: n, ...d });
      }
    }
    const { renderer, browserVersion, loaded, blocked } = p;
    await p.close();
    p = null;

    const settings = await encodeFrames({ pattern: path.join(frames, '%06d.png'), first, count, fps, scale, out: partial });
    const j = await probe(partial);
    const v = j.streams.filter((s) => s.codec_type === 'video');
    const { width, height } = sizeFor(scale);
    if (v.length !== 1 || j.streams.length !== 1) throw new RenderError('encode', `the segment should hold one video stream and nothing else; it holds ${j.streams.map((s) => s.codec_type).join(', ')}`);
    if (Number(v[0].nb_read_frames) !== count) throw new RenderError('encode', `the segment holds ${v[0].nb_read_frames} frames, not ${count}`);
    if (v[0].width !== width || v[0].height !== height) throw new RenderError('encode', `the segment is ${v[0].width} x ${v[0].height}, not ${width} x ${height}`);
    if ((await pictTypes(partial, 1)) !== 'I') throw new RenderError('encode', 'the segment does not start on a keyframe');
    const bad = await decodeProblems(partial);
    if (bad) throw new RenderError('encode', `the segment does not decode cleanly: ${bad}`);
    fs.renameSync(partial, outAbs);

    const rec = {
      kind: 'segment', version: 2, film, first, count, fps, scale, width, height, gop, filmFrames: filmN,
      seconds: count / fps, renderer, browser: browserVersion, mode, image: imageIdentity(),
      encoder: { ffmpeg: ffmpegVersion(), args: settings },
      sha256: sha256File(outAbs),
      head: { frame: first, png: sha256(head) }, tail: tail === null ? null : { frame: tail, png: sha256(midRun.get(tail)) },
      timeCheck, loaded: [...new Set(loaded)].sort(), blocked: [...blocked],
      file: path.basename(outAbs), drawMsPerFrame: Math.round(drawMs), totalMs: Date.now() - started,
    };
    fs.writeFileSync(record + '.tmp', JSON.stringify(rec, null, 2));
    fs.renameSync(record + '.tmp', record);
    return rec;
  } catch (e) {
    for (const f of [outAbs, record, record + '.tmp', partial]) fs.rmSync(f, { force: true });
    throw e;
  } finally {
    if (p) await p.close();
    if (!keepFrames) fs.rmSync(frames, { recursive: true, force: true });
  }
}

/** Reads `--name value` pairs (and bare `--flag`s) from argv. */
export function parseArgs(argv, flags = []) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) { out._.push(a); continue; }
    const key = a.slice(2).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
    if (flags.includes(key)) { out[key] = true; continue; }
    const v = argv[++i];
    if (v === undefined) throw new RenderError('bad-input', `${a} needs a value`);
    if (key in out && key !== '_') out[key] = [].concat(out[key], v); else out[key] = v;
  }
  return out;
}

/** Runs `main` as a command: prints its result as JSON, or the error to stderr with exit code 1. */
export async function runCommand(main) {
  try {
    const r = await main();
    process.stdout.write(JSON.stringify(r) + '\n');
    process.exit(0);
  } catch (e) {
    process.stderr.write(`${e && e.code ? `[${e.code}] ` : ''}${e && e.message || e}\n`);
    process.exit(1);
  }
}

const num = (v) => (v === undefined ? undefined : Number(v));

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runCommand(async () => {
    const a = parseArgs(process.argv.slice(2), ['verbose']);
    return render({
      film: a.film, first: num(a.first), count: num(a.count), scale: num(a.scale) ?? 1, fps: num(a.fps), out: a.out,
      keepFrames: a.keepFrames ?? null, timeCheckFrames: num(a.timeCheckFrames), pageReadyTimeout: num(a.pageReadyTimeout),
      frameTimeout: num(a.frameTimeout), log: a.verbose ? (s) => process.stderr.write(s + '\n') : null,
    });
  });
}
