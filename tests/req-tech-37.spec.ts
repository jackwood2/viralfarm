// REQ-TECH-37: if the film's page does not become ready within PAGE_READY_TIMEOUT, or a frame is not
// captured within FRAME_TIMEOUT, the render fails at once with the page's own error text; it never sits
// idle and never returns a partial segment as if complete.
// RTM: a film whose page throws, and one whose frame never finishes, each fail within the configured limit
// with the page's error in the message.
import { describe, it, expect, afterAll } from 'vitest';
import fs from 'node:fs';
import { render, config } from '../worker/index.mjs';
import { fixtureFilm, tempDir } from './helpers/worker-media';

const tmp = tempDir('tech37');
afterAll(() => tmp.remove());

/** Runs a render expected to fail; returns the error and how long it took. */
async function failing(opts: { film: string; pageReadyTimeout?: number; frameTimeout?: number }) {
  const out = tmp.file(`${Math.random().toString(36).slice(2)}.mp4`);
  const t0 = Date.now();
  const err = await render({ first: 0, count: 10, scale: 0.25, out, ...opts }).catch((e: any) => e);
  const ms = Date.now() - t0;
  expect(err).toBeInstanceOf(Error);
  // never a partial segment, a record, or a frames folder left behind as if complete
  expect(fs.existsSync(out)).toBe(false);
  expect(fs.existsSync(out + '.json')).toBe(false);
  expect(fs.readdirSync(tmp.dir).filter((f) => f.includes('partial') || f.endsWith('.frames'))).toEqual([]);
  return { err, ms };
}

describe('REQ-TECH-37 fail fast, with the page\'s own error', () => {
  it('a film that throws while building fails at once with its message', async () => {
    const { err, ms } = await failing({ film: fixtureFilm('throws-in-build'), pageReadyTimeout: 30_000 });
    expect(err.code).toBe('page-error');
    expect(err.message).toMatch(/fixture: build failed on purpose/);
    expect(ms).toBeLessThan(15_000);
  });

  it('a film that throws on a frame fails at that frame with its message', async () => {
    const { err, ms } = await failing({ film: fixtureFilm('throws-mid-run'), frameTimeout: 30_000 });
    expect(err.code).toBe('page-error');
    expect(err.message).toMatch(/frame 6\b/);                    // 6 / 30 = 0.2 s, the first broken frame
    expect(err.message).toMatch(/fixture: pose broke at t=0\.200/);
    expect(ms).toBeLessThan(15_000);
  });

  it('a page that never becomes ready fails within PAGE_READY_TIMEOUT, with what the page said', async () => {
    const { err, ms } = await failing({ film: fixtureFilm('never-ready'), pageReadyTimeout: 2_000 });
    expect(err.code).toBe('page-not-ready');
    expect(err.message).toMatch(/not ready within 2000 ms/);
    expect(err.message).toMatch(/fixture: waiting for something that never comes/);
    expect(ms).toBeLessThan(2_000 + 10_000);
  });

  it('a frame that never finishes fails within FRAME_TIMEOUT, with what the page said', async () => {
    const { err, ms } = await failing({ film: fixtureFilm('frame-never-finishes'), frameTimeout: 3_000 });
    expect(err.code).toBe('frame-timeout');
    expect(err.message).toMatch(/frame 6 was not captured within 3000 ms/);
    expect(err.message).toMatch(/fixture: stuck at t=0\.200/);
    expect(ms).toBeLessThan(3_000 + 12_000);
  });

  it('the limits come from the config, read from the environment, with a generous frame limit', () => {
    const old = { ...process.env };
    try {
      expect(config().FRAME_TIMEOUT).toBeGreaterThanOrEqual(120_000);
      expect(config().PAGE_READY_TIMEOUT).toBeLessThan(config().FRAME_TIMEOUT);
      process.env.FRAME_TIMEOUT = '4321';
      process.env.PAGE_READY_TIMEOUT = '1234';
      expect(config().FRAME_TIMEOUT).toBe(4321);
      expect(config().PAGE_READY_TIMEOUT).toBe(1234);
      process.env.FRAME_TIMEOUT = 'soon';
      expect(() => config()).toThrow(/FRAME_TIMEOUT/);
    } finally {
      process.env = old;
    }
  });
});
