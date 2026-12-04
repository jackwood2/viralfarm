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

/**
 * Checks beats against word timings. Returns { ok, fps, toleranceMs, beats: [...], failures: [...] },
 * each beat { shot, word, text, shotStart, narrationStart, firstFrame, frameTime, offsetMs, ok }
 * (offsetMs > 0: the picture is late). Throws a RenderError('bad-input') if a beat names a shot or a
 * word that does not exist.
 */
export function checkSync({ shots, beats, words, fps, toleranceMs = config().SYNC_TOLERANCE_MS }) {
  const list = loadWords(words);
  if (!Array.isArray(beats) || !beats.length) throw new RenderError('bad-input', 'the sync check needs the film\'s beats: [{ shot, word }, ...]');
  if (!Array.isArray(list) || !list.length) throw new RenderError('bad-input', 'the sync check needs the voiceover\'s word timings: [{ w, s, e }, ...]');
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

/** Opens the film to read its shots, then checks the beats. Same result as checkSync. */
export async function syncReport({ film, beats, words, fps = config().FINAL_FPS, toleranceMs, mode, timeout }) {
  const { filmInfo } = await import('./plan.mjs');
  const info = await filmInfo({ film, mode, timeout });
  return checkSync({ shots: info.shots, beats, words, fps, toleranceMs });
}
