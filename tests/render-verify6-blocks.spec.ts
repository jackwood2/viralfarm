// Verifier, day-2 pass (docs/verification/day2-2026-12-05.md, fork B): lib/render/blocks.ts as e7d9d94 left it. No
// Docker, no database: runInBlocks with a fake render on a FakeClock and charges that the test controls.
//
//   plain: a charge that never answers while the balance check says yes: the render is stopped at maxUnpaidMs
//          ("failed"), not left running (the first test of that bound; mutation B5 survived without it).
//   RISK (passes): the balance is checked ONCE per waiting charge: after it said yes, a balance that then falls to
//          nothing is not seen again until the charge answers or maxUnpaidMs passes. lib/render sets maxUnpaidMs to
//          max(15 s, one block): with RENDER_BLOCK_SECONDS 3600 (the hour the owner first named) a render can run a
//          whole block on a charge held up by a lock while another spend empties the balance (README states 15 s).
//   RISK (passes): block 1 refused after the box was opened: the box is released, nothing is charged, and the box's
//          start (a container started and removed) is time no one pays for (REQ-TECH-80: "charged for its whole life").
import { describe, it, expect } from 'vitest';
import { runInBlocks, type BlockCharge, type Rendered, type RenderJob } from '../lib/render';
import { FakeClock, fakeProcess, settle } from './helpers/render-fixtures';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('runInBlocks after e7d9d94', () => {
  it('a charge that never answers, the balance check saying yes: the render is stopped at maxUnpaidMs, failed', async () => {
    const clock = new FakeClock();
    let stopped = false;
    const t0 = performance.now();
    const run = runInBlocks<Rendered>({
      blockMs: 1_000, clock, graceMs: 20, maxUnpaidMs: 400,
      charge: (n): Promise<BlockCharge> => (n === 1 ? Promise.resolve({ ok: true, microCredits: 1 }) : new Promise(() => {})),
      canCover: async () => true,
      start: () => { const p = fakeProcess(clock, 60_000, () => ({}) as Rendered)({} as RenderJob); return { done: p.done, stop: async () => { stopped = true; await p.stop(); } }; },
    });
    await settle();
    await clock.advance(1_000, 1_000);   // block 2 begins: its charge never answers
    const out = await Promise.race([run, sleep(15_000).then(() => null)]);
    expect(out, 'the render was still running 15 s later').not.toBeNull();
    expect(out!.kind).toBe('failed');
    expect(stopped).toBe(true);
    expect(performance.now() - t0).toBeLessThan(13_000);   // 0.4 s plus the stop's bounded wait for charges (10 s)
  }, 30_000);

  it('RISK: the balance is asked once per waiting charge: a balance that empties after a "yes" is not seen again before maxUnpaidMs', async () => {
    const clock = new FakeClock();
    let asked = 0, covers = true, stoppedAtReal: number | null = null;
    const t0 = performance.now();
    const run = runInBlocks<Rendered>({
      blockMs: 1_000, clock, graceMs: 20, maxUnpaidMs: 1_500,
      charge: (n): Promise<BlockCharge> => (n === 1 ? Promise.resolve({ ok: true, microCredits: 1 }) : new Promise(() => {})),
      canCover: async () => { asked += 1; return covers; },
      start: () => { const p = fakeProcess(clock, 60_000, () => ({}) as Rendered)({} as RenderJob); return { done: p.done, stop: async () => { stoppedAtReal = performance.now() - t0; await p.stop(); } }; },
    });
    await settle();
    await clock.advance(1_000, 1_000);
    await sleep(200);       // the balance check has said yes
    covers = false;         // another spend empties the balance
    const out = await run;
    console.log(`[render-verify6] balance asked ${asked} time(s); render stopped ${Math.round(stoppedAtReal ?? -1)} ms after start (maxUnpaidMs 1500)`);
    expect(asked).toBe(1);
    expect(out.kind).toBe('failed');
    expect(stoppedAtReal!).toBeGreaterThan(1_400);
  }, 30_000);

  it('RISK: block 1 refused after the box was opened: the box is released and nothing is charged; its start is unpaid', async () => {
    const clock = new FakeClock();
    const events: string[] = [];
    const run = runInBlocks<Rendered>({
      blockMs: 1_000, clock,
      open: async () => { events.push('open'); await clock.sleep(2_500).promise; },   // a container that took 2.5 s to start
      release: async () => { events.push('release'); },
      charge: async (): Promise<BlockCharge> => { events.push('charge'); return { ok: false, message: 'no credits' }; },
      start: () => { events.push('start'); return fakeProcess(clock, 1_000, () => ({}) as Rendered)({} as RenderJob); },
    });
    await settle();
    await clock.advance(3_000, 500);
    const out = await run;
    expect(events).toEqual(['open', 'charge', 'release']);
    expect(out).toMatchObject({ kind: 'credits', blocks: 0, costMicroCredits: 0 });
  });
});
