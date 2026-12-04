// Verifier's attack (docs/verification/ledger-2026-12-04.md), REQ-TECH-30, REQ-TECH-16.
//
// The ledger's own tests apply the migrations to plain Postgres, where a new table grants nothing to
// anyone. A Supabase project is different: its public schema has default privileges that grant ALL on
// every new table, sequence and function to anon, authenticated and service_role (the RLS migration's
// own comment relies on this for anon and authenticated). This file applies the same migrations after
// setting those default privileges, then tries every table, sequence, view and function with each role.
//
// Supabase's default privileges are now in docs/evidence/supabase.md (3.1 to 3.12); the statements
// below are the legacy set (3.1). Phase 2 (2026-12-04) rewrote three tests that showed an attack
// succeeding so that they assert it is refused; each fails again if the grant comes back.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { ledgerSql, makeCreator, usd, type CreatorFixture } from './helpers/ledger-db';
import { reserve, settle, logProviderCost, checkStoredTotals } from '../lib/ledger';

const ADMIN_URL = process.env.DATABASE_URL as string;
const DB = `vf_ledger_vrls_${process.pid}_${Date.now() % 1_000_000}`;
let pool: pg.Pool;
let session: pg.Client;
let A: CreatorFixture;
let B: CreatorFixture;

const SUPABASE_DEFAULTS = `
  alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
  alter default privileges in schema public grant all on sequences to anon, authenticated, service_role;
  alter default privileges in schema public grant all on functions to anon, authenticated, service_role;
`;
const TABLES = ['creators', 'channels', 'budget_caps', 'cap_periods', 'reservations', 'ledger_entries', 'cost_log', 'alerts'];
const COLUMN: Record<string, string> = {
  creators: 'has_active_plan', channels: 'created_at', budget_caps: 'cap_credits', cap_periods: 'spent_credits',
  reservations: 'credits', ledger_entries: 'credits', cost_log: 'cost_micros', alerts: 'kind',
};
const SEQUENCES = ['reservations_id_seq', 'ledger_entries_id_seq', 'cost_log_id_seq', 'alerts_id_seq'];

async function as<T>(role: string, sub: string | null, fn: (c: pg.Client) => Promise<T>): Promise<T> {
  await session.query('begin');
  try {
    await session.query(`select set_config('request.jwt.claim.sub', $1, true)`, [sub ?? '']);
    await session.query(`set local role ${role}`);
    return await fn(session);
  } finally {
    await session.query('rollback');
  }
}

beforeAll(async () => {
  const admin = new pg.Client({ connectionString: ADMIN_URL });
  await admin.connect();
  await admin.query(`create database ${DB}`);
  await admin.end();
  const u = new URL(ADMIN_URL);
  u.pathname = '/' + DB;
  const setup = new pg.Client({ connectionString: u.toString() });
  await setup.connect();
  const [shim, ...migrations] = ledgerSql();
  await setup.query(shim);
  await setup.query(SUPABASE_DEFAULTS);
  for (const m of migrations) await setup.query(m);
  await setup.end();
  pool = new pg.Pool({ connectionString: u.toString(), max: 5 });
  pool.on('error', () => {});
  session = new pg.Client({ connectionString: u.toString() });
  await session.connect();
  for (const who of ['A', 'B']) {
    const f = await makeCreator(pool, { manualCap: 100 });
    const jobId = randomUUID();
    const r = await reserve(pool, { channelId: f.channelIds[0], capKind: 'manual', worstCaseCostMicros: usd(10), jobId, stage: 'voice' });
    if (!r.granted) throw new Error('refused');
    await settle(pool, { operationKey: r.reservation.operationKey, actualCostMicros: usd(4) });
    await reserve(pool, { channelId: f.channelIds[0], capKind: 'manual', worstCaseCostMicros: usd(10), jobId, stage: 'render' });
    await logProviderCost(pool, { jobId, provider: 'p', unit: 'u', unitsUsed: 1, costMicros: 1, borneBy: 'viralfarm' });
    await pool.query(`insert into alerts (kind, job_id) values ('t', $1)`, [jobId]);
    if (who === 'A') A = f; else B = f;
  }
});
afterAll(async () => {
  await session?.end();
  await pool?.end();
  const admin = new pg.Client({ connectionString: ADMIN_URL });
  await admin.connect();
  await admin.query(`drop database if exists ${DB} with (force)`);
  await admin.end();
});

