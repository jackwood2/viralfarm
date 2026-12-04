// REQ-TECH-28: spend-vs-cap is read from the ledger and open reservations at the moment of asking;
// per cap it reports the cap, spend this period, reserved and remaining; it is right straight after
// every operation; any stored running total is proved never to differ from the sum of the entries.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomUUID } from 'node:crypto';
import { createLedgerTestDb, makeCreator, ledgerImplies, ledgerTestConfig, currentPeriod, seeded, allAtOnce, usd, type LedgerTestDb } from './helpers/ledger-db';
import { reserve, settle, release, endJob, setCap, getSpendVsCap, checkStoredTotals, type CapKind } from '../lib/ledger';

let t: LedgerTestDb;
beforeAll(async () => (t = await createLedgerTestDb('tech28', { poolSize: 20 })));
afterAll(async () => t?.drop());

const cfg = ledgerTestConfig({ freeTierCredits: 10_000, planMonthlyCredits: 10_000 });
const KINDS: CapKind[] = ['manual', 'autopilot'];

async function expectMatchesLedger(channelIds: string[]) {
  const period = currentPeriod();
  for (const ch of channelIds) {
    const got = await getSpendVsCap(t.pool, { channelId: ch });
    for (const kind of KINDS) {
      const g = got[kind];
      expect(g.periodStart).toBe(period);
      expect({ cap: g.capCredits, spent: g.spentCredits, reserved: g.reservedCredits, remaining: g.remainingCredits }).toEqual(
        await ledgerImplies(t.pool, ch, kind, period),
      );
    }
  }
  expect(await checkStoredTotals(t.pool)).toEqual([]);
}

describe('REQ-TECH-28 spend-vs-cap', () => {
  it('reports cap, spent, reserved and remaining straight after each of reserve, settle, release and a cap change', async () => {
    const { channelIds } = await makeCreator(t.pool, { manualCap: 100 });
    const ch = channelIds[0];
    const k1 = 'op-' + randomUUID(), k2 = 'op-' + randomUUID();
    await reserve(t.pool, { channelId: ch, capKind: 'manual', worstCaseCostMicros: usd(30), operationKey: k1 });
    expect((await getSpendVsCap(t.pool, { channelId: ch })).manual).toMatchObject({ capCredits: 100, spentCredits: 0, reservedCredits: 30, remainingCredits: 70 });
    await reserve(t.pool, { channelId: ch, capKind: 'manual', worstCaseCostMicros: usd(20), operationKey: k2 });
    await settle(t.pool, { operationKey: k1, actualCostMicros: usd(11) });
    expect((await getSpendVsCap(t.pool, { channelId: ch })).manual).toMatchObject({ capCredits: 100, spentCredits: 11, reservedCredits: 20, remainingCredits: 69 });
    await release(t.pool, { operationKey: k2 });
    expect((await getSpendVsCap(t.pool, { channelId: ch })).manual).toMatchObject({ capCredits: 100, spentCredits: 11, reservedCredits: 0, remainingCredits: 89 });
    expect((await setCap(t.pool, { channelId: ch, kind: 'manual', credits: 50 }, cfg)).ok).toBe(true);
    expect((await getSpendVsCap(t.pool, { channelId: ch })).manual).toMatchObject({ capCredits: 50, spentCredits: 11, reservedCredits: 0, remainingCredits: 39 });
    await expectMatchesLedger([ch]);
  });

  it('after a long random sequence of operations, every read and every stored total equals the sum of the entries', async () => {
    const rnd = seeded(20261204);
    const pick = <T,>(xs: T[]) => xs[Math.floor(rnd() * xs.length)];
    const { channelIds } = await makeCreator(t.pool, { channels: 2, manualCap: 120, autopilotCap: 80 });
    const open: string[] = [];
    const jobs: string[] = [];

    for (let step = 0; step < 400; step++) {
      const roll = rnd();
      if (roll < 0.4) {
        const job = rnd() < 0.5 ? (jobs.push(randomUUID()), jobs[jobs.length - 1]) : undefined;
        const r = await reserve(t.pool, {
          channelId: pick(channelIds), capKind: pick(KINDS), worstCaseCostMicros: 1 + Math.floor(rnd() * usd(40)),
          ...(job ? { jobId: job, stage: 'stage' + step } : { operationKey: 'op-' + randomUUID() }),
        });
        if (r.granted) open.push(r.reservation.operationKey);
      } else if (roll < 0.65 && open.length) {
        const key = open.splice(Math.floor(rnd() * open.length), 1)[0];
        await settle(t.pool, { operationKey: key, actualCostMicros: Math.floor(rnd() * usd(50)) }); // sometimes over
      } else if (roll < 0.8 && open.length) {
        await release(t.pool, { operationKey: open.splice(Math.floor(rnd() * open.length), 1)[0] });
      } else if (roll < 0.9 && jobs.length) {
        await endJob(t.pool, { jobId: pick(jobs), endState: pick(['done', 'failed', 'refused'] as const) });
      } else {
        await setCap(t.pool, { channelId: pick(channelIds), kind: pick(KINDS), credits: Math.floor(rnd() * 150) }, cfg);
      }
      await expectMatchesLedger(channelIds);
    }
  });

  it('a burst of mixed operations on 16 connections at once, 10 rounds, leaves the stored totals equal to the entries', async () => {
    const { channelIds } = await makeCreator(t.pool, { channels: 2, manualCap: 200, autopilotCap: 200 });
    for (let round = 0; round < 10; round++) {
      await allAtOnce(16, async (i, ready) => {
        await ready;
        const rnd = seeded(round * 100 + i);
        const ch = channelIds[i % 2];
        const kind = KINDS[Math.floor(i / 2) % 2];
        const jobId = randomUUID();
        const r = await reserve(t.pool, { channelId: ch, capKind: kind, worstCaseCostMicros: usd(5 + Math.floor(rnd() * 20)), jobId, stage: 'a' });
        if (!r.granted) return;
        const roll = rnd();
        if (roll < 0.5) await settle(t.pool, { operationKey: r.reservation.operationKey, actualCostMicros: Math.floor(rnd() * usd(30)) });
        else if (roll < 0.75) await release(t.pool, { operationKey: r.reservation.operationKey });
        else {
          await settle(t.pool, { operationKey: r.reservation.operationKey, actualCostMicros: usd(3) });
          await endJob(t.pool, { jobId, endState: 'failed' });
        }
      });
      await expectMatchesLedger(channelIds);
    }
  });
});
