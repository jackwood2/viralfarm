// REQ-TECH-46: a worker claims a job's next stage and holds it on a lease of LEASE_SECONDS, which it
// renews while it works. A lease not renewed runs out and the stage can be claimed again. Two
// workers can never hold the same job at once.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type pg from 'pg';
import { createLedgerTestDb, makeCreator, allAtOnce, type LedgerTestDb } from './helpers/ledger-db';
import { FakeClock, jobsTestConfig, newJob, flatWorstCase } from './helpers/jobs-db';
import { claimNextStage, renewLease, readJob, loadJobsConfig } from '../lib/jobs';

let t: LedgerTestDb;
beforeAll(async () => (t = await createLedgerTestDb('tech46')));
afterAll(async () => t?.drop());

const config = jobsTestConfig({ leaseSeconds: 60, maxConcurrentJobs: 10 });

describe('REQ-TECH-46 claiming a stage on a lease', () => {
  it('LEASE_SECONDS is a config constant read from the environment', () => {
    expect(loadJobsConfig({ LEASE_SECONDS: '45' }).leaseSeconds).toBe(45);
    expect(loadJobsConfig({}).leaseSeconds).toBeGreaterThan(0);
    expect(() => loadJobsConfig({ LEASE_SECONDS: 'a while' })).toThrow();
  });

  it('many workers on separate connections claim one job at once: exactly one gets it', async () => {
    const { channelIds } = await makeCreator(t.pool, { autopilotCap: 10_000 });
    const clock = new FakeClock();
    for (let round = 0; round < 5; round++) {
      const job = await newJob(t.pool, channelIds[0], clock);
      const conns: pg.Client[] = await Promise.all(Array.from({ length: 8 }, () => t.connect()));
      try {
        const claims = await allAtOnce(8, async (i, ready) => {
          await ready;
          return claimNextStage(conns[i], { workerId: `w${i}`, now: clock.now(), worstCaseMicros: flatWorstCase(), onlyJobId: job.id }, config);
        });
        const got = claims.filter((c) => c !== null);
        expect(got).toHaveLength(1);
        const j = await readJob(t.pool, job.id);
        expect(j).toMatchObject({ state: 'running', leaseHolder: got[0]!.workerId, fence: 1, attemptsAtStage: 1 });
      } finally {
        await Promise.all(conns.map((c) => c.end()));
      }
    }
  });

  it('renewing keeps the job; after the holder stops renewing the lease runs out and another worker claims', async () => {
    const { channelIds } = await makeCreator(t.pool, { autopilotCap: 10_000 });
    const clock = new FakeClock();
    const job = await newJob(t.pool, channelIds[0], clock);
    const claim = (w: string) =>
      claimNextStage(t.pool, { workerId: w, now: clock.now(), worstCaseMicros: flatWorstCase(), onlyJobId: job.id }, config);

    const first = await claim('holder');
    expect(first).toMatchObject({ stage: 'screen', attempt: 1, fence: 1 });

    // The holder renews every 40 s for four minutes: nobody else can claim, though the first lease
    // would long have run out.
    for (let i = 0; i < 6; i++) {
      clock.advance(40);
      const r = await renewLease(t.pool, { jobId: job.id, fence: first!.fence, now: clock.now() }, config);
      expect(r).toMatchObject({ ok: true });
      expect(await claim('other')).toBeNull();
    }
    expect((await readJob(t.pool, job.id))!.leaseExpiresAt!.getTime()).toBe(clock.now().getTime() + 60_000);

    // It stops renewing. Just before the end, still held; just after, another worker claims.
    clock.advance(59);
    expect(await claim('other')).toBeNull();
    clock.advance(2);
    const second = await claim('other');
    expect(second).toMatchObject({ stage: 'screen', attempt: 2, fence: 2, workerId: 'other' });

    // The first holder has lost it: its renewal is refused and changes nothing.
    const late = await renewLease(t.pool, { jobId: job.id, fence: first!.fence, now: clock.now() }, config);
    expect(late).toEqual({ ok: false, reason: 'not_current' });
    expect(await readJob(t.pool, job.id)).toMatchObject({ leaseHolder: 'other', fence: 2 });
    const attempts = await t.pool.query(`select attempt_no, worker, outcome from job_attempts where job_id = $1 order by attempt_no`, [job.id]);
    expect(attempts.rows).toEqual([
      { attempt_no: 1, worker: 'holder', outcome: 'lease_expired' },
      { attempt_no: 2, worker: 'other', outcome: null },
    ]);
  });

  it('a renewal after the lease has run out is refused even if nobody has claimed yet', async () => {
    const { channelIds } = await makeCreator(t.pool, { autopilotCap: 10_000 });
    const clock = new FakeClock();
    const job = await newJob(t.pool, channelIds[0], clock);
    const c = await claimNextStage(t.pool, { workerId: 'w', now: clock.now(), worstCaseMicros: flatWorstCase(), onlyJobId: job.id }, config);
    clock.advance(61);
    expect(await renewLease(t.pool, { jobId: job.id, fence: c!.fence, now: clock.now() }, config)).toEqual({ ok: false, reason: 'not_current' });
  });

  it('the database refuses a second open attempt for one job', async () => {
    const { channelIds } = await makeCreator(t.pool, { autopilotCap: 10_000 });
    const clock = new FakeClock();
    const job = await newJob(t.pool, channelIds[0], clock);
    await claimNextStage(t.pool, { workerId: 'w', now: clock.now(), worstCaseMicros: flatWorstCase(), onlyJobId: job.id }, config);
    await expect(
      t.pool.query(`insert into job_attempts (job_id, stage, attempt_no, fence, worker, claimed_at) values ($1, 'screen', 2, 99, 'x', now())`, [job.id]),
    ).rejects.toMatchObject({ code: '23505' });
  });
});
