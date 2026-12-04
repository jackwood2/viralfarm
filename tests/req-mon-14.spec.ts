// REQ-MON-14 (amended 2026-12-04, DECISIONS-PENDING 82): on a paid plan, credits a creator has not used at the end
// of a billing month carry over, up to ROLLOVER_CAP_CREDITS; credits above the cap, and all unused credits of a
// creator without a paid plan, do not carry over. Bought credits are outside this: not counted against the cap, not
// expired at the turn; each purchase expires BOUGHT_CREDITS_MONTHS after it was bought. Plan credits are spent first.
// The turn applies the cap to the plan credits AS THEY STAND WHEN IT RUNS (the owner's rule, 2026-12-04).
// RTM: at the month's turn a paid creator keeps unused credits up to ROLLOVER_CAP_CREDITS and loses the
// rest; a creator without a paid plan keeps none.
// Also here: the expiry is an entry; a deficit is not carried away (a negative balance stays negative);
// rollover is idempotent per creator and month.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createLedgerTestDb, allAtOnce, newCreator, project, key, env, CREDIT, entryCount, type LedgerTestDb } from './helpers/credits-db';
import pg from 'pg';
import {
  balance, balanceParts, charge, chargeUpfront, expireDuePurchases, expirePurchases, grantPlanCredits, purchaseCredits, refund, returnCharge,
  rollover, startBillingMonth,
} from '../lib/credits';
import { createScheduler, creditsTasks, loadCreditsTaskConfig } from '../lib/ops';
import { asRole, taskRuns, VirtualClock } from './helpers/ops-db';

let t: LedgerTestDb;
beforeAll(async () => (t = await createLedgerTestDb('cmon14')));
afterAll(async () => t?.drop());

const buy = (creatorId: string, microCredits: number) =>
  purchaseCredits(t.pool, { creatorId, microCredits, hasPaidPlan: true, verified: true, idempotencyKey: key() });
