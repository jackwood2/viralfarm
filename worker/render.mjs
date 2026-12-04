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
import { still, diffPngs, repoRoot } from '../engine/tools/page.mjs';
import { config } from './config.mjs';
import { RenderError } from './errors.mjs';
import { openFilm, checkFilmPath } from './page.mjs';
import { blocks, change } from './cuts.mjs';
import { run, encodeFrames, ffmpegVersion, probe, pictTypes, sizeFor, gopFor, sha256File, decodeProblems } from './ffmpeg.mjs';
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

/** A small seeded generator (mulberry32): the same seed gives the same numbers, in 0..1. */
function seeded(seed) {
  let a = parseInt(seed, 16) >>> 0;
  return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}

/**
 * `r` frames of the segment between keyframe-grid points (not its first frame, not on the grid), picked at
 * random from `seed`. A film cannot know which: the seed is drawn fresh for every render and recorded.
 */
export function randomFrames(first, count, gop, r, seed) {
  const pool = [];
  for (let n = first + 1; n < first + count; n++) if (n % gop !== 0) pool.push(n);
  const next = seeded(seed), out = [];
  while (out.length < r && pool.length) out.push(pool.splice(Math.floor(next() * pool.length), 1)[0]);
  return out.sort((x, y) => y - x);
}

/**
 * The hash of a film: every file in its own folder (links followed; at most 2,000 files and 200 MB) and the
 * inputs it was rendered with (the word timings and beats, when given). Chunks with different hashes are
 * never joined (REQ-TECH-34, 36): they were drawn from different versions of the film.
 */
export function filmHash(film, inputs = null) {
  const dir = path.resolve(repoRoot, '.' + path.posix.dirname(film.split('?')[0]));
  const h = crypto.createHash('sha256'), files = [];
  let bytes = 0;
  // the render's own outputs (videos, records, frame and part folders) are not the film, and change while chunks
  // are drawn, so they are left out
  const output = (name, dir) => (dir ? /\.(frames|parts|join)$/.test(name) || name === 'node_modules' || name === '.git' : /\.(mp4|wav|png\.tmp|tmp)$|\.mp4\.json(\.tmp)?$/.test(name));
  const walk = (d) => {
    for (const name of fs.readdirSync(d).sort()) {
      const f = path.join(d, name), st = fs.statSync(f);
      if (st.isDirectory()) { if (!output(name, true)) walk(f); continue; }
      if (!st.isFile() || output(name, false)) continue;
      files.push(f); bytes += st.size;
      if (files.length > 2000 || bytes > 200e6) throw new RenderError('bad-input', `the film's folder ${path.posix.dirname(film)} holds more than 2,000 files or 200 MB; a film's folder holds the film and its own files only`);
    }
  };
  walk(dir);
  for (const f of files) { h.update(path.relative(dir, f) + '\0'); h.update(fs.readFileSync(f)); h.update('\0'); }
  h.update('inputs\0' + JSON.stringify(inputs ?? null));
  return h.digest('hex');
}

/** md5 of the first decoded picture of a video file, as ffmpeg's framemd5 gives it. */
export async function firstFrameMd5(file) {
  const out = await run('ffmpeg', ['-v', 'error', '-i', file, '-map', '0:v:0', '-frames:v', '1', '-f', 'framemd5', '-']);
  return out.split('\n').filter((l) => l && !l.startsWith('#')).pop().split(',').pop().trim();
}

/** Compares two frames; returns the pixel difference report. */
const compare = (p, a, b) => (a.equals(b) ? { differing: 0, box: null, maxDelta: 0 } : diffPngs(p.page, a, b));

/**
 * Renders one segment. Returns its record (also written to `<out>.json`).
 * Options: film, first, count, scale (default 1: drawn at 1080 x 1920; a draft draws smaller), fps
 * (default FINAL_FPS), out, mode (ENGINE_BROWSER), pageReadyTimeout, frameTimeout, timeCheckFrames,
 * timeCheckRandom, fullTimeCheck (defaults from config), inputs (the word timings and beats, hashed into
 * the record's filmHash), filmHash (given instead, as renderFilm does: hashed once for every chunk), keepFrames (a folder to keep the PNGs in, named by frame number), log.
 */
