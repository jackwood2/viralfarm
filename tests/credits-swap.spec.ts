// lib/credits swapVoiceCharge: a voice charge taken before the request replaced by the charge ElevenLabs reports it billed
// (lib/voice's reconcile), in ONE transaction: the billed charge (key voice_billed:<entry>) and the first charge's return
// are both written or neither is. V5-1 of docs/verification/fix-rounds-2026-12-04.md: with two transactions, a process
// that died between them left both charges standing (one take paid twice) and nobody was told.
import pg from 'pg';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createLedgerTestDb, allAtOnce, newCreator, project, key, env, CREDIT, type LedgerTestDb } from './helpers/credits-db';
import { balance, charge, chargeUpfront, purchaseCredits, returnCharge, swapVoiceCharge, CreditsError } from '../lib/credits';

let t: LedgerTestDb;
beforeAll(async () => (t = await createLedgerTestDb('cswap')));
afterAll(async () => t?.drop());

/** A creator with `credits` bought, and one voice charge of `cost` dollars-millionths (2 credits per 1,000). */
async function charged(credits: number, cost = 3_000) {
  const { creatorId } = await newCreator(t.pool);
  await purchaseCredits(t.pool, { creatorId, microCredits: credits * CREDIT, hasPaidPlan: true, verified: true, idempotencyKey: key() });
  const r = await chargeUpfront(t.pool, { creatorId, projectId: project(), kind: 'voice', providerCostUsdMicros: cost, idempotencyKey: key('voice') }, { env: env() });
  if (!r.ok) throw new Error('refused');
  return { creatorId, first: r.entry };
}
const entries = async (creatorId: string) =>
  (await t.pool.query(`select kind, micro_credits::bigint as mc, idempotency_key as k, returns_entry_id as r from credit_entries where creator_id = $1 and kind in ('voice', 'voice_return') order by id`, [creatorId]))
    .rows.map((x) => ({ kind: x.kind, mc: Number(x.mc), k: String(x.k), r: x.r === null ? null : Number(x.r) }));

