// Verifier (docs/ORCHESTRATION.md, role 3), 2026-12-04: the month's turn, idempotency keys and arithmetic
// at the edges of lib/credits. Report: docs/verification/credits-gateway-2026-12-04.md.
//
// RISK tests pass: each records behaviour that breaks no row's current words but that a reader of the row
// (or of the evidence it cites) would not expect. The rest pass and record attacks that were refused.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createLedgerTestDb, newCreator, project, key, env, CREDIT, sumOfEntries, entryCount, type LedgerTestDb } from './helpers/credits-db';
import {
  balance, canSpend, charge, chargeUpfront, creditsForCost, formatCredits, grantPlanCredits, purchaseCredits, refund, rollover,
  creatorReport, readSetting,
} from '../lib/credits';

let t: LedgerTestDb;
beforeAll(async () => (t = await createLedgerTestDb('cverifymonths')));
afterAll(async () => t?.drop());

const buy = (creatorId: string, microCredits: number, idempotencyKey = key()) =>
  purchaseCredits(t.pool, { creatorId, microCredits, hasPaidPlan: true, verified: true, idempotencyKey });

describe('credits: the month\'s turn (REQ-MON-14)', () => {
  it('RISK: bought credits above ROLLOVER_CAP_CREDITS expire at the very next turn (the cited evidence says ElevenLabs keeps bought credits 12 months)', async () => {
    // REQ-MON-14 says "credits a creator has not used", which includes bought ones, so the code follows the
    // row. docs/evidence/elevenlabs-credits.md section 6: "PAYG credits expire 12 months after purchase."
    const { creatorId } = await newCreator(t.pool);
    await grantPlanCredits(t.pool, { creatorId, billingMonth: '2026-12', hasPaidPlan: true }, { env: env() });
    await buy(creatorId, 10_000 * CREDIT); // bought on the last day of the month
    const r = await rollover(t.pool, { creatorId, billingMonth: '2026-12', hasPaidPlan: true }, { env: env() });
    expect(r.expiredMicroCredits).toBe(25_000 * CREDIT); // 30,000 held, 5,000 kept: 10,000 just paid for are gone
    expect(await balance(t.pool, creatorId)).toBe(5_000 * CREDIT);
  });

  it('RISK: a creator whose plan lapses loses every bought credit and every team refund at the turn', async () => {
    const { creatorId } = await newCreator(t.pool);
    await buy(creatorId, 700 * CREDIT);
    await refund(t.pool, { creatorId, microCredits: 50 * CREDIT, givenBy: 'team', reason: 'a crash cost you a render', idempotencyKey: key() });
    const r = await rollover(t.pool, { creatorId, billingMonth: '2026-12', hasPaidPlan: false }, { env: env() });
    expect(r.expiredMicroCredits).toBe(750 * CREDIT);
    expect(await balance(t.pool, creatorId)).toBe(0);
  });

  it('RISK: if the next month\'s grant is given before the turn, the turn is refused for good and the cap is never applied to that month', async () => {
    // README: "call at the end of the billing month, before the next month's grant". Nothing makes the two
    // one operation, so a scheduler that grants first leaves every credit above the cap carried over.
    const { creatorId } = await newCreator(t.pool);
    await grantPlanCredits(t.pool, { creatorId, billingMonth: '2026-12', hasPaidPlan: true }, { env: env() });
    await grantPlanCredits(t.pool, { creatorId, billingMonth: '2027-01', hasPaidPlan: true }, { env: env() });
    await expect(rollover(t.pool, { creatorId, billingMonth: '2026-12', hasPaidPlan: true }, { env: env() })).rejects.toMatchObject({ code: 'out_of_order' });
    expect(await balance(t.pool, creatorId)).toBe(40_000 * CREDIT); // 15,000 above what REQ-MON-14 lets carry over
  });

  it('RISK: the turn checks only the next month\'s grant: with a grant two months on already given, turning the month expires that grant', async () => {
    const { creatorId } = await newCreator(t.pool);
    await grantPlanCredits(t.pool, { creatorId, billingMonth: '2027-02', hasPaidPlan: true }, { env: env() });
    const r = await rollover(t.pool, { creatorId, billingMonth: '2026-12', hasPaidPlan: true }, { env: env() });
    expect(r.expiredMicroCredits).toBe(15_000 * CREDIT);
  });

  it('RISK: rollover trusts any entry under its key: a purchase keyed "rollover:<creator>:<month>" is returned as the turn, with a negative expiry, and nothing expires', async () => {
    // The other writers check a replayed key against the entry (sameOrRefuse); rollover does not. Keys are
    // the server's to choose (a payment id for a purchase), so this needs a caller's mistake.
    const { creatorId } = await newCreator(t.pool);
    await buy(creatorId, 9_000 * CREDIT, `rollover:${creatorId}:2026-12`);
    const r = await rollover(t.pool, { creatorId, billingMonth: '2026-12', hasPaidPlan: true }, { env: env() });
    expect(r.duplicate).toBe(true);
    expect(r.entry.kind).toBe('purchase');
    expect(r.expiredMicroCredits).toBe(-9_000 * CREDIT);
    expect(await balance(t.pool, creatorId)).toBe(9_000 * CREDIT);
  });

  it('a deficit crosses the turn untouched and is filled first by a purchase and then the grant', async () => {
    const { creatorId } = await newCreator(t.pool);
    await charge(t.pool, { creatorId, projectId: project(), kind: 'model', providerCostUsdMicros: 3_500, idempotencyKey: key() }, { env: env() });
    for (const hasPaidPlan of [true, false]) {
      const r = await rollover(t.pool, { creatorId, billingMonth: hasPaidPlan ? '2026-11' : '2026-12', hasPaidPlan }, { env: env() });
      expect(r.expiredMicroCredits).toBe(0);
    }
    expect(await balance(t.pool, creatorId)).toBe(-7 * CREDIT);
    await buy(creatorId, 3 * CREDIT);
    expect(await canSpend(t.pool, creatorId)).toBe(false);
    await grantPlanCredits(t.pool, { creatorId, billingMonth: '2027-01', hasPaidPlan: false }, { env: env() });
    expect(await balance(t.pool, creatorId)).toBe(296 * CREDIT);
  });

  it('a turn at exactly the cap, one millionth over it, and with ROLLOVER_CAP_CREDITS 0', async () => {
    const a = await newCreator(t.pool);
    await buy(a.creatorId, 5_000 * CREDIT);
    expect((await rollover(t.pool, { creatorId: a.creatorId, billingMonth: '2026-12', hasPaidPlan: true }, { env: env() })).expiredMicroCredits).toBe(0);
    const b = await newCreator(t.pool);
    await buy(b.creatorId, 5_000 * CREDIT + 1);
    expect((await rollover(t.pool, { creatorId: b.creatorId, billingMonth: '2026-12', hasPaidPlan: true }, { env: env() })).expiredMicroCredits).toBe(1);
    const c = await newCreator(t.pool);
    await buy(c.creatorId, 1);
    expect((await rollover(t.pool, { creatorId: c.creatorId, billingMonth: '2026-12', hasPaidPlan: true }, { env: env({ ROLLOVER_CAP_CREDITS: '0' }) })).expiredMicroCredits).toBe(1);
    expect(await balance(t.pool, c.creatorId)).toBe(0);
  });

  it('December turns into January: a January grant blocks December\'s turn, a December grant does not', async () => {
    const { creatorId } = await newCreator(t.pool);
    await grantPlanCredits(t.pool, { creatorId, billingMonth: '2026-12', hasPaidPlan: true }, { env: env() });
    const r = await rollover(t.pool, { creatorId, billingMonth: '2026-12', hasPaidPlan: true }, { env: env() });
    expect(r.duplicate).toBe(false);
    const other = await newCreator(t.pool);
    await grantPlanCredits(t.pool, { creatorId: other.creatorId, billingMonth: '2027-01', hasPaidPlan: true }, { env: env() });
    await expect(rollover(t.pool, { creatorId: other.creatorId, billingMonth: '2026-12', hasPaidPlan: true }, { env: env() })).rejects.toMatchObject({ code: 'out_of_order' });
  });
});

