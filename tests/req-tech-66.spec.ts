// REQ-TECH-66: a cost report gives, for one job and for all jobs in a period, the provider cost of
// each stage, what was charged to the cap, and what ViralFarm bore, in millionths of a dollar and in
// credits. This is the measurement REQ-MON-11 needs before PLAN_MONTHLY_CREDITS and FREE_TIER_CREDITS
// are set.
//
// RTM: for a job with a charged stage, a failed attempt and a screening call, the report's per-stage
// costs, charged total and ViralFarm-borne total equal the cost log's.
//
// Jobs are driven through lib/jobs with the database's own clock. Every expected figure is written
// out by hand from what was reported, and also checked against an independent sum over the cost log.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomUUID } from 'node:crypto';
import { createLedgerTestDb, makeCreator, usd, type LedgerTestDb } from './helpers/ledger-db';
import { jobsTestConfig } from './helpers/jobs-db';
import { codeAs } from './helpers/ops-db';
import { createJob, claimNextStage, finishStage, failAttempt, readJob, type Claim } from '../lib/jobs';
import { logProviderCost } from '../lib/ledger';
import { costReport, type CostReport } from '../lib/ops';

let t: LedgerTestDb;
const config = jobsTestConfig({ leaseSeconds: 600, maxConcurrentJobs: 10 });
const ids: Record<'a' | 'b' | 'c', string> = { a: '', b: '', c: '' };
let from: Date;
let to: Date;

async function claim(id: string): Promise<Claim | null> {
  return claimNextStage(t.pool, { workerId: 'w', onlyJobId: id, worstCaseMicros: () => usd(50) }, config);
}
const cost = (micros: number) => ({ provider: 'fake', unit: 'tokens', unitsUsed: 10, costMicros: micros });
const finish = (c: Claim, micros: number) => finishStage(t.pool, { jobId: c.jobId, fence: c.fence, token: c.token, stage: c.stage, resultRef: `r/${c.stage}`, cost: cost(micros) });
const fail = (c: Claim, micros: number) => failAttempt(t.pool, { jobId: c.jobId, fence: c.fence, token: c.token, stage: c.stage, error: 'broke', cost: cost(micros) }, config);

beforeAll(async () => {
  t = await createLedgerTestDb('tech66', { poolSize: 6 });
  from = new Date(Date.now() - 60_000);
  const { channelIds } = await makeCreator(t.pool, { autopilotCap: 100_000 });
  const ch = channelIds[0];
  const newJob = async () => (await createJob(t.pool, { channelId: ch, projectId: randomUUID(), flow: 'autopilot', kind: 'first' })).id;

  // Job A: screening (ViralFarm's), a failed timeline attempt (ViralFarm's) then its rerun (charged),
  // a voice cost that is not a whole number of credits, and a check that costs more than it reserved.
  ids.a = await newJob();
  await finish((await claim(ids.a))!, 30_000); // screen
  await fail((await claim(ids.a))!, 20_000); // timeline, attempt 1
  await finish((await claim(ids.a))!, 60_000); // timeline, attempt 2
  await finish((await claim(ids.a))!, 40_000); // scene_code
  await finish((await claim(ids.a))!, 12_345); // voice
  await finish((await claim(ids.a))!, 40_000); // render
  await finish((await claim(ids.a))!, 600_000); // check: 60 credits on a 50-credit reservation
  expect((await readJob(t.pool, ids.a))!.state).toBe('done');

  // Job B: its timeline is charged, then scene_code fails three times: the job fails and the charge is refunded.
  ids.b = await newJob();
  await finish((await claim(ids.b))!, 10_000);
  await finish((await claim(ids.b))!, 70_000);
  for (let i = 0; i < 3; i++) await fail((await claim(ids.b))!, 5_000);
  expect((await readJob(t.pool, ids.b))!.state).toBe('failed');

  // Job C: a cheap finished job, one credit a stage.
  ids.c = await newJob();
  for (let i = 0; i < 6; i++) await finish((await claim(ids.c))!, 10_000);
  expect((await readJob(t.pool, ids.c))!.state).toBe('done');

  // A paid call outside any job (e.g. a caption), ViralFarm's.
  await logProviderCost(t.pool, { provider: 'fake', unit: 'tokens', unitsUsed: 1, costMicros: 7_000, borneBy: 'viralfarm' });
  to = new Date(Date.now() + 60_000);
});
afterAll(async () => t?.drop());

