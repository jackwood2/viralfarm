// Verifier, phase 3 (docs/verification/ledger-jobs-ops-phase3-2026-12-04.md): settle's new call identity
// (commit 8353d99: a settle on a settled reservation with a new callId logs a second real run's cost as
// ViralFarm's), raced and replayed; and repeated settles on a released reservation.
//
// REQ-TECH-22: "Reserving, settling or releasing twice with the same key changes nothing the second time
// and returns the first outcome." REQ-TECH-24: every provider call's cost is in the cost log, once.
// Tests named FAULT fail now.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomUUID } from 'node:crypto';
import { createLedgerTestDb, makeCreator, usd, allAtOnce, seeded, type LedgerTestDb } from './helpers/ledger-db';
import { reserve, settle, release, checkStoredTotals } from '../lib/ledger';

let t: LedgerTestDb;
beforeAll(async () => (t = await createLedgerTestDb('v3settle', { poolSize: 24 })));
afterAll(async () => t?.drop());

const costLog = (callId?: string) => ({ provider: 'fake', unit: 'tokens', unitsUsed: 1, ...(callId ? { callId } : {}) });

describe('verify3: settle with call identities, raced (REQ-TECH-22, 24)', () => {
  for (const seed of [1, 2, 3, 4, 5, 6]) {
    it(`seed ${seed}: 16 settles at once on one open key, call ids drawn from a small set: one spend, one cost row per distinct call, only the winner's on the cap`, async () => {
      const rnd = seeded(seed);
      const { channelIds } = await makeCreator(t.pool, { autopilotCap: 1000 });
      const key = `op:${randomUUID()}`;
      await reserve(t.pool, { channelId: channelIds[0], capKind: 'autopilot', worstCaseCostMicros: usd(20), operationKey: key });
      const calls = Array.from({ length: 16 }, () => {
        const r = rnd();
        return r < 0.2 ? undefined : `call-${Math.floor(r * 6)}`;
      });
      const results = await allAtOnce(16, async (i, ready) => {
        await ready;
        return settle(t.pool, { operationKey: key, actualCostMicros: usd(5 + i), costLog: costLog(calls[i]) });
      });
      const winners = results.filter((r) => r.outcome === 'settled' && !r.replay);
      expect(winners.length).toBe(1);
      const spend = await t.pool.query(`select credits::int as c from ledger_entries where operation_key = $1 and kind = 'spend'`, [key]);
      expect(spend.rows.length).toBe(1);
      const rows = await t.pool.query(`select call_id, borne_by from cost_log where operation_key = $1 order by id`, [key]);
      const distinct = new Set(calls.filter((c) => c !== undefined));
      // Every distinct identity once; a settle without an identity is logged only if it won.
      const winnerIndex = results.findIndex((r) => r.outcome === 'settled' && !r.replay);
      const expected = distinct.size + (calls[winnerIndex] === undefined ? 1 : 0);
      expect(rows.rows.length).toBe(expected);
      expect(rows.rows.filter((r) => r.borne_by === 'cap').length).toBe(1);
      expect(rows.rows[0].borne_by).toBe('cap');
      expect(await checkStoredTotals(t.pool)).toEqual([]);
    });
  }
});

describe('verify3: settling a released reservation again (REQ-TECH-22)', () => {
  it('FAULT (low): each repeated settle of a released key writes another settle_after_release alert; the second settle is meant to change nothing', async () => {
    const { channelIds } = await makeCreator(t.pool, { autopilotCap: 1000 });
    const key = `op:${randomUUID()}`;
    await reserve(t.pool, { channelId: channelIds[0], capKind: 'autopilot', worstCaseCostMicros: usd(20), operationKey: key });
    await release(t.pool, { operationKey: key });
    for (let i = 0; i < 3; i++) {
      const r = await settle(t.pool, { operationKey: key, actualCostMicros: usd(4), costLog: costLog('the-same-call') });
      expect(r.outcome).toBe('not_charged');
    }
    const cost = await t.pool.query(`select count(*)::int as n from cost_log where operation_key = $1`, [key]);
    expect(cost.rows[0].n).toBe(1); // the cost is logged once: right
    const alerts = await t.pool.query(`select count(*)::int as n from alerts where operation_key = $1 and kind = 'settle_after_release'`, [key]);
    console.log('[ledger-verify3] alerts after three identical settles of a released key:', alerts.rows[0].n);
    expect(alerts.rows[0].n, 'the same report three times').toBe(1);
  });
});
