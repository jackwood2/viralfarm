// REQ-PROD-45 (library level): checking and reserving is atomic per cap. Two operations started at
// the same moment on the same cap cannot both pass a check that only one of them fits. Two real
// connections, released together, many rounds; the provider call is a stand-in that counts its calls.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { createLedgerTestDb, makeCreator, allAtOnce, usd, type LedgerTestDb } from './helpers/ledger-db';
import { reserve, release, runReserved, getSpendVsCap, checkStoredTotals } from '../lib/ledger';

let t: LedgerTestDb;
let c1: pg.Client;
let c2: pg.Client;
beforeAll(async () => {
  t = await createLedgerTestDb('prod45');
  c1 = await t.connect();
  c2 = await t.connect();
});
afterAll(async () => {
  await c1?.end();
  await c2?.end();
  await t?.drop();
});

// A cap's first reservation of the month creates its period row, and a second transaction inserting
// the same row waits for the first to commit, which would hide the race this file is about. So each
// round first makes the month's row exist (reserve and release 1 credit), then races.
async function freshCapWithPeriodRow(caps: { manualCap: number; autopilotCap?: number }) {
  const { channelIds } = await makeCreator(t.pool, caps);
  const key = 'warm-' + randomUUID();
  await reserve(t.pool, { channelId: channelIds[0], capKind: 'manual', worstCaseCostMicros: usd(1), operationKey: key });
  await release(t.pool, { operationKey: key });
  return channelIds[0];
}

describe('REQ-PROD-45 atomic per cap', () => {
  it('two reservations at once on one cap, each fitting alone but not together: exactly one succeeds (100 rounds, two connections, each in its own transaction)', async () => {
    for (let round = 0; round < 100; round++) {
      const ch = await freshCapWithPeriodRow({ manualCap: 10 });
      const results = await allAtOnce(2, async (i, ready) => {
        const c = i === 0 ? c1 : c2;
        await c.query('begin');
        await ready;
        const r = await reserve(c, { channelId: ch, capKind: 'manual', worstCaseCostMicros: usd(6), operationKey: 'op-' + randomUUID() });
        await c.query('commit');
        return r;
      });
      expect(results.filter((r) => r.granted)).toHaveLength(1);
      expect((await getSpendVsCap(t.pool, { channelId: ch })).manual.reservedCredits).toBe(6);
    }
  });

  it('two provider calls at once through runReserved on one cap: exactly one reaches the provider (50 rounds)', async () => {
    for (let round = 0; round < 50; round++) {
      const ch = await freshCapWithPeriodRow({ manualCap: 10 });
      let calls = 0;
      const results = await allAtOnce(2, async (_i, ready) => {
        await ready;
        return runReserved(
          t.pool,
          { channelId: ch, capKind: 'manual', worstCaseCostMicros: usd(6), operationKey: 'op-' + randomUUID(), provider: 'stand-in', unit: 'calls' },
          async () => {
            calls++;
            await new Promise((r) => setTimeout(r, 5));
            return { status: 'ok' as const, costMicros: usd(6), unitsUsed: 1, value: null };
          },
        );
      });
      expect(calls).toBe(1);
      expect(results.map((r) => r.status).sort()).toEqual(['blocked', 'done']);
      expect((await getSpendVsCap(t.pool, { channelId: ch })).manual.spentCredits).toBe(6);
    }
  });

  it('separate caps do not block each other: manual and autopilot on one channel both succeed at once', async () => {
    for (let round = 0; round < 20; round++) {
      const { channelIds } = await makeCreator(t.pool, { manualCap: 10, autopilotCap: 10 });
      const results = await allAtOnce(2, async (i, ready) => {
        await ready;
        return reserve(t.pool, { channelId: channelIds[0], capKind: i === 0 ? 'manual' : 'autopilot', worstCaseCostMicros: usd(6), operationKey: 'op-' + randomUUID() });
      });
      expect(results.every((r) => r.granted)).toBe(true);
    }
    expect(await checkStoredTotals(t.pool)).toEqual([]);
  });
});
