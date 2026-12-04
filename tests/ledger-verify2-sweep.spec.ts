// Verifier, phase 2 (docs/verification/ledger-jobs-phase2-2026-12-04.md): the ledger's new backstop
// sweep (sweepStaleReservations), REQ-TECH-26, attacked through its hook, at every point between the
// listing, the hook, the locked re-check and the refund, and with many sweeps at once.
//
// The hooks here are the ledger's contract only (no jobs table): what any caller of the ledger could
// pass. tests/jobs-verify2-sweep.spec.ts attacks the jobs layer's own hook.
//
// Every test here passes now and stays as coverage, unless its name starts with FAULT.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { createLedgerTestDb, makeCreator, ledgerTestConfig, usd, type LedgerTestDb } from './helpers/ledger-db';
import { reserve, settle, endJob, sweepStaleReservations, checkStoredTotals, type Tx, type SweepResult } from '../lib/ledger';

let t: LedgerTestDb;
let other: pg.Client;
beforeAll(async () => {
  t = await createLedgerTestDb('v2sweep', { poolSize: 40 });
  other = await t.connect();
});
afterAll(async () => {
  await other?.end();
  await t?.drop();
});

const cfg = ledgerTestConfig({ reservationMaxAgeSeconds: 3600, operationTimeoutSeconds: 300 });
const twoHoursAgo = () => new Date(Date.now() - 2 * 3600_000);

/** A job with one settled stage (10 credits) and one open stale stage (worst case 50), on its own cap. */
async function staleJob(channelId?: string) {
  const ch = channelId ?? (await makeCreator(t.pool, { manualCap: 10_000 })).channelIds[0];
  const jobId = randomUUID();
  const at = twoHoursAgo();
  const a = await reserve(t.pool, { channelId: ch, capKind: 'manual', worstCaseCostMicros: usd(20), jobId, stage: 'timeline', at });
  if (!a.granted) throw new Error('refused');
  await settle(t.pool, { operationKey: a.reservation.operationKey, actualCostMicros: usd(10) });
  const b = await reserve(t.pool, { channelId: ch, capKind: 'manual', worstCaseCostMicros: usd(50), jobId, stage: 'render', at });
  if (!b.granted) throw new Error('refused');
  return { jobId, ch, renderKey: b.reservation.operationKey };
}

async function jobMoney(jobId: string) {
  const { rows } = await t.pool.query(
    `select coalesce((select sum(credits) from ledger_entries where job_id = $1), 0)::int as recorded,
            (select count(*) from ledger_entries where job_id = $1 and kind = 'release')::int as releases,
            (select count(*) from reservations where job_id = $1 and state = 'open')::int as open,
            (select count(*) from alerts where job_id = $1 and kind = 'reservation_max_age')::int as max_age_alerts`,
    [jobId],
  );
  return rows[0] as { recorded: number; releases: number; open: number; max_age_alerts: number };
}

/** Every job the sweep listed appears exactly once in its report. */
function reported(r: SweepResult): string[] {
  return [...r.failedJobs, ...r.skippedJobs.map((s) => s.jobId), ...r.errors.filter((e) => e.jobId).map((e) => e.jobId as string)];
}

