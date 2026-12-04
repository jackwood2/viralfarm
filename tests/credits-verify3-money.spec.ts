// Verifier (docs/ORCHESTRATION.md, role 3), third pass, 2026-12-04: lib/credits after c503753 (bought credits set
// apart and expiring BOUGHT_CREDITS_MONTHS after purchase, startBillingMonth, READ COMMITTED forced, the open-call
// alert and settleModelCallByHand). Report: docs/verification/credits-gateway-3-2026-12-04.md.
//
// FAULT tests fail now and show a row's words broken. RISK tests pass and record behaviour that breaks no row's
// words. The rest pass and record attacks that were refused.
//
// Some tests write entries with a chosen created_at (a purchase bought a year ago): the test database's owner inserts
// them with session_replication_role = replica, which skips the insert trigger that sets created_at to now(). That is
// a test fixture only; no API role can do it.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import pg from 'pg';
import { randomUUID } from 'node:crypto';
import { createLedgerTestDb, allAtOnce, newCreator, project, key, env, CREDIT, seeded, type LedgerTestDb } from './helpers/credits-db';
import { asRole } from './helpers/ops-db';
import { startUpstream, send, jsonReply, messageJson, wireUsage, ANTHROPIC_HEADERS, requestBody, type Upstream } from './helpers/gateway';
import { CreditModel, addMonthsUTC } from './helpers/credits-model';
import { createGateway } from '../lib/gateway';
import {
  balance, balanceParts, canSpend, charge, chargeUpfront, expireDuePurchases, expirePurchases, grantPlanCredits, purchaseCredits, refund,
  returnCharge, rollover, startBillingMonth, CreditsCharger, modelCall, raiseOpenModelCalls, settleModelCallByHand,
} from '../lib/credits';

let t: LedgerTestDb;
let up: Upstream;
beforeAll(async () => {
  t = await createLedgerTestDb('cverify3money', { poolSize: 40 });
  up = await startUpstream();
});
afterAll(async () => {
  await up?.close();
  await t?.drop();
});

const DAY = 86_400_000;
const buy = (creatorId: string, microCredits: number) =>
  purchaseCredits(t.pool, { creatorId, microCredits, hasPaidPlan: true, verified: true, idempotencyKey: key() });
const give = (creatorId: string, microCredits: number) =>
  refund(t.pool, { creatorId, microCredits, givenBy: 'team', reason: 'test credits', idempotencyKey: key() });
const SONNET_3000 = wireUsage({ input: 1000, output: 100 }); // 3,000 millionths of a dollar = 6 credits at the test rate

/** A purchase bought at `at` (a test fixture: see the top of this file). Returns its entry id. */
async function boughtAt(creatorId: string, microCredits: number, at: Date): Promise<number> {
  const c = await t.connect();
  try {
    await c.query(`set session_replication_role = replica`);
    const { rows } = await c.query(
      `insert into credit_entries (creator_id, kind, micro_credits, idempotency_key, created_at) values ($1, 'purchase', $2, $3, $4) returning id`,
      [creatorId, microCredits, key('backdated'), at],
    );
    return Number(rows[0].id);
  } finally {
    await c.end();
  }
}

