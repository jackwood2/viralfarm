// REQ-TECH-61: a health report, from one call, gives: the number of jobs in each state; the age of the
// oldest queued job; jobs marked running whose lease has run out; jobs waiting for budget; reservations
// open longer than a threshold; any stored total that disagrees with the ledger (REQ-TECH-28); alerts
// not yet delivered; the share of jobs that failed in the last hour and day; and provider cost in the
// period split into what was charged to caps and what ViralFarm bore.
//
// RTM: on a database seeded with jobs in every state, a stuck lease, a waiting job, an old reservation
// and undelivered alerts, the health report returns each figure exactly.
//
// Seeded through lib/jobs and lib/ledger (the fake workers of tests/helpers/jobs-db.ts), not by hand,
// except where noted: the one stored-total disagreement is made by a direct UPDATE, as only a fault
// could make it. Each expected figure is written out from what was seeded, and the money is also
// checked against an independent sum over the cost log.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createLedgerTestDb, makeCreator, type LedgerTestDb } from './helpers/ledger-db';
import { FakeClock, jobsTestConfig, newJob, workerStep, runToEnd } from './helpers/jobs-db';
import { opsTestConfig, startHookServer, VirtualClock, codeAs, type HookServer } from './helpers/ops-db';
import { raiseAlert } from '../lib/ledger';
import { health, deliverAlerts, createScheduler, type HealthReport } from '../lib/ops';

let t: LedgerTestDb;
let hook: HookServer;
const config = jobsTestConfig({ leaseSeconds: 60, maxConcurrentJobs: 10 });
const longLease = jobsTestConfig({ leaseSeconds: 3600, maxConcurrentJobs: 10 });
const ops = opsTestConfig({ openReservationWarnSeconds: 3600 });
const ids: Record<string, string> = {};
let H: Date;
let report: HealthReport;
let stuckLeaseExpiresAt: Date;
let oldReservationOpenedAt: Date;
let oldJobCreatedAt: Date;

