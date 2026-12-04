// Verifier's attack on the jobs code (docs/verification/jobs-2026-12-04.md): finishStage when the
// ledger reports the stage's reservation already released, and the cost of work whose write is refused.
//
// finishStage settles inside its transaction. If settle answers `not_charged` (reservation released),
// settle has already written a cost-log row (borne by ViralFarm) and an alert, and then finishStage
// throws its private Rollback, which undoes those two rows as well as everything else.
//
// The jobs code itself only releases a live job's reservation together with ending the job, so this
// is reached when something else released it: the ledger's own backstop (sweepStaleReservations)
// called without the jobs hook, which a scheduler could call by mistake, since both are exported.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createLedgerTestDb, makeCreator, ledgerTestConfig, type LedgerTestDb } from './helpers/ledger-db';
import { FakeClock, jobsTestConfig, newJob, workerStep, flatWorstCase, usd, jobRecordedCredits } from './helpers/jobs-db';
import { claimNextStage, finishStage, readJob, sweepStaleJobs, expireLeases } from '../lib/jobs';
import { sweepStaleReservations, checkStoredTotals } from '../lib/ledger';

let t: LedgerTestDb;
beforeAll(async () => (t = await createLedgerTestDb('jvreleased')));
afterAll(async () => t?.drop());

const config = jobsTestConfig({ leaseSeconds: 60, maxConcurrentJobs: 10 });
const ledger = ledgerTestConfig({ reservationMaxAgeSeconds: 600 });
const cost = (credits: number) => ({ provider: 'fake-llm', unit: 'tokens', unitsUsed: 1234, costMicros: usd(credits) });

async function jobAtTimelineClaimed(clock: FakeClock) {
  const C = await makeCreator(t.pool, { autopilotCap: 10_000 });
  const job = await newJob(t.pool, C.channelIds[0], clock);
  await workerStep(t.pool, { workerId: 'screener', clock, config, onlyJobId: job.id, behaviour: () => ({ do: 'finish', costCredits: 1 }) });
  const claim = await claimNextStage(t.pool, { workerId: 'w1', now: clock.now(), worstCaseMicros: flatWorstCase(30), onlyJobId: job.id }, config);
  expect(claim).toMatchObject({ stage: 'timeline', attempt: 1 });
  return { job, claim: claim!, channelId: C.channelIds[0] };
}

const costRows = async (jobId: string, stage: string) =>
  (await t.pool.query(`select attempt, borne_by, cost_micros::int from cost_log where job_id = $1 and stage = $2 order by id`, [jobId, stage])).rows;

