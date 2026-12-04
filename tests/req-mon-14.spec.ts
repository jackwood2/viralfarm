// REQ-MON-14: on a paid plan, credits a creator has not used at the end of a billing month carry over,
// up to ROLLOVER_CAP_CREDITS; credits above the cap, and all unused credits of a creator without a paid
// plan, do not carry over.
// RTM: at the month's turn a paid creator keeps unused credits up to ROLLOVER_CAP_CREDITS and loses the
// rest; a creator without a paid plan keeps none.
// Also here: the expiry is an entry; a deficit is not carried away (a negative balance stays negative);
// rollover is idempotent per creator and month.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createLedgerTestDb, allAtOnce, newCreator, project, key, env, CREDIT, entryCount, type LedgerTestDb } from './helpers/credits-db';
import { balance, charge, grantPlanCredits, purchaseCredits, rollover } from '../lib/credits';

let t: LedgerTestDb;
beforeAll(async () => (t = await createLedgerTestDb('cmon14')));
afterAll(async () => t?.drop());

const buy = (creatorId: string, microCredits: number) =>
  purchaseCredits(t.pool, { creatorId, microCredits, hasPaidPlan: true, verified: true, idempotencyKey: key() });

describe('REQ-MON-14 rollover at the month\'s turn', () => {
  it('a paid creator keeps unused credits up to ROLLOVER_CAP_CREDITS and loses the rest, by an expiry entry', async () => {
    const { creatorId } = await newCreator(t.pool);
    await grantPlanCredits(t.pool, { creatorId, billingMonth: '2026-12', hasPaidPlan: true }, { env: env() });
    await charge(t.pool, { creatorId, projectId: project(), kind: 'model', providerCostUsdMicros: 1_234_567, idempotencyKey: key() }, { env: env() });
    const unused = await balance(t.pool, creatorId); // 20,000 credits less 2,469.134 credits
    expect(unused).toBe(20_000 * CREDIT - 2_469_134_000);

    const r = await rollover(t.pool, { creatorId, billingMonth: '2026-12', hasPaidPlan: true }, { env: env() });
    expect(r.expiredMicroCredits).toBe(unused - 5_000 * CREDIT);
    expect(r.entry).toMatchObject({ kind: 'rollover_expiry', microCredits: -(unused - 5_000 * CREDIT), billingMonth: '2026-12', projectId: null });
    expect(await balance(t.pool, creatorId)).toBe(5_000 * CREDIT);

    await grantPlanCredits(t.pool, { creatorId, billingMonth: '2027-01', hasPaidPlan: true }, { env: env() });
    expect(await balance(t.pool, creatorId)).toBe(25_000 * CREDIT);
  });

  it('a paid creator under the cap keeps everything (an expiry entry of zero marks the month as turned)', async () => {
    const { creatorId } = await newCreator(t.pool);
    await buy(creatorId, 4_999 * CREDIT + 999_999);
    const r = await rollover(t.pool, { creatorId, billingMonth: '2026-12', hasPaidPlan: true }, { env: env() });
    expect(r.expiredMicroCredits).toBe(0);
    expect(r.entry.microCredits).toBe(0);
    expect(await balance(t.pool, creatorId)).toBe(4_999 * CREDIT + 999_999);
  });

  it('a creator without a paid plan keeps none of their unused credits', async () => {
    const { creatorId } = await newCreator(t.pool);
    await grantPlanCredits(t.pool, { creatorId, billingMonth: '2026-12', hasPaidPlan: false }, { env: env() });
    await charge(t.pool, { creatorId, projectId: project(), kind: 'model', providerCostUsdMicros: 1, idempotencyKey: key() }, { env: env() });
    const r = await rollover(t.pool, { creatorId, billingMonth: '2026-12', hasPaidPlan: false }, { env: env() });
    expect(r.expiredMicroCredits).toBe(300 * CREDIT - 2_000);
    expect(await balance(t.pool, creatorId)).toBe(0);
  });

  it('without a paid plan, ROLLOVER_CAP_CREDITS is not needed; with one it has no default', async () => {
    const a = await newCreator(t.pool);
    await buy(a.creatorId, CREDIT);
    await rollover(t.pool, { creatorId: a.creatorId, billingMonth: '2026-12', hasPaidPlan: false }, { env: env({ ROLLOVER_CAP_CREDITS: undefined }) });
    expect(await balance(t.pool, a.creatorId)).toBe(0);

    const b = await newCreator(t.pool);
    await buy(b.creatorId, CREDIT);
    await expect(rollover(t.pool, { creatorId: b.creatorId, billingMonth: '2026-12', hasPaidPlan: true }, { env: env({ ROLLOVER_CAP_CREDITS: undefined }) })).rejects.toThrow(/ROLLOVER_CAP_CREDITS is not set/);
    expect(await entryCount(t.pool, b.creatorId)).toBe(1);
  });

  it('a deficit is not carried away: a negative balance stays negative, paid plan or not', async () => {
    for (const hasPaidPlan of [true, false]) {
      const { creatorId } = await newCreator(t.pool);
      await charge(t.pool, { creatorId, projectId: project(), kind: 'model', providerCostUsdMicros: 2_000, idempotencyKey: key() }, { env: env() });
      const r = await rollover(t.pool, { creatorId, billingMonth: '2026-12', hasPaidPlan }, { env: env() });
      expect(r.expiredMicroCredits).toBe(0);
      expect(await balance(t.pool, creatorId)).toBe(-4 * CREDIT);
    }
  });

  it('is idempotent per creator and month: called again, at once or after more credits arrive, it expires nothing more', async () => {
    const { creatorId } = await newCreator(t.pool);
    await buy(creatorId, 8_000 * CREDIT);
    const clients = await Promise.all(Array.from({ length: 5 }, () => t.connect()));
    try {
      const results = await allAtOnce(5, async (i, ready) => {
        await ready;
        return rollover(clients[i], { creatorId, billingMonth: '2026-12', hasPaidPlan: true }, { env: env() });
      });
      expect(results.filter((r) => !r.duplicate)).toHaveLength(1);
    } finally {
      await Promise.all(clients.map((c) => c.end()));
    }
    expect(await balance(t.pool, creatorId)).toBe(5_000 * CREDIT);
    await buy(creatorId, 1_000 * CREDIT);
    const again = await rollover(t.pool, { creatorId, billingMonth: '2026-12', hasPaidPlan: true }, { env: env() });
    expect(again.duplicate).toBe(true);
    expect(again.expiredMicroCredits).toBe(3_000 * CREDIT);
    expect(await balance(t.pool, creatorId)).toBe(6_000 * CREDIT);
  });

  it('a turn run late, after the next month\'s grant, applies the cap to the balance at the month\'s end and never expires the new grant: the result is what an on-time turn gives', async () => {
    const run = async (late: boolean) => {
      const { creatorId } = await newCreator(t.pool);
      await grantPlanCredits(t.pool, { creatorId, billingMonth: '2026-12', hasPaidPlan: true }, { env: env() });
      await charge(t.pool, { creatorId, projectId: project(), kind: 'model', providerCostUsdMicros: 1_000_000, idempotencyKey: key() }, { env: env() }); // 2,000 credits
      if (!late) await rollover(t.pool, { creatorId, billingMonth: '2026-12', hasPaidPlan: true }, { env: env() });
      await grantPlanCredits(t.pool, { creatorId, billingMonth: '2027-01', hasPaidPlan: true }, { env: env() });
      await charge(t.pool, { creatorId, projectId: project(), kind: 'model', providerCostUsdMicros: 500_000, idempotencyKey: key() }, { env: env() }); // 1,000 credits in January
      const r = late ? await rollover(t.pool, { creatorId, billingMonth: '2026-12', hasPaidPlan: true }, { env: env() }) : null;
      return { expired: r?.expiredMicroCredits, balance: await balance(t.pool, creatorId) };
    };
    const onTime = await run(false);
    const late = await run(true);
    // December ends at 18,000; 13,000 above the cap of 5,000 expire; then 20,000 granted and 1,000 spent: 24,000
    expect(onTime.balance).toBe(24_000 * CREDIT);
    expect(late).toEqual({ expired: 13_000 * CREDIT, balance: 24_000 * CREDIT });
  });

  it('a grant two months on is not expired by turning an earlier month; turning again is a replay', async () => {
    const { creatorId } = await newCreator(t.pool);
    await buy(creatorId, 4_000 * CREDIT);
    await grantPlanCredits(t.pool, { creatorId, billingMonth: '2027-02', hasPaidPlan: true }, { env: env() });
    const r = await rollover(t.pool, { creatorId, billingMonth: '2026-12', hasPaidPlan: true }, { env: env() });
    expect(r.expiredMicroCredits).toBe(0);
    expect(await balance(t.pool, creatorId)).toBe(24_000 * CREDIT);
    expect((await rollover(t.pool, { creatorId, billingMonth: '2026-12', hasPaidPlan: true }, { env: env() })).duplicate).toBe(true);
  });

  it('the turn takes the creator\'s lock: a charge committed while the turn waits is counted before the cap is applied (mutant M30)', async () => {
    const { creatorId } = await newCreator(t.pool);
    await buy(creatorId, 30_000 * CREDIT);
    const c1 = await t.connect();
    try {
      await c1.query('begin');
      // 10,000 credits, written but not yet committed: the creator's lock is held by c1
      await charge(c1, { creatorId, projectId: project(), kind: 'model', providerCostUsdMicros: 5_000_000, idempotencyKey: key() }, { env: env() });
      const turn = rollover(t.pool, { creatorId, billingMonth: '2026-12', hasPaidPlan: true }, { env: env() });
      await new Promise((r) => setTimeout(r, 200));
      await c1.query('commit');
      const r = await turn;
      // 30,000 - 10,000 = 20,000 at the turn: 15,000 above the cap expire. Read without the lock, the turn would
      // see 30,000, expire 25,000, and leave -5,000.
      expect(r.expiredMicroCredits).toBe(15_000 * CREDIT);
      expect(await balance(t.pool, creatorId)).toBe(5_000 * CREDIT);
    } finally {
      await c1.end();
    }
  });
});
