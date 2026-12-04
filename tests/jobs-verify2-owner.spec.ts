// Verifier, phase 2 (docs/verification/ledger-jobs-phase2-2026-12-04.md): what the tables' OWNER can
// still do. On Supabase the server connects as `postgres`, which owns what migrations create and is
// not a superuser (docs/evidence/supabase.md 1.1, 1.11, 4.9). So the migrations here are applied by a
// non-superuser role that owns everything, as on Supabase, and each statement is tried as that owner.
//
// These tests record the behaviour as it is (they pass); the report says which of it the migrations'
// comments state and which they do not.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import pg from 'pg';
import { ledgerSql } from './helpers/ledger-db';

const ADMIN_URL = process.env.DATABASE_URL as string;
const DB = `vf_v2owner_${process.pid}_${Date.now() % 1_000_000}`;
const OWNER = 'vf_v2_owner';
let url: string;

beforeAll(async () => {
  const admin = new pg.Client({ connectionString: ADMIN_URL });
  await admin.connect();
  await admin.query(`do $$ begin if not exists (select from pg_roles where rolname = '${OWNER}') then create role ${OWNER} nosuperuser nologin; end if; end $$`);
  await admin.query(`create database ${DB} owner ${OWNER}`);
  await admin.end();
  const u = new URL(ADMIN_URL);
  u.pathname = '/' + DB;
  url = u.toString();
  const setup = new pg.Client({ connectionString: url });
  await setup.connect();
  const [shim, ...migrations] = ledgerSql();
  // The shim's role creation needs a superuser (the roles exist cluster-wide already); the rest runs as the owner.
  await setup.query(shim);
  await setup.query(`drop schema auth cascade`);
  await setup.query(`alter schema public owner to ${OWNER}`);
  await setup.query(`set role ${OWNER}`);
  await setup.query(shim.replace(/do \$\$[\s\S]*?\$\$;/, ''));
  for (const m of migrations) await setup.query(m);
  // Some rows to protect.
  const c = await setup.query(`insert into creators (user_id) values (gen_random_uuid()) returning id`);
  const ch = await setup.query(`insert into channels (creator_id) values ($1) returning id`, [c.rows[0].id]);
  await setup.query(`update budget_caps set cap_credits = 100 where channel_id = $1`, [ch.rows[0].id]);
  const cap = await setup.query(`select id, creator_id from budget_caps where channel_id = $1 and kind = 'manual'`, [ch.rows[0].id]);
  await setup.query(`insert into cap_periods (cap_id, period_start) values ($1, date_trunc('month', now() at time zone 'UTC')::date)`, [cap.rows[0].id]);
  const r = await setup.query(
    `insert into reservations (operation_key, cap_id, creator_id, channel_id, period_start, credits)
     values ('k1', $1, $2, $3, date_trunc('month', now() at time zone 'UTC')::date, 5) returning id`,
    [cap.rows[0].id, cap.rows[0].creator_id, ch.rows[0].id],
  );
  await setup.query(`update cap_periods set reserved_credits = 5 where cap_id = $1`, [cap.rows[0].id]);
  await setup.query(
    `insert into ledger_entries (cap_id, creator_id, channel_id, operation_key, kind, credits, provider_cost_micros, period_start, reservation_id)
     values ($1, $2, $3, 'k1', 'spend', 0, 0, date_trunc('month', now() at time zone 'UTC')::date, $4)`,
    [cap.rows[0].id, cap.rows[0].creator_id, ch.rows[0].id, r.rows[0].id],
  );
  await setup.query(`insert into jobs (creator_id, channel_id, project_id, kind, flow, stage) values ($1, $2, gen_random_uuid(), 'first', 'manual', 'screen')`, [c.rows[0].id, ch.rows[0].id]);
  await setup.end();
});
afterAll(async () => {
  const admin = new pg.Client({ connectionString: ADMIN_URL });
  await admin.connect();
  await admin.query(`drop database if exists ${DB} with (force)`);
  await admin.end();
});

