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
// charge takes into block k + 1 before its charge is confirmed. If the charge is refused, that much running time (plus
// the time the stop takes) was not paid for. That time is bounded (fix round 6, tests/render-verify-tool-blocks.spec.ts):
//   - a charge that has not answered `graceMs` after it was made (a lock held, a slow database) makes the clock ask
//     `canCover`, a plain read of the balance that no lock holds up: if the balance cannot pay the blocks still waiting
//     for their charge, the render is stopped then, without waiting for the charge's answer;
//   - whatever `canCover` says, a charge still unanswered `maxUnpaidMs` after it was made stops the render
//     (`failed`): a database that never answers cannot keep a render running unpaid.
// A render that finishes while the charge of its next block is being made counts as having started that block: charged
// if the charge passes; if it is refused, the outcome is `credits` and the finished render is not kept (it ran on unpaid
// time).
//
// Missed blocks are charged, never skipped (fix round 6): each time the clock wakes it charges every block whose time
// has begun and has no charge yet (several at once after a charge slower than a block, or an event loop held up past
// several boundaries), and when the render ends it charges up to ceil(running time / block). So a render that finishes
// is charged exactly that many blocks however slow the charges were; one that ends at the very instant a block begins
// is not charged that block (the end is looked for before the block is charged).
//
// The box (fix round 6, F4 of docs/verification/sandbox-gpu-2026-12-04.md): `open`, if given, starts what the render
// runs in (the job container) BEFORE block 1 is charged, and the running time counts from its start. If it cannot be
// started (no card, no image, Docker down: ViralFarm's machine, never the customer's film), nothing is charged. If block
// 1 is then refused, `release` removes it and nothing of the customer's ran.

/**
 * R-2 of docs/DECISIONS-REVIEW.md: ONE rule, for lib/render and lib/commands alike, for how long a container may run
 * while its block's charge is unconfirmed (a slow database): the smaller of CONTAINER_MAX_UNCONFIRMED_SECONDS and half
 * a block. Time that runs unconfirmed and is then refused is borne by ViralFarm, so the bound is short. With the owner's
 * blocks of a minute or more (decision 111) it is the setting's 15 s.
 */
export const DEFAULT_MAX_UNCONFIRMED_SECONDS = 15;

/** CONTAINER_MAX_UNCONFIRMED_SECONDS: whole seconds, at least 1; default 15 (a placeholder: R-2's figure, not measured). */
export function readMaxUnconfirmedSeconds(env: Record<string, string | undefined> = process.env): number {
  const raw = env.CONTAINER_MAX_UNCONFIRMED_SECONDS?.trim();
  if (!raw) return DEFAULT_MAX_UNCONFIRMED_SECONDS;
  const n = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(n) || n < 1 || n > 3600) throw new Error(`CONTAINER_MAX_UNCONFIRMED_SECONDS must be a whole number of seconds from 1 to 3600, got "${raw}"`);
  return n;
}

/** The bound in milliseconds (`maxUnpaidMs` of runInBlocks): min(maxSeconds, blockSeconds / 2); maxSeconds defaults to 15. */
export function maxUnconfirmedMs(blockSeconds: number, maxSeconds: number = DEFAULT_MAX_UNCONFIRMED_SECONDS): number {
  return Math.min(maxSeconds * 1000, blockSeconds * 500);
}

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
  /** Charges block n (1, 2, ...). Called before block n's time begins (later blocks may be charged together). */
  charge(n: number): Promise<BlockCharge>;
  /** Starts the render. Called once, after block 1 is charged (and after `open`). */
  start(): RunningRender<T>;
  /** Starts the box the render runs in, before block 1 is charged. A throw: `failed`, nothing charged. */
  open?(): Promise<void>;
  /** Removes what `open` started, when the render itself never starts (block 1 refused, its charge failed, aborted). */
  release?(): Promise<void>;
  /**
   * Asked once per block whose charge is unanswered `graceMs` after it was made: can the balance pay the blocks still
   * waiting (their numbers given)? false: the render is stopped now (`credits`). A throw, or no answer within
   * `graceMs` x 10: stopped (`failed`). Absent: no such check.
   */
  canCover?(pending: number[]): Promise<boolean>;
  /** Default 100 ms, on the real monotonic clock (a database's wait is real time, whatever `clock` is). */
  graceMs?: number;
  /** The longest a charge may go unanswered (real time) while the render runs: then it is stopped (`failed`). Default: no bound. */
  maxUnpaidMs?: number;
  clock?: Clock;
  /** Aborted: the render is stopped and the outcome is `failed` with `aborted: true`. */
  signal?: AbortSignal;
  onBlock?(e: BlockEvent): void;
}