export async function render(opts) {
  const c = config();
  const {
    film, first, count, scale = 1, fps = c.FINAL_FPS, out, mode = process.env.ENGINE_BROWSER || 'chrome',
    pageReadyTimeout = c.PAGE_READY_TIMEOUT, frameTimeout = c.FRAME_TIMEOUT, timeCheckFrames = c.TIME_CHECK_FRAMES,
    timeCheckRandom = c.TIME_CHECK_RANDOM, fullTimeCheck = !!c.TIME_CHECK_FULL, inputs = null, keepFrames = null, log = null,
  } = opts || {};
  if (!isWhole(first) || first < 0) throw new RenderError('bad-input', `first must be a whole frame number of 0 or more, not ${first}`);
  if (!isWhole(count) || count < 1) throw new RenderError('bad-input', `count must be a whole number of frames, at least 1, not ${count}`);
  if (!isWhole(fps) || fps < 1) throw new RenderError('bad-input', `fps must be a whole number, not ${fps}`);
  if (!(typeof scale === 'number' && scale > 0 && scale <= 1)) throw new RenderError('bad-input', `scale must be in (0, 1], not ${scale}`);
  if (sizeFor(scale).width < c.MIN_FRAME_WIDTH) throw new RenderError('bad-input', `scale ${scale} gives a frame ${sizeFor(scale).width} x ${sizeFor(scale).height}; the smallest allowed is ${c.MIN_FRAME_WIDTH} pixels wide (MIN_FRAME_WIDTH), a scale of at least ${(c.MIN_FRAME_WIDTH / 1080).toFixed(4)}`);
  if (!isWhole(timeCheckFrames) || timeCheckFrames < 1) throw new RenderError('bad-input', `timeCheckFrames must be at least 1 (the check of REQ-TECH-33 cannot be switched off), not ${timeCheckFrames}`);
  if (!isWhole(timeCheckRandom) || timeCheckRandom < 0) throw new RenderError('bad-input', `timeCheckRandom must be a whole number, 0 or more, not ${timeCheckRandom}`);
  if (!out || !/\.mp4$/.test(out)) throw new RenderError('bad-input', `out must be a .mp4 path, not ${out}`);
  checkFilmPath(film);

  const outAbs = path.resolve(out), record = recordPath(outAbs), partial = outAbs.replace(/\.mp4$/, '.partial.mp4');
  const frames = keepFrames ? path.resolve(keepFrames) : outAbs.replace(/\.mp4$/, '.frames');
  // an older segment at this path must never stand in for this one if this render fails
  for (const f of [outAbs, record, partial]) fs.rmSync(f, { force: true });
  fs.mkdirSync(path.dirname(outAbs), { recursive: true });
  fs.mkdirSync(frames, { recursive: true });
  const pngOf = (n) => path.join(frames, `${String(n).padStart(6, '0')}.png`);

  const started = Date.now();
  const hashOfFilm = opts.filmHash || filmHash(film, inputs);
  let p = null;
  const opened = [];
  const freshPage = async (o) => { const q = await p.fresh(o); opened.push(q); return q; };
  const closeFresh = async (q) => { await q.close(); opened.splice(opened.indexOf(q), 1); };
  try {
    p = await openFilm({ film, mode, timeout: pageReadyTimeout, scale });
    const filmN = Math.ceil(p.end * fps - 1e-6);
    if (first + count > filmN) throw new RenderError('bad-input', `frame ${first + count - 1} (t = ${((first + count - 1) / fps).toFixed(3)} s) is past the film's end (${p.end} s, ${filmN} frames at ${fps} fps)`);
    const gop = gopFor(fps);
    const seed = crypto.randomBytes(4).toString('hex');
    const { frames: fixedChecks, tail } = checkedFrames(first, count, timeCheckFrames, gop, filmN);
    const randomChecks = randomFrames(first, count, gop, timeCheckRandom, seed).filter((n) => !fixedChecks.includes(n));
    const checks = [...fixedChecks, ...randomChecks].sort((x, y) => y - x);
    const midRun = new Map();
    let head = null;
    const t0 = Date.now();
    for (let n = first; n < first + count; n++) {
      const png = await drawFrame(p, n, fps, frameTimeout);
      fs.writeFileSync(pngOf(n), png);
      if (n === first) head = png;
      if (checks.includes(n)) midRun.set(n, png);
      if (log) log(`frame ${n} drawn`);
    }
    const drawMs = (Date.now() - t0) / count;
    // the next chunk's first frame, drawn after this chunk's frames (not part of this segment)
    if (tail !== null) midRun.set(tail, await drawFrame(p, tail, fps, frameTimeout));
    const t1 = Date.now();

    // REQ-TECH-33 (1): each checked frame drawn again, first, by a page in a new browser context (no storage,
    // no history); it must be identical to the same frame drawn mid-run
    const why = (n) => (n === tail ? 'tail' : n % gop === 0 ? 'keyframe grid' : randomChecks.includes(n) ? 'random' : 'sample');
    const fail = (n, d, how) => new RenderError('time-dependence', `frame ${n} ${how} differs from the same frame drawn mid-run in ${d.differing} pixels (box ${JSON.stringify(d.box)}, largest difference ${d.maxDelta} of 255): the film carries state from frame to frame, so a frame does not depend only on its time${n === tail ? ' (the next chunk would start with a different picture)' : n % gop === 0 ? ' (a chunk starting here would differ from the film drawn in one piece)' : ''}`, { frame: n, ...d });
    const timeCheck = [];
    for (const n of checks) {
      const q = await freshPage();
      const again = await drawFrame(q, n, fps, frameTimeout);
      const d = await compare(q, midRun.get(n), again);
      await closeFresh(q);
      timeCheck.push({ frame: n, differing: d.differing, why: why(n) });
      if (d.differing) throw fail(n, d, 'drawn by a fresh browser');
    }

    // REQ-TECH-33 (2): every frame of the segment, drawn with another history. By default at a low resolution,
    // twice (forwards and backwards, each from a fresh context); with fullTimeCheck at the segment's own size,
    // backwards, against the run's own frames.
    const orderScale = fullTimeCheck ? scale : Math.min(scale, c.TIME_CHECK_ORDER_SCALE);
    const all = Array.from({ length: count }, (_, i) => first + i);
    let forward = null;
    if (!fullTimeCheck) {
      const q = await freshPage({ scale: orderScale });
      forward = new Map();
      for (const n of all) forward.set(n, await drawFrame(q, n, fps, frameTimeout));
      await closeFresh(q);
    }
    {
      const q = await freshPage({ scale: orderScale });
      for (const n of [...all].reverse()) {
        const back = await drawFrame(q, n, fps, frameTimeout);
        const ref = forward ? forward.get(n) : fs.readFileSync(pngOf(n));
        const d = await compare(q, ref, back);
        if (d.differing) { await closeFresh(q); throw fail(n, d, `drawn after the frames that follow it (the order check, ${fullTimeCheck ? 'full size' : `at scale ${orderScale}`})`); }
      }
      await closeFresh(q);
    }
    const orderCheck = { frames: count, scale: orderScale, full: fullTimeCheck, differing: 0 };

    // REQ-TECH-39: a draft must show what the final shows: one of its frames, picked at random, drawn at full
    // size by a fresh page and compared at the scale of 54 x 96 blocks
    let draftCheck = null;
    if (scale < 1) {
      const n = first + Math.floor(seeded(seed + '1')() * count);
      const q = await freshPage({ scale: 1 });
      const full = await drawFrame(q, n, fps, frameTimeout);
      const diff = change(await blocks(q.page, fs.readFileSync(pngOf(n))), await blocks(q.page, full));
      await closeFresh(q);
      // the limit is DRAFT_MATCH_MAX at a scale of 0.5 or more, and grows as 0.5 / scale below it: the smaller the
      // drawing, the more its grain and one-pixel lines differ from the full-size picture's (measured on the sample:
      // at most 1.4 at 0.5, 2.9 at 0.25, 9.5 at 0.123)
      const max = Math.round(c.DRAFT_MATCH_MAX * Math.max(1, 0.5 / scale) * 100) / 100;
      draftCheck = { frame: n, change: Math.round(diff * 100) / 100, max };
      if (diff > max) throw new RenderError('draft-mismatch', `frame ${n} drawn at scale ${scale} is not the picture drawn at full size (mean difference of 54 x 96 blocks ${diff.toFixed(2)} of 255, more than ${max}: DRAFT_MATCH_MAX at this scale): the film draws something different at a different drawing size, so its draft cannot stand for its final`, draftCheck);
    }
    const checkMs = Date.now() - t1;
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
    // decoded fingerprints of the first frame and of the tail (the tail encoded alone: a keyframe's encoding
    // depends only on its own picture, so it is exactly the next chunk's first frame), for join to check the
    // files themselves against each other
    const headDecoded = await firstFrameMd5(outAbs);
    let tailDecoded = null;
    if (tail !== null) {
      const tp = outAbs.replace(/\.mp4$/, '.tail.png'), tv = outAbs.replace(/\.mp4$/, '.tail.mp4');
      fs.writeFileSync(tp, midRun.get(tail));
      try { await encodeFrames({ pattern: tp, first: 0, count: 1, fps, scale, out: tv, single: true }); tailDecoded = await firstFrameMd5(tv); }
      finally { fs.rmSync(tp, { force: true }); fs.rmSync(tv, { force: true }); }
    }

    const rec = {
      kind: 'segment', version: 3, film, filmHash: hashOfFilm, first, count, fps, scale, width, height, gop, filmFrames: filmN,
      seconds: count / fps, renderer, browser: browserVersion, mode, image: imageIdentity(),
      encoder: { ffmpeg: ffmpegVersion(), args: settings },
      sha256: sha256File(outAbs),
      head: { frame: first, png: sha256(head), decoded: headDecoded },
      tail: tail === null ? null : { frame: tail, png: sha256(midRun.get(tail)), decoded: tailDecoded },
      timeCheckPlan: { sampled: timeCheckFrames, random: timeCheckRandom, seed, full: fullTimeCheck },
      timeCheck, orderCheck, draftCheck, loaded: [...new Set(loaded)].sort(), blocked: [...blocked],
      file: path.basename(outAbs), drawMsPerFrame: Math.round(drawMs), checkMs, totalMs: Date.now() - started,
    };
    fs.writeFileSync(record + '.tmp', JSON.stringify(rec, null, 2));
    fs.renameSync(record + '.tmp', record);
    return rec;
  } catch (e) {
    for (const f of [outAbs, record, record + '.tmp', partial]) fs.rmSync(f, { force: true });
    throw e;
  } finally {
    for (const q of opened) await q.close();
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
    const a = parseArgs(process.argv.slice(2), ['verbose', 'fullTimeCheck']);
    return render({
      film: a.film, first: num(a.first), count: num(a.count), scale: num(a.scale) ?? 1, fps: num(a.fps), out: a.out,
      keepFrames: a.keepFrames ?? null, timeCheckFrames: num(a.timeCheckFrames), timeCheckRandom: num(a.timeCheckRandom), fullTimeCheck: a.fullTimeCheck ? true : undefined, pageReadyTimeout: num(a.pageReadyTimeout),
      frameTimeout: num(a.frameTimeout), log: a.verbose ? (s) => process.stderr.write(s + '\n') : null,
    });
  });
}
