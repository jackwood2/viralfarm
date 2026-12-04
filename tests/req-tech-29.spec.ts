// REQ-TECH-29 (REQ-MON-11, REQ-PROD-14): creating or changing a cap is one transaction that locks the
// creator and refuses a change taking the sum of the creator's caps over the allowance; lowering a cap
// below what is spent or reserved is allowed and only makes remaining zero.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomUUID } from 'node:crypto';
import { createLedgerTestDb, makeCreator, ledgerTestConfig, allAtOnce, usd, type LedgerTestDb } from './helpers/ledger-db';
import { setCap, reserve, settle, getSpendVsCap } from '../lib/ledger';

let t: LedgerTestDb;
beforeAll(async () => (t = await createLedgerTestDb('tech29')));
afterAll(async () => t?.drop());

// PLAN_MONTHLY_CREDITS and FREE_TIER_CREDITS have no decided value; these are the test's own.
const cfg = ledgerTestConfig({ planMonthlyCredits: 1000, freeTierCredits: 150 });

const capsOf = async (creatorId: string) =>
  (await t.pool.query(`select coalesce(sum(cap_credits), 0)::int as s from budget_caps where creator_id = $1`, [creatorId])).rows[0].s as number;

describe('REQ-TECH-29 the allowance check on caps', () => {
  it('a change that would take the creator over the allowance is refused with a clear message; manual and autopilot both count', async () => {
    const { creatorId, channelIds } = await makeCreator(t.pool, { channels: 2, activePlan: true });
    const [a, b] = channelIds;
    expect(await setCap(t.pool, { channelId: a, kind: 'manual', credits: 600 }, cfg)).toMatchObject({ ok: true, capCredits: 600 });
    expect(await setCap(t.pool, { channelId: a, kind: 'autopilot', credits: 300 }, cfg)).toMatchObject({ ok: true });
    const refused = await setCap(t.pool, { channelId: b, kind: 'manual', credits: 101 }, cfg);
    expect(refused).toMatchObject({ ok: false, allowanceCredits: 1000, totalCredits: 1001 });
    if (refused.ok) throw new Error('unreachable');
    expect(refused.message).toMatch(/allowance/i);
    expect(refused.message).toMatch(/1,?000/);
    expect(await setCap(t.pool, { channelId: b, kind: 'manual', credits: 100 }, cfg)).toMatchObject({ ok: true });
    expect(await capsOf(creatorId)).toBe(1000);
    // Raising one cap while lowering nothing else is refused; changing a cap to the same total is fine.
    expect((await setCap(t.pool, { channelId: a, kind: 'manual', credits: 601 }, cfg)).ok).toBe(false);
    expect((await setCap(t.pool, { channelId: a, kind: 'manual', credits: 600 }, cfg)).ok).toBe(true);
  });

  it('without an active plan the allowance is FREE_TIER_CREDITS', async () => {
    const { channelIds } = await makeCreator(t.pool, { activePlan: false });
    expect((await setCap(t.pool, { channelId: channelIds[0], kind: 'manual', credits: 151 }, cfg)).ok).toBe(false);
    expect((await setCap(t.pool, { channelId: channelIds[0], kind: 'manual', credits: 150 }, cfg)).ok).toBe(true);
  });

  it('with no allowance configured, a cap change fails loudly instead of guessing', async () => {
    const { channelIds } = await makeCreator(t.pool);
    await expect(
      setCap(t.pool, { channelId: channelIds[0], kind: 'manual', credits: 1 }, { ...cfg, freeTierCredits: undefined }),
    ).rejects.toThrow(/FREE_TIER_CREDITS/);
  });

  it('two changes racing on separate connections, each fitting alone but not together: exactly one wins, 40 rounds', async () => {
    const c1 = await t.connect();
    const c2 = await t.connect();
    try {
      for (let round = 0; round < 40; round++) {
        const { creatorId, channelIds } = await makeCreator(t.pool, { channels: 2, activePlan: true });
        const results = await allAtOnce(2, async (i, ready) => {
          const c = i === 0 ? c1 : c2;
          await c.query('begin');
          await ready;
          const r = await setCap(c, { channelId: channelIds[i], kind: i === 0 ? 'manual' : 'autopilot', credits: 600 }, cfg);
          await c.query('select pg_sleep(0.005)');
          await c.query('commit');
          return r;
        });
        expect(results.filter((r) => r.ok)).toHaveLength(1);
        expect(await capsOf(creatorId)).toBe(600);
      }
    } finally {
      await c1.end();
      await c2.end();
    }
  });

  it('lowering a cap below what is already spent and reserved is accepted and leaves remaining at zero', async () => {
    const { channelIds } = await makeCreator(t.pool, { activePlan: true });
    const ch = channelIds[0];
    expect((await setCap(t.pool, { channelId: ch, kind: 'manual', credits: 600 }, cfg)).ok).toBe(true);
    const k1 = 'op-' + randomUUID();
    await reserve(t.pool, { channelId: ch, capKind: 'manual', worstCaseCostMicros: usd(300), operationKey: k1 });
    await settle(t.pool, { operationKey: k1, actualCostMicros: usd(300) });
    const k2 = 'op-' + randomUUID();
    await reserve(t.pool, { channelId: ch, capKind: 'manual', worstCaseCostMicros: usd(100), operationKey: k2 });

    expect(await setCap(t.pool, { channelId: ch, kind: 'manual', credits: 100 }, cfg)).toMatchObject({ ok: true, capCredits: 100 });
    const m = (await getSpendVsCap(t.pool, { channelId: ch })).manual;
    expect(m).toMatchObject({ capCredits: 100, spentCredits: 300, reservedCredits: 100, remainingCredits: 0 });
    // Nothing already done is undone: the open reservation can still settle.
    const s = await settle(t.pool, { operationKey: k2, actualCostMicros: usd(50) });
    expect(s.outcome).toBe('settled');
    // But nothing new fits.
    const r = await reserve(t.pool, { channelId: ch, capKind: 'manual', worstCaseCostMicros: usd(1), operationKey: 'op-' + randomUUID() });
    expect(r).toMatchObject({ granted: false, remainingCredits: 0, shortfallCredits: 1 });
  });

  it('lowering a cap is always accepted: over the allowance after a plan lapses, and with no allowance configured', async () => {
    const { creatorId, channelIds } = await makeCreator(t.pool, { channels: 2, activePlan: true });
    expect((await setCap(t.pool, { channelId: channelIds[0], kind: 'manual', credits: 500 }, cfg)).ok).toBe(true);
    expect((await setCap(t.pool, { channelId: channelIds[1], kind: 'manual', credits: 400 }, cfg)).ok).toBe(true);
    await t.pool.query(`update creators set has_active_plan = false where id = $1`, [creatorId]); // allowance now 150
    // Still 900 over a 150 allowance: lowering one cap is accepted, raising is not.
    expect(await setCap(t.pool, { channelId: channelIds[0], kind: 'manual', credits: 400 }, cfg)).toMatchObject({ ok: true, capCredits: 400, totalCredits: 800 });
    expect((await setCap(t.pool, { channelId: channelIds[0], kind: 'manual', credits: 401 }, cfg)).ok).toBe(false);
    const none = { ...cfg, freeTierCredits: undefined, planMonthlyCredits: undefined };
    expect(await setCap(t.pool, { channelId: channelIds[1], kind: 'manual', credits: 0 }, none)).toMatchObject({ ok: true, capCredits: 0, allowanceCredits: null });
    expect(await setCap(t.pool, { channelId: channelIds[1], kind: 'autopilot', credits: 0 }, none)).toMatchObject({ ok: true });
    expect(await capsOf(creatorId)).toBe(400);
  });

  it('a cap must be a whole number of credits, 0 or more', async () => {
    const { channelIds } = await makeCreator(t.pool, { activePlan: true });
    await expect(setCap(t.pool, { channelId: channelIds[0], kind: 'manual', credits: -1 }, cfg)).rejects.toThrow();
    await expect(setCap(t.pool, { channelId: channelIds[0], kind: 'manual', credits: 1.5 }, cfg)).rejects.toThrow();
  });
});
