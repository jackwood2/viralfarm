// REQ-TECH-64: work that must run on a schedule (ending run-out leases, the stuck-job backstop, alert
// delivery) is run by one scheduler, each task at its own configured interval, and each run records
// that it ran and what it did. The health report flags any task that has not run within twice its
// interval. One task failing does not stop the others.
//
// RTM: each task runs at its interval and records its run; a task that throws does not stop the
// others; a task not run for twice its interval is flagged.
//
// Time is a virtual clock (tests/helpers/ops-db.ts): the scheduler's sleeps move it on at once, so ten
// minutes of schedule take a moment. On a virtual clock run() is given `stepped: true` (one loop for all tasks: loops of
// their own would each move the one shared clock); the independent loops production uses are proven on the real
// clock in tests/ops-scheduler-independent.spec.ts. The real tasks (lib/jobs' expireLeases and sweepStaleJobs, and
// deliverAlerts) are run on seeded jobs, with the database's own clock as in production.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import pg from 'pg';
import { createLedgerTestDb, makeCreator, ledgerTestConfig, type LedgerTestDb } from './helpers/ledger-db';
import { FakeClock, jobsTestConfig, newJob, workerStep } from './helpers/jobs-db';
import { VirtualClock, opsTestConfig, startHookServer, taskRuns, codeAs, type HookServer } from './helpers/ops-db';
import { readJob } from '../lib/jobs';
import { createScheduler, runScheduler, opsTasks, health, realClock, type ScheduledTask } from '../lib/ops';

let t: LedgerTestDb;
let hook: HookServer;
beforeAll(async () => {
  t = await createLedgerTestDb('tech64', { poolSize: 10 });
  hook = await startHookServer();
});
afterAll(async () => {
  await hook?.close();
  await t?.drop();
});

const counting = (name: string, intervalSeconds: number, counts: Record<string, number>): ScheduledTask => ({
  name,
  intervalSeconds,
  run: async () => {
    counts[name] = (counts[name] ?? 0) + 1;
    return { ran: counts[name], note_dropped: 'text is dropped' as unknown as number };
  },
});

async function runsOf(task: string) {
  return (await taskRuns(t.pool)).filter((r) => r.task === task);
}

