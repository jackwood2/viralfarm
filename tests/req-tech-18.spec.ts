// REQ-TECH-18: a reservation holds its cap, period, credits, operation key, job and stage, state and
// when it was opened and closed; remaining = cap - (the period's entries + its open reservations).
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomUUID } from 'node:crypto';
import { createLedgerTestDb, makeCreator, ledgerImplies, currentPeriod, usd, type LedgerTestDb } from './helpers/ledger-db';
import { reserve, settle, release, getSpendVsCap } from '../lib/ledger';

let t: LedgerTestDb;
beforeAll(async () => (t = await createLedgerTestDb('tech18')));
afterAll(async () => t?.drop());

describe('REQ-TECH-18 reservations and the remaining-budget formula', () => {
  it('a reservation holds every listed field, and closing it sets its state and closed time', async () => {
    const { channelIds } = await makeCreator(t.pool, { manualCap: 100 });
    const jobId = randomUUID();
    const r = await reserve(t.pool, { channelId: channelIds[0], capKind: 'manual', worstCaseCostMicros: usd(10), jobId, stage: 'render' });
    if (!r.granted) throw new Error('refused');
    expect(r.reservation).toMatchObject({
      channelId: channelIds[0], periodStart: currentPeriod(), credits: 10, jobId, stage: 'render', state: 'open', closedAt: null,
    });
    expect(r.reservation.operationKey).toBeTruthy();
    expect(r.reservation.capId).toBeTruthy();
    expect(r.reservation.openedAt).toBeInstanceOf(Date);

    const rel = await release(t.pool, { operationKey: r.reservation.operationKey });
    expect(rel.reservation.state).toBe('released');
    expect(rel.reservation.closedAt).toBeInstanceOf(Date);
  });

  it('remaining equals cap - (entries + open reservations) after every step of reserve, settle and release', async () => {
    const { channelIds } = await makeCreator(t.pool, { manualCap: 100 });
    const ch = channelIds[0];
    const period = currentPeriod();
    const check = async () => {
      const got = (await getSpendVsCap(t.pool, { channelId: ch })).manual;
      const want = await ledgerImplies(t.pool, ch, 'manual', period);
      expect({ cap: got.capCredits, spent: got.spentCredits, reserved: got.reservedCredits, remaining: got.remainingCredits }).toEqual(want);
      return got;
    };
    const key = () => 'op-' + randomUUID();

    const a = key(), b = key(), c = key();
    expect((await reserve(t.pool, { channelId: ch, capKind: 'manual', worstCaseCostMicros: usd(30), operationKey: a })).granted).toBe(true);
    expect((await check()).remainingCredits).toBe(70);
    expect((await reserve(t.pool, { channelId: ch, capKind: 'manual', worstCaseCostMicros: usd(25), operationKey: b })).granted).toBe(true);
    expect((await check()).remainingCredits).toBe(45);
    await settle(t.pool, { operationKey: a, actualCostMicros: usd(12) });
    expect(await check()).toMatchObject({ spentCredits: 12, reservedCredits: 25, remainingCredits: 63 });
    await release(t.pool, { operationKey: b });
    expect(await check()).toMatchObject({ spentCredits: 12, reservedCredits: 0, remainingCredits: 88 });
    expect((await reserve(t.pool, { channelId: ch, capKind: 'manual', worstCaseCostMicros: usd(88), operationKey: c })).granted).toBe(true);
    expect((await check()).remainingCredits).toBe(0);
    const refused = await reserve(t.pool, { channelId: ch, capKind: 'manual', worstCaseCostMicros: usd(1), operationKey: key() });
    expect(refused.granted).toBe(false);
    await settle(t.pool, { operationKey: c, actualCostMicros: usd(88) });
    expect(await check()).toMatchObject({ spentCredits: 100, reservedCredits: 0, remainingCredits: 0 });
  });

  it('an invalid state change on a reservation is refused by the database', async () => {
    const { channelIds } = await makeCreator(t.pool, { manualCap: 100 });
    const key = 'op-' + randomUUID();
    await reserve(t.pool, { channelId: channelIds[0], capKind: 'manual', worstCaseCostMicros: usd(5), operationKey: key });
    await release(t.pool, { operationKey: key });
    await expect(
      t.pool.query(`update reservations set state = 'open', closed_at = null where operation_key = $1`, [key]),
    ).rejects.toThrow(/never changes/);
    await expect(t.pool.query(`update reservations set state = 'bogus' where operation_key = $1`, [key])).rejects.toThrow();
  });

  it('a reservation is never deleted, and the table is never truncated, even by its owner', async () => {
    const { channelIds } = await makeCreator(t.pool, { manualCap: 100 });
    const key = 'op-' + randomUUID();
    await reserve(t.pool, { channelId: channelIds[0], capKind: 'manual', worstCaseCostMicros: usd(5), operationKey: key });
    await expect(t.pool.query(`delete from reservations where operation_key = $1`, [key])).rejects.toThrow(/history/);
    await expect(t.pool.query(`truncate reservations cascade`)).rejects.toThrow(/refused/);
    const { rows } = await t.pool.query(`select count(*)::int as n from reservations where operation_key = $1`, [key]);
    expect(rows[0].n).toBe(1);
  });
});
