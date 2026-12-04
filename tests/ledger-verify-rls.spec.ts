// Verifier's attack (docs/verification/ledger-2026-12-04.md), REQ-TECH-30, REQ-TECH-16.
//
// The ledger's own tests apply the migrations to plain Postgres, where a new table grants nothing to
// anyone. A Supabase project is different: its public schema has default privileges that grant ALL on
// every new table, sequence and function to anon, authenticated and service_role (the RLS migration's
// own comment relies on this for anon and authenticated). This file applies the same migrations after
// setting those default privileges, then tries every table, sequence, view and function with each role.
//
// What Supabase's defaults are is a third-party fact with no file in docs/evidence/ yet; the
// statements below are how Supabase's initial schema is commonly described, used here as a stand-in.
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

  it('no function in public is SECURITY DEFINER, and the trigger functions cannot be called directly', async () => {
    const { rows } = await pool.query(`select p.proname from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and p.prosecdef`);
    expect(rows).toEqual([]);
    const fns = await pool.query(`select p.proname from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public'`);
    expect(fns.rows.length).toBeGreaterThan(0);
    for (const { proname } of fns.rows) {
      await expect(as('authenticated', A.userId, (c) => c.query(`select public.${proname}()`)), proname).rejects.toMatchObject({ code: '0A000' });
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

  it('what that extra privilege allows: service_role can erase the cost log and delete an open reservation behind the counters', async () => {
    const out = await as('service_role', null, async (c) => {
      const del = await c.query(`delete from cost_log`);
      const res = await c.query(`delete from reservations where state = 'open'`);
      const mismatches = (await c.query(`select count(*)::int as n from cap_period_total_mismatches`)).rows[0].n;
      return { costLogRowsDeleted: del.rowCount, openReservationsDeleted: res.rowCount, mismatches };
    });
    console.log('service_role damage', JSON.stringify(out));
    expect(JSON.stringify(out)).toBe(JSON.stringify({ costLogRowsDeleted: 0, openReservationsDeleted: 0, mismatches: 0 }));
    expect(await checkStoredTotals(pool)).toEqual([]); // rolled back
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

  it('and what that allows: a creator-role connection resets the ledger sequence (not undone by rollback), and the next charge fails', async () => {
    await as('authenticated', A.userId, (c) => c.query(`select setval('public.ledger_entries_id_seq', 1, false)`));
    const key = 'op-' + randomUUID();
    await reserve(pool, { channelId: A.channelIds[0], capKind: 'manual', worstCaseCostMicros: usd(1), operationKey: key });
    // Expected: the server's charge goes through. With the sequence reset it collides with entry 1.
    await expect(settle(pool, { operationKey: key, actualCostMicros: usd(1) })).resolves.toMatchObject({ outcome: 'settled' });
  });
});
