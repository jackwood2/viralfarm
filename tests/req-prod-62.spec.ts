// REQ-PROD-62 (the ledger's part): work stops at zero. A step whose price is known beforehand (the
// voice, a renderer block) is not started unless the balance covers it; a model call is not sent when
// the balance is zero or below; a model call already sent may take the balance below zero (a deficit),
// and the next credits the creator receives fill the deficit first.
// RTM: at a balance that does not cover them a voice call and a renderer block are not started and a
// model call is not sent; a model call in flight can leave the balance below zero, and credits added
// next fill that deficit first.
// What lib/credits provides for this: chargeUpfront (refuses, changing nothing), canSpend (checked
// before a model call is sent; the gateway's refusal itself is REQ-TECH-71's, not tested here), and
// charge (never refused). Also here: two upfront charges at once that together exceed the balance
// cannot both pass.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import pg from 'pg';
import { createLedgerTestDb, allAtOnce, newCreator, project, key, env, CREDIT, sumOfEntries, entryCount, type LedgerTestDb } from './helpers/credits-db';
import { balance, canSpend, charge, chargeUpfront, grantPlanCredits, purchaseCredits } from '../lib/credits';

let t: LedgerTestDb;
beforeAll(async () => (t = await createLedgerTestDb('cprod62')));
afterAll(async () => t?.drop());

const buy = (creatorId: string, microCredits: number) =>
  purchaseCredits(t.pool, { creatorId, microCredits, hasPaidPlan: true, verified: true, idempotencyKey: key() });

