// REQ-TECH-19: reserving is one atomic operation that checks remaining budget and either records the
// reservation or refuses with the shortfall. Many reservations fired at once never grant more than
// the cap. Uses many real connections at once, many times over.
//
// Connection budget: at most 10 pooled + 8 extra connections. The shared local database allows 100,
// and four runs of this file at once with a 30-connection pool and 12 extra clients went over it
// ("too many clients already"); that, not a race, was why it failed under parallel runs. Ten real
// connections racing on one row is still a real race: every request queues on the same counter row.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { createLedgerTestDb, makeCreator, allAtOnce, usd, type LedgerTestDb } from './helpers/ledger-db';
import { reserve, getSpendVsCap, checkStoredTotals } from '../lib/ledger';

let t: LedgerTestDb;
beforeAll(async () => (t = await createLedgerTestDb('tech19', { poolSize: 10 })));
afterAll(async () => t?.drop());

describe('REQ-TECH-19 atomic check-and-reserve', () => {
  it('a refusal reports the shortfall in credits and records nothing', async () => {
    const { channelIds } = await makeCreator(t.pool, { manualCap: 10 });
    const r = await reserve(t.pool, { channelId: channelIds[0], capKind: 'manual', worstCaseCostMicros: usd(15), operationKey: 'op-' + randomUUID() });
    expect(r).toEqual({ granted: false, reason: 'insufficient_budget', requestedCredits: 15, remainingCredits: 10, shortfallCredits: 5 });
    const { rows } = await t.pool.query(`select count(*)::int as n from reservations where channel_id = $1`, [channelIds[0]]);
    expect(rows[0].n).toBe(0);
  });

  it('40 reservations fired at once over a 10-connection pool, 25 rounds: never more than the cap', async () => {
    for (let round = 0; round < 25; round++) {
      const { channelIds } = await makeCreator(t.pool, { manualCap: 100 });
      const ch = channelIds[0];
      const results = await allAtOnce(40, async (_i, ready) => {
        await ready;
        return reserve(t.pool, { channelId: ch, capKind: 'manual', worstCaseCostMicros: usd(7), operationKey: 'op-' + randomUUID() });
      });
      const granted = results.filter((r) => r.granted).length;
      expect(granted).toBe(14); // floor(100 / 7): every one that fits is granted, no more
      for (const r of results) {
        if (!r.granted) {
          expect(r.shortfallCredits).toBe(7 - r.remainingCredits);
          expect(r.shortfallCredits).toBeGreaterThan(0);
        }
      }
      const s = (await getSpendVsCap(t.pool, { channelId: ch })).manual;
      expect(s.reservedCredits).toBe(98);
      expect(s.reservedCredits + s.spentCredits).toBeLessThanOrEqual(s.capCredits);
    }
    expect(await checkStoredTotals(t.pool)).toEqual([]);
  });

  it('8 separate connections, each reserving inside its own transaction that stays open a moment, 15 rounds', async () => {
    const clients: pg.Client[] = [];
    for (let i = 0; i < 8; i++) clients.push(await t.connect());
    try {
      for (let round = 0; round < 15; round++) {
        const { channelIds } = await makeCreator(t.pool, { manualCap: 32 });
        const ch = channelIds[0];
        const results = await allAtOnce(clients.length, async (i, ready) => {
          const c = clients[i];
          await c.query('begin');
          await ready;
          const r = await reserve(c, { channelId: ch, capKind: 'manual', worstCaseCostMicros: usd(9), operationKey: 'op-' + randomUUID() });
          await c.query('select pg_sleep(0.01)'); // hold the transaction open so others queue on it
          await c.query('commit');
          return r;
        });
        expect(results.filter((r) => r.granted).length).toBe(3); // floor(32 / 9): 8 ask, 3 fit
        const s = (await getSpendVsCap(t.pool, { channelId: ch })).manual;
        expect(s.reservedCredits).toBe(27);
      }
    } finally {
      await Promise.all(clients.map((c) => c.end()));
    }
    expect(await checkStoredTotals(t.pool)).toEqual([]);
  });
});
