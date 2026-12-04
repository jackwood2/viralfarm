// Verifier's attack (docs/verification/ledger-2026-12-04.md), REQ-TECH-20, REQ-PROD-43: zero, one
// millionth of a dollar, values near the limits of the column types, negative and non-integer inputs
// (which must be refused, never rounded), through every public entry point that takes an amount.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomUUID } from 'node:crypto';
import { createLedgerTestDb, makeCreator, ledgerTestConfig, usd, type LedgerTestDb } from './helpers/ledger-db';
import {
  reserve, settle, setCap, logProviderCost, getSpendVsCap, checkStoredTotals, creditsFromMicros, loadLedgerConfig,
  worstCaseLlmCostMicros, worstCaseTtsCostMicros,
} from '../lib/ledger';

let t: LedgerTestDb;
beforeAll(async () => (t = await createLedgerTestDb('vnumbers')));
afterAll(async () => t?.drop());

const MAX = Number.MAX_SAFE_INTEGER;
const BAD: unknown[] = [-1, -0.5, 0.5, 1.5, 10_000.0001, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, MAX + 1, 2 ** 63, '100', 10n, null, undefined, {}];
const cfgBig = ledgerTestConfig({ planMonthlyCredits: MAX, freeTierCredits: MAX });

describe('verify: amounts at the edges', () => {
  it('reserve refuses every bad amount, and zero, and records nothing', async () => {
    const { channelIds } = await makeCreator(t.pool, { manualCap: 1000 });
    for (const v of [...BAD, 0]) {
      await expect(
        reserve(t.pool, { channelId: channelIds[0], capKind: 'manual', worstCaseCostMicros: v as number, operationKey: 'op-' + randomUUID() }),
        String(v),
      ).rejects.toThrow();
    }
    const { rows } = await t.pool.query(`select count(*)::int as n from reservations where channel_id = $1`, [channelIds[0]]);
    expect(rows[0].n).toBe(0);
  });

  it('one millionth of a dollar reserves one credit and settles as one credit', async () => {
    const { channelIds } = await makeCreator(t.pool, { manualCap: 1 });
    const key = 'op-' + randomUUID();
    const r = await reserve(t.pool, { channelId: channelIds[0], capKind: 'manual', worstCaseCostMicros: 1, operationKey: key });
    expect(r.granted && r.reservation.credits).toBe(1);
    const s = await settle(t.pool, { operationKey: key, actualCostMicros: 1 });
    expect(s.outcome === 'settled' && [s.entry.credits, s.entry.providerCostMicros]).toEqual([1, 1]);
  });

  it('settling for zero records a zero entry and frees the whole hold', async () => {
    const { channelIds } = await makeCreator(t.pool, { manualCap: 5 });
    const key = 'op-' + randomUUID();
    await reserve(t.pool, { channelId: channelIds[0], capKind: 'manual', worstCaseCostMicros: usd(5), operationKey: key });
    const s = await settle(t.pool, { operationKey: key, actualCostMicros: 0 });
    expect(s.outcome === 'settled' && s.chargedCredits).toBe(0);
    expect((await getSpendVsCap(t.pool, { channelId: channelIds[0] })).manual).toMatchObject({ spentCredits: 0, reservedCredits: 0, remainingCredits: 5 });
  });

  it('settle refuses every bad actual cost and leaves the reservation open and untouched', async () => {
    const { channelIds } = await makeCreator(t.pool, { manualCap: 100 });
    const key = 'op-' + randomUUID();
    await reserve(t.pool, { channelId: channelIds[0], capKind: 'manual', worstCaseCostMicros: usd(10), operationKey: key });
    for (const v of BAD) {
      await expect(settle(t.pool, { operationKey: key, actualCostMicros: v as number }), String(v)).rejects.toThrow();
    }
    const { rows } = await t.pool.query(`select state from reservations where operation_key = $1`, [key]);
    expect(rows[0].state).toBe('open');
    expect((await getSpendVsCap(t.pool, { channelId: channelIds[0] })).manual).toMatchObject({ spentCredits: 0, reservedCredits: 10 });
  });

  it('setCap refuses every bad value; the cap is unchanged', async () => {
    const { channelIds } = await makeCreator(t.pool, { manualCap: 7, activePlan: true });
    for (const v of BAD) {
      await expect(setCap(t.pool, { channelId: channelIds[0], kind: 'manual', credits: v as number }, cfgBig), String(v)).rejects.toThrow();
    }
    expect((await getSpendVsCap(t.pool, { channelId: channelIds[0] })).manual.capCredits).toBe(7);
  });

  it('the cost log and the worst-case helpers refuse bad values too', async () => {
    for (const v of BAD) {
      await expect(logProviderCost(t.pool, { provider: 'p', unit: 'u', unitsUsed: 1, costMicros: v as number, borneBy: 'viralfarm' }), String(v)).rejects.toThrow();
      await expect(logProviderCost(t.pool, { provider: 'p', unit: 'u', unitsUsed: v as number, costMicros: 1, borneBy: 'viralfarm' }), String(v)).rejects.toThrow();
      expect(() => worstCaseLlmCostMicros({ inputTokens: v as number, maxTokens: 1, inputMicrosPerMillionTokens: 1, outputMicrosPerMillionTokens: 1 }), String(v)).toThrow();
      expect(() => worstCaseTtsCostMicros({ characters: 1, microsPerMillionCharacters: v as number }), String(v)).toThrow();
      expect(() => creditsFromMicros(v as number), String(v)).toThrow();
    }
  });

  it('config constants refuse non-whole values', () => {
    for (const v of ['-5', '1.5', '1e4', '0x10', ' ', '9007199254740993', 'abc']) {
      expect(() => loadLedgerConfig({ PLAN_MONTHLY_CREDITS: v }), v).toThrow();
    }
    expect(() => loadLedgerConfig({ CREDIT_USD_MICROS: '0' })).toThrow();
  });

  it('near the limits: a cap of 2^53-1 credits and a reservation of 2^53-1 millionths work exactly', async () => {
    const { channelIds } = await makeCreator(t.pool, { activePlan: true });
    const ch = channelIds[0];
    expect((await setCap(t.pool, { channelId: ch, kind: 'manual', credits: MAX }, cfgBig)).ok).toBe(true);
    const key = 'op-' + randomUUID();
    const r = await reserve(t.pool, { channelId: ch, capKind: 'manual', worstCaseCostMicros: MAX, operationKey: key });
    expect(r.granted && r.reservation.credits).toBe(900_719_925_475);
    const s = await settle(t.pool, { operationKey: key, actualCostMicros: MAX });
    expect(s.outcome === 'settled' && s.chargedCredits).toBe(900_719_925_475);
    const m = (await getSpendVsCap(t.pool, { channelId: ch })).manual;
    expect(m).toMatchObject({ capCredits: MAX, spentCredits: 900_719_925_475, remainingCredits: MAX - 900_719_925_475 });
    // A second channel's cap would take the creator's total past 2^53: refused, not wrapped.
    const other = await t.pool.query(`insert into channels (creator_id) select creator_id from channels where id = $1 returning id`, [ch]);
    const res = await setCap(t.pool, { channelId: other.rows[0].id, kind: 'manual', credits: 1 }, cfgBig);
    expect(res.ok).toBe(false);
    expect(await checkStoredTotals(t.pool)).toEqual([]);
  });

  it('the database refuses a zero or negative reservation and a negative spend even if code tried', async () => {
    const { channelIds } = await makeCreator(t.pool, { manualCap: 100 });
    const key = 'op-' + randomUUID();
    await reserve(t.pool, { channelId: channelIds[0], capKind: 'manual', worstCaseCostMicros: usd(10), operationKey: key });
    const r = (await t.pool.query(`select * from reservations where operation_key = $1`, [key])).rows[0];
    for (const credits of [0, -1]) {
      await expect(
        t.pool.query(`insert into reservations (operation_key, cap_id, creator_id, channel_id, period_start, credits) values ($1, $2, $3, $4, $5, $6)`,
          ['x-' + randomUUID(), r.cap_id, r.creator_id, r.channel_id, r.period_start, credits]),
      ).rejects.toMatchObject({ code: '23514' });
    }
    await expect(
      t.pool.query(`insert into ledger_entries (cap_id, creator_id, channel_id, operation_key, kind, credits, provider_cost_micros, period_start, reservation_id)
                    values ($1, $2, $3, $4, 'spend', -1, 0, $5, $6)`, [r.cap_id, r.creator_id, r.channel_id, 'y-' + randomUUID(), r.period_start, r.id]),
    ).rejects.toMatchObject({ code: '23514' });
    await expect(t.pool.query(`update cap_periods set spent_credits = -1 where cap_id = $1`, [r.cap_id])).rejects.toMatchObject({ code: '23514' });
  });
});