describe('REQ-TECH-64: the scheduler', () => {
  it('runs each task at its own interval and records every run', async () => {
    const t0 = new Date(Date.UTC(2031, 0, 1, 0, 0, 0));
    const controller = new AbortController();
    const clock = new VirtualClock(t0, { until: new Date(t0.getTime() + 600_000), controller });
    const counts: Record<string, number> = {};
    await runScheduler(t.pool, [counting('every_15s', 15, counts), counting('every_60s', 60, counts), counting('every_120s', 120, counts)], {
      clock, signal: controller.signal, schedulerId: 'sched-a', stepped: true,
    });
    // Ten minutes: runs at 0, 15, ..., 585; at 0, 60, ..., 540; at 0, 120, ..., 480.
    expect(counts).toEqual({ every_15s: 40, every_60s: 10, every_120s: 5 });
    for (const [task, every, n] of [['every_15s', 15, 40], ['every_60s', 60, 10], ['every_120s', 120, 5]] as const) {
      const rows = await runsOf(task);
      expect(rows).toHaveLength(n);
      expect(rows.map((r) => r.started_at.getTime() - t0.getTime())).toEqual(Array.from({ length: n }, (_, i) => i * every * 1000));
      for (const [i, r] of rows.entries()) {
        expect(r).toMatchObject({ ok: true, error: null, scheduler_id: 'sched-a' });
        // What it did, as counts; text is dropped.
        expect(r.summary).toEqual({ ran: i + 1 });
      }
    }
    // It slept between runs rather than spinning: one sleep per wake-up, each to the next due task.
    expect(Math.min(...clock.sleeps)).toBe(15_000);
  });

  it('a task that throws does not stop the others or the loop; its error is recorded without a credential', async () => {
    const t0 = new Date(Date.UTC(2031, 1, 1));
    const controller = new AbortController();
    const clock = new VirtualClock(t0, { until: new Date(t0.getTime() + 300_000), controller });
    const counts: Record<string, number> = {};
    let boom = 0;
    const failing: ScheduledTask = {
      name: 'throws_always',
      intervalSeconds: 60,
      run: async () => {
        boom++;
        throw new Error('could not connect to postgres://svc:hunter2-planted@db.internal:5432/x');
      },
    };
    const throwsSync: ScheduledTask = { name: 'throws_at_once', intervalSeconds: 60, run: () => { throw new TypeError('bad'); } };
    await runScheduler(t.pool, [failing, throwsSync, counting('keeps_going', 30, counts)], { clock, signal: controller.signal, stepped: true });
    expect(counts.keeps_going).toBe(10);
    expect(boom).toBe(5);
    const rows = await runsOf('throws_always');
    expect(rows).toHaveLength(5);
    for (const r of rows) {
      expect(r.ok).toBe(false);
      expect(r.error).toMatch(/^Error: /);
      expect(r.error).not.toContain('hunter2');
    }
    expect((await runsOf('throws_at_once')).map((r) => r.error)).toEqual(Array(5).fill('TypeError: bad'));
    expect((await runsOf('keeps_going')).every((r) => r.ok)).toBe(true);
    // A task that only ever fails has no successful run, so the health report flags it.
    const h = await health(t.pool, { now: clock.now(), config: opsTestConfig(), tasks: [{ name: 'throws_always', intervalSeconds: 60 }, { name: 'keeps_going', intervalSeconds: 30 }] });
    expect(h.scheduler.find((s) => s.task === 'throws_always')).toMatchObject({ overdue: true, lastOkAt: null });
    expect(h.scheduler.find((s) => s.task === 'throws_always')!.lastError).toMatch(/^Error: /);
    expect(h.scheduler.find((s) => s.task === 'keeps_going')!.overdue).toBe(false);
  });

  it('a task that hangs is recorded as timed out and does not hold up the others; it is not started again while it runs', async () => {
    const t0 = new Date(Date.UTC(2031, 2, 1));
    const controller = new AbortController();
    const clock = new VirtualClock(t0, { until: new Date(t0.getTime() + 120_000), controller });
    let release!: () => void;
    let started = 0;
    const hang: ScheduledTask = {
      name: 'hangs',
      intervalSeconds: 10,
      timeoutSeconds: 0.2,
      run: () => {
        started++;
        return new Promise<void>((r) => (release = r));
      },
    };
    const counts: Record<string, number> = {};
    await runScheduler(t.pool, [hang, counting('beside_the_hang', 20, counts)], { clock, signal: controller.signal, stepped: true });
    expect(started).toBe(1);
    expect(counts.beside_the_hang).toBe(6);
    expect((await runsOf('hangs')).map((r) => [r.ok, r.error])).toEqual([[false, 'TimeoutError: still running after 0.2 s']]);
    release();
  });

  it('flags a task not run for twice its interval, and not before', async () => {
    const t0 = new Date(Date.UTC(2031, 3, 1));
    const s = createScheduler(t.pool, [counting('flag_me', 60, {})], { clock: new VirtualClock(t0), signal: new AbortController().signal });
    await s.tick();
    const at = (sec: number) => health(t.pool, { now: new Date(t0.getTime() + sec * 1000), config: opsTestConfig(), tasks: [{ name: 'flag_me', intervalSeconds: 60 }] });
    expect((await at(119)).scheduler[0]).toMatchObject({ task: 'flag_me', overdue: false, lastOkAt: t0, lastRunAt: t0 });
    expect((await at(119)).flags).not.toContain('task_overdue:flag_me');
    expect((await at(121)).scheduler[0].overdue).toBe(true);
    expect((await at(121)).flags).toContain('task_overdue:flag_me');
  });

  it('two schedulers at once never run the same task at the same moment', async () => {
    let running = 0;
    let most = 0;
    let runs = 0;
    let open!: () => void;
    const gate = new Promise<void>((r) => (open = r));
    const task = (): ScheduledTask => ({
      name: 'only_one_at_a_time',
      intervalSeconds: 60,
      run: async () => {
        runs++;
        running++;
        most = Math.max(most, running);
        await gate;
        running--;
        return { ok: true };
      },
    });
    const a = createScheduler(t.pool, [task()], { clock: realClock, signal: new AbortController().signal, schedulerId: 'sched-1' });
    const b = createScheduler(t.pool, [task()], { clock: realClock, signal: new AbortController().signal, schedulerId: 'sched-2' });
    const first = a.tick();
    await new Promise((r) => setTimeout(r, 100));
    const second = await b.tick();
    expect(second).toEqual([{ task: 'only_one_at_a_time', outcome: 'busy' }]);
    open();
    expect((await first)[0].outcome).toBe('ok');
    expect(runs).toBe(1);
    expect(most).toBe(1);
    expect((await runsOf('only_one_at_a_time')).map((r) => r.scheduler_id)).toEqual(['sched-1']);
    // The scheduler that found it busy waits a full interval before trying again (the task ran).
    expect(await b.tick()).toEqual([]);
    // Once the first has finished, the lock is free again for anyone.
    const c = createScheduler(t.pool, [task()], { clock: realClock, signal: new AbortController().signal, schedulerId: 'sched-3' });
    expect((await c.tick())[0].outcome).toBe('ok');
  });

  it('runs the three real tasks: ending run-out leases, the stuck-job backstop and alert delivery', async () => {
    const config = jobsTestConfig({ leaseSeconds: 60, maxConcurrentJobs: 10 });
    const { channelIds } = await makeCreator(t.pool, { autopilotCap: 10_000 });
    const real = Date.now();
    // Stuck for the backstop: a timeline reservation opened two hours ago, the job queued after a failure.
    const c1 = new FakeClock(new Date(real - 2 * 3600_000));
    const stuck = await newJob(t.pool, channelIds[0], c1);
    await workerStep(t.pool, { workerId: 'w1', clock: c1, config, onlyJobId: stuck.id, behaviour: () => ({ do: 'finish' }) });
    await workerStep(t.pool, { workerId: 'w1', clock: c1, config, onlyJobId: stuck.id, behaviour: () => ({ do: 'fail' }) });
    // A lease that ran out nine minutes ago.
    const c2 = new FakeClock(new Date(real - 600_000));
    const lapsed = await newJob(t.pool, channelIds[0], c2);
    await workerStep(t.pool, { workerId: 'w2', clock: c2, config, onlyJobId: lapsed.id, behaviour: () => ({ do: 'stall' }) });

    const ops = opsTestConfig();
    const tasks = opsTasks(t.pool, { ops, jobs: config, ledger: ledgerTestConfig({ reservationMaxAgeSeconds: 3600 }), webhookUrl: hook.url });
    expect(tasks.map((x) => [x.name, x.intervalSeconds])).toEqual([
      ['expire_leases', ops.intervals.expire_leases], ['sweep_stale_jobs', ops.intervals.sweep_stale_jobs], ['deliver_alerts', ops.intervals.deliver_alerts],
    ]);
    const out = await createScheduler(t.pool, tasks, { signal: new AbortController().signal }).tick();
    expect(out.map((o) => [o.task, o.outcome])).toEqual([['expire_leases', 'ok'], ['sweep_stale_jobs', 'ok'], ['deliver_alerts', 'ok']]);
    expect((await readJob(t.pool, lapsed.id))!.state).toBe('queued');
    expect((await readJob(t.pool, stuck.id))!.state).toBe('failed');
    expect((await runsOf('expire_leases')).at(-1)!.summary).toEqual({ requeued: 1, failed: 0, woken: 0 });
    expect((await runsOf('sweep_stale_jobs')).at(-1)!.summary).toEqual({ failedJobs: 1, skippedJobs: 0, errors: 0, releasedOperations: 0 });
    expect((await runsOf('deliver_alerts')).at(-1)!.summary).toMatchObject({ configured: true, busy: false, failed: 0 });
    // The backstop's alert may have been written after that delivery run started; the next delivers it.
    await createScheduler(t.pool, tasks.filter((x) => x.name === 'deliver_alerts'), { signal: new AbortController().signal }).tick();
    const h = await health(t.pool, { config: ops, alertDeliveryConfigured: true });
    expect(h.alerts.undelivered).toBe(0);
    expect(h.scheduler.map((s) => [s.task, s.overdue])).toEqual([['expire_leases', false], ['sweep_stale_jobs', false], ['deliver_alerts', false]]);
    expect(hook.received.some((r) => (r.body as { kind: string }).kind === 'reservation_max_age')).toBe(true);
  });

  it('a heartbeat is never rewritten, and is the team\'s only', async () => {
    const code = (sql: string) => t.pool.query(sql).then(() => 'ok', (e) => e.code);
    expect(await code(`update ops_task_runs set ok = true, error = null`)).toBe('42501');
    expect(await code(`insert into ops_task_runs (task, scheduler_id, started_at, finished_at, ok, error) values ('x', 's', now(), now() - interval '1 s', true, null)`)).toBe('23514');
    expect(await code(`insert into ops_task_runs (task, scheduler_id, started_at, finished_at, ok, error) values ('x', 's', now(), now(), false, null)`)).toBe('23514');
    for (const setup of ['legacy', 'current'] as const) {
      const db = await createLedgerTestDb(`tech64${setup}`, { supabaseDefaults: setup, poolSize: 2 });
      try {
        const { userId } = await makeCreator(db.pool, {});
        for (const role of ['authenticated', 'anon'] as const) {
          expect(await codeAs(db, role, 'select * from public.ops_task_runs', [], userId)).toBe('42501');
          expect(await codeAs(db, role, `insert into public.ops_task_runs (task, scheduler_id, started_at, finished_at, ok) values ('x', 's', now(), now(), true)`, [], userId)).toBe('42501');
        }
      } finally {
        await db.drop();
      }
    }
  });

  it('refuses a task list it cannot run', () => {
    const signal = new AbortController().signal;
    expect(() => createScheduler(t.pool, [counting('Bad Name', 10, {})], { signal })).toThrow(/task name/);
    expect(() => createScheduler(t.pool, [counting('twice', 10, {}), counting('twice', 20, {})], { signal })).toThrow(/twice/);
    expect(() => createScheduler(t.pool, [counting('no_interval', 0, {})], { signal })).toThrow(/interval/);
  });

  // The phase-3 Verifier's recorded risk: on a pool of 3, the three real tasks each held a connection for
  // their lock and waited for ever for another. The scheduler now refuses, at start, a pool that cannot
  // hold every task's lock and work at once, saying how many connections it needs.
  it('refuses, at start, a pool too small for its tasks to run side by side, and says how many it needs', async () => {
    const signal = new AbortController().signal;
    const pool = (max: number) => {
      const p = new pg.Pool({ connectionString: t.url, max });
      p.on('error', () => {});
      return p;
    };
    const ops = opsTestConfig();
    const config = jobsTestConfig({ leaseSeconds: 60, maxConcurrentJobs: 10 });
    const small = pool(3);
    try {
      // expire_leases and sweep_stale_jobs use one connection at a time, deliver_alerts two; each run holds
      // one more for its lock, and a timed-out run's heartbeat needs one: 2 + 2 + 3 + 1 = 8.
      expect(() => createScheduler(small, opsTasks(small, { ops, jobs: config, webhookUrl: undefined }), { signal })).toThrow(/needs 8 .*has 3/);
      expect(() => createScheduler(small, [counting('one', 10, {})], { signal })).not.toThrow(); // 1 + 1 + 1 = 3
      expect(() => createScheduler(small, [{ ...counting('hungry', 10, {}), connections: 2 }], { signal })).toThrow(/needs 4/);
      expect(() => createScheduler(small, [{ ...counting('bad', 10, {}), connections: 0 }], { signal })).toThrow(/connections/);
    } finally {
      await small.end();
    }
    const enough = pool(8);
    try {
      const out = await createScheduler(enough, opsTasks(enough, { ops, jobs: config, ledger: ledgerTestConfig(), webhookUrl: undefined }), { signal, timeoutSeconds: 30 }).tick();
      expect(out.map((o) => o.outcome)).toEqual(['ok', 'ok', 'ok']);
    } finally {
      await enough.end();
    }
  });
});
