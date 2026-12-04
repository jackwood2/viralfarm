// REQ-TECH-21: settling writes one spend entry for the actual cost and marks the reservation settled,
// in one transaction; above the reservation, only the reserved amount is recorded, the excess is
// ViralFarm's, and an alert is raised.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomUUID } from 'node:crypto';
import { createLedgerTestDb, makeCreator, usd, type LedgerTestDb } from './helpers/ledger-db';
import { reserve, settle, getSpendVsCap } from '../lib/ledger';

let t: LedgerTestDb;
beforeAll(async () => (t = await createLedgerTestDb('tech21')));
afterAll(async () => t?.drop());

async function reserved(cap: number, credits: number) {
  const { channelIds } = await makeCreator(t.pool, { manualCap: cap });
  const key = 'op-' + randomUUID();
  const r = await reserve(t.pool, { channelId: channelIds[0], capKind: 'manual', worstCaseCostMicros: usd(credits), operationKey: key });
  if (!r.granted) throw new Error('refused');
  return { ch: channelIds[0], key };
}

describe('REQ-TECH-21 settling', () => {
  it('settling for less than reserved records the actual and frees the rest', async () => {
    const { ch, key } = await reserved(100, 40);
    const s = await settle(t.pool, { operationKey: key, actualCostMicros: usd(15) - 1 });
    expect(s).toMatchObject({ outcome: 'settled', chargedCredits: 15, excessCredits: 0, replay: false });
    const m = (await getSpendVsCap(t.pool, { channelId: ch })).manual;
    expect(m).toMatchObject({ spentCredits: 15, reservedCredits: 0, remainingCredits: 85 });
    const { rows } = await t.pool.query(`select state from reservations where operation_key = $1`, [key]);
    expect(rows[0].state).toBe('settled');
    const a = await t.pool.query(`select count(*)::int as n from alerts where operation_key = $1`, [key]);
    expect(a.rows[0].n).toBe(0);
  });

  it('settling for more than reserved records only the reserved amount and raises an alert', async () => {
    const { ch, key } = await reserved(40, 40); // the reservation takes the whole cap
    const s = await settle(t.pool, { operationKey: key, actualCostMicros: usd(55) });
    if (s.outcome !== 'settled') throw new Error('not settled');
    expect(s.chargedCredits).toBe(40);
    expect(s.excessCredits).toBe(15);
    expect(s.entry.credits).toBe(40);
    expect(s.entry.providerCostMicros).toBe(usd(55)); // what the provider really charged, kept for the record
    const m = (await getSpendVsCap(t.pool, { channelId: ch })).manual;
    expect(m).toMatchObject({ capCredits: 40, spentCredits: 40, reservedCredits: 0, remainingCredits: 0 });
    const { rows } = await t.pool.query(`select kind, detail from alerts where operation_key = $1`, [key]);
    expect(rows).toHaveLength(1);
    expect(rows[0].kind).toBe('actual_cost_over_reservation');
    expect(rows[0].detail).toMatchObject({ reservedCredits: 40, actualCredits: 55, excessCredits: 15 });
  });

  it('the entry and the state change are one transaction: a failure after them leaves neither', async () => {
    const { key } = await reserved(100, 10);
    const c = await t.connect();
    try {
      await c.query('begin');
      await settle(c, { operationKey: key, actualCostMicros: usd(5) });
      await c.query('rollback'); // e.g. the caller's own step failed
    } finally {
      await c.end();
    }
    const r = await t.pool.query(`select state from reservations where operation_key = $1`, [key]);
    expect(r.rows[0].state).toBe('open');
    const e = await t.pool.query(`select count(*)::int as n from ledger_entries where operation_key = $1`, [key]);
    expect(e.rows[0].n).toBe(0);
  });

  it('a library call with a client outside any transaction is refused rather than run non-atomically', async () => {
    const { key } = await reserved(100, 10);
    const c = await t.connect();
    try {
      await expect(settle(c, { operationKey: key, actualCostMicros: usd(5) })).rejects.toThrow(/transaction/);
    } finally {
      await c.end();
    }
  });

  it('an alert, once written, cannot be changed, deleted or truncated, even by the table owner', async () => {
    const { key } = await reserved(10, 10);
    await settle(t.pool, { operationKey: key, actualCostMicros: usd(20) });
    await expect(t.pool.query(`update alerts set kind = 'x' where operation_key = $1`, [key])).rejects.toThrow(/refused/);
    await expect(t.pool.query(`delete from alerts where operation_key = $1`, [key])).rejects.toThrow(/refused/);
    await expect(t.pool.query(`truncate alerts`)).rejects.toThrow(/refused/);
  });
});