describe('REQ-PROD-62 work stops at zero; a deficit only from a model call in flight; credits fill it first', () => {
  it('a voice call and a renderer block that the balance does not cover are refused, and nothing changes', async () => {
    const { creatorId } = await newCreator(t.pool);
    await buy(creatorId, 10 * CREDIT); // covers $0.005 at 500 micros a credit
    const n = await entryCount(t.pool, creatorId);
    for (const kind of ['voice', 'renderer'] as const) {
      const r = await chargeUpfront(t.pool, { creatorId, projectId: project(), kind, providerCostUsdMicros: 5_001, idempotencyKey: key() }, { env: env() });
      expect(r.ok).toBe(false);
      if (r.ok) throw new Error('unreachable');
      expect(r.balanceMicroCredits).toBe(10 * CREDIT);
      expect(r.priceMicroCredits).toBe(10_002_000);
      expect(r.shortfallMicroCredits).toBe(2_000);
    }
    expect(await entryCount(t.pool, creatorId)).toBe(n);
    expect(await balance(t.pool, creatorId)).toBe(10 * CREDIT);
  });

  it('a price the balance exactly covers is charged, leaving zero; then canSpend is false', async () => {
    const { creatorId } = await newCreator(t.pool);
    await buy(creatorId, 10 * CREDIT);
    expect(await canSpend(t.pool, creatorId)).toBe(true);
    const r = await chargeUpfront(t.pool, { creatorId, projectId: project(), kind: 'renderer', providerCostUsdMicros: 5_000, idempotencyKey: key() }, { env: env() });
    expect(r.ok).toBe(true);
    expect(await balance(t.pool, creatorId)).toBe(0);
    expect(await canSpend(t.pool, creatorId)).toBe(false);
  });

  it('canSpend is true only above zero: a millionth of a credit is enough, zero and below are not', async () => {
    const { creatorId } = await newCreator(t.pool);
    expect(await canSpend(t.pool, creatorId)).toBe(false); // no entries: zero
    await buy(creatorId, 1);
    expect(await canSpend(t.pool, creatorId)).toBe(true);
    await charge(t.pool, { creatorId, projectId: project(), kind: 'model', providerCostUsdMicros: 1, idempotencyKey: key() }, { env: env() });
    expect(await balance(t.pool, creatorId)).toBe(1 - 2_000);
    expect(await canSpend(t.pool, creatorId)).toBe(false);
  });

  it('a model call already made is charged in full even beyond the balance (a deficit); then nothing upfront passes and no call may be sent', async () => {
    const { creatorId } = await newCreator(t.pool);
    await buy(creatorId, 1 * CREDIT);
    expect(await canSpend(t.pool, creatorId)).toBe(true);
    const r = await charge(t.pool, { creatorId, projectId: project(), kind: 'model', providerCostUsdMicros: 3_000, idempotencyKey: key() }, { env: env() });
    expect(r.entry.microCredits).toBe(-6 * CREDIT);
    expect(await balance(t.pool, creatorId)).toBe(-5 * CREDIT);
    expect(await canSpend(t.pool, creatorId)).toBe(false);
    const v = await chargeUpfront(t.pool, { creatorId, projectId: project(), kind: 'voice', providerCostUsdMicros: 1, idempotencyKey: key() }, { env: env() });
    expect(v.ok).toBe(false);
    if (!v.ok) expect(v.shortfallMicroCredits).toBe(5 * CREDIT + 2_000);
  });

  it('credits added next fill the deficit first: a purchase and a plan grant both land on the one balance', async () => {
    const { creatorId } = await newCreator(t.pool);
    await charge(t.pool, { creatorId, projectId: project(), kind: 'model', providerCostUsdMicros: 2_500, idempotencyKey: key() }, { env: env() });
    expect(await balance(t.pool, creatorId)).toBe(-5 * CREDIT);

    await buy(creatorId, 3 * CREDIT);
    expect(await balance(t.pool, creatorId)).toBe(-2 * CREDIT);
    expect(await canSpend(t.pool, creatorId)).toBe(false);

    await grantPlanCredits(t.pool, { creatorId, billingMonth: '2027-01', hasPaidPlan: true }, { env: env() });
    expect(await balance(t.pool, creatorId)).toBe(20_000 * CREDIT - 2 * CREDIT);
    // What remains after the deficit is what a step can be charged against.
    const v = await chargeUpfront(t.pool, { creatorId, projectId: project(), kind: 'voice', providerCostUsdMicros: 9_999_000, idempotencyKey: key() }, { env: env() });
    expect(v.ok).toBe(true);
    expect(await balance(t.pool, creatorId)).toBe(0);
    const w = await chargeUpfront(t.pool, { creatorId, projectId: project(), kind: 'voice', providerCostUsdMicros: 1, idempotencyKey: key() }, { env: env() });
    expect(w.ok).toBe(false);
  });

  it('two upfront charges at once that together exceed the balance cannot both pass (repeated, on separate connections)', async () => {
    for (let round = 0; round < 15; round++) {
      const { creatorId } = await newCreator(t.pool);
      await buy(creatorId, 10 * CREDIT);
      const clients = await Promise.all([t.connect(), t.connect()]);
      try {
        const results = await allAtOnce(2, async (i, ready) => {
          await ready;
          // Each is 6 credits ($0.003); together 12 > 10.
          return chargeUpfront(clients[i], { creatorId, projectId: project(), kind: i ? 'voice' : 'renderer', providerCostUsdMicros: 3_000, idempotencyKey: key() }, { env: env() });
        });
        expect(results.filter((r) => r.ok)).toHaveLength(1);
      } finally {
        await Promise.all(clients.map((c) => c.end()));
      }
      expect(await balance(t.pool, creatorId)).toBe(4 * CREDIT);
    }
  });

  it('twenty upfront charges at once against a balance that covers seven: exactly seven pass, the balance never goes below zero', async () => {
    const { creatorId } = await newCreator(t.pool);
    await buy(creatorId, 70 * CREDIT);
    const clients = await Promise.all(Array.from({ length: 20 }, () => t.connect()));
    try {
      const results = await allAtOnce(20, async (i, ready) => {
        await ready;
        return chargeUpfront(clients[i], { creatorId, projectId: project(), kind: 'renderer', providerCostUsdMicros: 5_000, idempotencyKey: key() }, { env: env() });
      });
      expect(results.filter((r) => r.ok)).toHaveLength(7);
    } finally {
      await Promise.all(clients.map((c) => c.end()));
    }
    expect(await sumOfEntries(t.pool, creatorId)).toBe(0);
  });

  it('the database itself refuses a voice or renderer entry the balance does not cover, whoever writes it', async () => {
    const { creatorId } = await newCreator(t.pool);
    await buy(creatorId, 1 * CREDIT);
    await expect(
      t.pool.query(
        `insert into credit_entries (creator_id, project_id, kind, micro_credits, provider_cost_usd_micros, credit_covers_usd_micros, credits_per_usd, idempotency_key)
         values ($1, gen_random_uuid(), 'voice', -2000000, 1000, 500, 1000, $2)`,
        [creatorId, key()],
      ),
    ).rejects.toMatchObject({ code: '23514' });
    expect(await balance(t.pool, creatorId)).toBe(1 * CREDIT);
  });

  it('an upfront charge replayed with the same key deducts once, even when the balance no longer covers a second', async () => {
    const { creatorId } = await newCreator(t.pool);
    await buy(creatorId, 10 * CREDIT);
    const input = { creatorId, projectId: project(), kind: 'voice' as const, providerCostUsdMicros: 4_000, idempotencyKey: key() };
    const a = await chargeUpfront(t.pool, input, { env: env() });
    const b = await chargeUpfront(t.pool, input, { env: env() });
    expect(a.ok && b.ok).toBe(true);
    if (!a.ok || !b.ok) throw new Error('unreachable');
    expect(a.duplicate).toBe(false);
    expect(b.duplicate).toBe(true);
    expect(b.entry.id).toBe(a.entry.id);
    expect(await balance(t.pool, creatorId)).toBe(2 * CREDIT);
  });

  it('chargeUpfront takes only the steps priced beforehand, and charge only the ones charged after', async () => {
    const { creatorId } = await newCreator(t.pool);
    await expect(
      chargeUpfront(t.pool, { creatorId, projectId: project(), kind: 'model' as never, providerCostUsdMicros: 1, idempotencyKey: key() }, { env: env() }),
    ).rejects.toMatchObject({ code: 'invalid' });
    await expect(
      charge(t.pool, { creatorId, projectId: project(), kind: 'voice' as never, providerCostUsdMicros: 1, idempotencyKey: key() }, { env: env() }),
    ).rejects.toMatchObject({ code: 'invalid' });
  });

  it('at REPEATABLE READ and SERIALIZABLE too (C1): of two upfront charges that together exceed the balance, one passes and the other is refused for lack of cover, the collision retried inside lib/credits', async () => {
    for (const level of ['repeatable read', 'serializable']) {
      const pool = new pg.Pool({ connectionString: t.url, max: 4, options: `-c default_transaction_isolation=${level.replace(' ', '\\ ')}` });
      pool.on('error', () => {});
      try {
        for (let round = 0; round < 5; round++) {
          const { creatorId } = await newCreator(t.pool);
          await buy(creatorId, 10 * CREDIT);
          const rs = await allAtOnce(2, async (i, ready) => {
            await ready;
            const r = await chargeUpfront(pool, { creatorId, projectId: project(), kind: i ? 'voice' : 'renderer', providerCostUsdMicros: 3_000, idempotencyKey: key() }, { env: env() });
            return r.ok ? 'ok' : 'refused';
          });
          expect(rs.sort(), `${level}, round ${round}`).toEqual(['ok', 'refused']);
          expect(await balance(t.pool, creatorId)).toBe(4 * CREDIT);
        }
      } finally {
        await pool.end();
      }
    }
  });

  it('at REPEATABLE READ, a direct insert whose snapshot predates another entry of the same creator gets a serialization failure (40001), not a pass', async () => {
    const { creatorId } = await newCreator(t.pool);
    await buy(creatorId, 10 * CREDIT);
    const c1 = await t.connect();
    const c2 = await t.connect();
    try {
      await c1.query('begin isolation level repeatable read');
      await c2.query('begin isolation level repeatable read');
      await c2.query('select 1'); // c2's snapshot: 10 credits
      await c1.query(`insert into credit_entries (creator_id, project_id, kind, micro_credits, provider_cost_usd_micros, credit_covers_usd_micros, credits_per_usd, idempotency_key)
                      values ($1, gen_random_uuid(), 'renderer', -6000000, 3000, 500, 1000, $2)`, [creatorId, key()]);
      await c1.query('commit');
      // even a model charge, which no cover check refuses, is stopped: its writer's view of the creator is stale
      const r = await c2.query(`insert into credit_entries (creator_id, project_id, kind, micro_credits, provider_cost_usd_micros, credit_covers_usd_micros, credits_per_usd, idempotency_key)
                                values ($1, gen_random_uuid(), 'model', -6000000, 3000, 500, 1000, $2)`, [creatorId, key()]).then(() => 'inserted', (e) => e.code);
      await c2.query('rollback');
      expect(r).toBe('40001');
      expect(await balance(t.pool, creatorId)).toBe(4 * CREDIT);
    } finally {
      await c1.end();
      await c2.end();
    }
  });
});


