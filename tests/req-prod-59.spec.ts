// REQ-PROD-59: the balance and every entry are exact, held to a millionth of a credit, with no rounding
// up to a whole credit when something is charged; credits are rounded only where they are shown.
// RTM: a hundred charges of a fraction of a credit each lower the balance by their exact sum, to a
// millionth of a credit; the balance shown to the creator is rounded.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createLedgerTestDb, seeded, newCreator, project, key, env, CREDIT, expectedMicroCredits, type LedgerTestDb } from './helpers/credits-db';
import { balance, charge, purchaseCredits, formatCredits } from '../lib/credits';

let t: LedgerTestDb;
beforeAll(async () => (t = await createLedgerTestDb('cprod59')));
afterAll(async () => t?.drop());

describe('REQ-PROD-59 exact to a millionth of a credit', () => {
  it('a hundred charges of a fraction of a credit each lower the balance by their exact sum', async () => {
    const { creatorId } = await newCreator(t.pool);
    await purchaseCredits(t.pool, { creatorId, microCredits: 100 * CREDIT, hasPaidPlan: true, verified: true, idempotencyKey: key() });
    const before = await balance(t.pool, creatorId);

    // A credit covers $0.003 here, so each charge (at most $0.0029) is a fraction of a credit, and
    // most of them are not a whole number of millionths before rounding.
    const covers = 3_000;
    const rnd = seeded(59);
    let expected = 0;
    for (let i = 0; i < 100; i++) {
      const cost = 1 + Math.floor(rnd() * 2_999);
      const r = await charge(
        t.pool,
        { creatorId, projectId: project(), kind: 'model', providerCostUsdMicros: cost, idempotencyKey: key() },
        { env: env({ CREDIT_COVERS_USD_MICROS: String(covers) }) },
      );
      const want = expectedMicroCredits(cost, covers);
      expect(r.entry.microCredits).toBe(-want);
      expect(want).toBeLessThan(CREDIT);
      expected += want;
    }
    expect(await balance(t.pool, creatorId)).toBe(before - expected);
  });

  it('a charge is rounded up to the millionth of a credit, never to a whole credit', async () => {
    const { creatorId } = await newCreator(t.pool);
    // $0.000001 at a credit covering $0.000003: a third of a credit is 333,333.33… millionths -> 333,334.
    const r = await charge(t.pool, { creatorId, projectId: project(), kind: 'model', providerCostUsdMicros: 1, idempotencyKey: key() }, { env: env({ CREDIT_COVERS_USD_MICROS: '3' }) });
    expect(r.entry.microCredits).toBe(-333_334);
    expect(await balance(t.pool, creatorId)).toBe(-333_334);
  });

  it('no column of an entry is a floating-point type', async () => {
    const { rows } = await t.pool.query(
      `select column_name, data_type from information_schema.columns
        where table_schema = 'public' and table_name = 'credit_entries' and data_type in ('real', 'double precision', 'numeric')`,
    );
    expect(rows).toEqual([]);
  });

  it('the balance shown is rounded down to whole credits (or to the decimals asked for), never shown as more than it is', () => {
    expect(formatCredits(12_345_678)).toBe('12');
    expect(formatCredits(12_999_999)).toBe('12');
    expect(formatCredits(12_345_678, 2)).toBe('12.34');
    expect(formatCredits(1_000_000)).toBe('1');
    expect(formatCredits(0)).toBe('0');
    expect(formatCredits(-400_000)).toBe('-1');
    expect(formatCredits(-2_000_000)).toBe('-2');
    expect(formatCredits(-400_000, 1)).toBe('-0.4');
    expect(formatCredits(5, 6)).toBe('0.000005');
    expect(() => formatCredits(1.5)).toThrow();
  });
});