describe('swapVoiceCharge', () => {
  it('billed less: the billed charge written, then the first returned; the balance is exactly the billed price', async () => {
    const { creatorId, first } = await charged(100, 3_000);
    const r = await swapVoiceCharge(t.pool, { entryId: first.id, providerCostUsdMicros: 1_000 }, { env: env() });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.duplicate).toBe(false);
    expect(r.charged).toMatchObject({ kind: 'voice', microCredits: -2 * CREDIT, providerCostUsdMicros: 1_000, projectId: first.projectId, idempotencyKey: `voice_billed:${first.id}` });
    expect(r.returned).toMatchObject({ kind: 'voice_return', microCredits: 6 * CREDIT, returnsEntryId: first.id });
    expect(await balance(t.pool, creatorId)).toBe(98 * CREDIT);
    expect(await entries(creatorId)).toEqual([
      { kind: 'voice', mc: -6 * CREDIT, k: first.idempotencyKey, r: null },
      { kind: 'voice', mc: -2 * CREDIT, k: `voice_billed:${first.id}`, r: null },
      { kind: 'voice_return', mc: 6 * CREDIT, k: `voice_return:${first.id}`, r: first.id },
    ]);
  });

  it('billed more, covered: the balance is exactly the billed price', async () => {
    const { creatorId, first } = await charged(100, 3_000);
    const r = await swapVoiceCharge(t.pool, { entryId: first.id, providerCostUsdMicros: 5_000 }, { env: env() });
    expect(r.ok).toBe(true);
    expect(await balance(t.pool, creatorId)).toBe(90 * CREDIT);
  });

  it('the balance does not cover the billed charge while the first is held: refused, nothing written', async () => {
    const { creatorId, first } = await charged(6, 3_000); // the first charge takes the whole balance
    const r = await swapVoiceCharge(t.pool, { entryId: first.id, providerCostUsdMicros: 1_000 }, { env: env() });
    expect(r).toMatchObject({ ok: false, balanceMicroCredits: 0, priceMicroCredits: 2 * CREDIT });
    expect((await entries(creatorId)).length).toBe(1);
    expect(await balance(t.pool, creatorId)).toBe(0);
  });

  it('asked again (a retry after a lost reply): writes nothing, returns the same two entries', async () => {
    const { creatorId, first } = await charged(100, 3_000);
    const a = await swapVoiceCharge(t.pool, { entryId: first.id, providerCostUsdMicros: 1_000 }, { env: env() });
    const b = await swapVoiceCharge(t.pool, { entryId: first.id, providerCostUsdMicros: 1_000 }, { env: env() });
    expect(b).toMatchObject({ ok: true, duplicate: true });
    if (!a.ok || !b.ok) return;
    expect([b.charged.id, b.returned.id]).toEqual([a.charged.id, a.returned.id]);
    expect((await entries(creatorId)).length).toBe(3);
  });

  it('six at once on separate connections: one billed charge and one return, the balance right', async () => {
    const { creatorId, first } = await charged(100, 3_000);
    const clients = await Promise.all(Array.from({ length: 6 }, () => t.connect()));
    try {
      const rs = await allAtOnce(6, async (i, ready) => { await ready; return swapVoiceCharge(clients[i], { entryId: first.id, providerCostUsdMicros: 1_000 }, { env: env() }); });
      expect(rs.every((r) => r.ok)).toBe(true);
      expect(rs.filter((r) => r.ok && !r.duplicate)).toHaveLength(1);
    } finally {
      await Promise.all(clients.map((c) => c.end()));
    }
    expect((await entries(creatorId)).length).toBe(3);
    expect(await balance(t.pool, creatorId)).toBe(98 * CREDIT);
  });

  it('ONE transaction: the return refused by the database after the billed charge was written leaves neither (V5-1)', async () => {
    const { creatorId, first } = await charged(100, 3_000);
    // A client whose insert of the return fails, as a process dying between the two writes would leave it uncommitted.
    const c = await t.connect();
    try {
      const q = c.query.bind(c) as (...a: unknown[]) => Promise<unknown>;
      (c as unknown as { query: unknown }).query = (...a: unknown[]) => {
        const params = a[1];
        if (typeof a[0] === 'string' && /insert into credit_entries/i.test(a[0]) && Array.isArray(params) && params.some((p) => typeof p === 'string' && p.startsWith('voice_return:'))) {
          return Promise.reject(Object.assign(new Error('test: the connection died'), { code: '08006' }));
        }
        return q(...a);
      };
      await expect(swapVoiceCharge(c as unknown as pg.Client, { entryId: first.id, providerCostUsdMicros: 1_000 }, { env: env() })).rejects.toThrow(/connection died/);
    } finally {
      await c.end();
    }
    expect(await entries(creatorId)).toEqual([{ kind: 'voice', mc: -6 * CREDIT, k: first.idempotencyKey, r: null }]);
    expect(await balance(t.pool, creatorId)).toBe(94 * CREDIT);
  });

  it('refuses, writing nothing: a charge already returned (the team returned it by hand), a non-voice entry, an unknown entry', async () => {
    const { creatorId, first } = await charged(100, 3_000);
    await returnCharge(t.pool, { entryId: first.id });
    await expect(swapVoiceCharge(t.pool, { entryId: first.id, providerCostUsdMicros: 1_000 }, { env: env() })).rejects.toMatchObject({ code: 'invalid' });
    expect((await entries(creatorId)).length).toBe(2);
    const m = await charge(t.pool, { creatorId, projectId: project(), kind: 'model', providerCostUsdMicros: 500, idempotencyKey: key() }, { env: env() });
    await expect(swapVoiceCharge(t.pool, { entryId: m.entry.id, providerCostUsdMicros: 1_000 }, { env: env() })).rejects.toBeInstanceOf(CreditsError);
    await expect(swapVoiceCharge(t.pool, { entryId: 999_999_999, providerCostUsdMicros: 1_000 }, { env: env() })).rejects.toMatchObject({ code: 'not_found' });
    expect((await entries(creatorId)).length).toBe(2);
  });
});
