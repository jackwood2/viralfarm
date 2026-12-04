// Verifier's attack (docs/verification/ledger-2026-12-04.md), REQ-TECH-26 / REQ-TECH-25.
//
// sweepStaleReservations first lists the jobs with a reservation open longer than RESERVATION_MAX_AGE
// (one statement), then fails each one in its own transaction (endJob 'failed'), without checking
// again that the job still has a stale open reservation. Anything that happens to the job between the
// two (its stage settles, the job finishes) is not seen: the sweep fails it anyway and writes release
// entries offsetting all its spend, so a job that finished and was delivered is refunded in full.
//
// The race is made deterministic: the pool's query is wrapped so that, right after the sweep's listing
// statement returns, another worker (a separate connection) settles the job's last stage and ends the
// job 'done'. That is what a worker finishing a long stage at the moment the sweep runs would do.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { createLedgerTestDb, makeCreator, ledgerTestConfig, usd, type LedgerTestDb } from './helpers/ledger-db';
import { reserve, settle, endJob, sweepStaleReservations, getSpendVsCap } from '../lib/ledger';

let t: LedgerTestDb;
let other: pg.Client;
beforeAll(async () => {
  t = await createLedgerTestDb('vsweep');
  other = await t.connect();
});
afterAll(async () => {
  await other?.end();
  await t?.drop();
});

const cfg = ledgerTestConfig({ reservationMaxAgeSeconds: 3600, operationTimeoutSeconds: 300 });

/** Runs `between` once, right after the sweep's listing statement returns and before it acts on it. */
function interleaveAfterListing(pool: pg.Pool, between: () => Promise<void>): () => void {
  const original = pool.query.bind(pool) as (...a: unknown[]) => Promise<unknown>;
  let done = false;
  (pool as unknown as { query: unknown }).query = async (...args: unknown[]) => {
    const result = await original(...args);
    if (!done && typeof args[0] === 'string' && args[0].includes('group by job_id order by min(opened_at)')) {
      done = true;
      await between();
    }
    return result;
  };
  return () => {
    (pool as unknown as { query: unknown }).query = original;
  };
}

describe('verify: the backstop sweep and a job that moves on while it runs', () => {
  it('a job whose stale stage settles and which ends done just after the sweep lists it is not failed or refunded', async () => {
    const { channelIds } = await makeCreator(t.pool, { manualCap: 500 });
    const ch = channelIds[0];
    const jobId = randomUUID();
    // A long stage: its reservation was opened two hours ago (past RESERVATION_MAX_AGE of one hour).
    const r = await reserve(t.pool, { channelId: ch, capKind: 'manual', worstCaseCostMicros: usd(50), jobId, stage: 'render', at: new Date(Date.now() - 2 * 3600_000) });
    if (!r.granted) throw new Error('refused');

    const failedByHook: string[] = [];
    const restore = interleaveAfterListing(t.pool, async () => {
      // Another worker finishes the stage and the job, on its own connection.
      await other.query('begin');
      const s = await settle(other, { operationKey: r.reservation.operationKey, actualCostMicros: usd(30) });
      expect(s.outcome).toBe('settled');
      await endJob(other, { jobId, endState: 'done' });
      await other.query('commit');
    });
    let swept;
    try {
      swept = await sweepStaleReservations(t.pool, { onJobFailed: async (_tx, id) => void failedByHook.push(id) }, cfg);
    } finally {
      restore();
    }

    // The job was done and its video delivered: its 30 credits stay spent, and it is not failed.
    const m = (await getSpendVsCap(t.pool, { channelId: ch })).manual;
    const releases = await t.pool.query(`select count(*)::int as n from ledger_entries where job_id = $1 and kind = 'release'`, [jobId]);
    expect({ failedJobs: swept.failedJobs, failedByHook, spent: m.spentCredits, releaseEntries: releases.rows[0].n }).toEqual({
      failedJobs: [], failedByHook: [], spent: 30, releaseEntries: 0,
    });
  });

  it('the same race without the job ending: a stage that settles just in time is not refunded', async () => {
    const { channelIds } = await makeCreator(t.pool, { manualCap: 500 });
    const ch = channelIds[0];
    const jobId = randomUUID();
    const r = await reserve(t.pool, { channelId: ch, capKind: 'manual', worstCaseCostMicros: usd(50), jobId, stage: 'scene_code', at: new Date(Date.now() - 2 * 3600_000) });
    if (!r.granted) throw new Error('refused');
    const restore = interleaveAfterListing(t.pool, async () => {
      await other.query('begin');
      await settle(other, { operationKey: r.reservation.operationKey, actualCostMicros: usd(20) });
      await other.query('commit');
    });
    let swept;
    try {
      swept = await sweepStaleReservations(t.pool, {}, cfg);
    } finally {
      restore();
    }
    const m = (await getSpendVsCap(t.pool, { channelId: ch })).manual;
    // No reservation of this job is open any more, so nothing about it is stale.
    expect({ failedJobs: swept.failedJobs, spent: m.spentCredits }).toEqual({ failedJobs: [], spent: 20 });
  });

  it('one stale job that cannot be failed does not stop the backstop for every other job and operation', async () => {
    const { channelIds } = await makeCreator(t.pool, { manualCap: 500 });
    const ch = channelIds[0];
    const stuck = randomUUID(), other = randomUUID();
    const twoHours = new Date(Date.now() - 2 * 3600_000), ninetyMin = new Date(Date.now() - 90 * 60_000);
    // The oldest stale job is one the jobs code refuses to fail (say it is already 'done' in its own table).
    await reserve(t.pool, { channelId: ch, capKind: 'manual', worstCaseCostMicros: usd(10), jobId: stuck, stage: 'render', at: twoHours });
    await reserve(t.pool, { channelId: ch, capKind: 'manual', worstCaseCostMicros: usd(20), jobId: other, stage: 'voice', at: ninetyMin });
    const loose = 'timeline-' + randomUUID();
    await reserve(t.pool, { channelId: ch, capKind: 'manual', worstCaseCostMicros: usd(5), operationKey: loose, at: ninetyMin });
    const onJobFailed = async (_tx: unknown, id: string) => {
      if (id === stuck) throw new Error(`job ${id}: done -> failed is not a legal move`);
    };
    // Run the sweep a few times, as a cron would; each run may report the stuck job.
    for (let i = 0; i < 3; i++) await sweepStaleReservations(t.pool, { onJobFailed }, cfg).catch(() => {});
    const { rows } = await t.pool.query(
      `select coalesce(job_id::text, operation_key) as who, state from reservations where job_id = any($1::uuid[]) or operation_key = $2`,
      [[stuck, other], loose],
    );
    const state = Object.fromEntries(rows.map((r) => [r.who === loose ? 'loose' : r.who === stuck ? 'stuck' : 'other', r.state]));
    expect(state).toEqual({ stuck: 'open', other: 'released', loose: 'released' });
  });
});
