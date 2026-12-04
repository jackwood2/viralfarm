// Verifier's attack (docs/verification/ledger-2026-12-04.md): lock order and deadlocks.
//
// lib/ledger/ledger.ts says: "Lock order, the same everywhere so two calls never deadlock: the
// operation key's advisory lock, then the cap record, then reservations, then the cap's period counter."
// But endJob locks a cap's period counters in two passes, first those of its open reservations, then
// those of its spend entries, so for a job that spans a month turn it locks the newer month's counter
// before the older one. A worker finishing a stage at the month turn in one transaction (settle the
// stage reserved in November, then reserve the next stage now, in December; REQ-TECH-47 asks for
// finishing a stage to be one transaction) locks them the other way round. The two deadlock; Postgres
// aborts one with 40P01.
//
// "Now is December" is simulated with reserve's `at`. Everything else is real: two connections, each
// in its own transaction, the second started once the first is seen waiting on a lock.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { createLedgerTestDb, makeCreator, usd, type LedgerTestDb } from './helpers/ledger-db';
import { reserve, settle, endJob, checkStoredTotals } from '../lib/ledger';

let t: LedgerTestDb;
let c1: pg.Client;
let c2: pg.Client;
beforeAll(async () => {
  t = await createLedgerTestDb('vdeadlock');
  c1 = await t.connect();
  c2 = await t.connect();
});
afterAll(async () => {
  await c1?.end();
  await c2?.end();
  await t?.drop();
});

const NOV = new Date('2026-11-30T23:00:00Z');
const DEC = new Date('2026-12-01T00:05:00Z');

async function waitUntilBlocked(c: pg.Client) {
  const pid = (c as unknown as { processID: number }).processID;
  for (let i = 0; i < 200; i++) {
    const { rows } = await t.pool.query(`select wait_event_type from pg_stat_activity where pid = $1`, [pid]);
    if (rows[0]?.wait_event_type === 'Lock') return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error('the connection never waited on a lock');
}

describe('verify: endJob and a month-turn stage finish do not deadlock', () => {
  it('endJob(failed) of a job spanning the month turn, racing a stage finish (settle November + reserve December) on the same cap', async () => {
    const { channelIds } = await makeCreator(t.pool, { manualCap: 1000 });
    const ch = channelIds[0];

    // Job X: a stage reserved and settled in November, the next stage reserved in December and open.
    const x = randomUUID();
    const x1 = await reserve(t.pool, { channelId: ch, capKind: 'manual', worstCaseCostMicros: usd(30), jobId: x, stage: 'timeline', at: NOV });
    if (!x1.granted) throw new Error('refused');
    await settle(t.pool, { operationKey: x1.reservation.operationKey, actualCostMicros: usd(10) });
    await reserve(t.pool, { channelId: ch, capKind: 'manual', worstCaseCostMicros: usd(30), jobId: x, stage: 'scene_code', at: DEC });
    // Job Y: a stage reserved in November, still running.
    const y = randomUUID();
    const y1 = await reserve(t.pool, { channelId: ch, capKind: 'manual', worstCaseCostMicros: usd(30), jobId: y, stage: 'timeline', at: NOV });
    if (!y1.granted) throw new Error('refused');

    // Worker for Y finishes its stage: settle (locks November's counter) ...
    await c1.query('begin');
    await settle(c1, { operationKey: y1.reservation.operationKey, actualCostMicros: usd(12) });
    // ... while job X is failed (locks December's counter, then waits for November's) ...
    await c2.query('begin');
    const ending = endJob(c2, { jobId: x, endState: 'failed' }).then(
      async (r) => { await c2.query('commit'); return r; },
      async (e) => { await c2.query('rollback'); return e as Error; },
    );
    await waitUntilBlocked(c2);
    // ... and Y's worker reserves the next stage, now in December, in the same transaction.
    const next = await reserve(c1, { channelId: ch, capKind: 'manual', worstCaseCostMicros: usd(30), jobId: y, stage: 'scene_code', at: DEC }).then(
      async (r) => { await c1.query('commit'); return r; },
      async (e) => { await c1.query('rollback'); return e as Error; },
    );
    const ended = await ending;

    const codes = [next, ended].map((r) => (r instanceof Error ? (r as { code?: string }).code ?? r.message : 'ok'));
    expect(codes).toEqual(['ok', 'ok']);
    expect(await checkStoredTotals(t.pool)).toEqual([]);
  });
});