describe('jobs verify: finishing a stage whose reservation was already released', () => {
  it('FAULT: the provider cost of the finished work is not written to the cost log (REQ-TECH-24), and no alert is kept', async () => {
    const clock = new FakeClock();
    const { job, claim } = await jobAtTimelineClaimed(clock);
    // The ledger's own backstop, without the jobs hook: the reservation is released and the job's
    // spend offset, but the job itself stays `running` under its live lease.
    const swept = await sweepStaleReservations(t.pool, { now: new Date(clock.now().getTime() + 3600_000) }, ledger);
    expect(swept.failedJobs).toEqual([job.id]);
    expect(await readJob(t.pool, job.id)).toMatchObject({ state: 'running', stage: 'timeline' });

    const fin = await finishStage(t.pool, { jobId: job.id, fence: claim.fence, stage: 'timeline', resultRef: 'jobs/x/timeline/attempt-1', cost: cost(7), now: clock.now() });
    expect(fin).toEqual({ ok: false, reason: 'reservation_released' });
    // The ledger's settle wrote a ViralFarm-borne cost row and a settle_after_release alert for exactly
    // this case; finishStage's rollback removed both.
    const alerts = await t.pool.query(`select kind from alerts where job_id = $1 and kind = 'settle_after_release'`, [job.id]);
    expect({ costLog: await costRows(job.id, 'timeline'), alerts: alerts.rows.length }).toEqual({
      costLog: [{ attempt: 1, borne_by: 'viralfarm', cost_micros: usd(7) }],
      alerts: 1,
    });
  });

  it('FAULT: such a job cannot finish its stage any more; it burns all three attempts (each provider cost unlogged) before it fails', async () => {
    const clock = new FakeClock();
    const { job, claim: first } = await jobAtTimelineClaimed(clock);
    await sweepStaleReservations(t.pool, { now: new Date(clock.now().getTime() + 3600_000) }, ledger);
    let claim = first;
    const results: string[] = [];
    for (let n = 1; n <= 3; n++) {
      const fin = await finishStage(t.pool, { jobId: job.id, fence: claim.fence, stage: 'timeline', resultRef: `r${n}`, cost: cost(7), now: clock.now() });
      results.push(fin.ok ? 'ok' : fin.reason);
      clock.advance(61);
      await expireLeases(t.pool, { now: clock.now() }, config);
      if (n < 3) {
        // The next claim "reserves" again: the ledger replays the released reservation as granted.
        const c = await claimNextStage(t.pool, { workerId: `w${n + 1}`, now: clock.now(), worstCaseMicros: flatWorstCase(30), onlyJobId: job.id }, config);
        expect(c).toMatchObject({ stage: 'timeline', attempt: n + 1 });
        claim = c!;
      }
    }
    const j = await readJob(t.pool, job.id);
    console.log('[jobs-verify] released-reservation job:', JSON.stringify({ results, state: j!.state, endReason: j!.endReason, costLogRows: (await costRows(job.id, 'timeline')).length }));
    expect(await jobRecordedCredits(t.pool, job.id)).toBe(0);
    expect(await checkStoredTotals(t.pool)).toEqual([]);
    // What should happen: the job is failed when its reservation is released (as sweepStaleJobs does),
    // or the finish succeeds as ViralFarm's cost. What happens: three finished results are thrown away.
    expect(results, 'a finished stage was refused three times').not.toEqual(['reservation_released', 'reservation_released', 'reservation_released']);
  });

  it('with the jobs backstop (sweepStaleJobs) the job is failed in the same transaction, so a late finish is refused as stale', async () => {
    const clock = new FakeClock();
    const { job, claim } = await jobAtTimelineClaimed(clock);
    await sweepStaleJobs(t.pool, { now: new Date(clock.now().getTime() + 3600_000) }, ledger);
    expect((await readJob(t.pool, job.id))!.state).toBe('failed');
    const fin = await finishStage(t.pool, { jobId: job.id, fence: claim.fence, stage: 'timeline', resultRef: 'late', cost: cost(7), now: clock.now() });
    expect(fin).toEqual({ ok: false, reason: 'not_current' });
    expect(await jobRecordedCredits(t.pool, job.id)).toBe(0);
  });

  it('REQUIREMENTS CONFLICT (TECH-47 vs TECH-24): a stale worker\'s refused finish or failure leaves its real provider cost out of the cost log', async () => {
    const clock = new FakeClock();
    const { job, claim: a } = await jobAtTimelineClaimed(clock);
    clock.advance(61); // A's lease runs out; B takes over
    const b = await claimNextStage(t.pool, { workerId: 'B', now: clock.now(), worstCaseMicros: flatWorstCase(30), onlyJobId: job.id }, config);
    expect(b).toMatchObject({ attempt: 2 });
    // A did the work and paid the provider, then reports late: refused, "changes nothing" (REQ-TECH-47).
    expect(await finishStage(t.pool, { jobId: job.id, fence: a.fence, stage: 'timeline', resultRef: 'from-A', cost: cost(9), now: clock.now() }))
      .toMatchObject({ ok: false, reason: 'not_current' });
    await finishStage(t.pool, { jobId: job.id, fence: b!.fence, stage: 'timeline', resultRef: 'from-B', cost: cost(4), now: clock.now() });
    // REQ-TECH-24: "Every provider call's actual cost, whoever bears it, is written ... reruns appear only there."
    const rows = await costRows(job.id, 'timeline');
    expect(rows, 'attempt 1 (A) spent 9 credits at the provider; REQ-TECH-24 wants it logged as ViralFarm\'s').toContainEqual({ attempt: 1, borne_by: 'viralfarm', cost_micros: usd(9) });
  });
});