describe('verify: roles against the ledger, with Supabase-style default privileges', () => {
  it('a creator session cannot insert, update, delete or truncate in any ledger table', async () => {
    for (const table of TABLES) {
      const col = COLUMN[table];
      for (const stmt of [`insert into ${table} default values`, `update ${table} set ${col} = ${col}`, `delete from ${table}`, `truncate ${table} cascade`]) {
        await expect(as('authenticated', A.userId, (c) => c.query(stmt)), `${table}: ${stmt}`).rejects.toMatchObject({ code: '42501' });
      }
    }
  });

  it('a creator session reads only its own rows, and nothing of the cost log, the alerts or the totals view', async () => {
    for (const table of ['creators', 'channels', 'budget_caps', 'cap_periods', 'reservations', 'ledger_entries']) {
      const ids = await as('authenticated', A.userId, async (c) => (await c.query(`select * from ${table}`)).rows);
      expect(ids.length, table).toBeGreaterThan(0);
      expect(JSON.stringify(ids), table).not.toContain(B.creatorId);
    }
    for (const table of ['cost_log', 'alerts', 'cap_period_total_mismatches']) {
      await expect(as('authenticated', A.userId, (c) => c.query(`select * from ${table}`)), table).rejects.toMatchObject({ code: '42501' });
    }
  });

  it('no ledger function is SECURITY DEFINER or callable by an API role; the trigger functions are in ledger_private, which the API roles cannot use', async () => {
    // Phase 2 (2026-12-04): the trigger functions moved out of public. The test now checks every
    // function of public and ledger_private, whichever schema it is in, so moving one back fails it.
    const { rows } = await pool.query(
      `select n.nspname, p.proname from pg_proc p join pg_namespace n on n.oid = p.pronamespace
        where n.nspname in ('public', 'ledger_private') and p.prosecdef`,
    );
    expect(rows).toEqual([]);
    const fns = await pool.query(
      `select n.nspname, p.proname from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname in ('public', 'ledger_private')`,
    );
    expect(fns.rows.map((r) => r.proname)).toContain('ledger_entries_refuse_change');
    for (const { nspname, proname } of fns.rows) {
      expect(nspname, `${proname} must not be in the API's schema`).toBe('ledger_private');
      for (const role of ['anon', 'authenticated', 'service_role']) {
        const { rows: priv } = await pool.query(
          `select has_function_privilege($1, p.oid, 'EXECUTE') as fn, has_schema_privilege($1, 'ledger_private', 'USAGE') as schema
             from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = $2 and p.proname = $3`,
          [role, nspname, proname],
        );
        expect(priv[0], `${role} on ${nspname}.${proname}`).toEqual({ fn: false, schema: false });
      }
      await expect(as('authenticated', A.userId, (c) => c.query(`select ${nspname}.${proname}()`)), proname).rejects.toMatchObject({ code: '42501' });
    }
  });

  it('service_role cannot update, delete or truncate a ledger entry', async () => {
    for (const stmt of ['update ledger_entries set credits = 0', 'delete from ledger_entries', 'truncate ledger_entries cascade']) {
      await expect(as('service_role', null, (c) => c.query(stmt)), stmt).rejects.toMatchObject({ code: '42501' });
    }
  });

  it('service_role holds only the privileges the RLS migration grants it (select, insert, update; no delete or truncate)', async () => {
    const extra: string[] = [];
    for (const table of TABLES) {
      for (const priv of ['DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER']) {
        const { rows } = await pool.query(`select has_table_privilege('service_role', $1, $2) as ok`, ['public.' + table, priv]);
        if (rows[0].ok) extra.push(`${table}:${priv}`);
      }
    }
    for (const table of ['ledger_entries', 'cost_log', 'alerts']) {
      const { rows } = await pool.query(`select has_table_privilege('service_role', $1, 'UPDATE') as ok`, ['public.' + table]);
      if (rows[0].ok) extra.push(`${table}:UPDATE`);
    }
    console.log('service_role extra', extra.join(' '));
    expect(extra.join(' ')).toBe('');
  });

  it('service_role cannot erase the cost log or the alerts, or delete an open reservation behind the counters', async () => {
    // Phase 1 showed all three succeeding under Supabase's default privileges. Each must now be refused.
    for (const stmt of ['delete from cost_log', 'truncate cost_log', 'update cost_log set cost_micros = 0', 'delete from alerts',
      'truncate alerts', `delete from reservations where state = 'open'`, 'truncate reservations cascade', 'truncate cap_periods cascade']) {
      await expect(as('service_role', null, (c) => c.query(stmt)), stmt).rejects.toMatchObject({ code: '42501' });
    }
    const left = await pool.query(`select (select count(*) from cost_log)::int as cost, (select count(*) from alerts)::int as alerts,
                                          (select count(*) from reservations where state = 'open')::int as open`);
    expect(left.rows[0]).toEqual({ cost: 2, alerts: 2, open: 2 });
    expect(await checkStoredTotals(pool)).toEqual([]);
  });

  it('a creator session holds no privilege on the ledger sequences (it could otherwise reset them and block every ledger write)', async () => {
    const held: string[] = [];
    for (const seq of SEQUENCES) {
      for (const priv of ['USAGE', 'SELECT', 'UPDATE']) {
        for (const role of ['anon', 'authenticated']) {
          const { rows } = await pool.query(`select has_sequence_privilege($1, $2, $3) as ok`, [role, 'public.' + seq, priv]);
          if (rows[0].ok) held.push(`${role}:${seq}:${priv}`);
        }
      }
    }
    console.log('creator sequence privileges', held.join(' '));
    expect(held.join(' ')).toBe('');
  });

  it('a creator-role connection cannot reset the ledger sequence, and the next charge goes through', async () => {
    // Phase 1: setval succeeded and the next settle collided with entry 1. It must now be refused.
    for (const role of ['anon', 'authenticated']) {
      for (const seq of SEQUENCES) {
        await expect(as(role, A.userId, (c) => c.query(`select setval('public.${seq}', 1, false)`)), `${role} ${seq}`).rejects.toMatchObject({ code: '42501' });
        await expect(as(role, A.userId, (c) => c.query(`select nextval('public.${seq}')`)), `${role} ${seq}`).rejects.toMatchObject({ code: '42501' });
      }
    }
    const key = 'op-' + randomUUID();
    await reserve(pool, { channelId: A.channelIds[0], capKind: 'manual', worstCaseCostMicros: usd(1), operationKey: key });
    await expect(settle(pool, { operationKey: key, actualCostMicros: usd(1) })).resolves.toMatchObject({ outcome: 'settled' });
  });
});
