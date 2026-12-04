// The block clock (REQ-PROD-61, 62; DECISIONS-PENDING 80): the renderer's running time is paid for in blocks of
// RENDER_BLOCK_SECONDS, each charged BEFORE its time begins.
//
//   1. Block 1 is charged before anything starts. Refused: nothing starts, nothing is charged.
//   2. The render starts; the clock (monotonic, in the process that drives the render, outside any container) starts
//      with it. Block 1 covers running time [0, B).
//   3. When the running time reaches k x B and the render has not finished, block k + 1 begins: it is charged then,
//      while the render keeps running (the decision: "the render keeps running between checks and is stopped only
//      when a check fails"). Charged: the render goes on to (k + 1) x B. Refused: the render is stopped at once, the
//      blocks already paid stay paid, and the outcome is `credits`.
//   4. The render finishing ends the clock. Unused time in the last block is not returned.
//
// No estimate of the whole render is made before it starts. Exactly ceil(running time / B) blocks are charged for a
// render that finishes (a render that ends exactly on a boundary is not charged the next block).
//
// The one gap, stated: the charge for block k + 1 is made AT the boundary, so the render runs for as long as that
// charge takes (one database round trip) into block k + 1 before its charge is confirmed. If the charge is refused,
// that much running time (plus the time the stop takes) was not paid for. A render that finishes while the charge of
// its next block is being made counts as having started that block: charged if the charge passes; if it is refused,
// the outcome is `credits` and the finished render is not kept (it ran on unpaid time).

export interface Clock {
  /** Milliseconds on a monotonic clock. */
  now(): number;
  /** Resolves once `ms` have passed on this clock (at once for ms <= 0); `cancel` stops it. */
  sleep(ms: number): { promise: Promise<void>; cancel(): void };
}

/** performance.now(): monotonic, unaffected by changes to the wall clock. */
export const monotonicClock: Clock = {
  now: () => performance.now(),
  sleep(ms) {
    let t: NodeJS.Timeout | undefined;
    const promise = new Promise<void>((r) => { t = setTimeout(r, Math.max(0, ms)); });
    return { promise, cancel: () => clearTimeout(t) };
  },
};

/** One block's charge: what it took, or why it was refused (lack of credits). A throw is a fault, not a refusal. */
export type BlockCharge = { ok: true; microCredits: number } | { ok: false; message: string };

/** A render under way. `stop` ends it at once (and `done` then settles, rejected or not). */
export interface RunningRender<T> {
  done: Promise<T>;
  stop(): Promise<void>;
}

interface Tally { blocks: number; costMicroCredits: number; runningMs: number }
export type BlockOutcome<T> =
  | ({ kind: 'done'; value: T } & Tally)
  | ({ kind: 'credits'; message: string } & Tally)
  | ({ kind: 'failed'; error: unknown; aborted: boolean } & Tally);

export interface BlockEvent { block: number; atMs: number; ok: boolean; microCredits: number }

export interface RunInBlocksOptions<T> {
  blockMs: number;
  /** Charges block n (1, 2, ...). Called before block n's time begins. */
  charge(n: number): Promise<BlockCharge>;
  /** Starts the render. Called once, after block 1 is charged. */
  start(): RunningRender<T>;
  clock?: Clock;
  /** Aborted: the render is stopped and the outcome is `failed` with `aborted: true`. */
  signal?: AbortSignal;
  onBlock?(e: BlockEvent): void;
}

export async function runInBlocks<T>(o: RunInBlocksOptions<T>): Promise<BlockOutcome<T>> {
  if (!(Number.isFinite(o.blockMs) && o.blockMs > 0)) throw new Error('blockMs must be above 0');
  const clock = o.clock ?? monotonicClock;
  let blocks = 0, cost = 0;
  const tally = (runningMs: number): Tally => ({ blocks, costMicroCredits: cost, runningMs });
  if (o.signal?.aborted) return { kind: 'failed', error: new Error('aborted'), aborted: true, ...tally(0) };

  let c: BlockCharge;
  try { c = await o.charge(1); } catch (error) { return { kind: 'failed', error, aborted: false, ...tally(0) }; }
  o.onBlock?.({ block: 1, atMs: 0, ok: c.ok, microCredits: c.ok ? c.microCredits : 0 });
  if (!c.ok) return { kind: 'credits', message: c.message, ...tally(0) };
  blocks = 1; cost += c.microCredits;

  const t0 = clock.now();
  let run: RunningRender<T>;
  try { run = o.start(); } catch (error) { return { kind: 'failed', error, aborted: false, ...tally(0) }; }
  let endedAt: number | null = null;
  const settled = run.done.then((value) => ({ ok: true as const, value }), (error: unknown) => ({ ok: false as const, error }));
  void settled.then(() => { endedAt ??= clock.now(); });
  const aborted = new Promise<'abort'>((resolve) => {
    if (!o.signal) return;
    if (o.signal.aborted) resolve('abort');
    else o.signal.addEventListener('abort', () => resolve('abort'), { once: true });
  });
  const stopAndWait = async () => { try { await run.stop(); } catch { /* done settles regardless */ } await settled; };

  for (;;) {
    const wait = clock.sleep(t0 + blocks * o.blockMs - clock.now());
    const next = await Promise.race([settled.then((r) => ({ t: 'end' as const, r })), wait.promise.then(() => ({ t: 'block' as const })), aborted.then(() => ({ t: 'abort' as const }))]);
    wait.cancel();
    if (next.t === 'end') {
      const runningMs = (endedAt ?? clock.now()) - t0;
      return next.r.ok ? { kind: 'done', value: next.r.value, ...tally(runningMs) } : { kind: 'failed', error: next.r.error, aborted: false, ...tally(runningMs) };
    }
    if (next.t === 'abort') {
      await stopAndWait();
      return { kind: 'failed', error: new Error('aborted'), aborted: true, ...tally((endedAt ?? clock.now()) - t0) };
    }
    // Block blocks + 1 begins now: charged now, the render running on.
    const n = blocks + 1, atMs = clock.now() - t0;
    try { c = await o.charge(n); } catch (error) {
      await stopAndWait();
      return { kind: 'failed', error, aborted: false, ...tally((endedAt ?? clock.now()) - t0) };
    }
    o.onBlock?.({ block: n, atMs, ok: c.ok, microCredits: c.ok ? c.microCredits : 0 });
    if (!c.ok) {
      await stopAndWait();
      return { kind: 'credits', message: c.message, ...tally((endedAt ?? clock.now()) - t0) };
    }
    blocks = n; cost += c.microCredits;
  }
}
