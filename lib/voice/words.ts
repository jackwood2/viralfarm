// Character timings into word timings, on our side (docs/evidence/elevenlabs-api.md: the timed text-to-speech call
// returns per-character start and end times in seconds, as three parallel lists; it gives no words).
//
// A word is a run of characters between whitespace; its start is its first character's start, its end its last
// character's end. Punctuation stays in the word it touches ("Hello," is one word). A run with no letter or digit
// (a dash standing alone, "...") is not a word of its own: it joins the word before it (or, at the start, the one
// after), so every caption word is something said. The output is the engine's words.json: [{ w, s, e }] in seconds.

export interface CharacterAlignment {
  characters: string[];
  character_start_times_seconds: number[];
  character_end_times_seconds: number[];
}

/** A word of the engine's words.json. `est: true` marks a timing we estimated (not the provider's); the engine and the
 * renderer read only w, s and e, so the extra key is harmless to them. */
export interface Word { w: string; s: number; e: number; est?: true }

export class AlignmentError extends Error {
  constructor(message: string) { super(message); this.name = 'AlignmentError'; }
}

/** Checks the shape the evidence gives; throws AlignmentError naming what is wrong. */
export function checkAlignment(a: unknown): CharacterAlignment {
  if (!a || typeof a !== 'object') throw new AlignmentError('alignment is missing');
  const x = a as Record<string, unknown>;
  const c = x.characters, s = x.character_start_times_seconds, e = x.character_end_times_seconds;
  if (!Array.isArray(c) || !Array.isArray(s) || !Array.isArray(e)) throw new AlignmentError('alignment lacks characters or their times');
  if (c.length !== s.length || c.length !== e.length) throw new AlignmentError(`alignment lists differ in length (${c.length}, ${s.length}, ${e.length})`);
  if (c.length === 0) throw new AlignmentError('alignment has no characters');
  for (let i = 0; i < c.length; i++) {
    if (typeof c[i] !== 'string') throw new AlignmentError(`alignment character ${i} is not text`);
    const a0 = s[i], a1 = e[i];
    if (typeof a0 !== 'number' || typeof a1 !== 'number' || !Number.isFinite(a0) || !Number.isFinite(a1) || a0 < 0 || a1 < a0) {
      throw new AlignmentError(`alignment character ${i} has bad times (${String(a0)}, ${String(a1)})`);
    }
  }
  return x as unknown as CharacterAlignment;
}

const SAID = /[\p{L}\p{N}]/u;
const round3 = (v: number) => Math.round(v * 1000) / 1000;

/** Groups characters into words. Throws AlignmentError if the alignment is malformed or holds no word. */
export function groupWords(alignment: unknown): Word[] {
  const a = checkAlignment(alignment);
  const runs: Word[] = [];
  let cur: Word | null = null;
  for (let i = 0; i < a.characters.length; i++) {
    const ch = a.characters[i];
    if (ch.trim() === '') { cur = null; continue; }
    const s = a.character_start_times_seconds[i], e = a.character_end_times_seconds[i];
    if (!cur) { cur = { w: ch, s, e }; runs.push(cur); } else { cur.w += ch; cur.e = Math.max(cur.e, e); }
  }
  const words: Word[] = [];
  let leading: Word | null = null;
  for (const r of runs) {
    if (SAID.test(r.w)) {
      if (leading) { r.w = leading.w + r.w; r.s = Math.min(r.s, leading.s); leading = null; }
      words.push(r);
    } else if (words.length) {
      const last = words[words.length - 1];
      last.w += r.w;
      last.e = Math.max(last.e, r.e);
    } else {
      leading = leading ? { w: leading.w + r.w, s: leading.s, e: r.e } : r;
    }
  }
  if (!words.length) throw new AlignmentError('alignment holds no spoken word');
  return words.map((x) => ({ w: x.w, s: round3(x.s), e: round3(x.e) }));
}

/**
 * Word timings WITHOUT the provider's: the text's characters spread evenly over `seconds` (so a long word takes longer),
 * grouped by the same rules as groupWords, each word marked `est: true`. Used when ElevenLabs answered 200 with audio
 * (billed) but neither alignment could be read: no second paid request is made. Throws AlignmentError if the text holds
 * no spoken word or the length is not a positive number.
 */
export function estimateWords(text: string, seconds: number): Word[] {
  if (!Number.isFinite(seconds) || seconds <= 0) throw new AlignmentError('no audio length to spread the words over');
  const characters = [...text];
  if (!characters.length) throw new AlignmentError('no text');
  const per = seconds / characters.length;
  const words = groupWords({
    characters,
    character_start_times_seconds: characters.map((_, i) => i * per),
    character_end_times_seconds: characters.map((_, i) => (i + 1) * per),
  });
  return words.map((x) => ({ ...x, e: Math.min(x.e, round3(seconds)), est: true as const }));
}