beforeAll(async () => {
  t = await createLedgerTestDb('tech61', { poolSize: 8 });
  hook = await startHookServer();
  const real = Date.now();
  const at = (secondsAgo: number) => new FakeClock(new Date(real - secondsAgo * 1000));
  const finish = () => ({ do: 'finish' as const, costCredits: 5 });

  // An old reservation: a job three hours old whose timeline (charged, 50 credits reserved) failed
  // once; it is queued again with its reservation still open (REQ-TECH-23).
  const a = await makeCreator(t.pool, { autopilotCap: 100_000, manualCap: 100_000 });
  const ch = a.channelIds[0];
  const c7 = at(3 * 3600);
  const j7 = await newJob(t.pool, ch, c7);
  ids.old = j7.id;
  oldJobCreatedAt = j7.createdAt;
  await workerStep(t.pool, { workerId: 'w7', clock: c7, config, onlyJobId: j7.id, behaviour: finish });
  await workerStep(t.pool, { workerId: 'w7', clock: c7, config, onlyJobId: j7.id, behaviour: () => ({ do: 'fail', costCredits: 2 }) });
  oldReservationOpenedAt = c7.now();

  // done, failed (three failures at screen), refused, waiting for approval (manual, after its timeline).
  const now = () => new FakeClock(new Date());
  const j1 = await newJob(t.pool, ch, now());
  ids.done = j1.id;
  await runToEnd(t.pool, j1.id, now(), config);
  const j2 = await newJob(t.pool, ch, now());
  ids.failed = j2.id;
  for (let i = 0; i < 3; i++) await workerStep(t.pool, { workerId: `w2-${i}`, clock: now(), config, onlyJobId: j2.id, behaviour: () => ({ do: 'fail', costCredits: 1 }) });
  const j3 = await newJob(t.pool, ch, now());
  ids.refused = j3.id;
  await workerStep(t.pool, { workerId: 'w3', clock: now(), config, onlyJobId: j3.id, behaviour: () => ({ do: 'refuse', reason: 'not allowed' }) });
  const j4 = await newJob(t.pool, ch, now(), { flow: 'manual' });
  ids.approval = j4.id;
  for (let i = 0; i < 2; i++) await workerStep(t.pool, { workerId: 'w4', clock: now(), config, onlyJobId: j4.id, behaviour: finish });

  // Waiting for budget: another creator, autopilot cap 10 credits; the timeline's worst case is 50.
  const b = await makeCreator(t.pool, { autopilotCap: 10 });
  const j5 = await newJob(t.pool, b.channelIds[0], now());
  ids.waiting = j5.id;
  await workerStep(t.pool, { workerId: 'w5', clock: now(), config, onlyJobId: j5.id, behaviour: finish });
  const blocked = await workerStep(t.pool, { workerId: 'w5', clock: now(), config, onlyJobId: j5.id, behaviour: finish });
  expect(blocked.claim).toBeNull();

  // A plain queued job, never claimed.
  const j6 = await newJob(t.pool, ch, now());
  ids.queued = j6.id;

  // Running with a live lease (an hour long), then running with a lease that ran out nine minutes ago.
  // The stuck one is claimed last, ten minutes in the past: a claim expires every run-out lease first.
  const j9 = await newJob(t.pool, ch, now());
  ids.live = j9.id;
  await workerStep(t.pool, { workerId: 'w9', clock: now(), config: longLease, onlyJobId: j9.id, behaviour: () => ({ do: 'stall' }) });
  const c8 = at(600);
  const j8 = await newJob(t.pool, ch, c8);
  ids.stuck = j8.id;
  const s8 = await workerStep(t.pool, { workerId: 'w8', clock: c8, config, onlyJobId: j8.id, behaviour: () => ({ do: 'stall' }) });
  stuckLeaseExpiresAt = s8.claim!.leaseExpiresAt;

  // Alerts: everything so far is delivered, then two more are written and not delivered.
  const d = await deliverAlerts(t.pool, { webhookUrl: hook.url, config: ops });
  expect(d.undelivered).toBe(0);
  await raiseAlert(t.pool, { kind: 'sweep_error', detail: { message: 'one' } });
  await raiseAlert(t.pool, { kind: 'sweep_error', detail: { message: 'two' } });

  // A scheduler heartbeat: 'fresh' ran a minute ago (interval 60 s); 'stale' last ran ok 10 minutes
  // ago (interval 60 s, so overdue); 'never' has not run.
  const vclock = new VirtualClock(new Date(Date.now() - 600_000));
  const s = createScheduler(t.pool, [{ name: 'stale', intervalSeconds: 60, run: async () => ({ n: 1 }) }], { clock: vclock, signal: new AbortController().signal });
  await s.tick();
  const f = createScheduler(t.pool, [{ name: 'fresh', intervalSeconds: 60, run: async () => ({ n: 1 }) }], { clock: new VirtualClock(new Date(Date.now() - 60_000)), signal: new AbortController().signal });
  await f.tick();

  H = new Date(Date.now() + 1000);
  report = await health(t.pool, {
    now: H,
    config: ops,
    alertDeliveryConfigured: true,
    tasks: [{ name: 'fresh', intervalSeconds: 60 }, { name: 'stale', intervalSeconds: 60 }, { name: 'never', intervalSeconds: 60 }],
  });
});
afterAll(async () => {
  await hook?.close();
  await t?.drop();
});