// ---------------------------------------------------------------------------------------------------------------
describe('credits third pass: a purchase\'s expiry at the edge (REQ-MON-14 as amended)', () => {
  it('a purchase expires exactly BOUGHT_CREDITS_MONTHS after it was bought on the UTC calendar (month ends, a leap day, the last second of a month): not a millisecond before, and once', async () => {
    const cases: [string, number][] = [
      ['2026-01-31T23:59:59.000Z', 1], ['2028-02-29T10:00:00.000Z', 12], ['2026-12-31T23:59:59.000Z', 12],
      ['2027-02-28T23:59:59.999Z', 12], ['2026-03-31T12:00:00.000Z', 11],
    ];
    for (const [iso, months] of cases) {
      const { creatorId } = await newCreator(t.pool);
      const id = await boughtAt(creatorId, 40 * CREDIT, new Date(iso));
      const e = env({ BOUGHT_CREDITS_MONTHS: String(months) });
      const edge = addMonthsUTC(new Date(iso), months);
      const p = await balanceParts(t.pool, creatorId, { env: e });
      expect(p.purchases[0].expiresAt.toISOString(), iso).toBe(edge.toISOString());
      expect(await expirePurchases(t.pool, { creatorId, now: new Date(edge.getTime() - 1) }, { env: e }), iso).toEqual([]);
      const w = await expirePurchases(t.pool, { creatorId, now: edge }, { env: e });
      expect(w.map((x) => [x.entry.kind, x.entry.microCredits, x.entry.expiresEntryId]), iso).toEqual([['purchase_expiry', -40 * CREDIT, id]]);
      expect(await expirePurchases(t.pool, { creatorId, now: new Date(edge.getTime() + 365 * DAY) }, { env: e }), iso).toEqual([]);
      expect((await expireDuePurchases(t.pool, { now: new Date(edge.getTime() + 365 * DAY) }, { env: e })).expired.filter((x) => x.entry.creatorId === creatorId)).toEqual([]);
      expect(await balance(t.pool, creatorId)).toBe(0);
    }
  });

  it('starting a billing month expires purchases already due (by the database\'s clock) before it trims, and never trims bought credits (mutant C2)', async () => {
    const { creatorId } = await newCreator(t.pool);
    const old = await boughtAt(creatorId, 70 * CREDIT, new Date(Date.now() - 400 * DAY));
    await buy(creatorId, 30 * CREDIT);
    const r = await startBillingMonth(t.pool, { creatorId, billingMonth: '2027-08', hasPaidPlan: true }, { env: env() });
    expect(r.turn?.expiredMicroCredits).toBe(0);
    const { rows } = await t.pool.query(`select micro_credits::bigint as m from credit_entries where kind = 'purchase_expiry' and expires_entry_id = $1`, [old]);
    expect(rows.map((x) => Number(x.m))).toEqual([-70 * CREDIT]);
    expect(await balanceParts(t.pool, creatorId, { env: env() })).toMatchObject({ planMicroCredits: 20_000 * CREDIT, boughtMicroCredits: 30 * CREDIT, balanceMicroCredits: 20_030 * CREDIT });
  });

  it('the expiry instant is on the UTC calendar since 4a63054, whatever the session\'s TimeZone: from Pacific/Honolulu a purchase made at 05:00 UTC on 1 March 2027 expires at 05:00 UTC on 1 March 2028, and from America/New_York one made 13 March 2027 12:00 UTC expires 13 March 2028 12:00 UTC; a sweep from such a session does not expire it a day early', async () => {
    // Re-judged in docs/verification/credits-gateway-4-2026-12-04.md: the third pass's RISK (a day early from
    // Honolulu, an hour off around daylight saving from New York) no longer describes the code.
    const { creatorId } = await newCreator(t.pool);
    await boughtAt(creatorId, 10 * CREDIT, new Date('2027-03-01T05:00:00Z'));
    const other = await newCreator(t.pool);
    await boughtAt(other.creatorId, 10 * CREDIT, new Date('2027-03-13T12:00:00Z'));
    const at = async (tz: string, who: string) => {
      const c = await t.connect({ timezone: tz });
      try {
        return (await balanceParts(c, who, { env: env() })).purchases[0].expiresAt.toISOString();
      } finally {
        await c.end();
      }
    };
    for (const tz of ['UTC', 'Pacific/Honolulu', 'America/New_York']) {
      expect(await at(tz, creatorId), tz).toBe('2028-03-01T05:00:00.000Z');
      expect(await at(tz, other.creatorId), tz).toBe('2028-03-13T12:00:00.000Z');
    }
    const c = await t.connect({ timezone: 'Pacific/Honolulu' });
    try {
      expect(await expirePurchases(c, { creatorId, now: new Date('2028-02-29T12:00:00Z') }, { env: env() })).toEqual([]);
      expect(await expirePurchases(c, { creatorId, now: new Date('2028-03-01T05:00:00Z') }, { env: env() })).toHaveLength(1);
    } finally {
      await c.end();
    }
  });

  it('RISK, narrowed in 4a63054: only a purchase with no months recorded on it follows BOUGHT_CREDITS_MONTHS as it is now (lib/credits and the insert trigger always record them; this fixture skips the trigger): a purchase made 7 months ago expires at once when the setting becomes 6', async () => {
    const { creatorId } = await newCreator(t.pool);
    await boughtAt(creatorId, 30 * CREDIT, new Date(Date.now() - 214 * DAY));
    expect(await expirePurchases(t.pool, { creatorId }, { env: env({ BOUGHT_CREDITS_MONTHS: '12' }) })).toEqual([]);
    expect(await expirePurchases(t.pool, { creatorId }, { env: env({ BOUGHT_CREDITS_MONTHS: '6' }) })).toHaveLength(1);
    expect(await balance(t.pool, creatorId)).toBe(0);
  });

  it('C3-2, closed in 4a63054 (was FAULT (low)): a purchase past its expiry no longer counts in the balance before something writes its expiry entry (it used to, and nothing scheduled the sweep): a voice call is started on expired credits, and the sweep then leaves a deficit no model call made (REQ-MON-14 "each purchase expires", REQ-PROD-62 "not started unless the balance covers it")', async () => {
    // lib/credits: "Until it runs, credits past their expiry still count in the balance, but nothing is drawn from
    // them". expireDuePurchases is "for the ops side to run on a timer (not yet in lib/ops' task list)"; the turn
    // runs it only when a plan payment arrives, so for a creator whose plan lapsed nothing ever expires a purchase.
    const { creatorId } = await newCreator(t.pool);
    await boughtAt(creatorId, 100 * CREDIT, new Date(Date.now() - 400 * DAY)); // expired some 35 days ago
    const spendable = await canSpend(t.pool, creatorId);
    const voice = await chargeUpfront(t.pool, { creatorId, projectId: project(), kind: 'voice', providerCostUsdMicros: 50_000, idempotencyKey: key() }, { env: env() }); // 100 credits
    const parts = await balanceParts(t.pool, creatorId, { env: env() });
    await expirePurchases(t.pool, { creatorId }, { env: env() });
    const after = await balance(t.pool, creatorId);
    // observed: canSpend true, the voice charge passes, the parts say "deficit 100, bought 100", and after the sweep
    // the balance is -100 credits with no model call in flight
    expect({ spendable, voiceStarted: voice.ok, deficitBeforeSweep: parts.deficitMicroCredits, balanceAfterSweep: after })
      .toEqual({ spendable: false, voiceStarted: false, deficitBeforeSweep: 0, balanceAfterSweep: 0 });
  });
});

