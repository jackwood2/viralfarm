// REQ-TECH-22: an operation key is unique in reservations and among spend entries; reserving, settling
// or releasing twice with one key changes nothing the second time and returns the first outcome.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomUUID } from 'node:crypto';
import { createLedgerTestDb, makeCreator, allAtOnce, usd, type LedgerTestDb } from './helpers/ledger-db';
import { reserve, settle, release, getSpendVsCap, checkStoredTotals } from '../lib/ledger';

let t: LedgerTestDb;
beforeAll(async () => (t = await createLedgerTestDb('tech22', { poolSize: 10 })));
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

// The database itself enforces "unique in reservations and among spend entries", each guard on its
// own (the advisory lock and the other index would otherwise hide a missing one).
describe('REQ-TECH-22 the database enforces each uniqueness on its own', () => {
  async function settledKey() {
    const { channelIds } = await makeCreator(t.pool, { manualCap: 100 });
    const key = 'op-' + randomUUID();
    await reserve(t.pool, { channelId: channelIds[0], capKind: 'manual', worstCaseCostMicros: usd(10), operationKey: key });
    await settle(t.pool, { operationKey: key, actualCostMicros: usd(4) });
    return { ch: channelIds[0], key };
  }

  it('a second reservation row with an existing operation key is refused', async () => {
    const { key } = await settledKey();
    await expect(
      t.pool.query(
        `insert into reservations (operation_key, cap_id, creator_id, channel_id, period_start, credits)
         select operation_key, cap_id, creator_id, channel_id, period_start, 1 from reservations where operation_key = $1`,
        [key],
      ),
    ).rejects.toMatchObject({ code: '23505', constraint: 'reservations_operation_key_key' });
  });

  it('a second spend entry with the same key on another reservation is refused (one spend per key)', async () => {
    const { ch, key } = await settledKey();
    const other = 'op-' + randomUUID();
    await reserve(t.pool, { channelId: ch, capKind: 'manual', worstCaseCostMicros: usd(10), operationKey: other });
    await expect(
      t.pool.query(
        `insert into ledger_entries (cap_id, creator_id, channel_id, operation_key, kind, credits, provider_cost_micros, period_start, reservation_id)
         select r.cap_id, r.creator_id, r.channel_id, $1, 'spend', 1, 1, r.period_start, r.id from reservations r where r.operation_key = $2`,
        [key, other],
      ),
    ).rejects.toMatchObject({ code: '23505', constraint: 'ledger_entries_one_spend_per_key' });
  });

  it('a second spend entry on the same reservation under another key is refused (one spend per reservation)', async () => {
    const { key } = await settledKey();
    await expect(
      t.pool.query(
        `insert into ledger_entries (cap_id, creator_id, channel_id, operation_key, kind, credits, provider_cost_micros, period_start, reservation_id)
         select cap_id, creator_id, channel_id, operation_key || ':again', 'spend', 1, 1, period_start, reservation_id
           from ledger_entries where operation_key = $1`,
        [key],
      ),
    ).rejects.toMatchObject({ code: '23505', constraint: 'ledger_entries_one_spend_per_reservation' });
  });
});

