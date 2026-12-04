// lib/credits returnCharge: the voice deduction returned after every try of the voice tool failed
// (REQ-PROD-61's "only if every try fails is the deduction returned"). REQ-PROD-61's own test needs the
// voice tool and its retries and is not this file; this file proves only the ledger's half: one return
// per original voice charge, linked to it, restoring exactly what was deducted.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createLedgerTestDb, allAtOnce, newCreator, project, key, env, CREDIT, entryCount, type LedgerTestDb } from './helpers/credits-db';
import { balance, charge, chargeUpfront, purchaseCredits, returnCharge } from '../lib/credits';

let t: LedgerTestDb;
beforeAll(async () => (t = await createLedgerTestDb('creturn')));
afterAll(async () => t?.drop());

async function voiceCharge(creatorId: string, cost = 3_000) {
  await purchaseCredits(t.pool, { creatorId, microCredits: 100 * CREDIT, hasPaidPlan: true, verified: true, idempotencyKey: key() });
  const r = await chargeUpfront(t.pool, { creatorId, projectId: project(), kind: 'voice', providerCostUsdMicros: cost, idempotencyKey: key() }, { env: env() });
  if (!r.ok) throw new Error('refused');
  return r.entry;
}

describe('returnCharge: a failed voice call\'s deduction given back', () => {
  it('restores exactly what was deducted, as its own entry linked to the charge, mirroring its cost, project and rates', async () => {
    const { creatorId } = await newCreator(t.pool);
    const v = await voiceCharge(creatorId);
    expect(await balance(t.pool, creatorId)).toBe(94 * CREDIT);
    const r = await returnCharge(t.pool, { entryId: v.id });
    expect(r.duplicate).toBe(false);
    expect(r.entry).toMatchObject({
      kind: 'voice_return',
      creatorId,
      projectId: v.projectId,
      returnsEntryId: v.id,
      microCredits: 6 * CREDIT,
      providerCostUsdMicros: -3_000,
      creditCoversUsdMicros: v.creditCoversUsdMicros,
      creditsPerUsd: v.creditsPerUsd,
    });
    expect(await balance(t.pool, creatorId)).toBe(100 * CREDIT);
  });

  it('one return per charge: asked again, or at once on several connections, it returns once', async () => {
    const { creatorId } = await newCreator(t.pool);
    const v = await voiceCharge(creatorId);
    const clients = await Promise.all(Array.from({ length: 6 }, () => t.connect()));
    try {
      const results = await allAtOnce(6, async (i, ready) => {
        await ready;
        return returnCharge(clients[i], { entryId: v.id });
      });
      expect(results.filter((r) => !r.duplicate)).toHaveLength(1);
      expect(new Set(results.map((r) => r.entry.id)).size).toBe(1);
    } finally {
      await Promise.all(clients.map((c) => c.end()));
    }
    const again = await returnCharge(t.pool, { entryId: v.id });
    expect(again.duplicate).toBe(true);
    expect(await balance(t.pool, creatorId)).toBe(100 * CREDIT);
  });

  it('only a voice charge can be returned: a model, renderer or unknown entry is refused', async () => {
    const { creatorId } = await newCreator(t.pool);
    await purchaseCredits(t.pool, { creatorId, microCredits: 100 * CREDIT, hasPaidPlan: true, verified: true, idempotencyKey: key() });
    const m = await charge(t.pool, { creatorId, projectId: project(), kind: 'model', providerCostUsdMicros: 100, idempotencyKey: key() }, { env: env() });
    const r = await chargeUpfront(t.pool, { creatorId, projectId: project(), kind: 'renderer', providerCostUsdMicros: 100, idempotencyKey: key() }, { env: env() });
    if (!r.ok) throw new Error('refused');
    const n = await entryCount(t.pool, creatorId);
    await expect(returnCharge(t.pool, { entryId: m.entry.id })).rejects.toMatchObject({ code: 'invalid' });
    await expect(returnCharge(t.pool, { entryId: r.entry.id })).rejects.toMatchObject({ code: 'invalid' });
    await expect(returnCharge(t.pool, { entryId: 987_654_321 })).rejects.toMatchObject({ code: 'not_found' });
    expect(await entryCount(t.pool, creatorId)).toBe(n);
  });

  it('the database refuses a return that does not mirror its charge, or a second one', async () => {
    const { creatorId } = await newCreator(t.pool);
    const v = await voiceCharge(creatorId);
    const ins = (micro: number, cost: number) =>
      t.pool.query(
        `insert into credit_entries (creator_id, project_id, kind, micro_credits, provider_cost_usd_micros, credit_covers_usd_micros, credits_per_usd, idempotency_key, returns_entry_id)
         values ($1, $2, 'voice_return', $3, $4, $5, $6, $7, $8)`,
        [creatorId, v.projectId, micro, cost, v.creditCoversUsdMicros, v.creditsPerUsd, key(), v.id],
      );
    await expect(ins(7 * CREDIT, -3_000)).rejects.toMatchObject({ code: '23514' });
    await expect(ins(6 * CREDIT, -2_999)).rejects.toMatchObject({ code: '23514' });
    await ins(6 * CREDIT, -3_000);
    await expect(ins(6 * CREDIT, -3_000)).rejects.toMatchObject({ code: '23505' });
    expect(await balance(t.pool, creatorId)).toBe(100 * CREDIT);
  });
});