/** The cost log's own sums for a job, by stage: the independent check. Each row says how much of its
 * cost was charged to the cap and how much ViralFarm bore (REQ-TECH-24): a cost above its reservation is
 * charged up to the reservation, the excess is ViralFarm's (REQ-TECH-21). */
async function costLogByStage(jobId: string) {
  const r = await t.pool.query(
    `select stage, sum(cost_micros)::int as total, sum(charged_micros)::int as cap, sum(viralfarm_micros)::int as vf
       from cost_log where job_id = $1 group by stage`,
    [jobId],
  );
  return Object.fromEntries(r.rows.map((x) => [x.stage, { total: x.total, cap: x.cap, vf: x.vf }]));
}
const pick = (r: CostReport) => Object.fromEntries(r.stages.map((s) => [s.stage, { total: s.providerCostMicros, cap: s.chargedToCapMicros, vf: s.borneByViralfarmMicros }]));

describe('REQ-TECH-66: the cost report', () => {
  it('for one job: per-stage cost, charged and ViralFarm-borne equal the cost log, in millionths and credits', async () => {
    const r = await costReport(t.pool, { jobId: ids.a });
    expect(r.scope).toEqual({ jobId: ids.a });
    expect(r.stages.map((s) => s.stage)).toEqual(['screen', 'timeline', 'scene_code', 'voice', 'render', 'check']);
    expect(pick(r)).toEqual(await costLogByStage(ids.a));
    const by = Object.fromEntries(r.stages.map((s) => [s.stage, s]));
    // The screening call: ViralFarm's, nothing charged, nothing in the ledger.
    expect(by.screen).toMatchObject({ calls: 1, providerCostMicros: 30_000, chargedToCapMicros: 0, borneByViralfarmMicros: 30_000, ledgerCredits: { spent: 0, released: 0, net: 0 } });
    expect(by.screen.credits).toEqual({ providerCost: 3, chargedToCap: 0, borneByViralfarm: 3, refunded: 0, netCharged: 0, netBorneByViralfarm: 3 });
    // The failed attempt (ViralFarm's) and the charged rerun.
    expect(by.timeline).toMatchObject({ calls: 2, providerCostMicros: 80_000, chargedToCapMicros: 60_000, borneByViralfarmMicros: 20_000, ledgerCredits: { spent: 6, released: 0, net: 6 } });
    expect(by.timeline.credits).toMatchObject({ providerCost: 8, chargedToCap: 6, borneByViralfarm: 2 });
    // 12,345 millionths is 1.2345 credits: rounded up to 2.
    expect(by.voice).toMatchObject({ providerCostMicros: 12_345, credits: { providerCost: 2, chargedToCap: 2, borneByViralfarm: 0, refunded: 0, netCharged: 2, netBorneByViralfarm: 0 }, ledgerCredits: { spent: 2, released: 0, net: 2 } });
    // Cost above the reservation: the cost log has it all; the cap was charged the reservation (50 credits)
    // and the other 10 credits are ViralFarm's, as the ledger recorded. (The first version of this test
    // asserted chargedToCapMicros 600,000: the phase-3 Verifier's F1.)
    expect(by.check).toMatchObject({
      providerCostMicros: 600_000, chargedToCapMicros: 500_000, borneByViralfarmMicros: 100_000,
      credits: { providerCost: 60, chargedToCap: 50, borneByViralfarm: 10 }, ledgerCredits: { spent: 50, released: 0, net: 50 },
    });

    const total = 30_000 + 20_000 + 60_000 + 40_000 + 12_345 + 40_000 + 600_000;
    expect(r.totals).toEqual({
      calls: 7,
      providerCostMicros: total,
      chargedToCapMicros: total - 150_000,
      borneByViralfarmMicros: 150_000,
      refundedMicros: 0,
      netChargedMicros: total - 150_000,
      netBorneByViralfarmMicros: 150_000,
      // Converted once from the totals, rounded up: 80.2345 -> 81, 65.2345 -> 66 (the ledger's 66 credits).
      credits: { providerCost: 81, chargedToCap: 66, borneByViralfarm: 15, refunded: 0, netCharged: 66, netBorneByViralfarm: 15 },
      ledgerCredits: { spent: 6 + 4 + 2 + 4 + 50, released: 0, net: 66 },
    });
    // The totals equal the cost log's.
    const log = await t.pool.query(
      `select sum(cost_micros)::int as total, sum(charged_micros)::int as cap, sum(viralfarm_micros)::int as vf
         from cost_log where job_id = $1`,
      [ids.a],
    );
    expect([r.totals.providerCostMicros, r.totals.chargedToCapMicros, r.totals.borneByViralfarmMicros]).toEqual([log.rows[0].total, log.rows[0].cap, log.rows[0].vf]);
    expect(r.finishedJobs).toBeUndefined();
  });

  it('for a failed job: what was charged and then refunded is shown, and in the end ViralFarm bore it all', async () => {
    const r = await costReport(t.pool, { jobId: ids.b });
    expect(pick(r)).toEqual(await costLogByStage(ids.b));
    const tl = r.stages.find((s) => s.stage === 'timeline')!;
    expect(tl).toMatchObject({
      providerCostMicros: 70_000, chargedToCapMicros: 70_000, borneByViralfarmMicros: 0, refundedMicros: 70_000,
      netChargedMicros: 0, netBorneByViralfarmMicros: 70_000, ledgerCredits: { spent: 7, released: 7, net: 0 },
    });
    expect(r.totals).toMatchObject({
      calls: 5, providerCostMicros: 95_000, chargedToCapMicros: 70_000, borneByViralfarmMicros: 25_000, refundedMicros: 70_000,
      netChargedMicros: 0, netBorneByViralfarmMicros: 95_000, ledgerCredits: { spent: 7, released: 7, net: 0 },
    });
    expect(r.totals.credits).toMatchObject({ providerCost: 10, chargedToCap: 7, refunded: 7, netCharged: 0, netBorneByViralfarm: 10 });
  });

  it('for a period: per stage across all jobs, cost outside a job, and the average and largest finished job', async () => {
    const r = await costReport(t.pool, { from, to });
    const log = await t.pool.query(
      `select stage, sum(cost_micros)::int as total, sum(charged_micros)::int as cap, sum(viralfarm_micros)::int as vf
         from cost_log where created_at >= $1 and created_at < $2 group by stage`,
      [from, to],
    );
    expect(pick(r)).toEqual(Object.fromEntries(log.rows.map((x) => [x.stage, { total: x.total, cap: x.cap, vf: x.vf }])));
    expect(r.stages.map((s) => s.stage)).toEqual(['screen', 'timeline', 'scene_code', 'voice', 'render', 'check', null]);
    expect(r.stages.at(-1)).toMatchObject({ stage: null, calls: 1, providerCostMicros: 7_000, borneByViralfarmMicros: 7_000 });
    const a = 802_345;
    const b = 95_000;
    const c = 60_000;
    expect(r.totals).toMatchObject({ providerCostMicros: a + b + c + 7_000, refundedMicros: 70_000 });
    expect(r.totals.chargedToCapMicros + r.totals.borneByViralfarmMicros).toBe(r.totals.providerCostMicros);
    // Finished jobs: A and C (B failed). Averages rounded up.
    expect(r.finishedJobs).toEqual({
      count: 2,
      totalProviderCostMicros: a + c,
      averageProviderCostMicros: Math.ceil((a + c) / 2),
      averageProviderCostCredits: Math.ceil(Math.ceil((a + c) / 2) / 10_000),
      largestProviderCost: { jobId: ids.a, micros: a, credits: 81 },
      totalNetChargedCredits: 66 + 5,
      averageNetChargedCredits: 36,
      largestNetChargedCredits: { jobId: ids.a, credits: 66 },
    });
  });

  it('a period with nothing in it reports zeros', async () => {
    const r = await costReport(t.pool, { from: new Date('2020-01-01'), to: new Date('2020-02-01') });
    expect(r.stages).toEqual([]);
    expect(r.totals.providerCostMicros).toBe(0);
    expect(r.finishedJobs).toMatchObject({ count: 0, averageProviderCostMicros: null, largestProviderCost: null });
    await expect(costReport(t.pool, { from: to, to: from })).rejects.toThrow(/from < to/);
  });

  it('a creator\'s session cannot read the cost log it is built from', async () => {
    for (const setup of ['legacy', 'current'] as const) {
      const db = await createLedgerTestDb(`tech66${setup}`, { supabaseDefaults: setup, poolSize: 2 });
      try {
        const { userId } = await makeCreator(db.pool, {});
        expect(await codeAs(db, 'authenticated', 'select * from public.cost_log', [], userId)).toBe('42501');
      } finally {
        await db.drop();
      }
    }
  });
});