// ---------------------------------------------------------------------------------------------------------------
describe('credits third pass: startBillingMonth and the trim (REQ-MON-12, 14; DECISIONS-PENDING 84)', () => {
  it('three random histories through lib/credits itself (starts with caps 0 to 50,000 and lapsed months, replays, purchases, charges into deficit, upfront charges refused or taken, voice returns, refunds): after every step the parts equal the Verifier\'s model, every trim equals the plan credits above the cap, and no bought credit is ever trimmed', async () => {
    const PRICE = 500; // CREDIT_COVERS_USD_MICROS in env(): a credit covers 500 millionths of a dollar
    const micro = (usd: number) => Math.ceil((usd * 1_000_000) / PRICE);
    for (const seed of [3, 17, 2026]) {
      const rnd = seeded(seed);
      const pick = <T>(xs: T[]): T => xs[Math.floor(rnd() * xs.length)];
      const { creatorId } = await newCreator(t.pool);
      const m = new CreditModel(12);
      let y = 2026;
      let mo = 1;
      let lastMonth: string | null = null;
      const voices: { id: number; returned: boolean }[] = [];
      for (let step = 0; step < 150; step++) {
        const op = pick(['start', 'start', 'replay', 'purchase', 'charge', 'charge', 'bigcharge', 'upfront', 'upfront', 'return', 'refund']);
        const ctx = `seed ${seed} step ${step} ${op}`;
        switch (op) {
          case 'start': {
            const month = `${y}-${String(mo).padStart(2, '0')}`;
            const paid = rnd() < 0.85;
            const capCredits = pick([undefined, 0, 1, 5_000, 50_000]);
            const capMicro = BigInt(paid ? (capCredits ?? 5_000) * CREDIT : 0);
            const lotsBefore = m.lots.map((l) => l.left);
            const r = await startBillingMonth(t.pool, { creatorId, billingMonth: month, hasPaidPlan: paid, capCredits }, { env: env() });
            const x = m.turnAmount(capMicro);
            expect(r.duplicate, ctx).toBe(false);
            expect(r.turn?.expiredMicroCredits, ctx).toBe(Number(x));
            m.turn(x);
            expect(m.lots.map((l) => l.left), ctx).toEqual(lotsBefore);
            m.grant(BigInt((paid ? 20_000 : 300) * CREDIT));
            lastMonth = month;
            mo = mo === 12 ? 1 : mo + 1;
            if (mo === 1) y++;
            if (rnd() < 0.2) { mo = mo === 12 ? 1 : mo + 1; if (mo === 1) y++; } // a month with no start at all
            break;
          }
          case 'replay': {
            if (!lastMonth) continue;
            const r = await startBillingMonth(t.pool, { creatorId, billingMonth: lastMonth, hasPaidPlan: rnd() < 0.5, capCredits: 0 }, { env: env() });
            expect(r.duplicate, ctx).toBe(true);
            break;
          }
          case 'purchase': {
            const a = pick([1, CREDIT, 777 * CREDIT + 3, 9_000 * CREDIT]);
            const w = await buy(creatorId, a);
            if (!w.ok) throw new Error('unreachable');
            m.purchase(w.entry.id, BigInt(a), w.entry.createdAt);
            break;
          }
          case 'charge': case 'bigcharge': {
            const usd = op === 'bigcharge' ? pick([5_000_000, 12_000_000]) : pick([0, 1, 499, 501, 250_000]);
            const w = await charge(t.pool, { creatorId, projectId: project(), kind: pick(['model', 'screening'] as const), providerCostUsdMicros: usd, idempotencyKey: key() }, { env: env() });
            m.charge(w.entry.id, BigInt(micro(usd)), w.entry.createdAt, false);
            break;
          }
          case 'upfront': {
            const usd = pick([500, 100_000, 2_000_000]);
            const kind = pick(['voice', 'renderer'] as const);
            const covers = m.balance() >= BigInt(micro(usd));
            const r = await chargeUpfront(t.pool, { creatorId, projectId: project(), kind, providerCostUsdMicros: usd, idempotencyKey: key() }, { env: env() });
            expect(r.ok, ctx).toBe(covers);
            if (r.ok) {
              m.charge(r.entry.id, BigInt(micro(usd)), r.entry.createdAt, kind === 'voice');
              if (kind === 'voice') voices.push({ id: r.entry.id, returned: false });
            }
            break;
          }
          case 'return': {
            const v = voices.find((x) => !x.returned);
            if (!v) continue;
            v.returned = true;
            const w = await returnCharge(t.pool, { entryId: v.id });
            m.voiceReturn(v.id, BigInt(w.entry.microCredits), w.entry.createdAt);
            break;
          }
          case 'refund': {
            const a = pick([1, 50 * CREDIT, 6_000 * CREDIT]);
            await give(creatorId, a);
            m.refund(BigInt(a));
            break;
          }
        }
        const p = await balanceParts(t.pool, creatorId, { env: env() });
        expect({ plan: BigInt(p.planMicroCredits), deficit: BigInt(p.deficitMicroCredits), lots: p.purchases.map((l) => BigInt(l.remaining)) }, ctx)
          .toEqual({ plan: m.plan, deficit: m.deficit, lots: m.lots.map((l) => l.left) });
        expect(BigInt(await balance(t.pool, creatorId)), ctx).toBe(m.balance());
        expect(BigInt(p.balanceMicroCredits), ctx).toBe(m.balance());
      }
    }
  });

  it('20 starts of the same month at once, racing purchases and refunds, through a pool whose sessions default to SERIALIZABLE: one grant, one turn, the bought credits untouched and the result what one start gives', async () => {
    const pool = new pg.Pool({ connectionString: t.url, max: 40, options: '-c default_transaction_isolation=serializable' });
    pool.on('error', () => {});
    try {
      const { creatorId } = await newCreator(t.pool);
      await give(creatorId, 30_000 * CREDIT); // plan credits
      const rs = await allAtOnce(30, async (i, ready) => {
        await ready;
        if (i < 20) return startBillingMonth(pool, { creatorId, billingMonth: '2027-03', hasPaidPlan: true }, { env: env() }).then((r) => (r.duplicate ? 'dup' : 'new'), (e) => e.code);
        return purchaseCredits(pool, { creatorId, microCredits: 100 * CREDIT, hasPaidPlan: true, verified: true, idempotencyKey: key() }).then(() => 'bought', (e) => e.code);
      });
      expect(rs.filter((r) => r === 'new')).toHaveLength(1);
      expect(rs.filter((r) => r === 'dup')).toHaveLength(19);
      expect(rs.filter((r) => r === 'bought')).toHaveLength(10);
      const p = await balanceParts(t.pool, creatorId, { env: env() });
      expect(p).toMatchObject({ planMicroCredits: 25_000 * CREDIT, boughtMicroCredits: 1_000 * CREDIT, deficitMicroCredits: 0, balanceMicroCredits: 26_000 * CREDIT });
      const { rows } = await t.pool.query(`select kind, count(*)::int as n from credit_entries where creator_id = $1 and kind in ('plan_grant', 'rollover_expiry') group by 1 order by 1`, [creatorId]);
      expect(rows).toEqual([{ kind: 'plan_grant', n: 1 }, { kind: 'rollover_expiry', n: 1 }]);
    } finally {
      await pool.end();
    }
  });

  it('starts of different months at once, with 40 model charges racing them: every start and charge lands (none lost to 40001), one grant and one turn a month, the parts add up', async () => {
    const pool = new pg.Pool({ connectionString: t.url, max: 40, options: '-c default_transaction_isolation=repeatable\\ read' });
    pool.on('error', () => {});
    try {
      const { creatorId } = await newCreator(t.pool);
      await buy(creatorId, 3_000 * CREDIT);
      const months = ['2027-01', '2027-02', '2027-03', '2027-04'];
      const rs = await allAtOnce(48, async (i, ready) => {
        await ready;
        if (i < 8) return startBillingMonth(pool, { creatorId, billingMonth: months[i % 4], hasPaidPlan: true }, { env: env() }).then(() => 'ok', (e) => e.code ?? String(e));
        return charge(pool, { creatorId, projectId: project(), kind: 'model', providerCostUsdMicros: 500_000, idempotencyKey: key() }, { env: env() }).then(() => 'ok', (e) => e.code ?? String(e)); // 1,000 credits
      });
      expect(rs.every((r) => r === 'ok')).toBe(true);
      const { rows } = await t.pool.query(`select kind, count(*)::int as n from credit_entries where creator_id = $1 group by 1 order by 1`, [creatorId]);
      expect(Object.fromEntries(rows.map((r) => [r.kind, r.n]))).toMatchObject({ model: 40, plan_grant: 4, purchase: 1 });
      const p = await balanceParts(t.pool, creatorId, { env: env() });
      expect(p.planMicroCredits + p.boughtMicroCredits - p.deficitMicroCredits).toBe(await balance(t.pool, creatorId));
    } finally {
      await pool.end();
    }
  });

  it('inside a caller\'s REPEATABLE READ transaction the level is not changed (it cannot be, once the transaction has read): a start whose snapshot predates another entry of the creator gets 40001, writes nothing, and the caller must retry', async () => {
    const { creatorId } = await newCreator(t.pool);
    await give(creatorId, 10 * CREDIT);
    const c = await t.connect();
    try {
      await c.query('begin isolation level repeatable read');
      await c.query('select count(*) from credit_entries');
      await charge(t.pool, { creatorId, projectId: project(), kind: 'model', providerCostUsdMicros: 500, idempotencyKey: key() }, { env: env() });
      const code = await startBillingMonth(c, { creatorId, billingMonth: '2027-05', hasPaidPlan: true }, { env: env() }).then(() => 'ok', (e) => e.code);
      expect(code).toBe('40001');
      expect((await c.query('show transaction_isolation')).rows[0].transaction_isolation).toBe('repeatable read');
      await c.query('rollback');
    } finally {
      await c.end();
    }
    const r = await startBillingMonth(t.pool, { creatorId, billingMonth: '2027-05', hasPaidPlan: true }, { env: env() });
    expect(r.duplicate).toBe(false);
  });

  it('RISK: nothing starts the month of a creator whose payment does not arrive: their plan credits are never trimmed while the plan is lapsed, and when they pay again the paid cap is applied to everything held (the row: "all unused credits of a creator without a paid plan do not carry over")', async () => {
    const { creatorId } = await newCreator(t.pool);
    await startBillingMonth(t.pool, { creatorId, billingMonth: '2026-12', hasPaidPlan: true }, { env: env() });
    // January and February: no payment, so no start; the creator keeps and may spend 20,000 plan credits
    expect(await canSpend(t.pool, creatorId)).toBe(true);
    const mar = await startBillingMonth(t.pool, { creatorId, billingMonth: '2027-03', hasPaidPlan: true }, { env: env() });
    expect(mar.turn?.expiredMicroCredits).toBe(15_000 * CREDIT);
    expect(await balance(t.pool, creatorId)).toBe(25_000 * CREDIT); // a start for January with hasPaidPlan false would have left 20,000
  });

  it('RISK: a team refund is plan credits: a refund of work paid from bought credits is capped at the next start (here wholly trimmed), where the bought credits it replaces would have lasted 12 months', async () => {
    const { creatorId } = await newCreator(t.pool);
    await startBillingMonth(t.pool, { creatorId, billingMonth: '2027-06', hasPaidPlan: true }, { env: env({ PLAN_MONTHLY_CREDITS: '5000' }) });
    await buy(creatorId, 3_000 * CREDIT);
    // a render lost to a crash used 5,000 plan credits and 3,000 bought ones; the team gives back all 8,000
    await charge(t.pool, { creatorId, projectId: project(), kind: 'model', providerCostUsdMicros: 4_000_000, idempotencyKey: key() }, { env: env() });
    await give(creatorId, 8_000 * CREDIT);
    const jul = await startBillingMonth(t.pool, { creatorId, billingMonth: '2027-07', hasPaidPlan: true }, { env: env({ PLAN_MONTHLY_CREDITS: '0' }) });
    expect(jul.turn?.expiredMicroCredits).toBe(3_000 * CREDIT);
    expect(await balanceParts(t.pool, creatorId, { env: env() })).toMatchObject({ planMicroCredits: 5_000 * CREDIT, boughtMicroCredits: 0 });
  });

  it('RISK: each start, turn and purchase expiry reads every entry of the creator; at 100,000 entries a start holds the creator\'s lock for about 0.7 s (every charge of that creator waits); a charge, the balance check and an upfront charge stay fast', async () => {
    const { creatorId } = await newCreator(t.pool);
    await buy(creatorId, 1_000_000 * CREDIT);
    const c = await t.connect();
    try {
      await c.query(`set session_replication_role = replica`);
      await c.query(
        `insert into credit_entries (creator_id, project_id, kind, micro_credits, provider_cost_usd_micros, credit_covers_usd_micros, credits_per_usd, idempotency_key)
         select $1::uuid, gen_random_uuid(), 'model', -1000000, 500, 500, 1000, 'bulk-' || $1::text || '-' || g from generate_series(1, 100000) g`,
        [creatorId],
      );
    } finally {
      await c.end();
    }
    const time = async (f: () => Promise<unknown>) => { const s = performance.now(); await f(); return performance.now() - s; };
    const ms = {
      charge: await time(() => charge(t.pool, { creatorId, projectId: project(), kind: 'model', providerCostUsdMicros: 500, idempotencyKey: key() }, { env: env() })),
      canSpend: await time(() => canSpend(t.pool, creatorId)),
      upfront: await time(() => chargeUpfront(t.pool, { creatorId, projectId: project(), kind: 'voice', providerCostUsdMicros: 500, idempotencyKey: key() }, { env: env() })),
      start: await time(() => startBillingMonth(t.pool, { creatorId, billingMonth: '2027-01', hasPaidPlan: true }, { env: env() })),
      parts: await time(() => balanceParts(t.pool, creatorId, { env: env() })),
    };
    console.log('credits at 100,000 entries (ms):', JSON.stringify(Object.fromEntries(Object.entries(ms).map(([k, v]) => [k, Math.round(v)]))));
    expect(ms.charge).toBeLessThan(200);
    expect(ms.canSpend).toBeLessThan(500);
    expect(ms.upfront).toBeLessThan(500);
    expect(ms.start).toBeLessThan(5_000);
  });
});