describe('REQ-TECH-61: the health report', () => {
  it('counts the jobs in each state', () => {
    // queued: the old one, the waiting one, the plain one; running: the live and the stuck.
    expect(report.jobsByState).toEqual({ queued: 3, running: 2, waiting_approval: 1, done: 1, failed: 1, refused: 1 });
  });

  it('gives the age of the oldest queued job', () => {
    expect(report.oldestQueued).toEqual({
      jobId: ids.old, createdAt: oldJobCreatedAt, waitingForBudget: false,
      ageSeconds: Math.floor((H.getTime() - oldJobCreatedAt.getTime()) / 1000),
    });
    expect(report.oldestQueued!.ageSeconds).toBeGreaterThanOrEqual(3 * 3600);
    expect(report.oldestClaimable?.jobId).toBe(ids.old);
  });

  it('lists the job marked running whose lease has run out, and not the live one', () => {
    expect(report.expiredLeases.count).toBe(1);
    expect(report.expiredLeases.jobs).toEqual([
      { jobId: ids.stuck, stage: 'screen', leaseExpiresAt: stuckLeaseExpiresAt, overdueSeconds: Math.floor((H.getTime() - stuckLeaseExpiresAt.getTime()) / 1000) },
    ]);
    expect(report.flags).toContain('expired_leases');
  });

  it('lists the job waiting for budget with its shortfall', () => {
    expect(report.waitingForBudget.count).toBe(1);
    expect(report.waitingForBudget.jobs).toHaveLength(1);
    expect(report.waitingForBudget.jobs[0]).toMatchObject({ jobId: ids.waiting, shortfallCredits: 40 });
  });

  it('lists reservations open longer than the threshold, and only those', () => {
    expect(report.oldOpenReservations.thresholdSeconds).toBe(3600);
    expect(report.oldOpenReservations.count).toBe(1);
    expect(report.oldOpenReservations.reservations).toEqual([
      expect.objectContaining({ jobId: ids.old, stage: 'timeline', credits: 50, openedAt: oldReservationOpenedAt }),
    ]);
    expect(report.oldOpenReservations.reservations[0].ageSeconds).toBe(Math.floor((H.getTime() - oldReservationOpenedAt.getTime()) / 1000));
  });

  it('reports no stored-total disagreement, and reports one when a stored total is wrong', async () => {
    expect(report.storedTotalMismatches).toEqual([]);
    const cap = await t.pool.query(`select cap_id, period_start::text as p from cap_periods where spent_credits > 0 order by cap_id limit 1`);
    const { cap_id, p } = cap.rows[0];
    const before = await t.pool.query(`select spent_credits, reserved_credits from cap_periods where cap_id = $1 and period_start = $2`, [cap_id, p]);
    // Only a fault (or a hand-made change) can do this.
    await t.pool.query(`update cap_periods set spent_credits = spent_credits + 7 where cap_id = $1 and period_start = $2`, [cap_id, p]);
    try {
      const h = await health(t.pool, { now: H, config: ops, alertDeliveryConfigured: true, tasks: [] });
      expect(h.storedTotalMismatches).toEqual([
        {
          capId: cap_id, periodStart: p, spentCredits: Number(before.rows[0].spent_credits) + 7, entriesCredits: Number(before.rows[0].spent_credits),
          reservedCredits: Number(before.rows[0].reserved_credits), openReservedCredits: Number(before.rows[0].reserved_credits),
        },
      ]);
      expect(h.flags).toContain('stored_total_mismatch');
    } finally {
      await t.pool.query(`update cap_periods set spent_credits = spent_credits - 7 where cap_id = $1 and period_start = $2`, [cap_id, p]);
    }
  });

  it('counts the alerts not yet delivered', async () => {
    const last = await t.pool.query(`select min(id)::int as id from alerts where kind = 'sweep_error'`);
    expect(report.alerts).toMatchObject({ deliveryConfigured: true, undelivered: 2, failingDelivery: 0 });
    expect(report.alerts.oldestUndelivered).toMatchObject({ alertId: last.rows[0].id, kind: 'sweep_error', attempts: 0, lastError: null });
    expect(report.flags).toContain('alerts_undelivered');
  });

  it('gives the share of jobs that failed in the last hour and the last day', () => {
    // Ended within the hour: done, failed, refused.
    expect(report.failures.lastHour).toEqual({ windowSeconds: 3600, ended: 3, failed: 1, share: 1 / 3 });
    expect(report.failures.lastDay).toEqual({ windowSeconds: 86400, ended: 3, failed: 1, share: 1 / 3 });
  });

  it('a failure older than the hour counts in the day only', async () => {
    const h = await health(t.pool, { now: new Date(H.getTime() + 2 * 3600 * 1000), config: ops, alertDeliveryConfigured: true, tasks: [] });
    expect(h.failures.lastHour).toEqual({ windowSeconds: 3600, ended: 0, failed: 0, share: null });
    expect(h.failures.lastDay).toEqual({ windowSeconds: 86400, ended: 3, failed: 1, share: 1 / 3 });
  });

  it('splits provider cost in the period into charged to caps and borne by ViralFarm, exactly as the cost log adds up', async () => {
    const sums = await t.pool.query(
      `select coalesce(sum(cost_micros) filter (where borne_by = 'cap'), 0)::int as cap,
              coalesce(sum(cost_micros) filter (where borne_by = 'viralfarm'), 0)::int as vf from cost_log`,
    );
    // By hand: done job: screen 5 credits (ViralFarm's) + timeline..check 5 x 5 (caps');
    // the old job: screen 5 (ViralFarm) + a failed timeline attempt 2 (ViralFarm);
    // failed job: 3 failed screens of 1 (ViralFarm); manual job: screen 5 (ViralFarm) + timeline 5 (cap);
    // waiting job: screen 5 (ViralFarm). 1 credit = 10,000 millionths.
    const cap = (25 + 5) * 10_000;
    const vf = (5 + 5 + 2 + 3 + 5 + 5) * 10_000;
    expect(sums.rows[0]).toEqual({ cap, vf });
    expect(report.providerCost).toMatchObject({
      totalMicros: cap + vf, chargedToCapMicros: cap, borneByViralfarmMicros: vf,
      totalCredits: (cap + vf) / 10_000, chargedToCapCredits: cap / 10_000, borneByViralfarmCredits: vf / 10_000,
    });
    // The period is the UTC calendar month containing `now`.
    expect(report.providerCost.from).toEqual(new Date(Date.UTC(H.getUTCFullYear(), H.getUTCMonth(), 1)));
    expect(report.providerCost.to).toEqual(new Date(Date.UTC(H.getUTCFullYear(), H.getUTCMonth() + 1, 1)));
    // A period with nothing in it.
    const empty = await health(t.pool, { now: H, config: ops, alertDeliveryConfigured: true, tasks: [], period: { from: new Date('2020-01-01'), to: new Date('2020-02-01') } });
    expect(empty.providerCost).toMatchObject({ totalMicros: 0, chargedToCapMicros: 0, borneByViralfarmMicros: 0, totalCredits: 0 });
  });

  it('flags a scheduled task with no successful run within twice its interval', () => {
    const byTask = Object.fromEntries(report.scheduler.map((s) => [s.task, s]));
    expect(byTask.fresh.overdue).toBe(false);
    expect(byTask.stale.overdue).toBe(true);
    expect(byTask.never).toMatchObject({ overdue: true, lastRunAt: null, lastOkAt: null });
    expect(report.flags).toEqual(expect.arrayContaining(['task_overdue:stale', 'task_overdue:never']));
    expect(report.flags).not.toContain('task_overdue:fresh');
    expect(report.ok).toBe(false);
  });

  it('is the team\'s only: a creator\'s session cannot read what it reads', async () => {
    for (const setup of ['legacy', 'current'] as const) {
      const db = await createLedgerTestDb(`tech61${setup}`, { supabaseDefaults: setup, poolSize: 2 });
      try {
        const { userId } = await makeCreator(db.pool, {});
        for (const sql of [
          'select * from public.ops_task_runs', 'select * from ops_private.alert_delivery_state', 'select * from public.cost_log',
          'select * from public.alerts', 'select * from public.job_attempts', 'select * from public.cap_period_total_mismatches',
        ]) {
          expect(await codeAs(db, 'authenticated', sql, [], userId), `${setup}: ${sql}`).toBe('42501');
        }
      } finally {
        await db.drop();
      }
    }
  });
});
