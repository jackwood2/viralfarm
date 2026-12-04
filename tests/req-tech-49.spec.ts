// REQ-TECH-49: a queued job can be claimed only while its creator has fewer than MAX_CONCURRENT_JOBS
// jobs running. Jobs over the limit stay queued and are served oldest first. A job in
// waiting_approval does not count as running.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type pg from 'pg';
import { createLedgerTestDb, makeCreator, allAtOnce, type LedgerTestDb } from './helpers/ledger-db';
import { FakeClock, jobsTestConfig, newJob, flatWorstCase, runToEnd, workerStep } from './helpers/jobs-db';
import { claimNextStage, readJob, finishStage } from '../lib/jobs';

let t: LedgerTestDb;
beforeAll(async () => (t = await createLedgerTestDb('tech49')));
afterAll(async () => t?.drop());

const claimAny = (db: pg.Pool | pg.Client, clock: FakeClock, config: ReturnType<typeof jobsTestConfig>, w = 'w') =>
  claimNextStage(db, { workerId: w, now: clock.now(), worstCaseMicros: flatWorstCase(10) }, config);

async function runningCount(creatorId: string) {
  return (await t.pool.query(`select count(*)::int as n from jobs where creator_id = $1 and state = 'running'`, [creatorId])).rows[0].n;
}