// ---------------------------------------------------------------------------------------------------------------
describe('credits third pass: calls left open, abandoned, and settled by hand (REQ-TECH-70, REQ-PROD-58)', () => {
  const USAGE = { model: 'claude-sonnet-5-5', inputTokens: 1000, outputTokens: 100, cacheReadInputTokens: 0, cacheWrite5mInputTokens: 0, cacheWrite1hInputTokens: 0 };

  it('C3-1, closed in 4a63054 (was FAULT (medium)): a call abandoned with its measured cost (its deduction failed every retry, about 2.6 s of database trouble) can be deducted: the team\'s settleModelCallByHand accepts it (and the charge-pending sweep takes it: credits-verify4-money); it used to be refused, so the provider is paid and the creator never charged (REQ-PROD-58 "absorbs no provider cost", REQ-TECH-70 "computes the call\'s cost and deducts it")', async () => {
    // The database is unreachable for 2.9 s from the moment the provider answers: closeCall fails at 0, 0.1, 0.6
    // and 2.6 s (closeRetryDelaysMs 100, 500, 2,000), abandonCall then lands at about 3.2 s with the measured cost.
    const real = t.pool;
    let until = 0;
    const flaky = Object.create(real) as pg.Pool;
    const refused = () => Promise.reject(Object.assign(new Error('connect ECONNREFUSED (a database failover)'), { code: 'ECONNREFUSED' }));
    flaky.query = ((...a: unknown[]) => (Date.now() < until ? refused() : (real.query as (...x: unknown[]) => unknown).apply(real, a))) as typeof real.query;
    flaky.connect = ((...a: unknown[]) => (Date.now() < until ? refused() : (real.connect as (...x: unknown[]) => unknown).apply(real, a))) as typeof real.connect;
    const gw = createGateway({ upstreamBaseUrl: up.url, providerApiKey: 'sk-ant-verify3-money', charger: new CreditsCharger(flaky, { env: env() }) });
    const url = (await gw.listen(0, '127.0.0.1')).url;
    try {
      const { creatorId } = await newCreator(t.pool);
      await buy(creatorId, 100 * CREDIT);
      const token = gw.issueRunCredential({ creatorId, projectId: project() });
      // the provider answers all five once all five have been forwarded (each recorded open first), then the database goes
      const waiting: (() => void)[] = [];
      up.handle((req, res) => new Promise<void>((done) => {
        waiting.push(() => { jsonReply(messageJson('claude-sonnet-5-5', SONNET_3000))(req, res); done(); });
        if (waiting.length === 5) { until = Date.now() + 2_900; for (const w of waiting) w(); }
      }));
      const replies = await Promise.all(Array.from({ length: 5 }, () => send(url, { headers: ANTHROPIC_HEADERS(token), body: requestBody('claude-sonnet-5-5', false) })));
      expect(replies.every((r) => r.status === 200)).toBe(true);
      await gw.settled();
      const { rows } = await t.pool.query(`select call_id, outcome, cost_usd_micros from credit_model_calls where creator_id = $1`, [creatorId]);
      expect(rows.map((r) => [r.outcome, Number(r.cost_usd_micros)])).toEqual(Array(5).fill(['abandoned', 3000]));
      // the team, seeing the alerts, tries to charge the measured cost on the record
      const settled = await Promise.all(rows.map((r) => settleModelCallByHand(t.pool, { callId: r.call_id, costUsdMicros: 3000, settledBy: 'ops', reason: 'measured cost on the record' }, { env: env() }).then(() => 'ok', (e) => e.code)));
      expect({ settled, balance: await balance(t.pool, creatorId) }).toEqual({ settled: Array(5).fill('ok'), balance: 70 * CREDIT });
    } finally {
      await gw.close();
    }
  });

  it('raiseOpenModelCalls run 20 times at once raises each stale open call exactly once; a call settled meanwhile is not raised', async () => {
    const charger = new CreditsCharger(t.pool, { env: env() });
    const { creatorId } = await newCreator(t.pool);
    const ids: string[] = Array.from({ length: 3 }, () => randomUUID());
    for (const callId of ids) await charger.openCall({ callId, creatorId, projectId: project(), runId: 'r', model: 'claude-sonnet-5-5' });
    await charger.closeCall({ callId: ids[2], costUsdMicros: 0, usage: USAGE, providerRequestId: null, confirmed: true });
    const later = new Date(Date.now() + 120 * 60_000);
    const runs = await allAtOnce(20, async (_i, ready) => { await ready; return raiseOpenModelCalls(t.pool, { now: later, env: env() }); });
    const mine = runs.flat().filter((a) => ids.includes(a.callId)).map((a) => a.callId).sort();
    expect(mine).toEqual([ids[0], ids[1]].sort());
    const { rows } = await t.pool.query(`select detail->>'callId' as id, count(*)::int as n from alerts where kind = 'model_call_open' and detail->>'callId' = any($1) group by 1`, [ids]);
    expect(rows.every((r) => r.n === 1) && rows.length === 2).toBe(true);
  });

  it('settleModelCallByHand: twice at once charges once; a different cost then is refused; an unknown call is not_found; the gateway\'s later close of a settled call deducts nothing more', async () => {
    const charger = new CreditsCharger(t.pool, { env: env() });
    const { creatorId } = await newCreator(t.pool);
    await buy(creatorId, 100 * CREDIT);
    const callId = randomUUID();
    await charger.openCall({ callId, creatorId, projectId: project(), runId: 'r', model: 'claude-sonnet-5-5' });
    const input = { callId, costUsdMicros: 3000, settledBy: 'ops', reason: 'console' };
    const rs = await allAtOnce(8, async (_i, ready) => { await ready; return settleModelCallByHand(t.pool, input, { env: env() }).then((r) => r.outcome, (e) => e.code); });
    expect(rs).toEqual(Array(8).fill('charged_by_hand'));
    await expect(settleModelCallByHand(t.pool, { ...input, costUsdMicros: 2999 }, { env: env() })).rejects.toMatchObject({ code: 'already_settled' });
    await expect(settleModelCallByHand(t.pool, { ...input, callId: randomUUID() }, { env: env() })).rejects.toMatchObject({ code: 'not_found' });
    await expect(charger.closeCall({ callId, costUsdMicros: 3000, usage: USAGE, providerRequestId: 'req_x', confirmed: true })).rejects.toMatchObject({ code: 'already_settled' });
    await charger.abandonCall({ callId, reason: 'gateway gave up', measured: { costUsdMicros: 3000, usage: USAGE, providerRequestId: 'req_x', confirmed: true } as never });
    expect(await balance(t.pool, creatorId)).toBe(94 * CREDIT);
    expect((await modelCall(t.pool, callId))!.outcome).toBe('charged_by_hand');
  });

  it('the database refuses a settlement naming another creator\'s entry even when that entry carries this call\'s key (mutant M3)', async () => {
    const charger = new CreditsCharger(t.pool, { env: env() });
    const A = await newCreator(t.pool);
    const B = await newCreator(t.pool);
    const projectId = project();
    const callId = randomUUID();
    await charger.openCall({ callId, creatorId: A.creatorId, projectId, runId: 'r', model: 'claude-sonnet-5-5' });
    const wrong = await charge(t.pool, { creatorId: B.creatorId, projectId, kind: 'model', providerCostUsdMicros: 3000, idempotencyKey: `model_call:${callId}` }, { env: env() });
    const code = await t.pool.query(`update credit_model_calls set outcome = 'charged', cost_usd_micros = 3000, entry_id = $2, usage = '{}'::jsonb where call_id = $1`, [callId, wrong.entry.id]).then(() => 'ok', (e) => e.code);
    expect(code).toBe('23514');
  });

  it('who may settle by hand: not a creator (authenticated) and not anon; service_role may. RISK: service_role (any server code) may also close an open call with nothing deducted by plain SQL (charged_by_hand at 0, or abandoned), after which it can never be charged', async () => {
    const charger = new CreditsCharger(t.pool, { env: env() });
    const { creatorId, userId } = await newCreator(t.pool);
    await buy(creatorId, 100 * CREDIT);
    const callId = randomUUID();
    await charger.openCall({ callId, creatorId, projectId: project(), runId: 'r', model: 'claude-sonnet-5-5' });
    const input = { callId, costUsdMicros: 3000, settledBy: 'ops', reason: 'console' };
    expect(await asRole(t, 'authenticated', (c) => settleModelCallByHand(c, input, { env: env() }).then(() => 'ok', (e) => e.code), userId)).toBe('42501');
    expect(await asRole(t, 'anon', (c) => settleModelCallByHand(c, input, { env: env() }).then(() => 'ok', (e) => e.code))).toBe('42501');
    expect(await asRole(t, 'service_role', (c) => settleModelCallByHand(c, input, { env: env() }).then((r) => r.outcome, (e) => e.code))).toBe('charged_by_hand'); // rolled back by asRole
    const zero = await asRole(t, 'service_role', async (c) => {
      await c.query(`update credit_model_calls set outcome = 'charged_by_hand', cost_usd_micros = 0, settled_by = 'x', reason = 'x' where call_id = $1`, [callId]);
      return (await c.query(`select outcome from credit_model_calls where call_id = $1`, [callId])).rows[0].outcome;
    });
    expect(zero).toBe('charged_by_hand');
  });
});
