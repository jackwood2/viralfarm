// REQ-TECH-68 (proposed, 2026-12-04): a provider's own total for a period, supplied by the caller (nothing here calls a
// provider), is compared with what the cost log can account for, and an alert is raised when they differ by more than
// a configurable tolerance. Calls counted unconfirmed (at their worst case) and calls not yet counted widen what the
// log can account for into a range, since their true cost is anywhere from 0 to their worst case.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomUUID } from 'node:crypto';
import { createLedgerTestDb, makeCreator, ledgerTestConfig, type LedgerTestDb } from './helpers/ledger-db';
import { FakeClock, jobsTestConfig, newJob, flatWorstCase } from './helpers/jobs-db';
import { opsTestConfig } from './helpers/ops-db';
import { claimNextStage, expireLeases } from '../lib/jobs';
import { logProviderCost, openProviderCall, closeProviderCall } from '../lib/ledger';
import { reconcileProviderTotals, loadOpsConfig } from '../lib/ops';

let t: LedgerTestDb;
beforeAll(async () => (t = await createLedgerTestDb('tech68', { poolSize: 8 })));
afterAll(async () => t?.drop());

const config = jobsTestConfig({ leaseSeconds: 60, maxConcurrentJobs: 10 });
/** A period around now, wide enough for every row this file writes. */
const period = () => ({ from: new Date(Date.now() - 3600_000), to: new Date(Date.now() + 3600_000) });
const alerts = async (provider: string) =>
  (await t.pool.query(`select detail from alerts where kind = 'provider_total_mismatch' and detail->>'provider' = $1 order by id`, [provider])).rows.map((r) => r.detail);

