// Plans a film into chunks and renders it (REQ-TECH-34, 39, 40, 12).
//
// Library:  import { plan, renderFilm } from './worker/plan.mjs'
//           plan({ frames: 210, chunkFrames: 60, fps: 30 })   -> [{ first: 0, count: 60 }, ..., { first: 180, count: 30 }]
//           await renderFilm({ film, audio: 'voice.wav', out: 'film.mp4', beats, words, concurrency: 2 })            // final
//           await renderFilm({ film, audio: 'voice.wav', out: 'draft.mp4', beats, words, draft: true })                // draft
// Command:  node worker/plan.mjs --film /engine/films/sample/film.js --audio voice.wav --out film.mp4
//             --beats beats.json --words words.json [--draft] [--scale 1] [--fps 30] [--chunk-frames 60] [--concurrency 2]
//             [--min-seconds 15] [--max-seconds 90] [--time-check-random 2] [--keep-segments] [--skip-sync]
//           node worker/plan.mjs --frames 210 --chunk-frames 60 --fps 30          (prints the plan only)
//
// renderFilm: reads the film's length and shots; checks the beats against the word timings before drawing
// anything (REQ-TECH-40); renders the chunks with render(), several at once if asked; joins them with the
// audio (join()). A draft is the same at DRAFT_SCALE and DRAFT_FPS (REQ-TECH-39).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { config } from './config.mjs';
import { RenderError } from './errors.mjs';
import { openFilm } from './page.mjs';
import { render, parseArgs, runCommand, filmHash, recordPath } from './render.mjs';
import { join } from './join.mjs';
import { gopFor } from './ffmpeg.mjs';
import { checkSync, describeSyncFailures } from './sync.mjs';
import { measureCuts, assertCuts } from './cuts.mjs';
import { still } from '../engine/tools/page.mjs';

/** How many frames a film of `end` seconds has at `fps`: enough that the picture is never shorter than the film. */
export const filmFrames = (end, fps) => Math.ceil(end * fps - 1e-6);

/**
 * Splits `frames` into contiguous chunks of `chunkFrames` (the last may be shorter). A chunk must be a
 * whole number of keyframe intervals (gopFor(fps)), so the film's keyframes fall in the same places
 * however it is split, and the joined chunks decode exactly as the film encoded in one piece.
 */
export function plan({ frames, chunkFrames, fps = config().FINAL_FPS }) {
  if (!Number.isInteger(frames) || frames < 1) throw new RenderError('bad-input', `frames must be a whole number, at least 1, not ${frames}`);
  const gop = gopFor(fps);
  if (!Number.isInteger(chunkFrames) || chunkFrames < 1 || chunkFrames % gop !== 0) {
    throw new RenderError('bad-input', `chunkFrames (${chunkFrames}) must be a whole multiple of the keyframe interval (${gop} frames at ${fps} fps)`);
  }
  const out = [];
  for (let first = 0; first < frames; first += chunkFrames) out.push({ first, count: Math.min(chunkFrames, frames - first) });
  return out;
}

/** Opens a film's page once to read its length, shots and renderer. */
export async function filmInfo({ film, mode, timeout = config().PAGE_READY_TIMEOUT }) {
  const p = await openFilm({ film, mode, timeout });
  try {
    return { end: p.end, shots: p.shots, kinds: p.kinds, renderer: p.renderer, browser: p.browserVersion };
  } finally {
    await p.close();
  }
}

/** Runs `tasks` (functions returning promises) at most `n` at a time; stops starting new ones after a failure. */
async function pool(tasks, n) {
  const results = new Array(tasks.length);
  let next = 0, failed = null;
  const worker = async () => {
    while (next < tasks.length && !failed) {
      const i = next++;
      try { results[i] = await tasks[i](); } catch (e) { failed = failed || e; }
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(n, tasks.length)) }, worker));
  if (failed) throw failed;
  return results;
}

