// REQ-MON-12: a plan gives its creator PLAN_MONTHLY_CREDITS at the start of each billing month, added
// to the one balance; without a plan the creator has FREE_TIER_CREDITS. How many credits a dollar of the
// plan's price buys is one setting, CREDITS_PER_USD, separate from what a credit covers.
// RTM: at the start of a billing month a creator with a plan receives PLAN_MONTHLY_CREDITS on their
// balance and one without receives FREE_TIER_CREDITS; CREDITS_PER_USD is read from config.
// Whether the creator has a paid plan is the caller's to say (Stripe is not built here).
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createLedgerTestDb, allAtOnce, newCreator, project, key, env, CREDIT, entryCount, type LedgerTestDb } from './helpers/credits-db';
import { balance, charge, grantPlanCredits, startBillingMonth } from '../lib/credits';

let t: LedgerTestDb;
beforeAll(async () => (t = await createLedgerTestDb('cmon12')));
afterAll(async () => t?.drop());

describe('REQ-MON-12 the monthly grant, and CREDITS_PER_USD', () => {
  it('a creator with a plan receives PLAN_MONTHLY_CREDITS; one without receives FREE_TIER_CREDITS', async () => {
    const paid = await newCreator(t.pool);
    const free = await newCreator(t.pool);
    const a = await grantPlanCredits(t.pool, { creatorId: paid.creatorId, billingMonth: '2026-12', hasPaidPlan: true }, { env: env() });
    const b = await grantPlanCredits(t.pool, { creatorId: free.creatorId, billingMonth: '2026-12', hasPaidPlan: false }, { env: env() });
    expect(a.entry).toMatchObject({ kind: 'plan_grant', microCredits: 20_000 * CREDIT, projectId: null, providerCostUsdMicros: null, billingMonth: '2026-12' });
    expect(b.entry).toMatchObject({ kind: 'plan_grant', microCredits: 300 * CREDIT, billingMonth: '2026-12' });
    expect(await balance(t.pool, paid.creatorId)).toBe(20_000 * CREDIT);
    expect(await balance(t.pool, free.creatorId)).toBe(300 * CREDIT);
  });

  it('is idempotent per creator and month: a second grant for the same month, at once or later, adds nothing; the next month adds again', async () => {
    const { creatorId } = await newCreator(t.pool);
    const clients = await Promise.all(Array.from({ length: 6 }, () => t.connect()));
    try {
      const results = await allAtOnce(6, async (i, ready) => {
        await ready;
        return grantPlanCredits(clients[i], { creatorId, billingMonth: '2027-02', hasPaidPlan: true }, { env: env() });
      });
      expect(results.filter((r) => !r.duplicate)).toHaveLength(1);
    } finally {
      await Promise.all(clients.map((c) => c.end()));
    }
    const again = await grantPlanCredits(t.pool, { creatorId, billingMonth: '2027-02', hasPaidPlan: false }, { env: env() });
    expect(again.duplicate).toBe(true);
    expect(again.entry.microCredits).toBe(20_000 * CREDIT);
    expect(await balance(t.pool, creatorId)).toBe(20_000 * CREDIT);

    // the next month is started with startBillingMonth (a bare grant of 2027-03 before 2027-02 is turned is refused,
    // out_of_order); its turn trims to the cap first (5,000), then grants 20,000
    await expect(grantPlanCredits(t.pool, { creatorId, billingMonth: '2027-03', hasPaidPlan: true }, { env: env() })).rejects.toMatchObject({ code: 'out_of_order' });
    await startBillingMonth(t.pool, { creatorId, billingMonth: '2027-03', hasPaidPlan: true }, { env: env() });
    expect(await balance(t.pool, creatorId)).toBe(25_000 * CREDIT);
    expect(await entryCount(t.pool, creatorId)).toBe(3);
  });

  it('PLAN_MONTHLY_CREDITS and FREE_TIER_CREDITS have no default: unset, the grant fails loudly and writes nothing', async () => {
    const { creatorId } = await newCreator(t.pool);
    await expect(grantPlanCredits(t.pool, { creatorId, billingMonth: '2026-12', hasPaidPlan: true }, { env: env({ PLAN_MONTHLY_CREDITS: undefined }) })).rejects.toThrow(/PLAN_MONTHLY_CREDITS is not set/);
    await expect(grantPlanCredits(t.pool, { creatorId, billingMonth: '2026-12', hasPaidPlan: false }, { env: env({ FREE_TIER_CREDITS: undefined }) })).rejects.toThrow(/FREE_TIER_CREDITS is not set/);
    await expect(grantPlanCredits(t.pool, { creatorId, billingMonth: '2026-12', hasPaidPlan: true }, { env: env({ PLAN_MONTHLY_CREDITS: '-1' }) })).rejects.toThrow(/PLAN_MONTHLY_CREDITS/);
    expect(await entryCount(t.pool, creatorId)).toBe(0);
  });

  it('a billing month is written YYYY-MM; anything else is refused', async () => {
    const { creatorId } = await newCreator(t.pool);
    for (const m of ['2026-13', '2026-1', '202612', '', '2026-12-01']) {
      await expect(grantPlanCredits(t.pool, { creatorId, billingMonth: m, hasPaidPlan: true }, { env: env() })).rejects.toMatchObject({ code: 'invalid' });
    }
  });

  it('CREDITS_PER_USD is read from config when a charge is made and recorded on the entry; it has no default', async () => {
    const { creatorId } = await newCreator(t.pool);
    const a = await charge(t.pool, { creatorId, projectId: project(), kind: 'model', providerCostUsdMicros: 10, idempotencyKey: key() }, { env: env({ CREDITS_PER_USD: '1000' }) });
    const b = await charge(t.pool, { creatorId, projectId: project(), kind: 'model', providerCostUsdMicros: 10, idempotencyKey: key() }, { env: env({ CREDITS_PER_USD: '1250' }) });
    expect(a.entry.creditsPerUsd).toBe(1_000);
    expect(b.entry.creditsPerUsd).toBe(1_250);
    // Separate from what a credit covers: the credits deducted do not depend on it.
    expect(a.entry.microCredits).toBe(b.entry.microCredits);
    const n = await entryCount(t.pool, creatorId);
    await expect(
      charge(t.pool, { creatorId, projectId: project(), kind: 'model', providerCostUsdMicros: 10, idempotencyKey: key() }, { env: env({ CREDITS_PER_USD: undefined }) }),
    ).rejects.toThrow(/CREDITS_PER_USD is not set/);
    expect(await entryCount(t.pool, creatorId)).toBe(n);
  });
});
