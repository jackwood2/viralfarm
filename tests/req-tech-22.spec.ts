// REQ-TECH-22: an operation key is unique in reservations and among spend entries; reserving, settling
// or releasing twice with one key changes nothing the second time and returns the first outcome.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomUUID } from 'node:crypto';
import { createLedgerTestDb, makeCreator, allAtOnce, usd, type LedgerTestDb } from './helpers/ledger-db';
import { reserve, settle, release, getSpendVsCap, checkStoredTotals } from '../lib/ledger';

let t: LedgerTestDb;
beforeAll(async () => (t = await createLedgerTestDb('tech22', { poolSize: 20 })));
afterAll(async () => t?.drop());

const count = async (sql: string, key: string) => (await t.pool.query(sql, [key])).rows[0].n as number;
const reservationsFor = (key: string) => count(`select count(*)::int as n from reservations where operation_key = $1`, key);
const spendsFor = (key: string) => count(`select count(*)::int as n from ledger_entries where kind = 'spend' and operation_key = $1`, key);

describe('REQ-TECH-22 one operation key, one outcome', () => {
  it('reserving twice leaves one reservation and returns the first', async () => {
    const { channelIds } = await makeCreator(t.pool, { manualCap: 100 });
    const ch = channelIds[0];
    const key = 'op-' + randomUUID();
    const a = await reserve(t.pool, { channelId: ch, capKind: 'manual', worstCaseCostMicros: usd(30), operationKey: key });
    const b = await reserve(t.pool, { channelId: ch, capKind: 'manual', worstCaseCostMicros: usd(30), operationKey: key });
    if (!a.granted || !b.granted) throw new Error('refused');
    expect(b.replay).toBe(true);
    expect(b.reservation).toEqual(a.reservation);
    expect(await reservationsFor(key)).toBe(1);
    expect((await getSpendVsCap(t.pool, { channelId: ch })).manual.reservedCredits).toBe(30);
  });

  it('the same key reserved from 15 connections at once, 10 rounds: one reservation, everyone gets it', async () => {
    for (let round = 0; round < 10; round++) {
      const { channelIds } = await makeCreator(t.pool, { manualCap: 100 });
      const key = 'op-' + randomUUID();
      const results = await allAtOnce(15, async (_i, ready) => {
        await ready;
        return reserve(t.pool, { channelId: channelIds[0], capKind: 'manual', worstCaseCostMicros: usd(60), operationKey: key });
      });
      const ids = new Set(results.map((r) => (r.granted ? r.reservation.id : 'refused')));
      expect([...ids]).toHaveLength(1);
      expect(ids.has('refused' as never)).toBe(false);
      expect(results.filter((r) => r.granted && !r.replay)).toHaveLength(1);
      expect(await reservationsFor(key)).toBe(1);
      expect((await getSpendVsCap(t.pool, { channelId: channelIds[0] })).manual.reservedCredits).toBe(60);
    }
  });

  it('settling twice (even with a different cost) leaves one spend entry and returns the first outcome', async () => {
    const { channelIds } = await makeCreator(t.pool, { manualCap: 100 });
    const key = 'op-' + randomUUID();
    await reserve(t.pool, { channelId: channelIds[0], capKind: 'manual', worstCaseCostMicros: usd(50), operationKey: key });
    const a = await settle(t.pool, { operationKey: key, actualCostMicros: usd(20) });
    const b = await settle(t.pool, { operationKey: key, actualCostMicros: usd(45) });
    if (a.outcome !== 'settled' || b.outcome !== 'settled') throw new Error('not settled');
    expect(b.replay).toBe(true);
    expect(b.entry).toEqual(a.entry);
    expect(b.chargedCredits).toBe(20);
    expect(await spendsFor(key)).toBe(1);
    expect((await getSpendVsCap(t.pool, { channelId: channelIds[0] })).manual.spentCredits).toBe(20);
  });

  it('the same settle from 10 connections at once: one spend entry', async () => {
    const { channelIds } = await makeCreator(t.pool, { manualCap: 100 });
    const key = 'op-' + randomUUID();
    await reserve(t.pool, { channelId: channelIds[0], capKind: 'manual', worstCaseCostMicros: usd(50), operationKey: key });
    const results = await allAtOnce(10, async (_i, ready) => {
      await ready;
      return settle(t.pool, { operationKey: key, actualCostMicros: usd(33) });
    });
    expect(results.filter((r) => r.outcome === 'settled' && !r.replay)).toHaveLength(1);
    expect(await spendsFor(key)).toBe(1);
    expect((await getSpendVsCap(t.pool, { channelId: channelIds[0] })).manual.spentCredits).toBe(33);
  });

  it('releasing twice changes nothing the second time; releasing a settled one changes nothing', async () => {
    const { channelIds } = await makeCreator(t.pool, { manualCap: 100 });
    const ch = channelIds[0];
    const k1 = 'op-' + randomUUID();
    await reserve(t.pool, { channelId: ch, capKind: 'manual', worstCaseCostMicros: usd(30), operationKey: k1 });
    const a = await release(t.pool, { operationKey: k1 });
    const b = await release(t.pool, { operationKey: k1 });
    expect(a.replay).toBe(false);
    expect(b.replay).toBe(true);
    expect(b.reservation).toEqual(a.reservation);

    const k2 = 'op-' + randomUUID();
    await reserve(t.pool, { channelId: ch, capKind: 'manual', worstCaseCostMicros: usd(30), operationKey: k2 });
    await settle(t.pool, { operationKey: k2, actualCostMicros: usd(10) });
    const c = await release(t.pool, { operationKey: k2 });
    expect(c).toMatchObject({ replay: true, reservation: { state: 'settled' } });
    expect((await getSpendVsCap(t.pool, { channelId: ch })).manual).toMatchObject({ spentCredits: 10, reservedCredits: 0 });
    expect(await checkStoredTotals(t.pool)).toEqual([]);
  });

  it('the database itself refuses a second spend entry with one key', async () => {
    const { channelIds } = await makeCreator(t.pool, { manualCap: 100 });
    const key = 'op-' + randomUUID();
    await reserve(t.pool, { channelId: channelIds[0], capKind: 'manual', worstCaseCostMicros: usd(10), operationKey: key });
    await settle(t.pool, { operationKey: key, actualCostMicros: usd(10) });
    await expect(
      t.pool.query(
        `insert into ledger_entries (cap_id, creator_id, channel_id, operation_key, kind, credits, provider_cost_micros,
                                     period_start, reservation_id)
         select cap_id, creator_id, channel_id, operation_key, 'spend', 1, 1, period_start, reservation_id
           from ledger_entries where operation_key = $1`,
        [key],
      ),
    ).rejects.toMatchObject({ code: '23505' });
  });

  it('reusing a key for a different cap is an error, not a silent replay', async () => {
    const { channelIds } = await makeCreator(t.pool, { manualCap: 100, autopilotCap: 100 });
    const key = 'op-' + randomUUID();
    await reserve(t.pool, { channelId: channelIds[0], capKind: 'manual', worstCaseCostMicros: usd(10), operationKey: key });
    await expect(
      reserve(t.pool, { channelId: channelIds[0], capKind: 'autopilot', worstCaseCostMicros: usd(10), operationKey: key }),
    ).rejects.toThrow(/already used/);
  });
});