/**
 * Renders a whole film with its audio into `out`. Returns { file, record, segments, segmentRecords, sync }.
 * Options: film, audio (path or paths), out, draft, scale/fps (override the draft or final ones),
 * chunkFrames (default two seconds of frames), concurrency (browsers at once, default 1), beats and words
 * (for the sync check; required unless skipSync), keepSegments, lengthBounds ({ min, max } seconds;
 * default MIN_VIDEO_SECONDS..MAX_VIDEO_SECONDS), and render()'s mode, pageReadyTimeout, frameTimeout,
 * timeCheckFrames, timeCheckRandom, timeCheckMode, timeCheckSamples, log.
 */
export async function renderFilm(opts = {}) {
  const c = config();
  const { film, audio, out, draft = false, beats, words, skipSync = false, keepSegments = false, concurrency = 1, mode,
    pageReadyTimeout = c.PAGE_READY_TIMEOUT, frameTimeout, timeCheckFrames, timeCheckRandom, timeCheckMode, timeCheckSamples, log = null } = opts;
  const fps = opts.fps ?? (draft ? c.DRAFT_FPS : c.FINAL_FPS);
  const scale = opts.scale ?? (draft ? c.DRAFT_SCALE : 1);
  const chunkFrames = opts.chunkFrames ?? 2 * fps;
  const lengthBounds = opts.lengthBounds ?? { min: c.MIN_VIDEO_SECONDS, max: c.MAX_VIDEO_SECONDS };
  if (!out || !/\.mp4$/.test(out)) throw new RenderError('bad-input', `out must be a .mp4 path, not ${out}`);
  if (!audio || ![].concat(audio).length) throw new RenderError('audio', 'renderFilm needs the voiceover (audio)');
  if (!skipSync && (!beats || !words)) throw new RenderError('bad-input', 'renderFilm needs the film\'s beats and the voiceover\'s word timings for the sync check (REQ-TECH-40); pass skipSync: true only to render without it');

  // 1. before anything is drawn: the film's length and shots; the word timings (in order, inside the film);
  //    the sync check on the declared shot times; the picture at every declared cut; the length bounds
  const fp = await openFilm({ film, mode, timeout: pageReadyTimeout, scale });
  let sync = null, cuts = [];
  const info = { end: fp.end, shots: fp.shots };
  try {
    if (!skipSync) {
      sync = checkSync({ shots: fp.shots, beats, words, fps, toleranceMs: c.SYNC_TOLERANCE_MS, end: fp.end });
      if (!sync.ok) throw new RenderError('sync', `the voice is out of sync with the picture: ${describeSyncFailures(sync)}`, sync);
      const draw = async (n) => { await fp.page.evaluate((t) => { window.renderAt({ t }); }, n / fps); fp.check(); return still(fp.page); };
      cuts = await measureCuts({ p: fp, fps, ratio: c.CUT_RATIO, floor: c.CUT_NOISE_FLOOR, contRatio: c.CONTINUOUS_CUT_RATIO, window: c.CONTINUOUS_WINDOW, draw, pose: (n) => fp.page.evaluate((t) => window.renderAt({ t, noDraw: true }), n / fps) });
      assertCuts(cuts, { ratio: c.CUT_RATIO, floor: c.CUT_NOISE_FLOOR });
      sync.cuts = cuts;
    }
  } finally {
    await fp.close();
  }
  const frames = filmFrames(info.end, fps);
  const seconds = frames / fps;
  if (seconds < lengthBounds.min || seconds > lengthBounds.max) {
    throw new RenderError('length', `the film is ${seconds.toFixed(3)} s long; it must be between ${lengthBounds.min} and ${lengthBounds.max} s (MIN_VIDEO_SECONDS, MAX_VIDEO_SECONDS)`);
  }

  // 2. the chunks, several at once if asked
  const outAbs = path.resolve(out), parts = outAbs.replace(/\.mp4$/, '.parts');
  fs.rmSync(parts, { recursive: true, force: true });
  fs.mkdirSync(parts, { recursive: true });
  const chunks = plan({ frames, chunkFrames, fps });
  // the film's hash, once, before any chunk writes into its folder: every chunk carries the same one
  const inputs = skipSync ? null : { words: typeof words === 'string' ? JSON.parse(fs.readFileSync(words, 'utf8')) : words, beats };
  const hash = filmHash(film, inputs);
  const segments = chunks.map((ch) => path.join(parts, `seg_${String(ch.first).padStart(6, '0')}.mp4`));
  try {
    const segmentRecords = await pool(chunks.map((ch, i) => () => {
      if (log) log(`chunk ${i + 1}/${chunks.length}: frames ${ch.first} to ${ch.first + ch.count - 1}`);
      return render({ film, ...ch, scale, fps, out: segments[i], mode, pageReadyTimeout, frameTimeout, timeCheckFrames, timeCheckRandom, timeCheckMode, timeCheckSamples, inputs, filmHash: hash });
    }), concurrency);

    // 3. joined, with the audio
    // REQ-TECH-95: a final's pictures are capped at FINAL_MAX_VIDEO_KBPS (0: no cap); a draft never is
    const maxVideoKbps = !draft && c.FINAL_MAX_VIDEO_KBPS > 0 ? c.FINAL_MAX_VIDEO_KBPS : null;
    const record = await join({ segments, audio, out: outAbs, lengthBounds, expectFrames: frames, extra: { draft, scale, sync }, maxVideoKbps });
    // the film's folder hashed again now every chunk is drawn: a film changed while its chunks were drawn (by
    // anything else running where they were drawn) gives chunks of two versions under one hash
    if (filmHash(film, inputs) !== hash) {
      for (const f of [outAbs, recordPath(outAbs)]) fs.rmSync(f, { force: true });
      throw new RenderError('bad-input', `the film's files changed while it was being drawn (its hash before the first chunk and after the join differ): the chunks are not of one film`);
    }
    return { file: outAbs, record, segments: keepSegments ? segments : [], segmentRecords, sync };
  } finally {
    if (!keepSegments) fs.rmSync(parts, { recursive: true, force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runCommand(async () => {
    const a = parseArgs(process.argv.slice(2), ['draft', 'keepSegments', 'skipSync', 'verbose']);
    const num = (v) => (v === undefined ? undefined : Number(v));
    if (!a.film && a.frames) return plan({ frames: num(a.frames), chunkFrames: num(a.chunkFrames), fps: num(a.fps) ?? config().FINAL_FPS });
    const json = (f) => (f === undefined ? undefined : JSON.parse(fs.readFileSync(f, 'utf8')));
    const r = await renderFilm({
      film: a.film, audio: a.audio, out: a.out, draft: !!a.draft, scale: num(a.scale), fps: num(a.fps), chunkFrames: num(a.chunkFrames),
      concurrency: num(a.concurrency) ?? 1, beats: json(a.beats), words: json(a.words), skipSync: !!a.skipSync, keepSegments: !!a.keepSegments,
      pageReadyTimeout: num(a.pageReadyTimeout), frameTimeout: num(a.frameTimeout), timeCheckFrames: num(a.timeCheckFrames),
      timeCheckRandom: num(a.timeCheckRandom), timeCheckMode: a.timeCheckMode, timeCheckSamples: num(a.timeCheckSamples),
      lengthBounds: a.minSeconds !== undefined || a.maxSeconds !== undefined
        ? { min: Number(a.minSeconds ?? config().MIN_VIDEO_SECONDS), max: Number(a.maxSeconds ?? config().MAX_VIDEO_SECONDS) } : undefined,
      log: a.verbose ? (s) => process.stderr.write(s + '\n') : null,
    });
    return { file: r.file, record: r.record };
  });
}