describe('verify2: the sweep\'s hook', () => {
  it('a hook that throws: that job is untouched and reported with an alert; the jobs after it and the loose operations are still handled', async () => {
    const bad = await staleJob();
    const good = await staleJob();
    const loose = 'caption-' + randomUUID();
    await reserve(t.pool, { channelId: good.ch, capKind: 'manual', worstCaseCostMicros: usd(5), operationKey: loose, at: twoHoursAgo() });
    const r = await sweepStaleReservations(t.pool, {
      onJobFailed: async (tx, id) => {
        if (id === bad.jobId) {
          await tx.query(`insert into alerts (kind, job_id) values ('hook_wrote_this', $1)`, [id]);
          throw new Error('the jobs table refuses this move');
        }
      },
    }, cfg);
    expect(r.errors).toContainEqual({ jobId: bad.jobId, message: 'the jobs table refuses this move' });
    expect(r.failedJobs).toContain(good.jobId);
    expect(r.releasedOperations).toContain(loose);
    expect(await jobMoney(bad.jobId)).toEqual({ recorded: 10, releases: 0, open: 1, max_age_alerts: 0 });
    const hookRow = await t.pool.query(`select count(*)::int as n from alerts where job_id = $1 and kind = 'hook_wrote_this'`, [bad.jobId]);
    expect(hookRow.rows[0].n, 'the hook\'s own writes are rolled back with its job').toBe(0);
    const sweepErr = await t.pool.query(`select count(*)::int as n from alerts where job_id = $1 and kind = 'sweep_error'`, [bad.jobId]);
    expect(sweepErr.rows[0].n).toBe(1);
    expect(await jobMoney(good.jobId)).toEqual({ recorded: 0, releases: 1, open: 0, max_age_alerts: 1 });
    expect(await checkStoredTotals(t.pool)).toEqual([]);
  });

  it('a hook that returns false: the job is reported declined and nothing of it changes', async () => {
    const j = await staleJob();
    const r = await sweepStaleReservations(t.pool, {
      onJobFailed: async (tx, id) => {
        await tx.query(`insert into alerts (kind, job_id) values ('hook_wrote_this', $1)`, [id]);
        return id === j.jobId ? false : true;
      },
    }, cfg);
    expect(r.skippedJobs).toContainEqual({ jobId: j.jobId, reason: 'declined' });
    expect(r.failedJobs).not.toContain(j.jobId);
    expect(await jobMoney(j.jobId)).toEqual({ recorded: 10, releases: 0, open: 1, max_age_alerts: 0 });
    const hookRow = await t.pool.query(`select count(*)::int as n from alerts where job_id = $1 and kind = 'hook_wrote_this'`, [j.jobId]);
    expect(hookRow.rows[0].n).toBe(0);
  });

  it('a hook that rolls the transaction back by itself: reported as an error, nothing half-done', async () => {
    const j = await staleJob();
    const r = await sweepStaleReservations(t.pool, {
      onJobFailed: async (tx, id) => {
        if (id === j.jobId) await tx.query('rollback');
      },
    }, cfg);
    expect(r.errors.map((e) => e.jobId)).toContain(j.jobId);
    expect(r.failedJobs).not.toContain(j.jobId);
    expect(await jobMoney(j.jobId)).toEqual({ recorded: 10, releases: 0, open: 1, max_age_alerts: 0 });
    expect(await checkStoredTotals(t.pool)).toEqual([]);
  });

  it('a hook that commits by itself: its own writes stay but the refund does not happen; the sweep reports an error (the ledger cannot undo a commit)', async () => {
    const j = await staleJob();
    const r = await sweepStaleReservations(t.pool, {
      onJobFailed: async (tx, id) => {
        if (id !== j.jobId) return;
        await tx.query(`insert into alerts (kind, job_id) values ('hook_wrote_this', $1)`, [id]);
        await tx.query('commit');
      },
    }, cfg);
    console.log('[ledger-verify2] hook commits:', JSON.stringify({ errors: r.errors, money: await jobMoney(j.jobId) }));
    expect(r.errors.map((e) => e.jobId)).toContain(j.jobId);
    expect(r.failedJobs).not.toContain(j.jobId);
    // The money is still consistent (nothing refunded, the reservation still open) ...
    expect(await jobMoney(j.jobId)).toEqual({ recorded: 10, releases: 0, open: 1, max_age_alerts: 0 });
    expect(await checkStoredTotals(t.pool)).toEqual([]);
    // ... but what the hook did (in the jobs layer: the job marked failed) is committed. See
    // jobs-verify2-sweep: an ended job's open reservation is then never released.
    const hookRow = await t.pool.query(`select count(*)::int as n from alerts where job_id = $1 and kind = 'hook_wrote_this'`, [j.jobId]);
    expect(hookRow.rows[0].n).toBe(1);
  });
});

