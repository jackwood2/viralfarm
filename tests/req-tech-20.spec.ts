// REQ-TECH-20: credits are whole; a cost in millionths of a dollar converts by integer arithmetic,
// divided by CREDIT_USD_MICROS (10,000) and rounded up; no floating-point value is stored anywhere in
// the ledger.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomUUID } from 'node:crypto';
import { createLedgerTestDb, makeCreator, type LedgerTestDb } from './helpers/ledger-db';
import { creditsFromMicros, loadLedgerConfig, reserve, settle } from '../lib/ledger';

let t: LedgerTestDb;
beforeAll(async () => (t = await createLedgerTestDb('tech20')));
afterAll(async () => t?.drop());

describe('REQ-TECH-20 credit conversion', () => {
  it('1, 9,999, 10,000 and 10,001 millionths convert to 1, 1, 1 and 2 credits', () => {
    expect([1, 9_999, 10_000, 10_001].map((m) => creditsFromMicros(m))).toEqual([1, 1, 1, 2]);
  });

  it('other edges: zero, exact multiples, and values past 2^32', () => {
    expect(creditsFromMicros(0)).toBe(0);
    expect(creditsFromMicros(20_000)).toBe(2);
    expect(creditsFromMicros(20_001)).toBe(3);
    expect(creditsFromMicros(5_000_000_000_001)).toBe(500_000_001);
    expect(creditsFromMicros(Number.MAX_SAFE_INTEGER)).toBe(900_719_925_475);
  });

  it('refuses anything that is not a whole, non-negative, safe integer', () => {
    expect(() => creditsFromMicros(-1)).toThrow();
    expect(() => creditsFromMicros(1.5)).toThrow();
    expect(() => creditsFromMicros(Number.NaN)).toThrow();
    expect(() => creditsFromMicros(2 ** 60)).toThrow();
  });

  it('CREDIT_USD_MICROS is one config constant, 10,000 by default', () => {
    expect(loadLedgerConfig({}).creditUsdMicros).toBe(10_000);
    const cfg = loadLedgerConfig({ CREDIT_USD_MICROS: '20000' });
    expect(creditsFromMicros(20_001, cfg)).toBe(2);
    expect(() => loadLedgerConfig({ CREDIT_USD_MICROS: '0.5' })).toThrow();
  });

  it('a settled cost of 10,001 millionths is recorded as 2 credits', async () => {
    const { channelIds } = await makeCreator(t.pool, { manualCap: 10 });
    const key = 'op-' + randomUUID();
    const r = await reserve(t.pool, { channelId: channelIds[0], capKind: 'manual', worstCaseCostMicros: 30_000, operationKey: key });
    expect(r.granted && r.reservation.credits).toBe(3);
    const s = await settle(t.pool, { operationKey: key, actualCostMicros: 10_001 });
    expect(s.outcome === 'settled' && s.entry.credits).toBe(2);
  });

  it('no column in any ledger table is a floating-point type', async () => {
    const { rows } = await t.pool.query(
      `select table_name, column_name, data_type from information_schema.columns
        where table_schema = 'public'
          and table_name in ('creators', 'channels', 'budget_caps', 'cap_periods', 'reservations',
                             'ledger_entries', 'cost_log', 'alerts')`,
    );
    expect(rows.length).toBeGreaterThan(40);
    const floats = rows.filter((r) => ['real', 'double precision', 'numeric', 'money'].includes(r.data_type));
    expect(floats).toEqual([]);
    const money = rows.filter((r) => /credits|micros|units_used/.test(r.column_name));
    expect(money.length).toBeGreaterThan(5);
    for (const r of money) expect(`${r.table_name}.${r.column_name}:${r.data_type}`).toMatch(/:bigint$/);
  });
});
