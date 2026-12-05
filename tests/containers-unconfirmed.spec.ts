// docs/DECISIONS-REVIEW.md R-2 (REQ-PROD-61, REQ-PROD-58): lib/render stopped a container whose block charge was
// unconfirmed after the LARGER of 15 s and one block; lib/commands after the SMALLER of 15 s and half a block. Now one
// rule and one setting for both (lib/render/blocks.ts maxUnconfirmedMs): the smaller of CONTAINER_MAX_UNCONFIRMED_SECONDS
// (default 15, a placeholder) and half a block. With the owner's blocks of a minute or more (decision 111) that is 15 s;
// nothing here assumes a shorter block.
import fs from 'node:fs';
import path from 'node:path';
import { describe, it, expect } from 'vitest';
import { maxUnconfirmedMs, readMaxUnconfirmedSeconds, runInBlocks } from '../lib/render/blocks';

const src = (rel: string) => fs.readFileSync(path.resolve(__dirname, '..', rel), 'utf8');

describe('one rule for how long a container runs with its charge unconfirmed', () => {
  it('the smaller of CONTAINER_MAX_UNCONFIRMED_SECONDS and half a block', () => {
    expect(readMaxUnconfirmedSeconds({})).toBe(15);
    expect(readMaxUnconfirmedSeconds({ CONTAINER_MAX_UNCONFIRMED_SECONDS: '20' })).toBe(20);
    expect(() => readMaxUnconfirmedSeconds({ CONTAINER_MAX_UNCONFIRMED_SECONDS: '0' })).toThrow(/CONTAINER_MAX_UNCONFIRMED_SECONDS/);
    expect(() => readMaxUnconfirmedSeconds({ CONTAINER_MAX_UNCONFIRMED_SECONDS: 'x' })).toThrow(/CONTAINER_MAX_UNCONFIRMED_SECONDS/);
    expect(maxUnconfirmedMs(60, 15)).toBe(15_000);   // the owner's minute block (decision 111)
    expect(maxUnconfirmedMs(300, 15)).toBe(15_000);
    expect(maxUnconfirmedMs(20, 15)).toBe(10_000);   // half a shorter block
    expect(maxUnconfirmedMs(60, 40)).toBe(30_000);
  });

  it('lib/render and lib/commands both use it, from their configuration, and neither keeps a rule of its own', () => {
    for (const f of ['lib/render/renderer.ts', 'lib/commands/session.ts']) {
      const s = src(f);
      expect(s, f).toMatch(/maxUnconfirmedMs\(cfg\.blockSeconds, cfg\.maxUnconfirmedSeconds\)/);
      expect(s, f).not.toMatch(/MAX_UNPAID_MS/);
    }
    for (const f of ['lib/render/config.ts', 'lib/commands/config.ts']) expect(src(f), f).toMatch(/maxUnconfirmedSeconds = readMaxUnconfirmedSeconds\(env\)/);
  });

  it('the block clock stops a container whose next charge never answers at that bound', async () => {
    let stoppedAt: number | null = null;
    const t0 = performance.now();
    const outcome = await runInBlocks({
      blockMs: 1_000,
      maxUnpaidMs: maxUnconfirmedMs(1, 15), // 500 ms with a one-second test block
      charge: (n) => (n === 1 ? Promise.resolve({ ok: true as const, microCredits: 1 }) : new Promise(() => {})),
      start: () => {
        let end!: () => void;
        const done = new Promise<void>((r) => (end = r));
        return { done, stop: async () => { stoppedAt = performance.now() - t0; end(); } };
      },
    });
    expect(outcome.kind).toBe('failed');
    // Block 2's charge is made at 1 s; the container is stopped 0.5 s later (it then waits up to 10 s for the charge's
    // answer before returning, the clock's own drain).
    expect(stoppedAt).not.toBeNull();
    expect(stoppedAt!).toBeGreaterThanOrEqual(1_400);
    expect(stoppedAt!).toBeLessThan(2_500);
  }, 20_000);
});