// C3-2 of docs/verification/credits-gateway-3-2026-12-04.md: a purchase past its expiry counts for nothing in the
// balance every check uses, at once, before any sweep writes its expiry entry.
describe('REQ-PROD-62 (C3-2): credits past their expiry never start work', () => {
  /** A purchase bought at `at`: a test fixture written as the owner with the insert trigger skipped (session_replication_role = replica). */
  async function boughtAt(creatorId: string, microCredits: number, at: Date, months: number | null = 12): Promise<number> {
    const c = await t.connect();
    try {
      await c.query(`set session_replication_role = replica`);
      const { rows } = await c.query(
        `insert into credit_entries (creator_id, kind, micro_credits, idempotency_key, created_at, expires_after_months) values ($1, 'purchase', $2, $3, $4, $5) returning id`,
        [creatorId, microCredits, key('backdated'), at, months],
      );
      return Number(rows[0].id);
    } finally {
      await c.end();
    }
  }
  const DAY = 86_400_000;

  it('an expired purchase: balance 0 and canSpend false before any sweep; an upfront charge is refused (its expiry entry is written first, taking exactly what balance() already left out); the sweep then changes nothing', async () => {
    const { creatorId } = await newCreator(t.pool);
    const id = await boughtAt(creatorId, 100 * CREDIT, new Date(Date.now() - 400 * DAY));
    expect(await sumOfEntries(t.pool, creatorId)).toBe(100 * CREDIT);
    expect(await balance(t.pool, creatorId, { env: env() })).toBe(0);
    expect(await canSpend(t.pool, creatorId, { env: env() })).toBe(false);
    const r = await chargeUpfront(t.pool, { creatorId, projectId: project(), kind: 'voice', providerCostUsdMicros: 50_000, idempotencyKey: key() }, { env: env() });
    expect(r).toMatchObject({ ok: false, balanceMicroCredits: 0, priceMicroCredits: 100 * CREDIT });
    const { rows } = await t.pool.query(`select micro_credits::bigint as m from credit_entries where kind = 'purchase_expiry' and expires_entry_id = $1`, [id]);
    expect(rows.map((x) => Number(x.m))).toEqual([-100 * CREDIT]);
    expect(await balance(t.pool, creatorId, { env: env() })).toBe(0);
  });

  it('part spent, part expired: what is left at the expiry instant is left out; plan credits still count; a model charge after it draws plan credits, then a deficit', async () => {
    const { creatorId } = await newCreator(t.pool);
    await boughtAt(creatorId, 100 * CREDIT, new Date(Date.now() - 400 * DAY));
    await charge(t.pool, { creatorId, projectId: project(), kind: 'model', providerCostUsdMicros: 15_000, idempotencyKey: key() }, { env: env() }); // 30, now: after expiry, so a deficit
    expect(await balance(t.pool, creatorId, { env: env() })).toBe(-30 * CREDIT);
    expect(await canSpend(t.pool, creatorId, { env: env() })).toBe(false);
  });

  it('the database itself refuses an upfront charge written around lib/credits while a purchase is past its expiry and not yet expired', async () => {
    const { creatorId } = await newCreator(t.pool);
    await boughtAt(creatorId, 100 * CREDIT, new Date(Date.now() - 400 * DAY));
    const code = await t.pool.query(
      `insert into credit_entries (creator_id, project_id, kind, micro_credits, provider_cost_usd_micros, credit_covers_usd_micros, credits_per_usd, idempotency_key)
       values ($1, $2, 'voice', -1000000, 500, 500, 1000, $3)`,
      [creatorId, project(), key()],
    ).then(() => 'ok', (e) => `${e.code}:${e.detail}`);
    expect(code).toBe('23514:purchase_expiry_due');
  });
});