describe('REQ-TECH-22 a replay reports the reservation as it really is', () => {
  it('after settle or release, reserving with the key again returns that reservation, holding nothing', async () => {
    const { channelIds } = await makeCreator(t.pool, { manualCap: 100 });
    const ch = channelIds[0];
    const k1 = 'op-' + randomUUID(), k2 = 'op-' + randomUUID();
    await reserve(t.pool, { channelId: ch, capKind: 'manual', worstCaseCostMicros: usd(30), operationKey: k1 });
    await settle(t.pool, { operationKey: k1, actualCostMicros: usd(10) });
    await reserve(t.pool, { channelId: ch, capKind: 'manual', worstCaseCostMicros: usd(30), operationKey: k2 });
    await release(t.pool, { operationKey: k2 });

    const a = await reserve(t.pool, { channelId: ch, capKind: 'manual', worstCaseCostMicros: usd(30), operationKey: k1 });
    const b = await reserve(t.pool, { channelId: ch, capKind: 'manual', worstCaseCostMicros: usd(30), operationKey: k2 });
    expect(a).toMatchObject({ granted: true, replay: true, held: false, reservation: { state: 'settled' } });
    expect(b).toMatchObject({ granted: true, replay: true, held: false, reservation: { state: 'released' } });
    // Nothing was held by either replay.
    expect((await getSpendVsCap(t.pool, { channelId: ch })).manual).toMatchObject({ spentCredits: 10, reservedCredits: 0 });
    const open = await reserve(t.pool, { channelId: ch, capKind: 'manual', worstCaseCostMicros: usd(5), operationKey: 'op-' + randomUUID() });
    expect(open).toMatchObject({ granted: true, replay: false, held: true });
  });

  it('settle and release racing on one key from 8 connections, 30 rounds: no call errors, one outcome wins', async () => {
    for (let round = 0; round < 30; round++) {
      const { channelIds } = await makeCreator(t.pool, { manualCap: 100 });
      const key = 'op-' + randomUUID();
      await reserve(t.pool, { channelId: channelIds[0], capKind: 'manual', worstCaseCostMicros: usd(40), operationKey: key });
      const results = await allAtOnce(8, async (i, ready) => {
        await ready;
        try {
          return i % 2 ? await release(t.pool, { operationKey: key }) : await settle(t.pool, { operationKey: key, actualCostMicros: usd(25) });
        } catch (e) {
          return e as Error;
        }
      });
      expect(results.filter((r) => r instanceof Error)).toEqual([]);
      const m = (await getSpendVsCap(t.pool, { channelId: channelIds[0] })).manual;
      expect([0, 25]).toContain(m.spentCredits);
      expect(m.reservedCredits).toBe(0);
    }
    expect(await checkStoredTotals(t.pool)).toEqual([]);
  });

  // Phase-3 Verifier's F5: settling a released key again wrote another settle_after_release alert each time.
  describe('settling a released key again changes nothing the second time', () => {
    async function releasedKey() {
      const { channelIds } = await makeCreator(t.pool, { manualCap: 100 });
      const key = 'op-' + randomUUID();
      await reserve(t.pool, { channelId: channelIds[0], capKind: 'manual', worstCaseCostMicros: usd(20), operationKey: key });
      await release(t.pool, { operationKey: key });
      const alerts = async () =>
        (await t.pool.query(`select count(*)::int as n from alerts where operation_key = $1 and kind = 'settle_after_release'`, [key])).rows[0].n as number;
      const costs = async () => (await t.pool.query(`select call_id, borne_by from cost_log where operation_key = $1 order by id`, [key])).rows;
      return { key, alerts, costs };
    }
    const costLog = (callId?: string) => ({ provider: 'llm', unit: 'tokens', unitsUsed: 1, ...(callId ? { callId } : {}) });

    it('the same call reported three times: one cost row, one alert', async () => {
      const { key, alerts, costs } = await releasedKey();
      for (let i = 0; i < 3; i++) {
        const r = await settle(t.pool, { operationKey: key, actualCostMicros: usd(4), costLog: costLog('call-1') });
        expect(r).toMatchObject({ outcome: 'not_charged', costLogged: i === 0 });
      }
      expect(await costs()).toEqual([{ call_id: 'call-1', borne_by: 'viralfarm' }]);
      expect(await alerts()).toBe(1);
    });

    it('without a call identity, or without a cost at all, only the first settle writes anything', async () => {
      for (const withCost of [true, false]) {
        const { key, alerts, costs } = await releasedKey();
        for (let i = 0; i < 3; i++) {
          const r = await settle(t.pool, { operationKey: key, actualCostMicros: usd(4), ...(withCost ? { costLog: costLog() } : {}) });
          expect(r).toMatchObject({ outcome: 'not_charged', costLogged: withCost && i === 0 });
        }
        expect((await costs()).length).toBe(withCost ? 1 : 0);
        expect(await alerts()).toBe(1);
      }
    });

    it('a different call identity is a second real run: its cost is logged and alerted once', async () => {
      const { key, alerts, costs } = await releasedKey();
      for (const id of ['call-1', 'call-2', 'call-2', 'call-1']) {
        await settle(t.pool, { operationKey: key, actualCostMicros: usd(4), costLog: costLog(id) });
      }
      expect((await costs()).map((r) => r.call_id)).toEqual(['call-1', 'call-2']);
      expect(await alerts()).toBe(2);
    });

    it('the same report from 10 connections at once: one cost row, one alert', async () => {
      const { key, alerts, costs } = await releasedKey();
      await allAtOnce(10, async (_i, ready) => {
        await ready;
        return settle(t.pool, { operationKey: key, actualCostMicros: usd(4), costLog: costLog() });
      });
      expect((await costs()).length).toBe(1);
      expect(await alerts()).toBe(1);
    });
  });
});
