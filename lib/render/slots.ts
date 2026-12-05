// Render slots (REQ-TECH-89; fault 2 of docs/verification/day2-2026-12-05.md section 2.2): at most RENDER_MAX_CONCURRENT
// renders run at once in this process, and at most ONE on each graphics card: a second render on a card is what made
// two jobs kill each other (lib/host's watchdog acts on the card as a whole). Further renders wait, in the order they
// asked, up to a time limit and the turn's signal. A render is given its slot BEFORE its block clock starts, so the
// wait costs its customer nothing.
//
// What it does not cover by itself: renders in another process (lib/render adds lib/host's card lock, ./cardlock.ts in
// lib/host, which holds across processes on one machine, and ./dbslots.ts for RENDER_MAX_CONCURRENT across processes
// and machines), and cards used by anything that is not a render of ours (the desktop: lib/host's watchdog then stops
// the render, not at the job's fault; what ran is charged and the team is told).

/** The cards a render uses: [] none, ['*'] every card, or the cards' indexes. */
export type Cards = readonly string[];

export class SlotWaitError extends Error {
  constructor(readonly reason: 'timeout' | 'aborted' | 'credits', message: string) { super(message); this.name = 'SlotWaitError'; }
}

interface Holder { cards: Cards }
interface Waiter extends Holder { max: number; grant(release: () => void): void; fail(e: Error): void }

const clash = (a: Cards, b: Cards): boolean =>
  a.some((x) => (x === '*' ? b.length > 0 : b.includes(x) || b.includes('*')));

export class RenderSlots {
  private readonly held = new Set<Holder>();
  private readonly queue: Waiter[] = [];

  /** Renders running now. */
  get running(): number { return this.held.size; }
  /** Renders waiting now. */
  get waiting(): number { return this.queue.length; }

  /**
   * Waits for a slot: fewer than `max` renders running and none on `cards`; renders get it in the order they asked (one
   * that must wait holds back those behind it). Resolves to the release (call it once the render's box is gone).
   * Rejects with SlotWaitError after `maxWaitMs`, or when `signal` aborts.
   */
  acquire(o: { cards: Cards; max: number; maxWaitMs: number; signal?: AbortSignal }): Promise<() => void> {
    return new Promise((resolve, reject) => {
      if (o.signal?.aborted) { reject(new SlotWaitError('aborted', 'the turn was stopped before the render started')); return; }
      let timer: NodeJS.Timeout | undefined;
      const onAbort = () => { leave(); reject(new SlotWaitError('aborted', 'the turn was stopped while the render waited for a free graphics card')); };
      const leave = () => {
        clearTimeout(timer);
        o.signal?.removeEventListener('abort', onAbort);
        const i = this.queue.indexOf(w);
        if (i >= 0) { this.queue.splice(i, 1); this.pump(); }
      };
      const w: Waiter = {
        cards: [...o.cards], max: o.max,
        grant: (release) => { clearTimeout(timer); o.signal?.removeEventListener('abort', onAbort); resolve(release); },
        fail: reject,
      };
      this.queue.push(w);
      timer = setTimeout(() => { leave(); reject(new SlotWaitError('timeout', `no render slot came free within ${Math.round(o.maxWaitMs / 1000)} s (${this.held.size} render(s) running, the graphics card busy)`)); }, Math.max(0, o.maxWaitMs));
      timer.unref?.();
      o.signal?.addEventListener('abort', onAbort, { once: true });
      this.pump();
    });
  }

  private pump() {
    while (this.queue.length) {
      const w = this.queue[0];
      if (this.held.size >= w.max || [...this.held].some((h) => clash(h.cards, w.cards))) return;
      this.queue.shift();
      const h: Holder = { cards: w.cards };
      this.held.add(h);
      let released = false;
      w.grant(() => { if (released) return; released = true; this.held.delete(h); this.pump(); });
    }
  }
}

/** This process's slots, shared by every render tool in it. */
export const renderSlots = new RenderSlots();