describe('REQ-TECH-49 the per-creator limit on running jobs', () => {
  it('with the limit at 1, a second job waits until the first ends; another creator is not held back', async () => {
    const config = jobsTestConfig({ maxConcurrentJobs: 1 });
    const clock = new FakeClock();
    const A = await makeCreator(t.pool, { autopilotCap: 10_000 });
    const B = await makeCreator(t.pool, { autopilotCap: 10_000 });
    const a1 = await newJob(t.pool, A.channelIds[0], clock);
    clock.advance(1);
    const a2 = await newJob(t.pool, A.channelIds[0], clock);
    clock.advance(1);
    const b1 = await newJob(t.pool, B.channelIds[0], clock);

    const c1 = await claimAny(t.pool, clock, config);
    expect(c1!.jobId).toBe(a1.id);
    const c2 = await claimAny(t.pool, clock, config);
    expect(c2!.jobId).toBe(b1.id); // a2 is older than b1 but A is at its limit
    expect(await claimAny(t.pool, clock, config)).toBeNull();
    expect((await readJob(t.pool, a2.id))!.state).toBe('queued');

    // a1 finishes its stage and goes back to the queue: a slot is free, and a1 (older) is served first.
    await finishStage(t.pool, { jobId: a1.id, fence: c1!.fence, stage: 'screen', resultRef: 'r', cost: { provider: 'p', unit: 'u', unitsUsed: 0, costMicros: 0 }, now: clock.now() });
    expect((await claimAny(t.pool, clock, config))!.jobId).toBe(a1.id);
    expect(await claimAny(t.pool, clock, config)).toBeNull();

    // When a1 ends, a2 is claimed.
    const fin = await t.pool.query(`select fence from jobs where id = $1`, [a1.id]);
    await finishStage(t.pool, { jobId: a1.id, fence: Number(fin.rows[0].fence), stage: 'timeline', resultRef: 'r', cost: { provider: 'p', unit: 'u', unitsUsed: 0, costMicros: 0 }, now: clock.now() });
    await runToEnd(t.pool, a1.id, clock, config);
    expect((await readJob(t.pool, a1.id))!.state).toBe('done');
    expect((await claimAny(t.pool, clock, config))!.jobId).toBe(a2.id);
  });

  it('oldest first', async () => {
    const config = jobsTestConfig({ maxConcurrentJobs: 1 });
    const clock = new FakeClock();
    const C = await makeCreator(t.pool, { autopilotCap: 10_000 });
    const ids: string[] = [];
    for (let i = 0; i < 4; i++) {
      ids.push((await newJob(t.pool, C.channelIds[0], clock)).id);
      clock.advance(1);
    }
    const order: string[] = [];
    for (let i = 0; i < 4; i++) {
      const c = await claimNextStage(t.pool, { workerId: 'w', now: clock.now(), worstCaseMicros: flatWorstCase(10) }, config);
      order.push(c!.jobId);
      // Finish the claimed stage, then run the job to its end, freeing the creator's one slot.
      await finishStage(t.pool, { jobId: c!.jobId, fence: c!.fence, stage: c!.stage, resultRef: 'r', cost: { provider: 'p', unit: 'u', unitsUsed: 0, costMicros: 0 }, now: clock.now() });
      await runToEnd(t.pool, c!.jobId, clock, config);
    }
    expect(order).toEqual(ids);
  });

  it('many workers at once never exceed the limit for one creator', async () => {
    const config = jobsTestConfig({ maxConcurrentJobs: 2 });
    const clock = new FakeClock();
    const D = await makeCreator(t.pool, { autopilotCap: 10_000 });
    const E = await makeCreator(t.pool, { autopilotCap: 10_000 });
    for (let i = 0; i < 5; i++) await newJob(t.pool, D.channelIds[0], clock);
    for (let i = 0; i < 3; i++) await newJob(t.pool, E.channelIds[0], clock);
    const conns: pg.Client[] = await Promise.all(Array.from({ length: 10 }, () => t.connect()));
    try {
      const claims = await allAtOnce(10, async (i, ready) => {
        await ready;
        return claimAny(conns[i], clock, config, `w${i}`);
      });
      expect(await runningCount(D.creatorId)).toBe(2);
      expect(await runningCount(E.creatorId)).toBe(2);
      // Only D and E have queued jobs (earlier tests' jobs all ended), so exactly 4 claims succeed.
      expect(claims.filter((c) => c !== null)).toHaveLength(4);
      const queued = await t.pool.query(`select count(*)::int as n from jobs where creator_id = $1 and state = 'queued'`, [D.creatorId]);
      expect(queued.rows[0].n).toBe(3);
    } finally {
      await Promise.all(conns.map((c) => c.end()));
    }
  });

  it('one job whose worst case cannot be had (throws, 0, not a whole number) never stops another creator\'s claim; it fails alone, with an alert', async () => {
    const config = jobsTestConfig({ maxConcurrentJobs: 5 });
    // Its own database, so the only queued jobs are this test's: the bad one first, the good one next.
    const outer = t;
    t = await createLedgerTestDb('tech49bad');
    try {
    for (const bad of [() => { throw new Error('no script to price'); }, () => 0, () => 1.5, () => Number.NaN, () => -5]) {
      const clock = new FakeClock();
      const A = await makeCreator(t.pool, { autopilotCap: 1000 });
      const B = await makeCreator(t.pool, { autopilotCap: 1000 });
      const badJob = await newJob(t.pool, A.channelIds[0], clock);
      await workerStep(t.pool, { workerId: 'w', clock, config, onlyJobId: badJob.id, behaviour: () => ({ do: 'finish' }) }); // screen: no worst case asked
      clock.advance(1);
      const good = await newJob(t.pool, B.channelIds[0], clock);
      const c = await claimNextStage(t.pool, {
        workerId: 'w', now: clock.now(), worstCaseMicros: (j) => (j.id === badJob.id ? (bad() as number) : 500_000),
      }, config);
      expect(c?.jobId).toBe(good.id);
      expect(await readJob(t.pool, badJob.id)).toMatchObject({ state: 'failed', endCode: 'internal' });
      const alerts = await t.pool.query(`select kind from alerts where job_id = $1`, [badJob.id]);
      expect(alerts.rows.map((r) => r.kind)).toContain('job_failed');
      await finishStage(t.pool, { jobId: c!.jobId, fence: c!.fence, stage: c!.stage, resultRef: 'r', cost: { provider: 'p', unit: 'u', unitsUsed: 0, costMicros: 0 }, now: clock.now() });
      await runToEnd(t.pool, good.id, clock, config);
    }
    } finally {
      await t.drop();
      t = outer;
    }
  });

  it('a job waiting for approval does not count as running', async () => {
    const config = jobsTestConfig({ maxConcurrentJobs: 1 });
    const clock = new FakeClock();
    const F = await makeCreator(t.pool, { manualCap: 10_000 });
    const waiting = await newJob(t.pool, F.channelIds[0], clock, { flow: 'manual' });
    for (let i = 0; i < 2; i++) {
      await workerStep(t.pool, { workerId: 'w', clock, config, onlyJobId: waiting.id, behaviour: () => ({ do: 'finish' }) });
    }
    expect((await readJob(t.pool, waiting.id))!.state).toBe('waiting_approval');
    const other = await newJob(t.pool, F.channelIds[0], clock, { flow: 'manual' });
    const c = await claimNextStage(t.pool, { workerId: 'w', now: clock.now(), worstCaseMicros: flatWorstCase(10), onlyJobId: other.id }, config);
    expect(c!.jobId).toBe(other.id);
  });
});
