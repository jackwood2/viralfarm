// REQ-MON-13: a creator on a paid plan can buy extra credits at any time; bought credits are added to
// the same balance and fill a deficit first.
// RTM: a verified purchase of extra credits by a creator on a paid plan adds them to the balance, a
// deficit filled first; without a paid plan the purchase is refused.
// REQ-MON-14 as amended (DECISIONS-PENDING 82): bought credits are held apart from plan credits (one balance shown;
// the parts derived from the entries), outside the rollover cap, spent after plan credits.
// The purchase's verification (Stripe) is not built here: the caller says it is verified, and whether
// the creator has a paid plan.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createLedgerTestDb, newCreator, project, key, env, CREDIT, entryCount, type LedgerTestDb } from './helpers/credits-db';
import { balance, balanceParts, charge, grantPlanCredits, purchaseCredits, rollover } from '../lib/credits';

let t: LedgerTestDb;
beforeAll(async () => (t = await createLedgerTestDb('cmon13')));
afterAll(async () => t?.drop());

describe('REQ-MON-13 buying extra credits', () => {
  it('a verified purchase on a paid plan adds the credits to the balance', async () => {
    const { creatorId } = await newCreator(t.pool);
    const r = await purchaseCredits(t.pool, { creatorId, microCredits: 500 * CREDIT, hasPaidPlan: true, verified: true, idempotencyKey: key('stripe-pi') });
    expect(r.ok).toBe(true);
    if (!r.ok) throw new Error('unreachable');
    expect(r.entry).toMatchObject({ kind: 'purchase', microCredits: 500 * CREDIT, projectId: null });
    expect(await balance(t.pool, creatorId)).toBe(500 * CREDIT);
  });

  it('fills a deficit first', async () => {
    const { creatorId } = await newCreator(t.pool);
    await charge(t.pool, { creatorId, projectId: project(), kind: 'model', providerCostUsdMicros: 1_500, idempotencyKey: key() }, { env: env() });
    expect(await balance(t.pool, creatorId)).toBe(-3 * CREDIT);
    await purchaseCredits(t.pool, { creatorId, microCredits: 100 * CREDIT, hasPaidPlan: true, verified: true, idempotencyKey: key() });
    expect(await balance(t.pool, creatorId)).toBe(97 * CREDIT);
  });

  it('without a paid plan the purchase is refused and nothing changes', async () => {
    const { creatorId } = await newCreator(t.pool);
    const r = await purchaseCredits(t.pool, { creatorId, microCredits: 100 * CREDIT, hasPaidPlan: false, verified: true, idempotencyKey: key() });
    expect(r).toMatchObject({ ok: false, reason: 'no_paid_plan' });
    expect(await entryCount(t.pool, creatorId)).toBe(0);
    expect(await balance(t.pool, creatorId)).toBe(0);
  });

  it('a purchase the caller has not verified, or of nothing, is refused', async () => {
    const { creatorId } = await newCreator(t.pool);
    await expect(purchaseCredits(t.pool, { creatorId, microCredits: CREDIT, hasPaidPlan: true, verified: false as unknown as true, idempotencyKey: key() })).rejects.toMatchObject({ code: 'invalid' });
    await expect(purchaseCredits(t.pool, { creatorId, microCredits: 0, hasPaidPlan: true, verified: true, idempotencyKey: key() })).rejects.toMatchObject({ code: 'invalid' });
    await expect(purchaseCredits(t.pool, { creatorId, microCredits: 1.5, hasPaidPlan: true, verified: true, idempotencyKey: key() })).rejects.toMatchObject({ code: 'invalid' });
    expect(await entryCount(t.pool, creatorId)).toBe(0);
  });

  it('the same purchase delivered twice (one payment id as the key) adds the credits once', async () => {
    const { creatorId } = await newCreator(t.pool);
    const input = { creatorId, microCredits: 50 * CREDIT, hasPaidPlan: true, verified: true as const, idempotencyKey: key('stripe-pi') };
    const a = await purchaseCredits(t.pool, input);
    const b = await purchaseCredits(t.pool, input);
    expect(a.ok && b.ok).toBe(true);
    if (!a.ok || !b.ok) throw new Error('unreachable');
    expect(b.duplicate).toBe(true);
    expect(b.entry.id).toBe(a.entry.id);
    expect(await balance(t.pool, creatorId)).toBe(50 * CREDIT);
  });

  it('bought credits join the one balance but are held apart from plan credits: the deficit is filled first, the rest is bought, and the month\'s turn does not touch it (REQ-MON-14 as amended)', async () => {
    const { creatorId } = await newCreator(t.pool);
    await charge(t.pool, { creatorId, projectId: project(), kind: 'model', providerCostUsdMicros: 1_500, idempotencyKey: key() }, { env: env() }); // -3
    await purchaseCredits(t.pool, { creatorId, microCredits: 100 * CREDIT, hasPaidPlan: true, verified: true, idempotencyKey: key() });
    await grantPlanCredits(t.pool, { creatorId, billingMonth: '2026-12', hasPaidPlan: true }, { env: env() });
    expect(await balanceParts(t.pool, creatorId, { env: env() })).toMatchObject({ balanceMicroCredits: 20_097 * CREDIT, planMicroCredits: 20_000 * CREDIT, boughtMicroCredits: 97 * CREDIT, deficitMicroCredits: 0 });
    await rollover(t.pool, { creatorId, billingMonth: '2026-12', hasPaidPlan: true }, { env: env() });
    expect(await balance(t.pool, creatorId)).toBe(5_097 * CREDIT);
  });
});
