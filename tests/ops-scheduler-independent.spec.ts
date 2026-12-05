// docs/DECISIONS-REVIEW.md R-36 (REQ-TECH-64): each tick of the scheduler used to wait for every task it started, and
// a task may take up to its time limit (OPS_TASK_TIMEOUT_SECONDS, 300 s), so one slow file sweep held back alert
// delivery (every 15 s) and the charging of pending model calls (every 60 s) for up to five minutes. Now `run()` runs
// each task on its own loop with its own time limit: a slow, hung or failing task never delays the others.
// Real clock, short test intervals, a throwaway Postgres for the heartbeats.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createLedgerTestDb, type LedgerTestDb } from './helpers/ledger-db';
import { createScheduler, realClock, type RunOutcome, type ScheduledTask } from '../lib/ops';

let t: LedgerTestDb;
beforeAll(async () => (t = await createLedgerTestDb('opsindep', { poolSize: 10 })));
afterAll(async () => t?.drop());

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('scheduler tasks run independently (R-36)', () => {
  it('a slow task and a failing task do not hold back a fast one; the slow one is not started twice; each has its own time limit', async () => {
    const counts = { fast: 0, slow: 0, failing: 0, hung: 0 };
    let releaseHung!: () => void;
    const tasks: ScheduledTask[] = [
      { name: 'fast_alerts', intervalSeconds: 0.05, run: async () => ({ n: ++counts.fast }) },
      { name: 'slow_sweep', intervalSeconds: 0.05, timeoutSeconds: 30, run: async () => { counts.slow++; await sleep(1_500); } },
      { name: 'always_fails', intervalSeconds: 0.05, run: async () => { counts.failing++; throw new Error('boom'); } },
      { name: 'hangs', intervalSeconds: 0.05, timeoutSeconds: 0.3, run: () => { counts.hung++; return new Promise<void>((r) => (releaseHung = r)); } },
    ];
    const ac = new AbortController();
    const outcomes: RunOutcome[] = [];
    const s = createScheduler(t.pool, tasks, { clock: realClock, signal: ac.signal, onOutcome: (o) => outcomes.push(o) });
    const running = s.run();
    await sleep(1_000);
    // In one second, while the slow task is still in its first run, the fast one ran many times.
    expect(counts.slow).toBe(1);
    expect(counts.fast).toBeGreaterThanOrEqual(8);
    expect(counts.failing).toBeGreaterThanOrEqual(8);
    // The hung one hit its own 0.3 s limit, was recorded, and is not started again while it still runs.
    expect(counts.hung).toBe(1);
    expect(outcomes.filter((o) => o.task === 'hangs').map((o) => o.outcome)).toEqual(['timeout']);
    expect(outcomes.filter((o) => o.task === 'fast_alerts').every((o) => o.outcome === 'ok')).toBe(true);
    expect(outcomes.some((o) => o.task === 'always_fails' && o.outcome === 'error')).toBe(true);
    ac.abort();
    releaseHung();
    await running;
    const rows = (await t.pool.query(`select task, ok from ops_task_runs where scheduler_id = $1`, [s.id])).rows;
    expect(rows.filter((r) => r.task === 'fast_alerts').length).toBe(counts.fast);
    expect(rows.filter((r) => r.task === 'slow_sweep')).toEqual([{ task: 'slow_sweep', ok: true }]);
  }, 20_000);

  it('`stepped: true` keeps the old one-tick-at-a-time loop (for tests on a virtual clock)', async () => {
    const ac = new AbortController();
    let n = 0;
    const s = createScheduler(t.pool, [{ name: 'stepped_one', intervalSeconds: 0.05, run: async () => { n++; if (n >= 3) ac.abort(); } }], { clock: realClock, signal: ac.signal, stepped: true });
    await s.run();
    expect(n).toBe(3);
  });
});
