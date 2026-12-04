// REQ-PROD-57: each creator has one credit balance; every paid step of that creator's work, on any
// channel, manual or autopilot, is paid from it; no cap per channel and no separate autopilot cap.
// RTM: work on two channels of one creator, manual and autopilot, is paid from the one balance; no cap
// per channel exists to refuse it.
//
// No project table exists yet, so a project's channel and mode are not recorded on an entry: the test
// plays "a project on channel 1, manual" and "a project on channel 2, autopilot" as two project ids.
// The old ledger's cap records for both channels are at 0 credits throughout: they would refuse every
// reservation, and lib/credits does not read them.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createLedgerTestDb, allAtOnce, newCreator, project, key, env, CREDIT, sumOfEntries, type LedgerTestDb } from './helpers/credits-db';
import { balance, charge, chargeUpfront, grantPlanCredits, purchaseCredits } from '../lib/credits';

let t: LedgerTestDb;
beforeAll(async () => (t = await createLedgerTestDb('cprod57')));
afterAll(async () => t?.drop());

describe('REQ-PROD-57 one credit balance per creator', () => {
  it('work on two channels, manual and autopilot, is paid from the one balance; the channels\' caps are 0 and refuse nothing', async () => {
    const { creatorId, channelIds } = await newCreator(t.pool, 2);
    expect(channelIds).toHaveLength(2);
    const caps = await t.pool.query(`select coalesce(sum(cap_credits), 0)::int as s from budget_caps where creator_id = $1`, [creatorId]);
    expect(caps.rows[0].s).toBe(0);

    await grantPlanCredits(t.pool, { creatorId, billingMonth: '2026-12', hasPaidPlan: true }, { env: env() });
    const start = await balance(t.pool, creatorId);
    expect(start).toBe(20_000 * CREDIT);

    const manualOnChannel1 = project();
    const autopilotOnChannel2 = project();
    const a = await charge(t.pool, { creatorId, projectId: manualOnChannel1, kind: 'model', providerCostUsdMicros: 10_000, idempotencyKey: key() }, { env: env() });
    const b = await charge(t.pool, { creatorId, projectId: autopilotOnChannel2, kind: 'model', providerCostUsdMicros: 30_000, idempotencyKey: key() }, { env: env() });
    const c = await chargeUpfront(t.pool, { creatorId, projectId: autopilotOnChannel2, kind: 'voice', providerCostUsdMicros: 5_000, idempotencyKey: key() }, { env: env() });
    const d = await chargeUpfront(t.pool, { creatorId, projectId: manualOnChannel1, kind: 'renderer', providerCostUsdMicros: 7_000, idempotencyKey: key() }, { env: env() });
    expect(c.ok && d.ok).toBe(true);

    // At CREDIT_COVERS_USD_MICROS = 500, a dollar micro is 2,000 millionths of a credit.
    const spent = (10_000 + 30_000 + 5_000 + 7_000) * 2_000;
    expect(await balance(t.pool, creatorId)).toBe(start - spent);
    expect(a.entry.creatorId).toBe(creatorId);
    expect(b.entry.creatorId).toBe(creatorId);
  });

  it('an entry has no channel, cap or mode: nothing on it could tie spending to a per-channel or autopilot cap', async () => {
    const { rows } = await t.pool.query(
      `select column_name from information_schema.columns where table_schema = 'public' and table_name = 'credit_entries'`,
    );
    const cols = rows.map((r) => r.column_name as string);
    expect(cols).toContain('creator_id');
    expect(cols).toContain('micro_credits');
    for (const c of cols) expect(c).not.toMatch(/channel|cap_id|autopilot|manual|mode/);
  });

  it('two creators have separate balances', async () => {
    const A = await newCreator(t.pool);
    const B = await newCreator(t.pool);
    await purchaseCredits(t.pool, { creatorId: A.creatorId, microCredits: 50 * CREDIT, hasPaidPlan: true, verified: true, idempotencyKey: key() });
    await charge(t.pool, { creatorId: B.creatorId, projectId: project(), kind: 'model', providerCostUsdMicros: 1_000, idempotencyKey: key() }, { env: env() });
    expect(await balance(t.pool, A.creatorId)).toBe(50 * CREDIT);
    expect(await balance(t.pool, B.creatorId)).toBe(-2_000_000);
  });

  it('the balance is the sum of the entries, also after many charges and additions made at once on separate connections', async () => {
    const { creatorId } = await newCreator(t.pool);
    await purchaseCredits(t.pool, { creatorId, microCredits: 1_000 * CREDIT, hasPaidPlan: true, verified: true, idempotencyKey: key() });
    const clients = await Promise.all(Array.from({ length: 30 }, () => t.connect()));
    try {
      await allAtOnce(30, async (i, ready) => {
        await ready;
        const c = clients[i];
        if (i % 3 === 0) {
          return purchaseCredits(c, { creatorId, microCredits: 7 * CREDIT + i, hasPaidPlan: true, verified: true, idempotencyKey: key() });
        }
        if (i % 3 === 1) {
          return charge(c, { creatorId, projectId: project(), kind: 'model', providerCostUsdMicros: 1_234 + i, idempotencyKey: key() }, { env: env() });
        }
        return chargeUpfront(c, { creatorId, projectId: project(), kind: 'voice', providerCostUsdMicros: 999 + i, idempotencyKey: key() }, { env: env() });
      });
    } finally {
      await Promise.all(clients.map((c) => c.end()));
    }
    let expected = 1_000 * CREDIT;
    for (let i = 0; i < 30; i++) {
      if (i % 3 === 0) expected += 7 * CREDIT + i;
      else if (i % 3 === 1) expected -= (1_234 + i) * 2_000;
      else expected -= (999 + i) * 2_000;
    }
    expect(await sumOfEntries(t.pool, creatorId)).toBe(expected);
    expect(await balance(t.pool, creatorId)).toBe(expected);
  });

  it('entries are append-only: update, delete and truncate are refused, even for the table\'s owner', async () => {
    const { creatorId } = await newCreator(t.pool);
    const r = await charge(t.pool, { creatorId, projectId: project(), kind: 'model', providerCostUsdMicros: 100, idempotencyKey: key() }, { env: env() });
    await expect(t.pool.query(`update credit_entries set micro_credits = 0 where id = $1`, [r.entry.id])).rejects.toMatchObject({ code: '42501' });
    await expect(t.pool.query(`delete from credit_entries where id = $1`, [r.entry.id])).rejects.toMatchObject({ code: '42501' });
    // A plain TRUNCATE is refused before any trigger runs, because credit_model_calls refers to the entries (0A000);
    // with CASCADE the triggers of both tables run and refuse it.
    await expect(t.pool.query(`truncate credit_entries`)).rejects.toMatchObject({ code: expect.stringMatching(/^(42501|0A000)$/) });
    await expect(t.pool.query(`truncate credit_entries cascade`)).rejects.toMatchObject({ code: '42501' });
    expect(await balance(t.pool, creatorId)).toBe(-200_000);
  });
});
