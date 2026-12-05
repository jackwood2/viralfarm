// REQ-MON-15 (decisions 113, 120): the first FREE_ALLOWANCE_ACCOUNTS confirmed accounts each receive FREE_TIER_CREDITS
// once, as their own kind of entry; at most once per account; the count is never passed when many confirm at the same
// moment; both settings at zero give nothing. Spent after plan credits and before bought ones, never expired (the
// Orchestrator's proposals, awaiting the owner). The team sees how many and to whom.
//
// RTM: with the count at 3, three confirmed accounts receive the allowance once each and a fourth does not, also when
// twenty confirm at the same moment; an unconfirmed account receives nothing until confirmed; both settings at zero
// give nothing. (Through the web app, with the Auth stand-in: tests/req-prod-38-unconfirmed.spec.ts.)
//
// lib/credits on a throwaway Postgres. Test values only.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import pg from 'pg';
import { createLedgerTestDb, newCreator, project, key, env, CREDIT, type LedgerTestDb } from './helpers/credits-db';
import {
  balance, balanceParts, charge, endPlan, freeAllowanceGrants, grantFreeAllowance, noteEmailConfirmed, purchaseCredits, rollover,
  startBillingMonth, expireDuePurchases,
} from '../lib/credits';

let t: LedgerTestDb;
beforeAll(async () => (t = await createLedgerTestDb('mon15', { poolSize: 30 })));
afterAll(async () => t?.drop());

const ON = (accounts: string, credits = '300') => env({ FREE_ALLOWANCE_ACCOUNTS: accounts, FREE_TIER_CREDITS: credits });
const DAY = 86_400_000;
const confirmedNow = new Date();

async function grantsTable() {
  return (await t.pool.query(`select seq, creator_id, micro_credits::bigint::text as m from free_allowance_grants order by seq`)).rows;
}

describe('REQ-MON-15: who receives the free allowance', () => {
  it('with the count at 3, twenty accounts confirming at the same moment: exactly three receive it, once each; a fourth later does not', async () => {
    const creators = await Promise.all(Array.from({ length: 20 }, () => newCreator(t.pool).then((c) => c.creatorId)));
    const results = await Promise.all(creators.map((creatorId) => noteEmailConfirmed(t.pool, { creatorId, confirmedAt: confirmedNow }, { env: ON('3') })));
    expect(results.every((r) => r.first)).toBe(true);
    const given = results.filter((r) => r.allowance.given);
    expect(given).toHaveLength(3);
    expect(results.filter((r) => !r.allowance.given && r.allowance.why === 'count_reached')).toHaveLength(17);
    const rows = await grantsTable();
    expect(rows.map((r) => r.seq)).toEqual([1, 2, 3]);
    expect(new Set(rows.map((r) => r.creator_id)).size).toBe(3);
    for (const r of rows) {
      expect(Number(r.m)).toBe(300 * CREDIT);
      const e = await t.pool.query(`select kind, micro_credits::bigint::text as m, project_id, billing_month from credit_entries where creator_id = $1`, [r.creator_id]);
      expect(e.rows).toEqual([{ kind: 'free_allowance', m: String(300 * CREDIT), project_id: null, billing_month: null }]);
    }
    // Every account told again, all at once: nothing more given, the first three get their grant back (duplicate).
    const again = await Promise.all(creators.map((creatorId) => noteEmailConfirmed(t.pool, { creatorId, confirmedAt: new Date() }, { env: ON('3') })));
    expect(again.every((r) => !r.first)).toBe(true);
    expect(again.filter((r) => r.allowance.given && r.allowance.duplicate)).toHaveLength(3);
    expect(await grantsTable()).toHaveLength(3);
    // The confirmation time is fixed once recorded (the database refuses a change, whoever writes).
    await expect(t.pool.query(`update creators set email_confirmed_at = now() where id = $1`, [creators[0]])).rejects.toMatchObject({ code: '42501' });
    // A fourth account confirming later: the count is reached.
    const { creatorId: fourth } = await newCreator(t.pool);
    expect((await noteEmailConfirmed(t.pool, { creatorId: fourth, confirmedAt: new Date() }, { env: ON('3') })).allowance).toEqual({ given: false, why: 'count_reached' });
    expect(await balance(t.pool, fourth, { env: env() })).toBe(0);
    // The team's list: how many and to whom, in order.
    expect((await freeAllowanceGrants(t.pool)).map((g) => g.creatorId)).toEqual(rows.map((r) => r.creator_id));
    // The database itself refuses a second allowance to one account, and a change to the record.
    await expect(t.pool.query(
      `insert into credit_entries (creator_id, kind, micro_credits, idempotency_key) values ($1, 'free_allowance', 1, 'another-key')`, [rows[0].creator_id],
    )).rejects.toMatchObject({ code: '23505' });
    await expect(t.pool.query(`delete from free_allowance_grants`)).rejects.toMatchObject({ code: '42501' });
  }, 60_000);

  it('an unconfirmed account receives nothing (nothing is called for it); once confirmed, it does (while under the count)', async () => {
    const { creatorId } = await newCreator(t.pool);
    expect(await balance(t.pool, creatorId, { env: env() })).toBe(0);
    expect((await t.pool.query(`select email_confirmed_at from creators where id = $1`, [creatorId])).rows[0].email_confirmed_at).toBeNull();
    const r = await noteEmailConfirmed(t.pool, { creatorId, confirmedAt: confirmedNow }, { env: ON('1000') });
    expect(r).toMatchObject({ first: true, allowance: { given: true, duplicate: false } });
    expect(await balance(t.pool, creatorId, { env: env() })).toBe(300 * CREDIT);
  });

  it('both settings at zero (or unset) give nothing; either at zero gives nothing', async () => {
    for (const e of [env({ FREE_ALLOWANCE_ACCOUNTS: '0', FREE_TIER_CREDITS: '0' }), env({ FREE_ALLOWANCE_ACCOUNTS: undefined, FREE_TIER_CREDITS: undefined }),
      env({ FREE_ALLOWANCE_ACCOUNTS: '0', FREE_TIER_CREDITS: '300' }), env({ FREE_ALLOWANCE_ACCOUNTS: '1000', FREE_TIER_CREDITS: '0' })]) {
      const { creatorId } = await newCreator(t.pool);
      expect((await grantFreeAllowance(t.pool, { creatorId }, { env: e })).given).toBe(false);
      expect(await balance(t.pool, creatorId, { env: env() })).toBe(0);
    }
    await expect(grantFreeAllowance(t.pool, { creatorId: (await newCreator(t.pool)).creatorId }, { env: env({ FREE_ALLOWANCE_ACCOUNTS: 'many' }) })).rejects.toMatchObject({ code: 'config' });
  });
});

