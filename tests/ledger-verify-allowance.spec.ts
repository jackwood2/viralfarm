// Verifier's attack (docs/verification/ledger-2026-12-04.md), REQ-MON-11, REQ-TECH-29: many cap
// changes racing on several channels of one creator, and the allowance read from the plan flag while
// the flag itself is being changed.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type pg from 'pg';
import { createLedgerTestDb, makeCreator, ledgerTestConfig, allAtOnce, seeded, type LedgerTestDb } from './helpers/ledger-db';
import { setCap, type CapKind } from '../lib/ledger';

let t: LedgerTestDb;
let clients: pg.Client[] = [];
beforeAll(async () => {
  t = await createLedgerTestDb('vallow', { poolSize: 30 });
  for (let i = 0; i < 2; i++) clients.push(await t.connect());
});
afterAll(async () => {
  await Promise.all(clients.map((c) => c.end()));
  await t?.drop();
});

const cfg = ledgerTestConfig({ planMonthlyCredits: 1000, freeTierCredits: 150 });
const sumCaps = async (creatorId: string) =>
  (await t.pool.query(`select coalesce(sum(cap_credits), 0)::int as s from budget_caps where creator_id = $1`, [creatorId])).rows[0].s as number;

describe('verify: the allowance under racing cap changes', () => {
  it('40 cap changes at once over 5 channels x 2 caps of one creator, 30 rounds: the sum never passes the allowance', async () => {
    const rnd = seeded(11);
    for (let round = 0; round < 30; round++) {
      const { creatorId, channelIds } = await makeCreator(t.pool, { channels: 5, activePlan: true });
      const results = await allAtOnce(40, async (i, ready) => {
        const ch = channelIds[Math.floor(rnd() * 5)];
        const kind: CapKind = rnd() < 0.5 ? 'manual' : 'autopilot';
        const credits = Math.floor(rnd() * 400);
        await ready;
        return setCap(t.pool, { channelId: ch, kind, credits }, cfg);
      });
      expect(results.some((r) => r.ok)).toBe(true);
      expect(results.some((r) => !r.ok)).toBe(true);
      expect(await sumCaps(creatorId)).toBeLessThanOrEqual(1000);
      for (const r of results) if (r.ok) expect(r.totalCredits).toBeLessThanOrEqual(1000);
    }
  });

  it('a plan that activates while a cap change waits: the change is checked against the plan allowance', async () => {
    const { creatorId, channelIds } = await makeCreator(t.pool, { activePlan: false });
    const [webhook] = clients;
    await webhook.query('begin');
    await webhook.query(`update creators set has_active_plan = true where id = $1`, [creatorId]);
    const pending = setCap(t.pool, { channelId: channelIds[0], kind: 'manual', credits: 500 }, cfg); // over 150, under 1000
    await new Promise((r) => setTimeout(r, 100));
    await webhook.query('commit');
    expect(await pending).toMatchObject({ ok: true, allowanceCredits: 1000 });
  });

  it('a plan that lapses while a cap change waits: the change is checked against the free allowance', async () => {
    const { creatorId, channelIds } = await makeCreator(t.pool, { activePlan: true });
    const [webhook] = clients;
    await webhook.query('begin');
    await webhook.query(`update creators set has_active_plan = false where id = $1`, [creatorId]);
    const pending = setCap(t.pool, { channelId: channelIds[0], kind: 'manual', credits: 500 }, cfg);
    await new Promise((r) => setTimeout(r, 100));
    await webhook.query('commit');
    expect(await pending).toMatchObject({ ok: false, allowanceCredits: 150 });
    expect(await sumCaps(creatorId)).toBe(0);
  });

  it('a channel created while caps change does not let the sum pass the allowance', async () => {
    for (let round = 0; round < 10; round++) {
      const { creatorId, channelIds } = await makeCreator(t.pool, { channels: 2, activePlan: true });
      await allAtOnce(12, async (i, ready) => {
        await ready;
        if (i % 3 === 0) {
          const r = await t.pool.query(`insert into channels (creator_id) values ($1) returning id`, [creatorId]);
          return setCap(t.pool, { channelId: r.rows[0].id, kind: 'manual', credits: 300 }, cfg);
        }
        return setCap(t.pool, { channelId: channelIds[i % 2], kind: i % 2 ? 'manual' : 'autopilot', credits: 300 }, cfg);
      });
      expect(await sumCaps(creatorId)).toBeLessThanOrEqual(1000);
    }
  });
});