describe('credits: idempotency keys', () => {
  it('a key reused across kinds, creators, projects or amounts is refused, and the first entry stands', async () => {
    const A = await newCreator(t.pool);
    const B = await newCreator(t.pool);
    await buy(A.creatorId, 100 * CREDIT);
    const p = project();
    const k = key();
    await charge(t.pool, { creatorId: A.creatorId, projectId: p, kind: 'model', providerCostUsdMicros: 1_000, idempotencyKey: k }, { env: env() });
    const tries = [
      charge(t.pool, { creatorId: A.creatorId, projectId: p, kind: 'screening', providerCostUsdMicros: 1_000, idempotencyKey: k }, { env: env() }),
      chargeUpfront(t.pool, { creatorId: A.creatorId, projectId: p, kind: 'voice', providerCostUsdMicros: 1_000, idempotencyKey: k }, { env: env() }),
      purchaseCredits(t.pool, { creatorId: A.creatorId, microCredits: 2 * CREDIT, hasPaidPlan: true, verified: true, idempotencyKey: k }),
      refund(t.pool, { creatorId: A.creatorId, projectId: p, microCredits: 2 * CREDIT, givenBy: 'x', reason: 'y', idempotencyKey: k }),
      charge(t.pool, { creatorId: B.creatorId, projectId: p, kind: 'model', providerCostUsdMicros: 1_000, idempotencyKey: k }, { env: env() }),
      charge(t.pool, { creatorId: A.creatorId, projectId: project(), kind: 'model', providerCostUsdMicros: 1_000, idempotencyKey: k }, { env: env() }),
      chargeUpfront(t.pool, { creatorId: A.creatorId, projectId: p, kind: 'renderer', providerCostUsdMicros: 999, idempotencyKey: k }, { env: env() }),
    ];
    for (const p2 of tries) await expect(p2).rejects.toMatchObject({ code: 'key_reused' });
    expect(await balance(t.pool, A.creatorId)).toBe(98 * CREDIT);
    expect(await balance(t.pool, B.creatorId)).toBe(0);
  });

  it('a purchase replayed under its payment id with a different amount is refused, not counted as the first', async () => {
    const { creatorId } = await newCreator(t.pool);
    const k = key('stripe-pi');
    await buy(creatorId, 5 * CREDIT, k);
    await expect(buy(creatorId, 50 * CREDIT, k)).rejects.toMatchObject({ code: 'key_reused' });
    expect(await balance(t.pool, creatorId)).toBe(5 * CREDIT);
  });

  it('a refund replayed with a different amount is refused; a second grant for a month under another key and a back-dated entry are refused or corrected by the database', async () => {
    const { creatorId } = await newCreator(t.pool);
    const k = key();
    await refund(t.pool, { creatorId, microCredits: CREDIT, givenBy: 'team', reason: 'x', idempotencyKey: k });
    await expect(refund(t.pool, { creatorId, microCredits: 2 * CREDIT, givenBy: 'team', reason: 'x', idempotencyKey: k })).rejects.toMatchObject({ code: 'key_reused' });
    await grantPlanCredits(t.pool, { creatorId, billingMonth: '2026-12', hasPaidPlan: true }, { env: env() });
    await expect(
      t.pool.query(`insert into credit_entries (creator_id, kind, micro_credits, idempotency_key, billing_month) values ($1, 'plan_grant', 1000000, $2, '2026-12')`, [creatorId, key()]),
    ).rejects.toMatchObject({ code: '23505' });
    const { rows } = await t.pool.query(
      `insert into credit_entries (creator_id, kind, micro_credits, idempotency_key, created_at) values ($1, 'purchase', 1, $2, '2001-01-01') returning created_at`,
      [creatorId, key()],
    );
    expect(new Date(rows[0].created_at).getUTCFullYear()).toBeGreaterThan(2001);
    expect(await balance(t.pool, creatorId)).toBe(20_001 * CREDIT + 1);
  });

  it('RISK: a refund replayed under its key with another giver or reason returns the first refund as a duplicate, silently', async () => {
    const { creatorId } = await newCreator(t.pool);
    const k = key();
    await refund(t.pool, { creatorId, microCredits: CREDIT, givenBy: 'team:a', reason: 'first', idempotencyKey: k });
    const again = await refund(t.pool, { creatorId, microCredits: CREDIT, givenBy: 'team:b', reason: 'second', idempotencyKey: k });
    expect(again.duplicate).toBe(true);
    expect(again.entry.refundReason).toBe('first');
  });
});