describe('REQ-TECH-68: reconciling a provider\'s total with the cost log', () => {
  it('a total equal to the log matches; one off by more than the tolerance raises one alert carrying every figure; within it, none', async () => {
    const provider = `p-${randomUUID()}`;
    await logProviderCost(t.pool, { provider, unit: 'tokens', unitsUsed: 1, costMicros: 600_000, borneBy: 'viralfarm' });
    await logProviderCost(t.pool, { provider, unit: 'tokens', unitsUsed: 1, costMicros: 400_000, borneBy: 'viralfarm' });
    await logProviderCost(t.pool, { provider: `${provider}-other`, unit: 'tokens', unitsUsed: 1, costMicros: 999_999, borneBy: 'viralfarm' });
    const cfg = opsTestConfig({ providerReconcileToleranceMicros: 10_000, providerReconcileTolerancePpm: 0 });
    const same = await reconcileProviderTotals(t.pool, { provider, ...period(), providerTotalMicros: 1_000_000, config: cfg });
    expect(same).toMatchObject({ loggedMicros: 1_000_000, expected: { minMicros: 1_000_000, maxMicros: 1_000_000 }, differenceMicros: 0, matches: true, alerted: false });
    expect(await reconcileProviderTotals(t.pool, { provider, ...period(), providerTotalMicros: 1_010_000, config: cfg })).toMatchObject({ matches: true, differenceMicros: 10_000 });
    expect(await reconcileProviderTotals(t.pool, { provider, ...period(), providerTotalMicros: 990_000, config: cfg })).toMatchObject({ matches: true, differenceMicros: -10_000 });
    expect(await alerts(provider)).toEqual([]);
    const over = await reconcileProviderTotals(t.pool, { provider, ...period(), providerTotalMicros: 1_010_001, config: cfg });
    expect(over).toMatchObject({ matches: false, alerted: true, differenceMicros: 10_001, toleranceMicros: 10_000 });
    const under = await reconcileProviderTotals(t.pool, { provider, ...period(), providerTotalMicros: 500_000, config: cfg });
    expect(under).toMatchObject({ matches: false, differenceMicros: -500_000 });
    const a = await alerts(provider);
    expect(a).toHaveLength(2);
    expect(a[0]).toMatchObject({ provider, providerTotalMicros: 1_010_001, loggedMicros: 1_000_000, expectedMinMicros: 1_000_000, expectedMaxMicros: 1_000_000, toleranceMicros: 10_000, differenceMicros: 10_001 });
  });

  it('the tolerance is the larger of the fixed amount and the share of the provider\'s total; both come from config by default', async () => {
    const provider = `p-${randomUUID()}`;
    await logProviderCost(t.pool, { provider, unit: 'tokens', unitsUsed: 1, costMicros: 100_000_000, borneBy: 'viralfarm' });
    // 1% of 101,000,000 = 1,010,000 > 10,000
    const r = await reconcileProviderTotals(t.pool, { provider, ...period(), providerTotalMicros: 101_000_000, toleranceMicros: 10_000, tolerancePpm: 10_000 });
    expect(r).toMatchObject({ toleranceMicros: 1_010_000, matches: true });
    const d = loadOpsConfig({});
    expect(d.providerReconcileToleranceMicros).toBeGreaterThanOrEqual(0);
    expect(loadOpsConfig({ PROVIDER_RECONCILE_TOLERANCE_MICROS: '5', PROVIDER_RECONCILE_TOLERANCE_PPM: '7' })).toMatchObject({ providerReconcileToleranceMicros: 5, providerReconcileTolerancePpm: 7 });
    expect(() => loadOpsConfig({ PROVIDER_RECONCILE_TOLERANCE_PPM: '-1' })).toThrow();
  });

  it('calls counted unconfirmed and calls not yet counted make a range: anything in it matches, outside it does not', async () => {
    const provider = `p-${randomUUID()}`;
    const { channelIds } = await makeCreator(t.pool, { autopilotCap: 100_000 });
    const clock = new FakeClock();
    const job = await newJob(t.pool, channelIds[0], clock);
    const claim = (await claimNextStage(t.pool, { workerId: 'w', now: clock.now(), worstCaseMicros: flatWorstCase(30), onlyJobId: job.id }, config))!;
    const call = (worst: number) => {
      const id = randomUUID();
      return openProviderCall(t.pool, { callId: id, jobId: job.id, stage: claim.stage, attempt: claim.attempt, provider, unit: 'tokens', worstCaseMicros: worst }).then(() => id);
    };
    const a = await call(100_000);
    await closeProviderCall(t.pool, { callId: a, actualMicros: 30_000, units: 1 }); // confirmed
    await call(200_000); // left open: counted unconfirmed when the lease runs out
    clock.advance(61);
    await expireLeases(t.pool, { now: clock.now() }, config);
    // a later attempt: one call closed but not yet counted, one still open
    const c2 = (await claimNextStage(t.pool, { workerId: 'w2', now: clock.now(), worstCaseMicros: flatWorstCase(30), onlyJobId: job.id }, config))!;
    const call2 = (worst: number) => {
      const id = randomUUID();
      return openProviderCall(t.pool, { callId: id, jobId: job.id, stage: c2.stage, attempt: c2.attempt, provider, unit: 'tokens', worstCaseMicros: worst }).then(() => id);
    };
    const b = await call2(50_000);
    await closeProviderCall(t.pool, { callId: b, actualMicros: 5_000, units: 1 });
    await call2(70_000);
    const cfg = opsTestConfig({ providerReconcileToleranceMicros: 0, providerReconcileTolerancePpm: 0 });
    const r = await reconcileProviderTotals(t.pool, { provider, ...period(), providerTotalMicros: 35_000, config: cfg });
    // logged 230,000 (30,000 confirmed + 200,000 unconfirmed); not yet counted 75,000 (5,000 closed + 70,000 open)
    expect(r).toMatchObject({ loggedMicros: 230_000, unconfirmedMicros: 200_000, notYetCountedMicros: 75_000, notYetCountedOpenMicros: 70_000,
      expected: { minMicros: 35_000, maxMicros: 305_000 }, matches: true });
    expect((await reconcileProviderTotals(t.pool, { provider, ...period(), providerTotalMicros: 305_000, config: cfg })).matches).toBe(true);
    expect((await reconcileProviderTotals(t.pool, { provider, ...period(), providerTotalMicros: 34_999, config: cfg })).matches).toBe(false);
    expect((await reconcileProviderTotals(t.pool, { provider, ...period(), providerTotalMicros: 305_001, config: cfg })).matches).toBe(false);
    expect(await alerts(provider)).toHaveLength(2);
  });

  it('only the period asked for is read; bad input is refused before anything is read', async () => {
    const provider = `p-${randomUUID()}`;
    await logProviderCost(t.pool, { provider, unit: 'tokens', unitsUsed: 1, costMicros: 70_000, borneBy: 'viralfarm' });
    const future = { from: new Date(Date.now() + 3600_000), to: new Date(Date.now() + 7200_000) };
    expect(await reconcileProviderTotals(t.pool, { provider, ...future, providerTotalMicros: 0, config: opsTestConfig() })).toMatchObject({ loggedMicros: 0, matches: true });
    await expect(reconcileProviderTotals(t.pool, { provider, from: future.to, to: future.from, providerTotalMicros: 0 })).rejects.toThrow();
    await expect(reconcileProviderTotals(t.pool, { provider, ...future, providerTotalMicros: -1 })).rejects.toThrow();
    await expect(reconcileProviderTotals(t.pool, { provider, ...future, providerTotalMicros: 1.5 })).rejects.toThrow();
    await expect(reconcileProviderTotals(t.pool, { provider: '', ...future, providerTotalMicros: 0 })).rejects.toThrow();
    expect(ledgerTestConfig()).toBeDefined();
  });
});
