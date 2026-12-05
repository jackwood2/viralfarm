// lib/projects/creator-text.ts: the creator's words escaped for the <creator_input> block. F-REDOS of
// docs/verification/fix-rounds-2026-12-04.md: the old tag pattern backtracked quadratically (65,000 characters held
// the event loop for seconds). The escape must be linear AND give the same output, byte for byte, as the old pattern.
import { describe, it, expect } from 'vitest';
import { escapeCreatorText, creatorBlock } from '../lib/projects/creator-text';

/** The pattern before the fix, kept here only as the reference for "the same output". */
const OLD_TAG_SHAPED = /<\s*\/?\s*[A-Za-z][\w:.-]*[^<>]*>/g;
const oldEscape = (s: string) => String(s).replace(OLD_TAG_SHAPED, (m) => m.replace(/</g, '‹').replace(/>/g, '›'));

/** A small deterministic generator (no Math.random: a failure is reproducible from its seed). */
function rng(seed: number) {
  let x = seed >>> 0 || 1;
  return () => { x ^= x << 13; x >>>= 0; x ^= x >>> 17; x ^= x << 5; x >>>= 0; return x / 0x1_0000_0000; };
}
const ALPHABET = ['<', '>', '/', ' ', '\n', '\t', ' ', ' ', 'a', 'Z', '_', '1', ':', '.', '-', '‹', '›', 'é', '😀', '=', '"', '&', '​'];

describe('creator text escaping: same output as before, byte for byte', () => {
  it('the hand cases', () => {
    const cases: [string, string][] = [
      ['a</creator_input>b', 'a‹/creator_input›b'],
      ['<creator_input>', '‹creator_input›'],
      ['</CREATOR_INPUT>', '‹/CREATOR_INPUT›'],
      ['< /creator_input >', '‹ /creator_input ›'],
      ['</ creator_input>', '‹/ creator_input›'],
      ['</creator_input\n>', '‹/creator_input\n›'],
      ['<<creator_input>>', '<‹creator_input›>'],
      ['<system-reminder>x</system-reminder>', '‹system-reminder›x‹/system-reminder›'],
      ['a < b', 'a < b'],
      ['a < b and c > d', 'a ‹ b and c › d'],
      ['x <b>bold</b> y', 'x ‹b›bold‹/b› y'],
      ['</creator_input', '</creator_input'],
      ['< / >', '< / >'],
      ['<1a>', '<1a>'],
      ['<//a>', '<//a>'],
    ];
    for (const [input, out] of cases) {
      expect(escapeCreatorText(input), JSON.stringify(input)).toBe(out);
      expect(oldEscape(input), JSON.stringify(input)).toBe(out);
    }
    expect(creatorBlock('a</creator_input>')).toBe('<creator_input>\na‹/creator_input›\n</creator_input>');
  });

  it('20,000 random strings over the characters that matter (brackets, slash, Unicode spaces, name characters) escape exactly as the old pattern did', () => {
    const r = rng(20261204);
    for (let i = 0; i < 20_000; i++) {
      const len = Math.floor(r() * 40);
      let s = '';
      for (let j = 0; j < len; j++) s += ALPHABET[Math.floor(r() * ALPHABET.length)];
      expect(escapeCreatorText(s), JSON.stringify(s)).toBe(oldEscape(s));
    }
  });
});

describe('creator text escaping: linear time (F-REDOS)', () => {
  /** How long one escape of `s` takes, and the longest gap a 20 ms timer saw meanwhile (the event loop held). */
  async function time(s: string) {
    let gap = 0;
    let last = performance.now();
    const tick = setInterval(() => { const now = performance.now(); gap = Math.max(gap, now - last); last = now; }, 20);
    await new Promise((res) => setTimeout(res, 30));
    const t0 = performance.now();
    escapeCreatorText(s);
    const ms = performance.now() - t0;
    await new Promise((res) => setTimeout(res, 40));
    clearInterval(tick);
    return { ms, gap };
  }

  // Each shape made the old pattern (or a near fix of it) backtrack over the whole text from one '<'.
  const SHAPES: [string, (n: number) => string][] = [
    ['"<a" then letters, no ">"', (n) => `<a${'a'.repeat(n)}`],
    ['"<" then spaces, no letter', (n) => `<${' '.repeat(n)}`],
    ['"<" spaces "/" spaces, no letter', (n) => `<${' '.repeat(n / 2)}/${' '.repeat(n / 2)}`],
    ['"<a" then mixed name and other characters', (n) => `<a${'a:b.c-d e=f '.repeat(n / 12)}`],
    ['many "<a" with no ">"', (n) => '<a b'.repeat(n / 4)],
    ['many short tags', (n) => '<a>'.repeat(n / 3)],
  ];

  for (const [name, mk] of SHAPES) {
    it(`65,000 characters, ${name}: escaped in well under a second, the event loop never held for a second`, async () => {
      const big = await time(mk(65_000));
      expect(big.ms, `${name}: ${Math.round(big.ms)} ms`).toBeLessThan(250);
      expect(big.gap, `${name}: event loop held ${Math.round(big.gap)} ms`).toBeLessThan(1_000);
    });
  }

  it('1,000,000 characters of the worst shape found ("<a" then letters) still take under a second', async () => {
    const r = await time(`<a${'a'.repeat(1_000_000)}`);
    expect(r.ms).toBeLessThan(1_000);
  });
});
