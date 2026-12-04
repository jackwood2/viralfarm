// Verifier, phase 3 (docs/verification/ledger-jobs-ops-phase3-2026-12-04.md): the money figures of the
// cost report (REQ-TECH-66) and the health report (REQ-TECH-61) against what the ledger actually charged.
//
// REQ-TECH-21: when a stage costs more than it reserved, "the entry is written for the reserved amount
// only, the excess is ViralFarm's cost". REQ-TECH-66 asks for "what was charged to the cap, and what
// ViralFarm bore"; REQ-TECH-61 for provider cost "split into what was charged to caps and what
// ViralFarm bore". Both reports take the split from cost_log.borne_by, and settle() marks the whole
// actual cost 'cap', excess included. So the excess is reported as charged to the cap, and missing from
// what ViralFarm bore. The tests below state what the rows ask for and fail while that is so.
//
// Everything runs on the database's own clock through lib/jobs and lib/ledger; no row is written by hand.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomUUID } from 'node:crypto';
import { createLedgerTestDb, makeCreator, usd, type LedgerTestDb } from './helpers/ledger-db';
import { jobsTestConfig } from './helpers/jobs-db';
import { opsTestConfig } from './helpers/ops-db';
import { createJob, claimNextStage, finishStage, readJob, discardTimeline, type Claim } from '../lib/jobs';
import { costReport, health } from '../lib/ops';

let t: LedgerTestDb;
let jobId = '';
const config = jobsTestConfig({ leaseSeconds: 600, maxConcurrentJobs: 10 });
const cost = (micros: number) => ({ provider: 'fake', unit: 'tokens', unitsUsed: 1, costMicros: micros });

beforeAll(async () => {
  t = await createLedgerTestDb('opsv3costs', { poolSize: 6 });
  const { channelIds } = await makeCreator(t.pool, { autopilotCap: 100_000 });
  jobId = (await createJob(t.pool, { channelId: channelIds[0], projectId: randomUUID(), flow: 'autopilot', kind: 'first' })).id;
  const claim = async () => (await claimNextStage(t.pool, { workerId: 'w', onlyJobId: jobId, worstCaseMicros: () => usd(50) }, config)) as Claim;
  const finish = async (c: Claim, micros: number) =>
    finishStage(t.pool, { jobId, fence: c.fence, token: c.token, stage: c.stage, resultRef: `r/${c.stage}`, cost: cost(micros) });
  await finish(await claim(), 10_000); // screen: ViralFarm's, 1 credit
  // timeline: 60 credits of cost on a 50-credit reservation. The ledger charges 50; 10 are ViralFarm's.
  const r = await finish(await claim(), usd(60));
  expect(r.ok).toBe(true);
  expect((await readJob(t.pool, jobId))!.stage).toBe('scene_code');
});
afterAll(async () => t?.drop());

describe('verify3: money figures against what the ledger charged (REQ-TECH-21, 61, 66)', () => {
  it('the ledger itself is right: 50 credits charged for a 60-credit timeline, an over-reservation alert raised', async () => {
    const e = await t.pool.query(`select credits::int as c from ledger_entries where job_id = $1 and kind = 'spend'`, [jobId]);
    expect(e.rows).toEqual([{ c: 50 }]);
    const a = await t.pool.query(`select count(*)::int as n from alerts where job_id = $1 and kind = 'actual_cost_over_reservation'`, [jobId]);
    expect(a.rows[0].n).toBe(1);
  });

  it('FAULT (REQ-TECH-66): the cost report shows the excess over the reservation as charged to the cap, not as ViralFarm\'s', async () => {
    const r = await costReport(t.pool, { jobId });
    const tl = r.stages.find((s) => s.stage === 'timeline')!;
    // What the rows ask for: charged = what the cap was charged (50 credits); ViralFarm bore the other 10.
    expect({ charged: tl.chargedToCapMicros, vf: tl.borneByViralfarmMicros, chargedCredits: tl.credits.chargedToCap })
      .toEqual({ charged: usd(50), vf: usd(10), chargedCredits: 50 });
    expect({ charged: r.totals.chargedToCapMicros, vf: r.totals.borneByViralfarmMicros })
      .toEqual({ charged: usd(50), vf: usd(10) + 10_000 });
  });

  it('FAULT (REQ-TECH-61): the health report\'s provider-cost split counts the excess as charged to caps', async () => {
    const h = await health(t.pool, { config: opsTestConfig(), alertDeliveryConfigured: true });
    expect({ total: h.providerCost.totalMicros, cap: h.providerCost.chargedToCapMicros, vf: h.providerCost.borneByViralfarmMicros })
      .toEqual({ total: usd(60) + 10_000, cap: usd(50), vf: usd(10) + 10_000 });
  });

  // Two checks the Implementer's tests do not make (mutants O40 and O44 survived them).
  it('credits for a figure are converted once from the summed millionths, not summed after rounding each part', async () => {
    const { channelIds } = await makeCreator(t.pool, { autopilotCap: 100_000 });
    const id = (await createJob(t.pool, { channelId: channelIds[0], projectId: randomUUID(), flow: 'autopilot', kind: 'first' })).id;
    const claim = async () => (await claimNextStage(t.pool, { workerId: 'w', onlyJobId: id, worstCaseMicros: () => usd(50) }, config)) as Claim;
    for (const micros of [15_000, 15_000]) {
      const c = await claim();
      await finishStage(t.pool, { jobId: id, fence: c.fence, token: c.token, stage: c.stage, resultRef: `r/${c.stage}`, cost: cost(micros) });
    }
    const r = await costReport(t.pool, { jobId: id });
    // 15,000 (screening, ViralFarm's) + 15,000 (timeline, charged) = 30,000 millionths = exactly 3 credits.
    expect(r.totals.providerCostMicros).toBe(30_000);
    expect(r.totals.credits.providerCost).toBe(3);
  });

  it('a discarded job is not counted among the finished jobs of a period', async () => {
    const from = new Date(Date.now() - 1000);
    const C = await makeCreator(t.pool, { manualCap: 100_000 });
    const id = (await createJob(t.pool, { channelId: C.channelIds[0], projectId: randomUUID(), flow: 'manual', kind: 'first' })).id;
    for (let i = 0; i < 2; i++) {
      const c = (await claimNextStage(t.pool, { workerId: 'w', onlyJobId: id, worstCaseMicros: () => usd(50) }, config)) as Claim;
      await finishStage(t.pool, { jobId: id, fence: c.fence, token: c.token, stage: c.stage, resultRef: `r/${c.stage}`, cost: cost(10_000) });
    }
    expect((await discardTimeline(t.pool, { jobId: id, creatorId: C.creatorId })).ok).toBe(true);
    expect((await readJob(t.pool, id))!.state).toBe('done');
    const r = await costReport(t.pool, { from, to: new Date(Date.now() + 60_000) });
    expect(r.finishedJobs?.count).toBe(0);
  });
});
