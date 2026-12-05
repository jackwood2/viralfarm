// Verifier, web-and-fixes pass (docs/verification/web-and-fixes-2026-12-05.md, fork B2): day 2's fault 3 of section 3
// ("a command cut inside a character loses its record") after e07c0b8's cutBytes. 3,000 random commands over 4096
// bytes, of 1- to 4-byte characters, combining marks and lone surrogate halves: every cut is at most 4096 bytes as
// Postgres counts it (the check of project_commands), and a prefix of the command when the command is well formed.
import { describe, it, expect, afterAll } from 'vitest';
import pg from 'pg';
import { cutBytes, COMMAND_RECORD_MAX_BYTES } from '../lib/commands';

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 2 });
afterAll(async () => { await pool.end(); });

const ALPHABET = ['a', 'é', '€', '😀', '́', '‏', 'ß', '中', '\uD800', '\uDC00', ' '];
function rnd(seed: number) { let x = seed; return () => { x = (x * 1103515245 + 12345) & 0x7fffffff; return x / 0x7fffffff; }; }

describe('the command record cut at a character boundary', () => {
  it('3,000 random commands over the limit: at most 4096 bytes in Postgres, a prefix when well formed', async () => {
    const r = rnd(7);
    const cuts: string[] = [];
    let prefixes = 0, wellFormed = 0;
    for (let i = 0; i < 3000; i++) {
      let s = '#'.repeat(4000 + Math.floor(r() * 90));
      while (Buffer.byteLength(s) <= 4100) s += ALPHABET[Math.floor(r() * ALPHABET.length)];
      const c = cutBytes(s, COMMAND_RECORD_MAX_BYTES);
      expect(Buffer.byteLength(c)).toBeLessThanOrEqual(COMMAND_RECORD_MAX_BYTES);
      if ((s as string & { isWellFormed(): boolean }).isWellFormed()) { wellFormed += 1; if (s.startsWith(c)) prefixes += 1; }
      cuts.push(c);
    }
    const res = await pool.query(`select max(octet_length(c))::int as m from unnest($1::text[]) as c`, [cuts]);
    expect(res.rows[0].m).toBeLessThanOrEqual(4096);
    expect(prefixes).toBe(wellFormed);
  });
});