type Answer = { n: number; c: BlockCharge } | { n: number; error: unknown };

export async function runInBlocks<T>(o: RunInBlocksOptions<T>): Promise<BlockOutcome<T>> {
  if (!(Number.isFinite(o.blockMs) && o.blockMs > 0)) throw new Error('blockMs must be above 0');
  const clock = o.clock ?? monotonicClock;
  const graceMs = o.graceMs ?? 100;
  let blocks = 0, cost = 0;
  const tally = (runningMs: number): Tally => ({ blocks, costMicroCredits: cost, runningMs });
  if (o.signal?.aborted) return { kind: 'failed', error: new Error('aborted'), aborted: true, ...tally(0) };

  // the running time counts from the start of the box
  const t0 = clock.now();
  const release = async () => { try { await o.release?.(); } catch { /* best effort: the box's own lifetime remains */ } };
  if (o.open) {
    try { await o.open(); } catch (error) { await release(); return { kind: 'failed', error, aborted: false, ...tally(0) }; }
    if (o.signal?.aborted) { await release(); return { kind: 'failed', error: new Error('aborted'), aborted: true, ...tally(0) }; }
  }

  let c: BlockCharge;
  try { c = await o.charge(1); } catch (error) { await release(); return { kind: 'failed', error, aborted: false, ...tally(0) }; }
  o.onBlock?.({ block: 1, atMs: clock.now() - t0, ok: c.ok, microCredits: c.ok ? c.microCredits : 0 });
  if (!c.ok) { await release(); return { kind: 'credits', message: c.message, ...tally(0) }; }
  blocks = 1; cost += c.microCredits;

  let run: RunningRender<T>;
  try { run = o.start(); } catch (error) { await release(); return { kind: 'failed', error, aborted: false, ...tally(0) }; }
  let endedAt: number | null = null;
  const settled = run.done.then((value) => ({ ok: true as const, value }), (error: unknown) => ({ ok: false as const, error }));
  void settled.then(() => { endedAt ??= clock.now(); });
  const aborted = new Promise<'abort'>((resolve) => {
    if (!o.signal) return;
    if (o.signal.aborted) resolve('abort');
    else o.signal.addEventListener('abort', () => resolve('abort'), { once: true });
  });
  const stopAndWait = async () => { try { await run.stop(); } catch { /* done settles regardless */ } await settled; };

  // the charges made and not yet answered, by block
  let issued = 1;
  const pending = new Map<number, Promise<Answer>>();
  /** When each block's charge was made, on the render's clock. */
  const issuedAt = new Map<number, number>();
  /** When each block's charge was made, on the real monotonic clock (how long a charge waits is real time). */
  const issuedReal = new Map<number, number>();
  let refused: string | null = null, fault: unknown = null, faultSet = false;
  const take = (a: Answer) => {
    pending.delete(a.n);
    if ('error' in a) { if (!faultSet) { fault = a.error; faultSet = true; } return; }
    o.onBlock?.({ block: a.n, atMs: issuedAt.get(a.n) ?? beganAt(a.n), ok: a.c.ok, microCredits: a.c.ok ? a.c.microCredits : 0 });
    if (a.c.ok) { blocks += 1; cost += a.c.microCredits; } else refused ??= a.c.message;
  };
  const beganAt = (n: number) => (n - 1) * o.blockMs;
  const issueUpTo = (n: number) => {
    while (issued < n) {
      const k = ++issued;
      issuedAt.set(k, clock.now() - t0);
      issuedReal.set(k, monotonicClock.now());
      pending.set(k, o.charge(k).then((ch): Answer => ({ n: k, c: ch }), (error: unknown): Answer => ({ n: k, error })));
    }
  };
  /**
   * Waits for every charge still out and takes its answer; with `limitMs` (real time), no longer than that: after a
   * stop for a database that does not answer, a charge that never comes back must not hold the render's result.
   */
  const drain = async (limitMs?: number) => {
    const limit = limitMs === undefined ? null : monotonicClock.sleep(limitMs);
    try {
      while (pending.size) {
        const a = await Promise.race([Promise.race(pending.values()), ...(limit ? [limit.promise.then(() => null)] : [])]);
        if (a === null) return;
        take(a);
      }
    } finally { limit?.cancel(); }
  };
  /** How long a stop waits for charges still out. */
  const STOP_DRAIN_MS = 10_000;
  const asked = new Set<number>();
  const elapsed = () => clock.now() - t0;

  for (;;) {
    // the next moment the clock must act: the next block's start; on the real clock, a waiting charge's grace or its
    // last moment
    const wait = clock.sleep(issued * o.blockMs - elapsed());
    const oldest = pending.size ? Math.min(...pending.keys()) : null;
    let realAt = Infinity;
    if (oldest !== null) {
      if (o.canCover && !asked.has(oldest)) realAt = Math.min(realAt, issuedReal.get(oldest)! + graceMs);
      if (o.maxUnpaidMs !== undefined) realAt = Math.min(realAt, issuedReal.get(oldest)! + o.maxUnpaidMs);
    }
    const realWait = realAt === Infinity ? null : monotonicClock.sleep(realAt - monotonicClock.now());
    const next = await Promise.race([
      settled.then((r) => ({ t: 'end' as const, r })),
      wait.promise.then(() => ({ t: 'tick' as const })),
      ...(realWait ? [realWait.promise.then(() => ({ t: 'waited' as const }))] : []),
      aborted.then(() => ({ t: 'abort' as const })),
      ...(pending.size ? [Promise.race(pending.values()).then((a) => ({ t: 'answer' as const, a }))] : []),
    ]);
    wait.cancel();
    realWait?.cancel();
    if (next.t === 'answer') take(next.a);
    if (next.t === 'abort') {
      await stopAndWait();
      await drain(STOP_DRAIN_MS);
      return { kind: 'failed', error: new Error('aborted'), aborted: true, ...tally((endedAt ?? clock.now()) - t0) };
    }
    if (next.t === 'tick') {
      // a render that ends at the very instant a block begins has not used that block: let an end that came with the
      // same tick be seen first
      for (let i = 0; i < 16 && endedAt === null; i++) await Promise.resolve();
    }
    if (next.t === 'end' || (next.t === 'tick' && endedAt !== null)) {
      const r = next.t === 'end' ? next.r : await settled;
      // every block begun before the end is charged: up to ceil(running time / block)
      const runningMs = (endedAt ?? clock.now()) - t0;
      issueUpTo(Math.max(1, Math.ceil(runningMs / o.blockMs)));
      await drain();
      if (faultSet) return { kind: 'failed', error: fault, aborted: false, ...tally(runningMs) };
      if (refused !== null) return { kind: 'credits', message: refused, ...tally(runningMs) };
      return r.ok ? { kind: 'done', value: r.value, ...tally(runningMs) } : { kind: 'failed', error: r.error, aborted: false, ...tally(runningMs) };
    }
    if (faultSet || refused !== null) {
      await stopAndWait();
      await drain(STOP_DRAIN_MS);
      const runningMs = (endedAt ?? clock.now()) - t0;
      if (faultSet) return { kind: 'failed', error: fault, aborted: false, ...tally(runningMs) };
      return { kind: 'credits', message: refused!, ...tally(runningMs) };
    }
    // every block whose time has begun is charged now (more than one if the clock woke late)
    issueUpTo(Math.floor(elapsed() / o.blockMs) + 1);
    // a charge unanswered for too long (real time): ask the balance, or give up
    const first = pending.size ? Math.min(...pending.keys()) : null;
    if (first !== null) {
      const waited = monotonicClock.now() - issuedReal.get(first)!;
      let stopWith: BlockOutcome<T> | null = null;
      if (o.maxUnpaidMs !== undefined && waited >= o.maxUnpaidMs) {
        stopWith = { kind: 'failed', error: new Error(`the charge of block ${first} was not confirmed within ${Math.round(waited)} ms (the database is slow or down); the render was stopped so as not to run unpaid`), aborted: false, ...tally(0) };
      } else if (o.canCover && waited >= graceMs && !asked.has(first)) {
        asked.add(first);
        const limit = monotonicClock.sleep(graceMs * 10);
        const ans = await Promise.race([
          o.canCover([...pending.keys()].sort((a, b) => a - b)).then((ok) => ({ ok }), (error: unknown) => ({ error })),
          limit.promise.then(() => ({ error: new Error(`the balance could not be read within ${graceMs * 10} ms`) })),
        ]);
        limit.cancel();
        if ('error' in ans) stopWith = { kind: 'failed', error: new Error(`the charge of block ${first} is waiting and ${String((ans.error as Error)?.message ?? ans.error)}; the render was stopped so as not to run unpaid`), aborted: false, ...tally(0) };
        else if (!ans.ok) stopWith = { kind: 'credits', message: `the balance does not cover block ${first} of rendering`, ...tally(0) };
      }
      if (stopWith) {
        await stopAndWait();
        await drain(STOP_DRAIN_MS);
        const runningMs = (endedAt ?? clock.now()) - t0;
        if (faultSet && stopWith.kind !== 'failed') return { kind: 'failed', error: fault, aborted: false, ...tally(runningMs) };
        if (stopWith.kind === 'credits') return { kind: 'credits', message: refused ?? stopWith.message, ...tally(runningMs) };
        return { ...stopWith, ...tally(runningMs) };
      }
    }
  }
}
