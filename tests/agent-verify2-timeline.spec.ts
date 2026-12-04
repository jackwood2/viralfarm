// Verifier (phase 3) attacks on the timeline validator (REQ-TECH-54). A test whose title starts with FAULT fails now.
// The fuzz test compares validateTimeline with an oracle written here from the requirement's words only, on seeded
// random input; it adds exact decimal arithmetic for the total so the comparison is about the rule, not the floats.
import { describe, it, expect } from 'vitest';
import { validateTimeline, validateTimelineText, type TimelineBounds } from '../lib/agent';

const bounds: TimelineBounds = { minSeconds: 15, maxSeconds: 60 };

/** REQ-TECH-54 read literally. Lengths are given to at most 3 decimals here, so the total is computed in thousandths, exactly. */
function oracle(beats: unknown, b: TimelineBounds): boolean {
  if (!Array.isArray(beats) || beats.length === 0) return false;
  for (const x of beats) {
    if (typeof x !== 'object' || x === null) return false;
    const { type, text, seconds } = x as Record<string, unknown>;
    if (type !== 'hook' && type !== 'body' && type !== 'cta') return false;
    if (typeof text !== 'string' || text.trim() === '') return false;
    if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds <= 0) return false;
  }
  const types = beats.map((x) => (x as { type: string }).type);
  const n = (t: string) => types.filter((y) => y === t).length;
  if (types[0] !== 'hook' || n('hook') !== 1) return false;
  if (types[types.length - 1] !== 'cta' || n('cta') !== 1) return false;
  if (n('body') < 1) return false;
  const milli = beats.reduce((s, x) => s + Math.round((x as { seconds: number }).seconds * 1000), 0);
  return milli >= b.minSeconds * 1000 && milli <= b.maxSeconds * 1000;
}

function rng(seed: number) {
  let s = seed;
  return () => { s = (s + 0x6d2b79f5) | 0; let t = Math.imul(s ^ (s >>> 15), 1 | s); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}

describe('agent-verify2: the timeline validator against the requirement', () => {
  it('FAULT REQ-TECH-54: beats whose lengths add up to exactly the maximum (or minimum) are rejected because the total is summed in floating point', () => {
    // 0.1 + 59.7 + 0.2 is 60 seconds; JavaScript sums it to 60.00000000000001
    const atMax = [{ type: 'hook', text: 'h', seconds: 0.1 }, { type: 'body', text: 'b', seconds: 59.7 }, { type: 'cta', text: 'c', seconds: 0.2 }];
    const atMin = [{ type: 'hook', text: 'h', seconds: 0.1 }, { type: 'body', text: 'b', seconds: 13.2 }, { type: 'cta', text: 'c', seconds: 1.7 }];
    expect(oracle(atMax, bounds) && oracle(atMin, bounds)).toBe(true);
    const r1 = validateTimeline(atMax, bounds);
    const r2 = validateTimeline(atMin, bounds);
    expect(r1.valid, JSON.stringify(r1)).toBe(true);
    expect(r2.valid, JSON.stringify(r2)).toBe(true);
  });

  it('seeded fuzz (20,000 timelines): accepts exactly what the requirement allows, apart from float totals within 1e-9 s of a bound', () => {
    const rand = rng(54_54);
    const int = (lo: number, hi: number) => lo + Math.floor(rand() * (hi - lo + 1));
    const types = ['hook', 'body', 'cta', 'outro', 'HOOK', '', undefined, 7];
    const texts = ['say it', '  ', '', 'x', undefined, 3, '\n\t'];
    const secs = () => [0, -1, NaN, Infinity, '5', null, int(1, 60_000) / 1000, int(1, 300) / 10, int(1, 40)][int(0, 8)];
    let agree = 0, nearBound = 0, valid = 0;
    for (let i = 0; i < 20_000; i++) {
      const len = int(0, 7);
      const beats: unknown[] = [];
      for (let k = 0; k < len; k++) {
        if (rand() < 0.02) { beats.push(rand() < 0.5 ? null : 'beat'); continue; }
        // mostly well-formed, so the structural rules are what is tested
        const good = rand() < 0.85;
        const type = good ? (k === 0 && rand() < 0.9 ? 'hook' : k === len - 1 && rand() < 0.9 ? 'cta' : rand() < 0.85 ? 'body' : types[int(0, 2)]) : types[int(0, types.length - 1)];
        const beat: Record<string, unknown> = { type, text: good ? 'line' : texts[int(0, texts.length - 1)], seconds: good ? int(1, 300) / 10 : secs() };
        if (rand() < 0.05) beat.extra = 'ignored';
        beats.push(beat);
      }
      const b = rand() < 0.5 ? bounds : { minSeconds: int(1, 30), maxSeconds: int(30, 120) };
      const got = validateTimeline(beats, b).valid;
      const want = oracle(beats, b);
      if (want) valid++;
      if (got === want) { agree++; continue; }
      const total = beats.reduce((s: number, x) => s + ((x as { seconds: number }).seconds), 0);
      if (Math.abs(total - b.minSeconds) < 1e-9 || Math.abs(total - b.maxSeconds) < 1e-9) { nearBound++; continue; }
      throw new Error(`disagree on ${JSON.stringify(beats)} with ${JSON.stringify(b)}: validator ${got}, requirement ${want}`);
    }
    console.log(`REQ-TECH-54 fuzz: ${agree} agree, ${nearBound} differ only by a float total at a bound, ${valid} valid by the requirement`);
    expect(valid).toBeGreaterThan(1_000);
  });

  it('model text that is not a JSON list, or a list wrapped in prose or a code fence, is rejected, never repaired', () => {
    const ok = JSON.stringify([{ type: 'hook', text: 'h', seconds: 5 }, { type: 'body', text: 'b', seconds: 10 }, { type: 'cta', text: 'c', seconds: 5 }]);
    expect(validateTimelineText(ok, { minSeconds: 15, maxSeconds: 60 }).valid).toBe(true);
    for (const bad of ['```json\n' + ok + '\n```', 'Here it is: ' + ok, `{"beats": ${ok}}`, 'null', '[]', `${ok}${ok}`]) {
      expect(validateTimelineText(bad, { minSeconds: 15, maxSeconds: 60 }).valid, bad.slice(0, 30)).toBe(false);
    }
  });
});