/** Plan credits (a team refund counts against the cap), where the old tests used a purchase to make a balance. */
const give = (creatorId: string, microCredits: number) =>
  refund(t.pool, { creatorId, microCredits, givenBy: 'team', reason: 'test credits', idempotencyKey: key() });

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
    await give(creatorId, 4_999 * CREDIT + 999_999);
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
    await give(a.creatorId, CREDIT);
    await rollover(t.pool, { creatorId: a.creatorId, billingMonth: '2026-12', hasPaidPlan: false }, { env: env({ ROLLOVER_CAP_CREDITS: undefined }) });
    expect(await balance(t.pool, a.creatorId)).toBe(0);

    const b = await newCreator(t.pool);
    await give(b.creatorId, CREDIT);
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
    await give(creatorId, 8_000 * CREDIT);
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
    await give(creatorId, 1_000 * CREDIT);
    const again = await rollover(t.pool, { creatorId, billingMonth: '2026-12', hasPaidPlan: true }, { env: env() });
    expect(again.duplicate).toBe(true);
    expect(again.expiredMicroCredits).toBe(3_000 * CREDIT);
    expect(await balance(t.pool, creatorId)).toBe(6_000 * CREDIT);
  });

  it('the owner\'s rule: a turn removes the plan credits above the cap as the balance stands WHEN IT RUNS; run late, or for several missed months, it removes the excess once and the next finds nothing more', async () => {
    const { creatorId } = await newCreator(t.pool);
    await grantPlanCredits(t.pool, { creatorId, billingMonth: '2026-10', hasPaidPlan: true }, { env: env() });
    // November's grant before October's turn is now refused (out_of_order, below); a team credit stands in for it
    await give(creatorId, 20_000 * CREDIT);
    await charge(t.pool, { creatorId, projectId: project(), kind: 'model', providerCostUsdMicros: 1_000_000, idempotencyKey: key() }, { env: env() }); // 2,000
    const oct = await rollover(t.pool, { creatorId, billingMonth: '2026-10', hasPaidPlan: true }, { env: env() });
    expect(oct.expiredMicroCredits).toBe(33_000 * CREDIT); // 38,000 now, 5,000 kept
    const nov = await rollover(t.pool, { creatorId, billingMonth: '2026-11', hasPaidPlan: true }, { env: env() });
    expect(nov.expiredMicroCredits).toBe(0);
    expect(nov.entry.rolloverCapMicroCredits).toBe(5_000 * CREDIT);
    expect(await balance(t.pool, creatorId)).toBe(5_000 * CREDIT);
  });

  it('the turn takes the creator\'s lock: a charge committed while the turn waits is counted before the cap is applied (mutant M30)', async () => {
    const { creatorId } = await newCreator(t.pool);
    await give(creatorId, 30_000 * CREDIT);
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

describe('REQ-MON-14 (amended 2026-12-04): bought credits are outside the cap and expire BOUGHT_CREDITS_MONTHS after purchase', () => {
  const MONTH = 31 * 24 * 3600 * 1000;
  const parts = (creatorId: string, e = env()) => balanceParts(t.pool, creatorId, { env: e });

  it('bought credits are not counted against the cap and do not expire at the turn, paid plan or not; refunds are plan credits', async () => {
    const a = await newCreator(t.pool);
    await grantPlanCredits(t.pool, { creatorId: a.creatorId, billingMonth: '2026-12', hasPaidPlan: true }, { env: env() });
    await buy(a.creatorId, 10_000 * CREDIT);
    const r = await rollover(t.pool, { creatorId: a.creatorId, billingMonth: '2026-12', hasPaidPlan: true }, { env: env() });
    expect(r.expiredMicroCredits).toBe(15_000 * CREDIT);
    expect(await parts(a.creatorId)).toMatchObject({ balanceMicroCredits: 15_000 * CREDIT, planMicroCredits: 5_000 * CREDIT, boughtMicroCredits: 10_000 * CREDIT, deficitMicroCredits: 0 });

    const b = await newCreator(t.pool);
    await buy(b.creatorId, 700 * CREDIT);
    await give(b.creatorId, 50 * CREDIT);
    expect((await rollover(t.pool, { creatorId: b.creatorId, billingMonth: '2026-12', hasPaidPlan: false }, { env: env() })).expiredMicroCredits).toBe(50 * CREDIT);
    expect(await balance(t.pool, b.creatorId)).toBe(700 * CREDIT);
  });

  it('spending draws plan credits first, then the oldest purchase; so the turn finds fewer plan credits and bought ones stay whole', async () => {
    const { creatorId } = await newCreator(t.pool);
    const first = await buy(creatorId, 1_000 * CREDIT);
    await grantPlanCredits(t.pool, { creatorId, billingMonth: '2026-12', hasPaidPlan: true }, { env: env() });
    const second = await buy(creatorId, 2_000 * CREDIT);
    // 20,500 credits: 20,000 from plan credits, then 500 from the OLDER purchase
    await charge(t.pool, { creatorId, projectId: project(), kind: 'model', providerCostUsdMicros: 10_250_000, idempotencyKey: key() }, { env: env() });
    const p = await parts(creatorId);
    expect(p).toMatchObject({ planMicroCredits: 0, boughtMicroCredits: 2_500 * CREDIT, deficitMicroCredits: 0 });
    if (!first.ok || !second.ok) throw new Error('unreachable');
    expect(p.purchases.map((l) => [l.purchaseEntryId, l.remaining])).toEqual([[first.entry.id, 500 * CREDIT], [second.entry.id, 2_000 * CREDIT]]);
    expect((await rollover(t.pool, { creatorId, billingMonth: '2026-12', hasPaidPlan: true }, { env: env() })).expiredMicroCredits).toBe(0);
  });

  it('a deficit is filled first by whatever arrives: a purchase that arrives in deficit is part deficit, part bought', async () => {
    const { creatorId } = await newCreator(t.pool);
    await charge(t.pool, { creatorId, projectId: project(), kind: 'model', providerCostUsdMicros: 1_500, idempotencyKey: key() }, { env: env() }); // -3
    await buy(creatorId, 10 * CREDIT);
    expect(await parts(creatorId)).toMatchObject({ balanceMicroCredits: 7 * CREDIT, planMicroCredits: 0, boughtMicroCredits: 7 * CREDIT, deficitMicroCredits: 0 });
  });

  it('what is left of a purchase expires BOUGHT_CREDITS_MONTHS (default 12) after it was bought, once; earlier, nothing expires', async () => {
    const { creatorId } = await newCreator(t.pool);
    const bought = await buy(creatorId, 1_000 * CREDIT);
    if (!bought.ok) throw new Error('unreachable');
    await give(creatorId, 100 * CREDIT);
    await charge(t.pool, { creatorId, projectId: project(), kind: 'model', providerCostUsdMicros: 150_000, idempotencyKey: key() }, { env: env() }); // 300: 100 plan, 200 bought
    const e = env({ BOUGHT_CREDITS_MONTHS: undefined }); // the default, 12
    expect(await expirePurchases(t.pool, { creatorId, now: new Date(Date.now() + 11 * MONTH) }, { env: e })).toEqual([]);
    const at = new Date(Date.now() + 13 * MONTH);
    const w = await expirePurchases(t.pool, { creatorId, now: at }, { env: e });
    expect(w).toHaveLength(1);
    expect(w[0].entry).toMatchObject({ kind: 'purchase_expiry', microCredits: -800 * CREDIT, expiresEntryId: bought.entry.id, projectId: null });
    expect(await expirePurchases(t.pool, { creatorId, now: at }, { env: e })).toEqual([]); // expired already: nothing more
    expect(await balance(t.pool, creatorId)).toBe(0);
    // the setting is read when the purchase is made, and recorded on it: with 1 month the purchase is due after 31 days
    const other = await newCreator(t.pool);
    await purchaseCredits(t.pool, { creatorId: other.creatorId, microCredits: 5 * CREDIT, hasPaidPlan: true, verified: true, idempotencyKey: key() }, { env: env({ BOUGHT_CREDITS_MONTHS: '1' }) });
    expect(await expirePurchases(t.pool, { creatorId: other.creatorId, now: new Date(Date.now() + MONTH) }, { env: env({ BOUGHT_CREDITS_MONTHS: '1' }) })).toHaveLength(1);
    expect(await balance(t.pool, other.creatorId)).toBe(0);
  });

  it('expireDuePurchases sweeps every creator with a purchase due; the turn expires due purchases too', async () => {
    const A = await newCreator(t.pool);
    const B = await newCreator(t.pool);
    await buy(A.creatorId, 3 * CREDIT);
    await buy(B.creatorId, 4 * CREDIT);
    const r = await expireDuePurchases(t.pool, { now: new Date(Date.now() + 13 * MONTH) }, { env: env() });
    expect(r.creators).toBeGreaterThanOrEqual(2);
    expect(await balance(t.pool, A.creatorId)).toBe(0);
    expect(await balance(t.pool, B.creatorId)).toBe(0);
    // the turn runs it with the database's clock: a purchase bought now is not due, so it is kept
    const C = await newCreator(t.pool);
    await buy(C.creatorId, 2 * CREDIT);
    await rollover(t.pool, { creatorId: C.creatorId, billingMonth: '2026-12', hasPaidPlan: true }, { env: env({ BOUGHT_CREDITS_MONTHS: '1' }) });
    expect(await balance(t.pool, C.creatorId)).toBe(2 * CREDIT);
  });

  it('a voice charge returned goes back where it was drawn from: a purchase stays bought, not plan credits the turn could expire', async () => {
    const { creatorId } = await newCreator(t.pool);
    await buy(creatorId, 100 * CREDIT);
    const v = await chargeUpfront(t.pool, { creatorId, projectId: project(), kind: 'voice', providerCostUsdMicros: 20_000, idempotencyKey: key() }, { env: env() }); // 40
    if (!v.ok) throw new Error('unreachable');
    await returnCharge(t.pool, { entryId: v.entry.id });
    expect(await parts(creatorId)).toMatchObject({ planMicroCredits: 0, boughtMicroCredits: 100 * CREDIT });
    expect((await rollover(t.pool, { creatorId, billingMonth: '2026-12', hasPaidPlan: false }, { env: env() })).expiredMicroCredits).toBe(0);
  });

  it('a purchase expiry must name a purchase of the same creator and expire no more than was bought (the database refuses otherwise)', async () => {
    const A = await newCreator(t.pool);
    const B = await newCreator(t.pool);
    const pa = await buy(A.creatorId, 5 * CREDIT);
    if (!pa.ok) throw new Error('unreachable');
    const ins = (creatorId: string, micro: number, id: number) =>
      t.pool.query(`insert into credit_entries (creator_id, kind, micro_credits, idempotency_key, expires_entry_id) values ($1, 'purchase_expiry', $2, $3, $4)`, [creatorId, micro, key(), id]).then(() => 'ok', (e) => e.code);
    expect(await ins(B.creatorId, -1, pa.entry.id)).toBe('23514');
    expect(await ins(A.creatorId, -6 * CREDIT, pa.entry.id)).toBe('23514');
    expect(await ins(A.creatorId, 1, pa.entry.id)).toBe('23514');
  });
});

describe('REQ-MON-12, 14: startBillingMonth, the one operation a plan payment calls', () => {
  it('trims plan credits above the cap as they stand now, then grants the month; idempotent per creator and month', async () => {
    const { creatorId } = await newCreator(t.pool);
    await buy(creatorId, 1_000 * CREDIT);
    const dec = await startBillingMonth(t.pool, { creatorId, billingMonth: '2026-12', hasPaidPlan: true }, { env: env() });
    expect(dec).toMatchObject({ duplicate: false, turn: { expiredMicroCredits: 0, entry: { billingMonth: '2026-11' } } });
    expect(await balance(t.pool, creatorId)).toBe(21_000 * CREDIT);
    const jan = await startBillingMonth(t.pool, { creatorId, billingMonth: '2027-01', hasPaidPlan: true }, { env: env() });
    expect(jan.turn?.expiredMicroCredits).toBe(15_000 * CREDIT); // 20,000 plan credits, 5,000 kept; the 1,000 bought untouched
    expect(await balance(t.pool, creatorId)).toBe(26_000 * CREDIT);
    const again = await startBillingMonth(t.pool, { creatorId, billingMonth: '2027-01', hasPaidPlan: true }, { env: env() });
    expect(again).toMatchObject({ duplicate: true, turn: null });
    expect(again.grant.entry.id).toBe(jan.grant.entry.id);
    expect(await balance(t.pool, creatorId)).toBe(26_000 * CREDIT);
  });

  it('a month already turned is not turned again; several missed months remove the excess once', async () => {
    const { creatorId } = await newCreator(t.pool);
    await startBillingMonth(t.pool, { creatorId, billingMonth: '2026-10', hasPaidPlan: true }, { env: env() });
    await rollover(t.pool, { creatorId, billingMonth: '2026-10', hasPaidPlan: true }, { env: env() }); // 20,000 -> 5,000
    const nov = await startBillingMonth(t.pool, { creatorId, billingMonth: '2026-11', hasPaidPlan: true }, { env: env() });
    expect(nov.turn).toBeNull();
    // December and January missed; February's payment trims once
    const feb = await startBillingMonth(t.pool, { creatorId, billingMonth: '2027-02', hasPaidPlan: true }, { env: env() });
    expect(feb.turn?.expiredMicroCredits).toBe(20_000 * CREDIT);
    expect(await balance(t.pool, creatorId)).toBe(25_000 * CREDIT);
  });

  it('the cap is the plan\'s: after a downgrade the lower cap applies; without a paid plan every plan credit expires and FREE_TIER_CREDITS (0) is granted', async () => {
    const { creatorId } = await newCreator(t.pool);
    await startBillingMonth(t.pool, { creatorId, billingMonth: '2026-12', hasPaidPlan: true, capCredits: 8_000 }, { env: env() });
    const down = await startBillingMonth(t.pool, { creatorId, billingMonth: '2027-01', hasPaidPlan: true, capCredits: 1_000 }, { env: env() });
    expect(down.turn?.expiredMicroCredits).toBe(19_000 * CREDIT);
    expect(down.turn?.entry.rolloverCapMicroCredits).toBe(1_000 * CREDIT);
    const lapsed = await startBillingMonth(t.pool, { creatorId, billingMonth: '2027-02', hasPaidPlan: false }, { env: env({ FREE_TIER_CREDITS: '0' }) });
    expect(lapsed.turn?.expiredMicroCredits).toBe(21_000 * CREDIT);
    expect(await balance(t.pool, creatorId)).toBe(0);
  });

  it('a missing setting writes nothing', async () => {
    const { creatorId } = await newCreator(t.pool);
    await expect(startBillingMonth(t.pool, { creatorId, billingMonth: '2026-12', hasPaidPlan: true }, { env: env({ PLAN_MONTHLY_CREDITS: undefined }) })).rejects.toThrow(/PLAN_MONTHLY_CREDITS/);
    expect(await entryCount(t.pool, creatorId)).toBe(0);
  });
});


// ---------------------------------------------------------------------------------------------------------------
// C3-2 and the RISKs of docs/verification/credits-gateway-3-2026-12-04.md: a purchase's expiry is computed (not left to
// the sweep), on the UTC calendar, from the months recorded on the purchase; the sweep is scheduled.
// ---------------------------------------------------------------------------------------------------------------
describe('REQ-MON-14 (C3-2): each purchase expires at its instant, in every balance, whatever the session or a later setting', () => {
  const DAY = 86_400_000;
  const parts = (creatorId: string) => balanceParts(t.pool, creatorId, { env: env() });
  async function boughtAt(creatorId: string, microCredits: number, at: Date, months: number | null): Promise<number> {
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

  it('the expiry instant is on the UTC calendar from any session time zone (Pacific/Honolulu, America/New_York): a purchase made 1 March 2027 05:00 UTC expires 1 March 2028 05:00 UTC, not a day early', async () => {
    const A = await newCreator(t.pool);
    await boughtAt(A.creatorId, 10 * CREDIT, new Date('2027-03-01T05:00:00Z'), 12);
    const B = await newCreator(t.pool);
    await boughtAt(B.creatorId, 10 * CREDIT, new Date('2027-03-13T12:00:00Z'), 12);
    for (const tz of ['UTC', 'Pacific/Honolulu', 'America/New_York', 'Asia/Kolkata']) {
      const c = await t.connect({ timezone: tz });
      try {
        expect((await balanceParts(c, A.creatorId, { env: env() })).purchases[0].expiresAt.toISOString(), tz).toBe('2028-03-01T05:00:00.000Z');
        expect((await balanceParts(c, B.creatorId, { env: env() })).purchases[0].expiresAt.toISOString(), tz).toBe('2028-03-13T12:00:00.000Z');
        expect(await expirePurchases(c, { creatorId: A.creatorId, now: new Date('2028-03-01T04:59:59.999Z') }, { env: env() }), tz).toEqual([]);
        const due = (await expireDuePurchases(c, { now: new Date('2028-02-29T23:00:00Z') }, { env: env() })).expired.filter((w) => w.entry.creatorId === A.creatorId);
        expect(due, tz).toEqual([]);
      } finally {
        await c.end();
      }
    }
    expect(await expirePurchases(t.pool, { creatorId: A.creatorId, now: new Date('2028-03-01T05:00:00Z') }, { env: env() })).toHaveLength(1);
  });

  it('the months are recorded on each purchase when it is bought: changing BOUGHT_CREDITS_MONTHS later re-dates nothing already bought', async () => {
    const { creatorId } = await newCreator(t.pool);
    const p = await purchaseCredits(t.pool, { creatorId, microCredits: 30 * CREDIT, hasPaidPlan: true, verified: true, idempotencyKey: key() }, { env: env({ BOUGHT_CREDITS_MONTHS: '12' }) });
    if (!p.ok) throw new Error('unreachable');
    expect(p.entry.expiresAfterMonths).toBe(12);
    const in7 = new Date(Date.now() + 214 * DAY);
    expect(await expirePurchases(t.pool, { creatorId, now: in7 }, { env: env({ BOUGHT_CREDITS_MONTHS: '6' }) })).toEqual([]);
    expect(await balance(t.pool, creatorId, { env: env({ BOUGHT_CREDITS_MONTHS: '1' }) })).toBe(30 * CREDIT);
    const q = await purchaseCredits(t.pool, { creatorId, microCredits: 5 * CREDIT, hasPaidPlan: true, verified: true, idempotencyKey: key() }, { env: env({ BOUGHT_CREDITS_MONTHS: '6' }) });
    if (!q.ok) throw new Error('unreachable');
    expect(q.entry.expiresAfterMonths).toBe(6);
    expect((await expirePurchases(t.pool, { creatorId, now: in7 }, { env: env() })).map((w) => w.entry.expiresEntryId)).toEqual([q.entry.id]);
    // a purchase written around lib/credits gets the row's default, 12
    const { rows } = await t.pool.query(`insert into credit_entries (creator_id, kind, micro_credits, idempotency_key) values ($1, 'purchase', 1, $2) returning expires_after_months`, [creatorId, key()]);
    expect(rows[0].expires_after_months).toBe(12);
  });

  it('balance() and balanceParts() leave an expired purchase out at once; the sweep\'s expiry entry then changes neither', async () => {
    const { creatorId } = await newCreator(t.pool);
    await give(creatorId, 7 * CREDIT);
    await boughtAt(creatorId, 40 * CREDIT, new Date(Date.now() - 370 * DAY), 12);
    const before = { balance: await balance(t.pool, creatorId, { env: env() }), parts: await parts(creatorId) };
    expect(before.balance).toBe(7 * CREDIT);
    expect(before.parts).toMatchObject({ balanceMicroCredits: 7 * CREDIT, planMicroCredits: 7 * CREDIT, boughtMicroCredits: 0, deficitMicroCredits: 0 });
    const r = await expireDuePurchases(t.pool, {}, { env: env() });
    expect(r.expired.filter((w) => w.entry.creatorId === creatorId).map((w) => w.entry.microCredits)).toEqual([-40 * CREDIT]);
    expect(await balance(t.pool, creatorId, { env: env() })).toBe(before.balance);
    expect(await parts(creatorId)).toMatchObject({ balanceMicroCredits: 7 * CREDIT, planMicroCredits: 7 * CREDIT, boughtMicroCredits: 0, deficitMicroCredits: 0 });
  });

  it('expire_due_purchases runs on lib/ops\' scheduler: two schedulers at once write each expiry once; run again, nothing more', async () => {
    const pool = new pg.Pool({ connectionString: t.url, max: 20 });
    try {
      const { creatorId } = await newCreator(t.pool);
      const id = await boughtAt(creatorId, 25 * CREDIT, new Date(Date.now() - 400 * DAY), 12);
      const tasks = creditsTasks(pool, { env: env(), config: loadCreditsTaskConfig({}) }).filter((x) => x.name === 'expire_due_purchases');
      const clock = new VirtualClock(new Date());
      const ac = new AbortController();
      const s1 = createScheduler(pool, tasks, { clock, signal: ac.signal, timeoutSeconds: 30, schedulerId: 'expiry-a' });
      const s2 = createScheduler(pool, tasks, { clock, signal: ac.signal, timeoutSeconds: 30, schedulerId: 'expiry-b' });
      const outcomes = (await Promise.all([s1.tick(), s2.tick()])).flat().map((o) => o.outcome);
      expect(outcomes).toContain('ok');
      expect(outcomes.every((o) => o === 'ok' || o === 'busy')).toBe(true);
      clock.advance(3600);
      await Promise.all([s1.tick(), s2.tick()]);
      const { rows } = await t.pool.query(`select micro_credits::bigint as m from credit_entries where expires_entry_id = $1`, [id]);
      expect(rows.map((x) => Number(x.m))).toEqual([-25 * CREDIT]);
      expect((await taskRuns(pool)).filter((r) => r.task === 'expire_due_purchases' && r.ok).length).toBeGreaterThanOrEqual(2);
      ac.abort();
    } finally {
      await pool.end();
    }
  });
});

// The fourth report's RISK (docs/verification/credits-gateway-4-2026-12-04.md): the credit_balances view a creator's
// client reads was a plain sum, showing a purchase past its expiry until the sweep. It now leaves it out at read time,
// by the same rules as balance() (the migration's credits_read.due_unexpired, a port of buckets.ts derive()), on the
// one definition of the expiry instant (credits_read.purchase_expires_at).
describe('REQ-MON-14 (the fourth report): the credit_balances view leaves a purchase past its expiry out at the moment it is read', () => {
  const DAY = 86_400_000;
  const seen = (creatorId: string, userId: string) =>
    asRole(t, 'authenticated', async (c) => Number((await c.query(`select micro_credits from credit_balances where creator_id = $1`, [creatorId])).rows[0]?.micro_credits ?? 0), userId);
  const viewOf = async (creatorId: string) => Number((await t.pool.query(`select micro_credits from credit_balances where creator_id = $1`, [creatorId])).rows[0]?.micro_credits ?? 0);

  it('a creator reading their own row sees the balance without the expired lot before the sweep, the same number after it, and the same as balance()', async () => {
    const { creatorId, userId } = await newCreator(t.pool);
    await give(creatorId, 7 * CREDIT);
    const c = await t.connect();
    try {
      await c.query(`set session_replication_role = replica`);
      await c.query(`insert into credit_entries (creator_id, kind, micro_credits, idempotency_key, created_at, expires_after_months) values ($1, 'purchase', $2, $3, $4, 12)`, [creatorId, 100 * CREDIT, key('old'), new Date(Date.now() - 400 * DAY)]);
    } finally {
      await c.end();
    }
    await buy(creatorId, 3 * CREDIT);
    expect({ view: await seen(creatorId, userId), balance: await balance(t.pool, creatorId, { env: env() }) }).toEqual({ view: 10 * CREDIT, balance: 10 * CREDIT });
    await expireDuePurchases(t.pool, {}, { env: env() });
    expect({ view: await seen(creatorId, userId), balance: await balance(t.pool, creatorId, { env: env() }) }).toEqual({ view: 10 * CREDIT, balance: 10 * CREDIT });
    // the one definition of the instant is on the UTC calendar from any session
    for (const tz of ['Pacific/Honolulu', 'America/New_York']) {
      const s2 = await t.connect({ timezone: tz });
      try {
        const { rows } = await s2.query(`select credits_read.purchase_expires_at('2027-03-01T05:00:00Z'::timestamptz, 12) as at`);
        expect((rows[0].at as Date).toISOString(), tz).toBe('2028-03-01T05:00:00.000Z');
      } finally {
        await s2.end();
      }
    }
  });

  it('on 40 random histories (purchases of 1, 3 and 12 months, some long expired and some partly spent before their expiry, model and voice charges, voice returns, refunds, turns of the month, expiries written and not), the view equals balance() for every creator, before and after the sweep', async () => {
    let seed = 1234567;
    const rnd = (n: number) => { seed = (seed * 1103515245 + 12345) % 2 ** 31; return seed % n; };
    const creators: string[] = [];
    const c = await t.connect();
    try {
      await c.query(`set session_replication_role = replica`);
      const ins = async (cols: string, vals: unknown[]) => {
        const ph = vals.map((_, j) => `$${j + 1}`).join(', ');
        return Number((await c.query(`insert into credit_entries (${cols}) values (${ph}) returning id`, vals)).rows[0].id);
      };
      const CHARGE_COLS = 'creator_id, project_id, kind, micro_credits, provider_cost_usd_micros, credit_covers_usd_micros, credits_per_usd, idempotency_key, created_at';
      for (let k = 0; k < 40; k++) {
        const { creatorId } = await newCreator(t.pool);
        creators.push(creatorId);
        const n = 10 + rnd(40);
        let at = Date.now() - (300 + rnd(500)) * DAY;
        const purchases: { id: number; amount: number; closed: boolean }[] = [];
        const voices: { id: number; project: string; micro: number; cost: number; returned: boolean }[] = [];
        let month = 0;
        for (let i = 0; i < n; i++) {
          at = Math.min(at + rnd(30) * DAY + rnd(DAY), Date.now() - 1000);
          const when = new Date(at);
          const roll = rnd(10);
          if (roll <= 1) {
            const amount = (1 + rnd(50)) * CREDIT + rnd(1000);
            const id = await ins('creator_id, kind, micro_credits, idempotency_key, created_at, expires_after_months', [creatorId, 'purchase', amount, key('p'), when, [1, 3, 12][rnd(3)]]);
            purchases.push({ id, amount, closed: false });
          } else if (roll === 2) {
            await ins('creator_id, kind, micro_credits, idempotency_key, created_at, refund_by, refund_reason', [creatorId, 'refund', (1 + rnd(20)) * CREDIT, key('r'), when, 'team', 'test']);
          } else if (roll <= 5) {
            const cost = 1 + rnd(20_000);
            await ins(CHARGE_COLS, [creatorId, project(), 'model', -Math.ceil((cost * 1_000_000) / 500), cost, 500, 1000, key('m'), when]);
          } else if (roll === 6) {
            const cost = 1 + rnd(20_000);
            const proj = project();
            const micro = -Math.ceil((cost * 1_000_000) / 500);
            const id = await ins(CHARGE_COLS, [creatorId, proj, 'voice', micro, cost, 500, 1000, key('v'), when]);
            voices.push({ id, project: proj, micro, cost, returned: false });
          } else if (roll === 7) {
            const v = voices.find((x) => !x.returned);
            if (!v) continue;
            v.returned = true;
            await ins(`${CHARGE_COLS}, returns_entry_id`, [creatorId, v.project, 'voice_return', -v.micro, -v.cost, 500, 1000, key('vr'), when, v.id]);
          } else if (roll === 8) {
            month++;
            const bm = `20${10 + Math.floor(month / 12)}-${String((month % 12) + 1).padStart(2, '0')}`;
            await ins('creator_id, kind, micro_credits, idempotency_key, created_at, billing_month, rollover_cap_micro_credits', [creatorId, 'rollover_expiry', -rnd(5) * CREDIT, key('ro'), when, bm, 0]);
          } else {
            const p = purchases.find((x) => !x.closed);
            if (!p || rnd(2)) continue;
            p.closed = true;
            await ins('creator_id, kind, micro_credits, idempotency_key, created_at, expires_entry_id', [creatorId, 'purchase_expiry', -rnd(p.amount), key('pe'), when, p.id]);
          }
        }
      }
    } finally {
      await c.end();
    }
    const before: number[] = [];
    let due = 0;
    for (const id of creators) {
      const b = await balance(t.pool, id, { env: env() });
      const sum = Number((await t.pool.query(`select coalesce(sum(micro_credits), 0)::bigint as s from credit_entries where creator_id = $1`, [id])).rows[0].s);
      if (sum !== b) due++;
      expect(await viewOf(id), id).toBe(b);
      before.push(b);
    }
    expect(due).toBeGreaterThan(5); // the histories do hold purchases past their expiry with something left
    await expireDuePurchases(t.pool, {}, { env: env() });
    for (let i = 0; i < creators.length; i++) {
      expect(await balance(t.pool, creators[i], { env: env() })).toBe(before[i]);
      expect(await viewOf(creators[i])).toBe(before[i]);
    }
  });
});

// Item 6 (the RISK of docs/verification/credits-gateway-3-2026-12-04.md): startBillingMonth is the only way to start a
// month. The separate exports are kept (tests call them) but refuse the order that trims a new month's grant.
describe('REQ-MON-12, 14: the old order (next month\'s grant, then the turn) is refused', () => {
  it('rollover of a month after a later month was granted is refused (out_of_order), writing nothing; grantPlanCredits of a month whose predecessor was granted and not turned is refused; startBillingMonth does both in order', async () => {
    const { creatorId } = await newCreator(t.pool);
    await grantPlanCredits(t.pool, { creatorId, billingMonth: '2026-12', hasPaidPlan: true }, { env: env() });
    await expect(grantPlanCredits(t.pool, { creatorId, billingMonth: '2027-01', hasPaidPlan: true }, { env: env() })).rejects.toMatchObject({ code: 'out_of_order' });
    const n = await entryCount(t.pool, creatorId);
    // a grant of a later month written around the check (as before this change) makes the turn refuse
    const other = await newCreator(t.pool);
    await grantPlanCredits(t.pool, { creatorId: other.creatorId, billingMonth: '2027-02', hasPaidPlan: true }, { env: env() });
    await expect(rollover(t.pool, { creatorId: other.creatorId, billingMonth: '2026-12', hasPaidPlan: true }, { env: env() })).rejects.toMatchObject({ code: 'out_of_order' });
    expect(await balance(t.pool, other.creatorId)).toBe(20_000 * CREDIT);
    // the turn of the month itself, then the next grant: allowed (what startBillingMonth does)
    await rollover(t.pool, { creatorId, billingMonth: '2026-12', hasPaidPlan: true }, { env: env() });
    await grantPlanCredits(t.pool, { creatorId, billingMonth: '2027-01', hasPaidPlan: true }, { env: env() });
    expect(await balance(t.pool, creatorId)).toBe(25_000 * CREDIT);
    expect(await entryCount(t.pool, creatorId)).toBe(n + 2);
    // replays still answer
    expect((await rollover(t.pool, { creatorId, billingMonth: '2026-12', hasPaidPlan: true }, { env: env() })).duplicate).toBe(true);
    expect((await grantPlanCredits(t.pool, { creatorId, billingMonth: '2027-01', hasPaidPlan: true }, { env: env() })).duplicate).toBe(true);
    const s = await newCreator(t.pool);
    await startBillingMonth(t.pool, { creatorId: s.creatorId, billingMonth: '2026-12', hasPaidPlan: true }, { env: env() });
    await startBillingMonth(t.pool, { creatorId: s.creatorId, billingMonth: '2027-01', hasPaidPlan: true }, { env: env() });
    expect(await balance(t.pool, s.creatorId)).toBe(25_000 * CREDIT);
  });
});