async function asOwner(sql: string): Promise<string> {
  const c = new pg.Client({ connectionString: url });
  await c.connect();
  try {
    await c.query('begin');
    await c.query(`set local role ${OWNER}`);
    await c.query(sql);
    return 'accepted';
  } catch (e) {
    return `refused ${(e as { code?: string }).code}`;
  } finally {
    await c.query('rollback').catch(() => {});
    await c.end();
  }
}

describe('verify2: what the owner (not a superuser) can still do', () => {
  it('TRUNCATE ... CASCADE from any parent table is refused by the ledger\'s truncate triggers', async () => {
    const out: Record<string, string> = {};
    for (const t of ['creators', 'channels', 'budget_caps', 'cap_periods', 'reservations', 'ledger_entries', 'cost_log', 'alerts']) {
      out[t] = await asOwner(`truncate public.${t} cascade`);
    }
    console.log('[jobs-verify2] owner truncate cascade:', JSON.stringify(out));
    for (const [t, r] of Object.entries(out)) expect(r, t).toBe('refused 42501');
  });

  // Phase 3: this test recorded fault N1 as it was (the owner could empty the jobs tables). The fix
  // (commit d4fa331) added DELETE and TRUNCATE triggers on all three tables, which is what REQ-TECH-45
  // and 48 need, so the test now asserts the refusal. The attempt deleted is a real row: a DELETE that
  // matches no row fires no row trigger and would pass whatever the guard.
  it('the owner can no longer empty or delete from the jobs tables, a real attempt row included (N1 fixed)', async () => {
    const seedAttempt = `update public.jobs set state = 'running', fence = 1, lease_holder = 'lease-1', lease_expires_at = now() + interval '1 minute';
      insert into public.job_stages (job_id, stage, first_claimed_at) select id, 'screen', now() from public.jobs;
      insert into public.job_attempts (job_id, stage, attempt_no, fence, worker, claimed_at) select id, 'screen', 1, 1, 'w', now() from public.jobs;`;
    const out = {
      truncateJobs: await asOwner(`truncate public.jobs cascade`),
      truncateAttempts: await asOwner(`${seedAttempt} truncate public.job_attempts`),
      deleteAttempts: await asOwner(`${seedAttempt} delete from public.job_attempts`),
      deleteStages: await asOwner(`${seedAttempt} delete from public.job_stages`),
      deleteJobs: await asOwner(`delete from public.jobs`),
      seedItself: await asOwner(seedAttempt),
    };
    console.log('[jobs-verify2] owner on jobs:', JSON.stringify(out));
    expect(out).toEqual({
      truncateJobs: 'refused 42501', truncateAttempts: 'refused 42501', deleteAttempts: 'refused 42501',
      deleteStages: 'refused 42501', deleteJobs: 'refused 42501', seedItself: 'accepted',
    });
  });

  it('the owner can disable a guard trigger or drop a guarded table (stated in the ledger migration\'s comment)', async () => {
    const out = {
      disableThenDelete: await asOwner(`alter table public.ledger_entries disable trigger ledger_entries_no_update_or_delete; delete from public.ledger_entries`),
      dropCostLog: await asOwner(`drop table public.cost_log`),
      replaceTriggerFn: await asOwner(`create or replace function ledger_private.ledger_entries_refuse_change() returns trigger language plpgsql as $$ begin return old; end $$; delete from public.ledger_entries`),
    };
    console.log('[jobs-verify2] owner guard bypass:', JSON.stringify(out));
    expect(out).toEqual({ disableThenDelete: 'accepted', dropCostLog: 'accepted', replaceTriggerFn: 'accepted' });
  });

  it('a non-superuser owner cannot set session_replication_role (which would silence every guard trigger)', async () => {
    expect(await asOwner(`set local session_replication_role = replica`)).toBe('refused 42501');
  });
});
