// The voice's clock: word timings from the voiceover's alignment, as JSON [{ "w": "You", "s": 0.05, "e": 0.28 }, ...]
// (w: the word as written, with its punctuation; s and e: start and end in seconds). Shots are cued by
// phrases, so a changed voice take moves the pictures with it.
const bare = (w) => w.replace(/[^A-Za-z0-9']/g, '').toLowerCase();

/** Fetches word timings; a missing or malformed file is an error naming the file. */
export async function loadWords(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`missing word timings: ${url} (${res.status})`);
  let list; try { list = JSON.parse(await res.text()); } catch (e) { throw new Error(`${url}: not valid JSON (${e.message})`); }
  return makeWords(list, String(url));
}

const FORMAT = 'want a JSON list of words in the order spoken: [{ "w": "You", "s": 0.05, "e": 0.26 }, ...] (w: the word as written, punctuation allowed; s, e: its start and end in seconds)';
export function makeWords(list, where = 'word timings') {
  if (!Array.isArray(list) || !list.length) throw new Error(`${where}: ${FORMAT}`);
  list.forEach((x, i) => {
    const bad = (why) => { throw new Error(`${where}: word ${i} (${JSON.stringify(x)}) ${why}; ${FORMAT}`); };
    if (!x || typeof x.w !== 'string' || !x.w.trim()) bad('has no text in "w"');
    if (!Number.isFinite(x.s) || !Number.isFinite(x.e) || x.s < 0 || x.e < x.s) bad('needs numbers "s" >= 0 and "e" >= "s"');
    if (i && x.s < list[i - 1].s) bad('starts before the word before it');
  });
  const B = list.map((w) => bare(w.w));
  // the index of the nth occurrence of a phrase; throws if it is not in the take, so a changed script shows at once
  function find(phrase, nth = 0) {
    const p = phrase.split(/\s+/).map(bare).filter(Boolean); let c = 0;
    for (let i = 0; i + p.length <= B.length; i++) { let ok = true; for (let j = 0; j < p.length; j++) if (B[i + j] !== p[j]) { ok = false; break; } if (ok && c++ === nth) return i; }
    throw new Error(`no phrase "${phrase}" in the voice`);
  }
  return {
    list,
    bare,
    /** when a phrase starts being said */
    at: (phrase, nth = 0) => list[find(phrase, nth)].s,
    /** when a phrase has been said */
    atEnd: (phrase, nth = 0) => { const i = find(phrase, nth); return list[i + phrase.split(/\s+/).filter(Boolean).length - 1].e; },
    /** the word being said at t (or just said, for `hold` seconds after it ends), or null */
    current(t, hold = 0.45) { let cur = null; for (const w of list) { if (w.s <= t + 0.02) cur = w; else break; } return cur && t <= cur.e + hold ? cur : null; },
    end: list[list.length - 1].e,
  };
}