describe('verify2: a job that moves on at each point of its turn', () => {
  it('settled between the hook and the locked re-check: skipped as no longer stale, the hook\'s writes rolled back, its spend kept', async () => {
    const j = await staleJob();
    const r = await sweepStaleReservations(t.pool, {
      onJobFailed: async (tx, id) => {
        if (id !== j.jobId) return;
        await tx.query(`insert into alerts (kind, job_id) values ('hook_wrote_this', $1)`, [id]);
        // Another worker settles the stage and commits, while the hook still runs.
        await other.query('begin');
        expect((await settle(other, { operationKey: j.renderKey, actualCostMicros: usd(30) })).outcome).toBe('settled');
        await other.query('commit');
      },
    }, cfg);
    expect(r.skippedJobs).toContainEqual({ jobId: j.jobId, reason: 'no_longer_stale' });
    expect(await jobMoney(j.jobId)).toEqual({ recorded: 40, releases: 0, open: 0, max_age_alerts: 0 });
    const hookRow = await t.pool.query(`select count(*)::int as n from alerts where job_id = $1 and kind = 'hook_wrote_this'`, [j.jobId]);
    expect(hookRow.rows[0].n).toBe(0);
  });

  it('a settle that arrives after the locked re-check waits, then finds the reservation released: charged nothing, its cost logged as ViralFarm\'s, alerted', async () => {
    const j = await staleJob();
    let settling: Promise<unknown> | undefined;
    const r = await sweepStaleReservations(t.pool, {
      onJobFailed: async (tx: Tx, id) => {
        if (id !== j.jobId) return;
        // Wrap this transaction's client: right after the ledger's locked re-check, start a settle on
        // another connection and wait until it is blocked on the reservation's row lock.
        const original = tx.query.bind(tx) as (...a: unknown[]) => Promise<unknown>;
        (tx as unknown as { query: unknown }).query = async (...args: unknown[]) => {
          const res = await original(...args);
          if (!settling && typeof args[0] === 'string' && args[0].includes('order by id for update')) {
            settling = (async () => {
              await other.query('begin');
              const s = await settle(other, { operationKey: j.renderKey, actualCostMicros: usd(30), costLog: { provider: 'p', unit: 'u', unitsUsed: 1 } });
              await other.query('commit');
              return s;
            })();
            for (let k = 0; k < 200; k++) {
              const w = await t.pool.query(`select count(*)::int as n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`);
              if (w.rows[0].n > 0) break;
              await new Promise((x) => setTimeout(x, 10));
            }
          }
          return res;
        };
      },
    }, cfg);
    const s = await settling;
    expect(r.failedJobs).toContain(j.jobId);
    expect(s).toMatchObject({ outcome: 'not_charged', reason: 'reservation_released' });
    expect(await jobMoney(j.jobId)).toEqual({ recorded: 0, releases: 1, open: 0, max_age_alerts: 1 });
    const log = await t.pool.query(`select borne_by, cost_micros::int as c from cost_log where operation_key = $1`, [j.renderKey]);
    expect(log.rows).toEqual([{ borne_by: 'viralfarm', c: usd(30) }]);
    const al = await t.pool.query(`select count(*)::int as n from alerts where operation_key = $1 and kind = 'settle_after_release'`, [j.renderKey]);
    expect(al.rows[0].n).toBe(1);
    expect(await checkStoredTotals(t.pool)).toEqual([]);
  });

  it('ended done between the listing and its turn (endJob done in another transaction): left alone, spend kept', async () => {
    const j = await staleJob();
    const r = await sweepStaleReservations(t.pool, {
      onJobFailed: async (_tx, id) => {
        if (id !== j.jobId) return;
        await other.query('begin');
        await settle(other, { operationKey: j.renderKey, actualCostMicros: usd(30) });
        await endJob(other, { jobId: j.jobId, endState: 'done' });
        await other.query('commit');
      },
    }, cfg);
    expect(r.failedJobs).not.toContain(j.jobId);
    expect(await jobMoney(j.jobId)).toEqual({ recorded: 40, releases: 0, open: 0, max_age_alerts: 0 });
  });
});

describe('verify2: many sweeps at once', () => {
  it('eight sweeps over twenty stale jobs (two months, one shared cap) while workers settle some: each job failed at most once, every job reported by every sweep, the money consistent', async () => {
    const { channelIds } = await makeCreator(t.pool, { manualCap: 1_000_000 });
    const ch = channelIds[0];
    const jobs: Awaited<ReturnType<typeof staleJob>>[] = [];
    for (let i = 0; i < 20; i++) jobs.push(await staleJob(ch));
    // Five of them also have a stale reservation dated last month (a job spanning the month turn).
    const lastMonth = new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), 0, 12));
    for (const j of jobs.slice(0, 5)) {
      await reserve(t.pool, { channelId: ch, capKind: 'manual', worstCaseCostMicros: usd(7), jobId: j.jobId, stage: 'voice', at: lastMonth });
    }
    const hookCalls = new Map<string, number>();
    const hook = async (_tx: Tx, id: string) => void hookCalls.set(id, (hookCalls.get(id) ?? 0) + 1);
    const settlers = jobs.slice(10, 15).map(async (j, i) => {
      await new Promise((x) => setTimeout(x, i * 3));
      return settle(t.pool, { operationKey: j.renderKey, actualCostMicros: usd(30) }).then((s) => s.outcome);
    });
    const sweeps = await Promise.all(Array.from({ length: 8 }, () => sweepStaleReservations(t.pool, { onJobFailed: hook }, cfg)));
    const settled = await Promise.all(settlers);
    const failedCount = new Map<string, number>();
    for (const s of sweeps) {
      for (const id of s.failedJobs) failedCount.set(id, (failedCount.get(id) ?? 0) + 1);
      expect(s.errors, 'no sweep errored').toEqual([]);
      const mine = reported(s).filter((id) => jobs.some((j) => j.jobId === id));
      expect(new Set(mine).size, 'each listed job reported once').toBe(mine.length);
    }
    for (const [id, n] of failedCount) expect(n, `job ${id} failed by ${n} sweeps`).toBe(1);
    for (const [i, j] of jobs.entries()) {
      const m = await jobMoney(j.jobId);
      expect(m.open, `job ${i}`).toBe(0);
      if (failedCount.has(j.jobId)) {
        expect({ recorded: m.recorded, max_age_alerts: m.max_age_alerts }, `failed job ${i}`).toEqual({ recorded: 0, max_age_alerts: 1 });
      } else {
        // Only a job whose stage settled in time escapes (and only if it had no other stale reservation).
        expect(i >= 10 && i < 15, `job ${i} neither failed nor settled`).toBe(true);
        expect(m, `job ${i}`).toMatchObject({ recorded: 40, releases: 0, max_age_alerts: 0 });
      }
    }
    console.log('[ledger-verify2] eight sweeps:', JSON.stringify({ failed: failedCount.size, settled }));
    expect(await checkStoredTotals(t.pool)).toEqual([]);
  });
});