describe('credits: arithmetic at the edges', () => {
  it('zero cost charges zero; one millionth of a dollar at the largest rate charges one millionth of a credit; rounding is always up', async () => {
    const { creatorId } = await newCreator(t.pool);
    const z = await charge(t.pool, { creatorId, projectId: project(), kind: 'model', providerCostUsdMicros: 0, idempotencyKey: key() }, { env: env() });
    expect(z.entry.microCredits).toBe(0);
    const big = String(Number.MAX_SAFE_INTEGER);
    const one = await charge(t.pool, { creatorId, projectId: project(), kind: 'model', providerCostUsdMicros: 1, idempotencyKey: key() }, { env: env({ CREDIT_COVERS_USD_MICROS: big }) });
    expect(one.entry.microCredits).toBe(-1);
    for (let cost = 1; cost < 2_000; cost += 37) {
      for (const covers of [1, 3, 7, 499, 500, 501, 1_000_003]) {
        const c = creditsForCost(cost, covers);
        expect(BigInt(c) * BigInt(covers)).toBeGreaterThanOrEqual(BigInt(cost) * 1_000_000n);
        expect(BigInt(c - 1) * BigInt(covers)).toBeLessThan(BigInt(cost) * 1_000_000n);
      }
    }
    expect(await sumOfEntries(t.pool, creatorId)).toBe(-1);
  });

  it('RISK: a model call already paid whose cost in millionths of a credit passes a safe integer cannot be recorded at all (REQ-PROD-58: ViralFarm absorbs no cost)', async () => {
    // At CREDIT_COVERS_USD_MICROS 500 that needs a call of $4.5 million; at 1, a call of $9,007. The
    // setting has no upper bound, so how near this is depends on its value.
    const { creatorId } = await newCreator(t.pool);
    await expect(
      charge(t.pool, { creatorId, projectId: project(), kind: 'model', providerCostUsdMicros: 9_007_200_000, idempotencyKey: key() }, { env: env({ CREDIT_COVERS_USD_MICROS: '1' }) }),
    ).rejects.toMatchObject({ code: 'invalid' });
    expect(await entryCount(t.pool, creatorId)).toBe(0);
  });

  it('RISK: a balance past 2^53 millionths of a credit (9 billion credits) can no longer be read: balance and canSpend throw', async () => {
    const { creatorId } = await newCreator(t.pool);
    await buy(creatorId, Number.MAX_SAFE_INTEGER);
    await buy(creatorId, 1);
    await expect(balance(t.pool, creatorId)).rejects.toThrow(/whole number/);
    await expect(canSpend(t.pool, creatorId)).rejects.toThrow();
  });

  it('settings are read strictly: no exponent, sign, fraction or overflow; spaces around a number are allowed', () => {
    for (const bad of ['1e3', '+5', '-5', '5.0', '0x10', '9007199254740993', '1_000', '0']) {
      expect(() => readSetting('CREDIT_COVERS_USD_MICROS', { CREDIT_COVERS_USD_MICROS: bad }), bad).toThrow();
    }
    expect(readSetting('CREDIT_COVERS_USD_MICROS', { CREDIT_COVERS_USD_MICROS: ' 0500 ' })).toBe(500);
  });

  it('formatCredits never shows more than there is, at every number of decimals and at the safe-integer edges', () => {
    for (const m of [0, 1, -1, 999_999, -999_999, 1_000_000, -1_000_001, Number.MAX_SAFE_INTEGER, Number.MIN_SAFE_INTEGER]) {
      for (let d = 0; d <= 6; d++) {
        const shown = formatCredits(m, d);
        // shown * 10^6 <= m, exactly, in BigInt
        const [i, f = ''] = shown.replace('-', '').split('.');
        const mag = BigInt(i) * 1_000_000n + BigInt((f + '000000').slice(0, 6));
        const val = shown.startsWith('-') ? -mag : mag;
        expect(val <= BigInt(m), `${m} at ${d}: ${shown}`).toBe(true);
        expect(BigInt(m) - val < 10n ** BigInt(6 - d), `${m} at ${d}: ${shown}`).toBe(true);
      }
    }
  });
});

describe('credits: what the margin report means (REQ-TECH-77, REQ-MON-12, 13)', () => {
  it('RISK: credits given free (the free tier) or bought at another price are valued at CREDITS_PER_USD: the report shows a margin on credits that sold for nothing', async () => {
    // REQ-TECH-77: "the difference at the rates then in force". The entry records CREDITS_PER_USD (the
    // plan's rate, REQ-MON-12); what a free creator paid ($0) or what an extra credit cost (REQ-MON-13's
    // "price per credit that is a setting", which does not exist in lib/credits) is not recorded anywhere.
    const { creatorId } = await newCreator(t.pool);
    await grantPlanCredits(t.pool, { creatorId, billingMonth: '2026-12', hasPaidPlan: false }, { env: env() });
    await charge(t.pool, { creatorId, projectId: project(), kind: 'model', providerCostUsdMicros: 50_000, idempotencyKey: key() }, { env: env() });
    const r = await creatorReport(t.pool, creatorId);
    expect(r.total.providerCostUsdMicros).toBe(50_000);
    expect(r.total.differenceUsdMicros).toBe(50_000); // a "margin" of $0.05 on $0 of revenue
  });
});
