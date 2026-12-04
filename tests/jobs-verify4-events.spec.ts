// Verifier, phase 4 (docs/verification/ledger-jobs-ops-agent-phase4-2026-12-04.md): public.job_events (the approvals,
// discards and waits for budget the job history shows, REQ-TECH-62 as amended), from
// supabase/migrations/20261204040100_jobs_guards_and_events.sql. The migration says the table is "written only by the
// trigger on jobs (a direct insert is refused), never changed or deleted, by any connection". Attacked as the owner and
// as service_role, under plain Postgres and both of Supabase's default-privilege set-ups.
//
// Tests named FAULT fail now, for the reason in their title. The rest pass.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type pg from 'pg';
import { createLedgerTestDb, makeCreator, type LedgerTestDb } from './helpers/ledger-db';
import { FakeClock, jobsTestConfig, newJob, workerStep } from './helpers/jobs-db';
import { approveTimeline, readJob } from '../lib/jobs';
import { jobHistory } from '../lib/ops';

const SETUPS = ['plain', 'legacy', 'current'] as const;
type Setup = (typeof SETUPS)[number];
const dbs = {} as Record<Setup, LedgerTestDb>;
beforeAll(async () => {
  for (const s of SETUPS) dbs[s] = await createLedgerTestDb(`v4events${s}`, s === 'plain' ? { poolSize: 6 } : { poolSize: 6, supabaseDefaults: s });
});
afterAll(async () => {
  for (const s of SETUPS) await dbs[s]?.drop();
});

const config = jobsTestConfig({ leaseSeconds: 60, maxConcurrentJobs: 5 });

/** A manual job approved once: it has an 'approved' event. */
async function approvedJob(db: LedgerTestDb) {
  const C = await makeCreator(db.pool, { manualCap: 100_000, activePlan: true });
  const clock = new FakeClock();
  const job = await newJob(db.pool, C.channelIds[0], clock, { flow: 'manual' });
  for (let i = 0; i < 2; i++) await workerStep(db.pool, { workerId: `w${i}`, clock, config, onlyJobId: job.id, behaviour: () => ({ do: 'finish', costCredits: 1 }) });
  expect((await readJob(db.pool, job.id))!.state).toBe('waiting_approval');
  expect((await approveTimeline(db.pool, { jobId: job.id, approvedTimelineRef: `approved/${job.id}.json`, creatorId: C.creatorId })).ok).toBe(true);
  return { C, job };
}

async function as(db: LedgerTestDb, role: 'owner' | 'service_role' | 'anon' | 'authenticated', sql: string[]): Promise<string> {
  const c: pg.Client = await db.connect();
  try {
    await c.query('begin');
    if (role !== 'owner') await c.query(`set local role ${role}`);
    for (const s of sql) await c.query(s);
    await c.query('commit');
    return 'ok';
  } catch (e) {
    await c.query('rollback').catch(() => {});
    return (e as { code?: string }).code ?? 'error';
  } finally {
    await c.end();
  }
}

describe('verify4: job_events is append-only and written only by the trigger on jobs', () => {
  for (const setup of SETUPS) {
    it(`[${setup}] a direct insert, update, delete or truncate is refused for the owner and service_role; anon and authenticated hold nothing`, async () => {
      const db = dbs[setup];
      const { job } = await approvedJob(db);
      const before = (await db.pool.query(`select count(*)::int as n from job_events where job_id = $1`, [job.id])).rows[0].n;
      expect(before).toBeGreaterThanOrEqual(1);
      const insert = `insert into public.job_events (job_id, at, kind) values ('${job.id}', now(), 'approved')`;
      for (const role of ['owner', 'service_role'] as const) {
        expect(await as(db, role, [insert]), `${role} insert`).not.toBe('ok');
        expect(await as(db, role, [`update public.job_events set at = now() - interval '1 year' where job_id = '${job.id}'`]), `${role} update`).not.toBe('ok');
        expect(await as(db, role, [`delete from public.job_events where job_id = '${job.id}'`]), `${role} delete`).not.toBe('ok');
        expect(await as(db, role, [`truncate public.job_events`]), `${role} truncate`).not.toBe('ok');
        // through a data-modifying CTE and a DO block (still depth 1)
        expect(await as(db, role, [`with x as (${insert} returning 1) select * from x`]), `${role} cte`).not.toBe('ok');
        expect(await as(db, role, [`do $$ begin ${insert}; end $$`]), `${role} do`).not.toBe('ok');
      }
      for (const role of ['anon', 'authenticated'] as const) {
        for (const priv of ['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE']) {
          const r = await db.pool.query(`select has_table_privilege($1, 'public.job_events', $2) as ok`, [role, priv]);
          expect(r.rows[0].ok, `${role} ${priv}`).toBe(false);
        }
        const s = await db.pool.query(`select has_sequence_privilege($1, 'public.job_events_id_seq', 'USAGE') as ok`, [role]);
        expect(s.rows[0].ok).toBe(false);
      }
      const after = (await db.pool.query(`select count(*)::int as n from job_events where job_id = $1`, [job.id])).rows[0].n;
      expect(after).toBe(before);
    });

    // The guard on job_events lets an insert through when pg_trigger_depth() >= 2, taking that to mean "inserted by the
    // trigger on jobs". Any trigger at depth 1 qualifies. service_role may create a temporary table, a function in its
    // own temporary schema and a trigger on that table (PUBLIC holds TEMPORARY on a Postgres database by default), so it
    // can insert any event it likes from its own trigger: here an approval dated a year ago, for a job, with a forged
    // timeline reference, which the team's job history then shows as fact.
    it(`FAULT [${setup}] (low): service_role forges a job event (an approval a year ago) through a trigger of its own on a temporary table, and the job history shows it`, async () => {
      const db = dbs[setup];
      const { job } = await approvedJob(db);
      const r = await as(db, 'service_role', [
        `create temp table forge (x int)`,
        `create function pg_temp.forge_fn() returns trigger language plpgsql as $f$ begin
           insert into public.job_events (job_id, at, kind, detail)
           values ('${job.id}', now() - interval '1 year', 'approved', '{"approvedTimelineRef":"forged"}');
           return new; end $f$`,
        `create trigger forge_t after insert on pg_temp.forge for each row execute function pg_temp.forge_fn()`,
        `insert into pg_temp.forge values (1)`,
      ]);
      const h = await jobHistory(db.pool, job.id);
      const forged = h.events.filter((e) => e.kind === 'approved' && JSON.stringify(e).includes('forged'));
      console.log(`[jobs-verify4] [${setup}] forge as service_role:`, r, 'forged events in the history:', forged.length);
      expect(forged, 'the history should hold only events the trigger on jobs wrote').toEqual([]);
    });
  }
});
