// REQ-PROD-60: what is deducted for a paid step is its provider cost in dollars converted to credits at
// one setting, CREDIT_COVERS_USD_MICROS (the provider cost one credit covers). Every entry records the
// provider cost, the credits and the rate used; a change of rate alters no past entry.
// RTM: an entry records provider cost, credits and rate; changing CREDIT_COVERS_USD_MICROS changes the
// credits of the next charge for the same cost and leaves earlier entries and the balance they made
// unchanged.
// Also here: charge()'s idempotency (the same key deducts once) and the setting having no default.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createLedgerTestDb, allAtOnce, newCreator, project, key, env, sumOfEntries, entryCount, type LedgerTestDb } from './helpers/credits-db';
import { balance, charge, creditsForCost, CreditsError } from '../lib/credits';

let t: LedgerTestDb;
beforeAll(async () => (t = await createLedgerTestDb('cprod60')));
afterAll(async () => t?.drop());

describe('REQ-PROD-60 provider cost converted at one setting; every entry records cost, credits and rate', () => {
  it('an entry records the creator, project, kind, provider cost, credits, both rates, its key and when', async () => {
    const { creatorId } = await newCreator(t.pool);
    const p = project();
    const k = key();
    const r = await charge(t.pool, { creatorId, projectId: p, kind: 'screening', providerCostUsdMicros: 1_250, idempotencyKey: k }, { env: env() });
    const { rows } = await t.pool.query(`select * from credit_entries where id = $1`, [r.entry.id]);
    expect(rows).toHaveLength(1);
    const row = rows[0];
    expect(row.creator_id).toBe(creatorId);
    expect(row.project_id).toBe(p);
    expect(row.kind).toBe('screening');
    expect(Number(row.provider_cost_usd_micros)).toBe(1_250);
    expect(Number(row.micro_credits)).toBe(-2_500_000);
    expect(Number(row.credit_covers_usd_micros)).toBe(500);
    expect(Number(row.credits_per_usd)).toBe(1_000);
    expect(row.idempotency_key).toBe(k);
    expect(row.created_at).toBeInstanceOf(Date);
    expect(r.entry).toMatchObject({ creatorId, projectId: p, kind: 'screening', providerCostUsdMicros: 1_250, microCredits: -2_500_000, creditCoversUsdMicros: 500, creditsPerUsd: 1_000, idempotencyKey: k });
  });

  it('changing CREDIT_COVERS_USD_MICROS changes the next charge for the same cost and leaves earlier entries and the balance they made unchanged', async () => {
    const { creatorId } = await newCreator(t.pool);
    const first = await charge(t.pool, { creatorId, projectId: project(), kind: 'model', providerCostUsdMicros: 4_000, idempotencyKey: key() }, { env: env({ CREDIT_COVERS_USD_MICROS: '500' }) });
    const firstRow = (await t.pool.query(`select * from credit_entries where id = $1`, [first.entry.id])).rows[0];
    const afterFirst = await balance(t.pool, creatorId);
    expect(afterFirst).toBe(-8_000_000);

    const second = await charge(t.pool, { creatorId, projectId: project(), kind: 'model', providerCostUsdMicros: 4_000, idempotencyKey: key() }, { env: env({ CREDIT_COVERS_USD_MICROS: '250' }) });
    expect(second.entry.microCredits).toBe(-16_000_000);
    expect(second.entry.creditCoversUsdMicros).toBe(250);

    const firstRowAgain = (await t.pool.query(`select * from credit_entries where id = $1`, [first.entry.id])).rows[0];
    expect(firstRowAgain).toEqual(firstRow);
    expect(await balance(t.pool, creatorId)).toBe(afterFirst - 16_000_000);
  });

  it('the setting is read when the charge is made, from the environment by default, so it can change without a code change', async () => {
    const { creatorId } = await newCreator(t.pool);
    const saved = process.env.CREDIT_COVERS_USD_MICROS;
    const savedRate = process.env.CREDITS_PER_USD;
    try {
      process.env.CREDITS_PER_USD = '1000';
      process.env.CREDIT_COVERS_USD_MICROS = '1000';
      const a = await charge(t.pool, { creatorId, projectId: project(), kind: 'model', providerCostUsdMicros: 3_000, idempotencyKey: key() });
      process.env.CREDIT_COVERS_USD_MICROS = '3000';
      const b = await charge(t.pool, { creatorId, projectId: project(), kind: 'model', providerCostUsdMicros: 3_000, idempotencyKey: key() });
      expect(a.entry.microCredits).toBe(-3_000_000);
      expect(b.entry.microCredits).toBe(-1_000_000);
    } finally {
      if (saved === undefined) delete process.env.CREDIT_COVERS_USD_MICROS; else process.env.CREDIT_COVERS_USD_MICROS = saved;
      if (savedRate === undefined) delete process.env.CREDITS_PER_USD; else process.env.CREDITS_PER_USD = savedRate;
    }
  });

  it('CREDIT_COVERS_USD_MICROS has no default: unset or not a positive whole number, a charge fails loudly and writes nothing', async () => {
    const { creatorId } = await newCreator(t.pool);
    const go = (over: Record<string, string | undefined>) =>
      charge(t.pool, { creatorId, projectId: project(), kind: 'model', providerCostUsdMicros: 10, idempotencyKey: key() }, { env: env(over) });
    await expect(go({ CREDIT_COVERS_USD_MICROS: undefined })).rejects.toThrow(/CREDIT_COVERS_USD_MICROS is not set/);
    await expect(go({ CREDIT_COVERS_USD_MICROS: '' })).rejects.toThrow(/CREDIT_COVERS_USD_MICROS is not set/);
    await expect(go({ CREDIT_COVERS_USD_MICROS: '0' })).rejects.toThrow(/CREDIT_COVERS_USD_MICROS/);
    await expect(go({ CREDIT_COVERS_USD_MICROS: '1.5' })).rejects.toThrow(/CREDIT_COVERS_USD_MICROS/);
    await expect(go({ CREDIT_COVERS_USD_MICROS: 'abc' })).rejects.toBeInstanceOf(CreditsError);
    expect(await entryCount(t.pool, creatorId)).toBe(0);
  });

  it('the conversion is exact integer arithmetic, rounded up to the millionth of a credit', () => {
    expect(creditsForCost(0, 500)).toBe(0);
    expect(creditsForCost(1, 500)).toBe(2_000);
    expect(creditsForCost(1, 3)).toBe(333_334);
    expect(creditsForCost(2, 3)).toBe(666_667);
    expect(creditsForCost(3, 3)).toBe(1_000_000);
    expect(creditsForCost(1_000_000, 7)).toBe(142_857_142_858);
    expect(() => creditsForCost(-1, 500)).toThrow();
    expect(() => creditsForCost(0.5, 500)).toThrow();
  });

  it('charging the same idempotency key twice deducts once and returns the first entry', async () => {
    const { creatorId } = await newCreator(t.pool);
    const input = { creatorId, projectId: project(), kind: 'model' as const, providerCostUsdMicros: 700, idempotencyKey: key() };
    const a = await charge(t.pool, input, { env: env() });
    // Even at a changed rate, the replay changes nothing and reports the first outcome.
    const b = await charge(t.pool, input, { env: env({ CREDIT_COVERS_USD_MICROS: '100' }) });
    expect(a.duplicate).toBe(false);
    expect(b.duplicate).toBe(true);
    expect(b.entry).toEqual(a.entry);
    expect(await balance(t.pool, creatorId)).toBe(-1_400_000);
    expect(await entryCount(t.pool, creatorId)).toBe(1);
  });

  it('the same key charged at once on ten connections deducts once', async () => {
    const { creatorId } = await newCreator(t.pool);
    const input = { creatorId, projectId: project(), kind: 'model' as const, providerCostUsdMicros: 900, idempotencyKey: key() };
    const clients = await Promise.all(Array.from({ length: 10 }, () => t.connect()));
    try {
      const results = await allAtOnce(10, async (i, ready) => {
        await ready;
        return charge(clients[i], input, { env: env() });
      });
      expect(results.filter((r) => !r.duplicate)).toHaveLength(1);
      expect(new Set(results.map((r) => r.entry.id)).size).toBe(1);
    } finally {
      await Promise.all(clients.map((c) => c.end()));
    }
    expect(await sumOfEntries(t.pool, creatorId)).toBe(-1_800_000);
    expect(await entryCount(t.pool, creatorId)).toBe(1);
  });

  it('a key reused for a different charge is refused, not treated as the same charge', async () => {
    const { creatorId } = await newCreator(t.pool);
    const k = key();
    const p = project();
    await charge(t.pool, { creatorId, projectId: p, kind: 'model', providerCostUsdMicros: 700, idempotencyKey: k }, { env: env() });
    await expect(charge(t.pool, { creatorId, projectId: p, kind: 'model', providerCostUsdMicros: 701, idempotencyKey: k }, { env: env() })).rejects.toMatchObject({ code: 'key_reused' });
    const other = await newCreator(t.pool);
    await expect(charge(t.pool, { creatorId: other.creatorId, projectId: p, kind: 'model', providerCostUsdMicros: 700, idempotencyKey: k }, { env: env() })).rejects.toMatchObject({ code: 'key_reused' });
    expect(await balance(t.pool, creatorId)).toBe(-1_400_000);
    expect(await balance(t.pool, other.creatorId)).toBe(0);
  });

  it('a charge names its project: without one it is refused by the code and by the database', async () => {
    const { creatorId } = await newCreator(t.pool);
    await expect(
      charge(t.pool, { creatorId, projectId: null as unknown as string, kind: 'model', providerCostUsdMicros: 1, idempotencyKey: key() }, { env: env() }),
    ).rejects.toMatchObject({ code: 'invalid' });
    await expect(
      t.pool.query(
        `insert into credit_entries (creator_id, project_id, kind, micro_credits, provider_cost_usd_micros, credit_covers_usd_micros, credits_per_usd, idempotency_key)
         values ($1, null, 'model', -2000, 1, 500, 1000, $2)`,
        [creatorId, key()],
      ),
    ).rejects.toMatchObject({ code: '23514' });
  });
});
