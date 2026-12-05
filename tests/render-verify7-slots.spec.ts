// Verifier, web-and-fixes pass (docs/verification/web-and-fixes-2026-12-05.md, fork B2): the render slots of e07c0b8
// (lib/render/slots.ts: one render per card, RENDER_MAX_CONCURRENT in all, the others wait in the order they asked).
//
//   RISK (passes): no fairness between creators: the queue is one line in the order renders asked, so a creator with
//                  several projects rendering at once holds the card for all of them in turn, and another creator's
//                  render waits behind every one of them (refused, nothing charged, after RENDER_TIMEOUT_MS).
//   RISK (passes): the slots are per process: two worker processes on one machine (two RenderSlots) each give card 0 to
//                  a render at the same moment (the day-2 fault 2 again between processes; see
//                  tests/host-verify7-gpu-watch.spec.ts for what the watchdog then does).
//   Held: a waiter that leaves (its turn stopped, or its time) is removed and the line goes on; a release given twice
//         counts once (also in tests/render-fix-day2.spec.ts).
import { describe, it, expect } from 'vitest';
import { RenderSlots, SlotWaitError } from '../lib/render/slots';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('render slots, attacked', () => {
  it('RISK: creator X\'s three renders asked first hold the card in turn; creator Y\'s render, asked after, waits behind all of them and is refused at its time limit', async () => {
    const s = new RenderSlots();
    const order: string[] = [];
    const hold = async (who: string, ms: number, maxWaitMs: number) => {
      const release = await s.acquire({ cards: ['0'], max: Number.POSITIVE_INFINITY, maxWaitMs });
      order.push(who);
      await sleep(ms);
      release();
    };
    const x = [hold('x1', 300, 5000), hold('x2', 300, 5000), hold('x3', 300, 5000)];
    const y = hold('y1', 10, 700).catch((e: unknown) => { order.push(e instanceof SlotWaitError ? `y1 refused (${e.reason})` : 'y1 ?'); });
    await Promise.all([...x, y]);
    console.log(`[render-verify7] order: ${order.join(', ')}`);
    expect(order).toEqual(['x1', 'x2', 'x3', 'y1 refused (timeout)']);
  });

  it('RISK: two processes, two sets of slots: both give card 0 at once', async () => {
    const p1 = new RenderSlots(), p2 = new RenderSlots();
    const a = await p1.acquire({ cards: ['0'], max: 1, maxWaitMs: 100 });
    const b = await p2.acquire({ cards: ['0'], max: 1, maxWaitMs: 100 });
    expect(p1.running + p2.running).toBe(2);
    a(); b();
  });

  it('a waiter whose turn stops, and one whose time runs out, leave the line; the next goes ahead; nothing is held after', async () => {
    const s = new RenderSlots();
    const a = await s.acquire({ cards: ['0'], max: 5, maxWaitMs: 5000 });
    const ac = new AbortController();
    const w1 = s.acquire({ cards: ['0'], max: 5, maxWaitMs: 5000, signal: ac.signal });
    const w2 = s.acquire({ cards: ['0'], max: 5, maxWaitMs: 200 });
    let got3 = false;
    const w3 = s.acquire({ cards: ['0'], max: 5, maxWaitMs: 5000 }).then((r) => { got3 = true; return r; });
    ac.abort();
    await expect(w1).rejects.toMatchObject({ reason: 'aborted' });
    await expect(w2).rejects.toMatchObject({ reason: 'timeout' });
    expect(got3).toBe(false);
    a(); a();
    (await w3)();
    expect(s.running).toBe(0);
    expect(s.waiting).toBe(0);
  });
});
