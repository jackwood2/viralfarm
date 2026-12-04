// The sync check (REQ-TECH-40, refining REQ-PROD-47's "in sync"): for every beat, the first frame of that
// beat's scene must be within SYNC_TOLERANCE_MS of the start of that beat's narration, taken from the
// voiceover's word timings.
//
// A beat is { shot, word }: the name of the film's shot that shows it (the film's `shots`) and the index,
// in the word timings, of the first word of its narration. The word timings are the engine's format,
// [{ w, s, e }, ...] in seconds. Which frame first shows a shot follows the engine's own rule: frame n,
// drawn at n / fps, shows the last shot whose start is at or before n / fps.
import fs from 'node:fs';
import { RenderError } from './errors.mjs';
import { config } from './config.mjs';

/** The first frame n (drawn at n / fps) at or after `start`, by the same arithmetic the render uses. */
export function firstFrameAt(start, fps) {
  let n = Math.max(0, Math.ceil(start * fps - 1e-6));
  while (n / fps < start) n++;
  while (n > 0 && (n - 1) / fps >= start) n--;
  return n;
}

const loadWords = (words) => (typeof words === 'string' ? JSON.parse(fs.readFileSync(words, 'utf8')) : words);

/** How much one word may overlap the next (seconds): aligners round to tens of milliseconds, not more. */
export const WORD_OVERLAP = 0.05;

/**
 * Refuses word timings that cannot be a voice's (RenderError 'bad-input'): a start or end below 0, an end
 * before its start, a word starting before the word before it, a word starting more than WORD_OVERLAP
 * before the previous word ends, or (when the film's length `end` is given) a word ending after the film.
 * Words without numbers are left to the beat check, which fails a beat whose word has no start.
 */
export function validateWords(list, end = null) {
  let prev = null;
  list.forEach((w, i) => {
    if (!(w && Number.isFinite(w.s) && Number.isFinite(w.e))) return;
    const name = `word ${i} ("${w.w}", ${w.s} to ${w.e} s)`;
    if (w.s < 0 || w.e < w.s) throw new RenderError('bad-input', `the word timings are impossible: ${name} ${w.s < 0 ? 'starts before 0' : 'ends before it starts'}`);
    if (prev) {
      if (w.s < prev.w.s) throw new RenderError('bad-input', `the word timings are out of order: ${name} starts before word ${prev.i} ("${prev.w.w}", at ${prev.w.s} s)`);
      if (w.s < prev.w.e - WORD_OVERLAP) throw new RenderError('bad-input', `the word timings overlap impossibly: ${name} starts ${Math.round((prev.w.e - w.s) * 1000)} ms before word ${prev.i} ("${prev.w.w}") ends at ${prev.w.e} s`);
    }
    if (end !== null && w.e > end + 1e-9) throw new RenderError('bad-input', `the word timings run past the film's end: ${name} ends after the film's ${end} s`);
    prev = { w, i };
  });
}

/**
 * Checks beats against word timings. Returns { ok, fps, toleranceMs, beats: [...], failures: [...] },
 * each beat { shot, word, text, shotStart, narrationStart, firstFrame, frameTime, offsetMs, ok }
 * (offsetMs > 0: the picture is late). Throws a RenderError('bad-input') if a beat names a shot or a
 * word that does not exist.
 */
export function checkSync({ shots, beats, words, fps, toleranceMs = config().SYNC_TOLERANCE_MS, end = null }) {
  const list = loadWords(words);
  if (!Array.isArray(beats) || !beats.length) throw new RenderError('bad-input', 'the sync check needs the film\'s beats: [{ shot, word }, ...]');
  if (!Array.isArray(list) || !list.length) throw new RenderError('bad-input', 'the sync check needs the voiceover\'s word timings: [{ w, s, e }, ...]');
  validateWords(list, end);
  const out = beats.map((b) => {
    const shot = shots.find((s) => s[1] === b.shot);
    if (!shot) throw new RenderError('bad-input', `beat names shot "${b.shot}", which the film does not have (its shots: ${shots.map((s) => s[1]).join(', ')})`);
    const w = Number.isInteger(b.word) ? list[b.word] : undefined;
    if (!w) throw new RenderError('bad-input', `beat "${b.shot}" names word ${b.word}, but the word timings have ${list.length} words (0 to ${list.length - 1})`);
    const firstFrame = firstFrameAt(shot[0], fps), frameTime = firstFrame / fps;
    const offsetMs = Math.round((frameTime - w.s) * 10000) / 10;
    return { shot: b.shot, word: b.word, text: w.w, shotStart: shot[0], narrationStart: w.s, firstFrame, frameTime, offsetMs, ok: Math.abs(offsetMs) <= toleranceMs };
  });
  const failures = out.filter((b) => !b.ok);
  return { ok: failures.length === 0, fps, toleranceMs, beats: out, failures };
}

/** The sync failures as one message. */
export function describeSyncFailures(r) {
  return r.failures.map((b) => `beat "${b.shot}" (word ${b.word}, "${b.text}", at ${b.narrationStart.toFixed(3)} s): its first frame ${b.firstFrame} is at ${b.frameTime.toFixed(3)} s, ${Math.abs(b.offsetMs)} ms ${b.offsetMs > 0 ? 'late' : 'early'}`).join('; ') + ` (tolerance ${r.toleranceMs} ms, SYNC_TOLERANCE_MS)`;
}

/**
 * Opens the film (at `scale`), checks the beats against the word timings (checkSync) and the picture at
 * every declared cut (worker/cuts.mjs). Returns checkSync's result with `cuts`; `ok` covers both.
 */
export async function syncReport({ film, beats, words, fps = config().FINAL_FPS, toleranceMs, mode, timeout, scale = 1 }) {
  const c = config();
  const { openFilm } = await import('./page.mjs');
  const { measureCuts } = await import('./cuts.mjs');
  const { still } = await import('../engine/tools/page.mjs');
  const p = await openFilm({ film, mode, timeout: timeout ?? c.PAGE_READY_TIMEOUT, scale });
  try {
    const r = checkSync({ shots: p.shots, beats, words, fps, toleranceMs, end: p.end });
    const draw = async (n) => { await p.page.evaluate((t) => { window.renderAt({ t }); }, n / fps); p.check(); return still(p.page); };
    r.cuts = await measureCuts({ p, fps, ratio: c.CUT_RATIO, floor: c.CUT_NOISE_FLOOR, contRatio: c.CONTINUOUS_CUT_RATIO, window: c.CONTINUOUS_WINDOW, draw, pose: (n) => p.page.evaluate((t) => window.renderAt({ t, noDraw: true }), n / fps) });
    r.ok = r.ok && r.cuts.every((x) => x.ok);
    return r;
  } finally {
    await p.close();
  }
}