describe('REQ-MON-15: how the free credits are spent (the Orchestrator\'s proposal: after plan credits, before bought; no expiry)', () => {
  it('a charge draws plan credits first, then free credits, then bought ones; the month\'s turn and a plan\'s end never take free credits', async () => {
    const { creatorId } = await newCreator(t.pool);
    await noteEmailConfirmed(t.pool, { creatorId, confirmedAt: confirmedNow }, { env: ON('1000') });
    await startBillingMonth(t.pool, { creatorId, billingMonth: '2027-01', hasPaidPlan: true, monthlyCredits: 1_000, capCredits: 0 }, { env: env() });
    await purchaseCredits(t.pool, { creatorId, microCredits: 500 * CREDIT, hasPaidPlan: true, verified: true, idempotencyKey: key() }, { env: env() });
    const parts = async () => {
      const p = await balanceParts(t.pool, creatorId, { env: env() });
      return { plan: p.planMicroCredits / CREDIT, free: p.freeMicroCredits / CREDIT, bought: p.boughtMicroCredits / CREDIT };
    };
    expect(await parts()).toEqual({ plan: 1_000, free: 300, bought: 500 });
    // 1,100 credits of work (a credit covers 500 millionths of a dollar: 0.55 dollars): 1,000 plan, then 100 free.
    await charge(t.pool, { creatorId, projectId: project(), kind: 'model', providerCostUsdMicros: 550_000, idempotencyKey: key() }, { env: env() });
    expect(await parts()).toEqual({ plan: 0, free: 200, bought: 500 });
    // The month's turn at a cap of 0 takes plan credits only: none left; the free credits stay.
    await rollover(t.pool, { creatorId, billingMonth: '2027-02', hasPaidPlan: true, capCredits: 0 }, { env: env() });
    expect(await parts()).toEqual({ plan: 0, free: 200, bought: 500 });
    // The plan's end (keep 0): the free credits stay.
    await startBillingMonth(t.pool, { creatorId, billingMonth: '2027-03', hasPaidPlan: true, monthlyCredits: 50, capCredits: 0 }, { env: env() });
    await endPlan(t.pool, { creatorId, keepCredits: 0 }, { env: env() });
    expect(await parts()).toEqual({ plan: 0, free: 200, bought: 500 });
    // 300 more credits: 200 free, then 100 bought.
    await charge(t.pool, { creatorId, projectId: project(), kind: 'model', providerCostUsdMicros: 150_000, idempotencyKey: key() }, { env: env() });
    expect(await parts()).toEqual({ plan: 0, free: 0, bought: 400 });
    expect(await balance(t.pool, creatorId, { env: env() })).toBe(400 * CREDIT);
  });

  it('on 40 random histories with a free allowance and upgrades among the other entries, the creator\'s view equals balance(), before and after the sweep', async () => {
    let seed = 7654321;
    const rnd = (n: number) => { seed = (seed * 1103515245 + 12345) % 2 ** 31; return seed % n; };
    const creators: string[] = [];
    const c = await t.connect();
    try {
      await c.query(`set session_replication_role = replica`); // entries with chosen times, written around the triggers
      const ins = async (cols: string, vals: unknown[]) => {
        const ph = vals.map((_, j) => `$${j + 1}`).join(', ');
        return Number((await c.query(`insert into credit_entries (${cols}) values (${ph}) returning id`, vals)).rows[0].id);
      };
      const CHARGE_COLS = 'creator_id, project_id, kind, micro_credits, provider_cost_usd_micros, credit_covers_usd_micros, credits_per_usd, idempotency_key, created_at';
      for (let k = 0; k < 40; k++) {
        const { creatorId } = await newCreator(t.pool);
        creators.push(creatorId);
        let at = Date.now() - (300 + rnd(500)) * DAY;
        let freeGiven = false;
        const voices: { id: number; project: string; micro: number; cost: number; returned: boolean }[] = [];
        const n = 10 + rnd(40);
        for (let i = 0; i < n; i++) {
          at = Math.min(at + rnd(30) * DAY + rnd(DAY), Date.now() - 1000);
          const when = new Date(at);
          const roll = rnd(11);
          if (roll <= 1) {
            await ins('creator_id, kind, micro_credits, idempotency_key, created_at, expires_after_months', [creatorId, 'purchase', (1 + rnd(50)) * CREDIT + rnd(1000), key('p'), when, [1, 3, 12][rnd(3)]]);
          } else if (roll === 2 && !freeGiven) {
            freeGiven = true;
            await ins('creator_id, kind, micro_credits, idempotency_key, created_at', [creatorId, 'free_allowance', (1 + rnd(30)) * CREDIT, key('f'), when]);
          } else if (roll === 3) {
            await ins('creator_id, kind, micro_credits, idempotency_key, created_at', [creatorId, 'plan_change', rnd(20) * CREDIT, key('u'), when]);
          } else if (roll <= 6) {
            const cost = 1 + rnd(20_000);
            await ins(CHARGE_COLS, [creatorId, project(), 'model', -Math.ceil((cost * 1_000_000) / 500), cost, 500, 1000, key('m'), when]);
          } else if (roll === 7) {
            const cost = 1 + rnd(20_000);
            const proj = project();
            const micro = -Math.ceil((cost * 1_000_000) / 500);
            const id = await ins(CHARGE_COLS, [creatorId, proj, 'voice', micro, cost, 500, 1000, key('v'), when]);
            voices.push({ id, project: proj, micro, cost, returned: false });
          } else if (roll === 8) {
            const v = voices.find((x) => !x.returned);
            if (!v) continue;
            v.returned = true;
            await ins(`${CHARGE_COLS}, returns_entry_id`, [creatorId, v.project, 'voice_return', -v.micro, -v.cost, 500, 1000, key('vr'), when, v.id]);
          } else {
            await ins('creator_id, kind, micro_credits, idempotency_key, created_at, refund_by, refund_reason', [creatorId, 'refund', (1 + rnd(20)) * CREDIT, key('r'), when, 'team', 'test']);
          }
        }
      }
    } finally {
      await c.end();
    }
    const viewOf = async (creatorId: string) => {
      const { rows } = await t.pool.query(`select micro_credits::bigint::text as m from credit_balances where creator_id = $1`, [creatorId]);
      return rows.length ? Number(rows[0].m) : 0;
    };
    let due = 0;
    const before: number[] = [];
    for (const id of creators) {
      const b = await balance(t.pool, id, { env: env() });
      const sum = Number((await t.pool.query(`select coalesce(sum(micro_credits), 0)::bigint as s from credit_entries where creator_id = $1`, [id])).rows[0].s);
      if (sum !== b) due++;
      expect(await viewOf(id), id).toBe(b);
      before.push(b);
    }
    expect(due).toBeGreaterThan(3);
    await expireDuePurchases(t.pool, {}, { env: env() });
    for (let i = 0; i < creators.length; i++) {
      expect(await balance(t.pool, creators[i], { env: env() })).toBe(before[i]);
      expect(await viewOf(creators[i])).toBe(before[i]);
    }
  }, 120_000);
});

// Silence an unused import when the file is trimmed.
void pg;
