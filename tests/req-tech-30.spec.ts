// REQ-TECH-30: only server-side code writes to the ledger, reservations, cap records or cost log. A
// creator's own session cannot insert, change or delete a row in any of them, and reads only its own.
// The session is played as Supabase does it: role `authenticated`, the user's id in the JWT claims
// (tests/sql/supabase-shim.sql stands in for Supabase on plain Postgres).
//
// Everything is proved three times: on plain Postgres, and with each of Supabase's two default-
// privilege set-ups applied before the migrations (tests/sql/supabase-default-privileges-*.sql;
// docs/evidence/supabase.md, section 3), because which one a real project has is not known.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { createLedgerTestDb, makeCreator, usd, type LedgerTestDb, type CreatorFixture } from './helpers/ledger-db';
import { reserve, settle, logProviderCost } from '../lib/ledger';

const TABLES = ['creators', 'channels', 'budget_caps', 'cap_periods', 'reservations', 'ledger_entries'];
const ALL_TABLES = [...TABLES, 'cost_log', 'alerts'];
const SEQUENCES = ['reservations_id_seq', 'ledger_entries_id_seq', 'cost_log_id_seq', 'alerts_id_seq'];
const ROLES = ['anon', 'authenticated', 'service_role'];
// A plain column per table to try to change (an identity column would fail for another reason).
const SOME_COLUMN: Record<string, string> = {
  creators: 'has_active_plan', channels: 'created_at', budget_caps: 'cap_credits', cap_periods: 'spent_credits',
  reservations: 'credits', ledger_entries: 'credits', cost_log: 'cost_micros', alerts: 'kind',
};
// What service_role is meant to hold, and nothing else (the RLS migration, section 4).
const SERVICE_ROLE_TABLE_PRIVILEGES: Record<string, string[]> = {
  creators: ['SELECT', 'INSERT', 'UPDATE'], channels: ['SELECT', 'INSERT', 'UPDATE'], budget_caps: ['SELECT', 'INSERT', 'UPDATE'],
  cap_periods: ['SELECT', 'INSERT', 'UPDATE'], reservations: ['SELECT', 'INSERT', 'UPDATE'],
  ledger_entries: ['SELECT', 'INSERT'], cost_log: ['SELECT', 'INSERT'], alerts: ['SELECT', 'INSERT'],
};
const TABLE_PRIVILEGES = ['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER', 'MAINTAIN'];

for (const variant of ['plain Postgres', 'legacy', 'current'] as const) {
  describe(`REQ-TECH-30 with ${variant === 'plain Postgres' ? variant : `Supabase's ${variant} default privileges`}`, () => {
    let t: LedgerTestDb;
    let A: CreatorFixture;
    let B: CreatorFixture;
    let session: pg.Client;

    async function spendSomething(f: CreatorFixture) {
      const jobId = randomUUID();
      const r = await reserve(t.pool, { channelId: f.channelIds[0], capKind: 'manual', worstCaseCostMicros: usd(10), jobId, stage: 'voice' });
      if (!r.granted) throw new Error('refused');
      await settle(t.pool, { operationKey: r.reservation.operationKey, actualCostMicros: usd(4), costLog: { provider: 'p', unit: 'characters', unitsUsed: 4 } });
      await reserve(t.pool, { channelId: f.channelIds[0], capKind: 'manual', worstCaseCostMicros: usd(10), jobId, stage: 'render' });
      await logProviderCost(t.pool, { jobId, stage: 'screen', provider: 'p', unit: 'tokens', unitsUsed: 1, costMicros: 1, borneBy: 'viralfarm' });
      await t.pool.query(`insert into alerts (kind, job_id) values ('test', $1)`, [jobId]);
    }

    /** Runs fn as `role` for user `sub`, inside a transaction that is always rolled back. */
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
      t = await createLedgerTestDb('tech30' + variant.replace(/\W/g, ''), variant === 'plain Postgres' ? {} : { supabaseDefaults: variant });
      A = await makeCreator(t.pool, { manualCap: 100 });
      B = await makeCreator(t.pool, { manualCap: 100 });
      await spendSomething(A);
      await spendSomething(B);
      session = await t.connect();
    });
    afterAll(async () => {
      await session?.end();
      await t?.drop();
    });

    it('creator A sees exactly its own rows in every table, and none of B', async () => {
      for (const table of TABLES) {
        const owner = await t.pool.query(
          table === 'creators'
            ? `select count(*)::int as n from creators where id = $1`
            : table === 'cap_periods'
              ? `select count(*)::int as n from cap_periods p join budget_caps c on c.id = p.cap_id where c.creator_id = $1`
              : `select count(*)::int as n from ${table} where creator_id = $1`,
          [A.creatorId],
        );
        const seen = await as('authenticated', A.userId, async (c) => (await c.query(`select count(*)::int as n from ${table}`)).rows[0].n);
        expect(owner.rows[0].n, table).toBeGreaterThan(0);
        expect(seen, table).toBe(owner.rows[0].n);
      }
      const bChannel = await as('authenticated', A.userId, (c) => c.query(`select * from channels where id = $1`, [B.channelIds[0]]));
      expect(bChannel.rows).toEqual([]);
      const bEntries = await as('authenticated', A.userId, (c) => c.query(`select * from ledger_entries where creator_id = $1`, [B.creatorId]));
      expect(bEntries.rows).toEqual([]);
    });

    it('insert, update, delete and truncate are refused on every ledger table, even on its own rows', async () => {
      for (const table of ALL_TABLES) {
        const col = SOME_COLUMN[table];
        for (const stmt of [`update ${table} set ${col} = ${col}`, `delete from ${table}`, `insert into ${table} default values`, `truncate ${table} cascade`]) {
          await expect(as('authenticated', A.userId, (c) => c.query(stmt)), `${table}: ${stmt}`).rejects.toMatchObject({ code: '42501' });
        }
      }
    });

    it('the internal cost log and the alerts are not readable from a creator session at all', async () => {
      for (const table of ['cost_log', 'alerts', 'cap_period_total_mismatches']) {
        await expect(as('authenticated', A.userId, (c) => c.query(`select * from ${table}`)), table).rejects.toMatchObject({ code: '42501' });
      }
    });

    it('a signed-out request (anon) reads and writes nothing', async () => {
      for (const table of ALL_TABLES) {
        await expect(as('anon', null, (c) => c.query(`select * from ${table}`)), table).rejects.toMatchObject({ code: '42501' });
      }
    });

    it('a signed-in user with no creator account sees nothing', async () => {
      for (const table of TABLES) {
        const n = await as('authenticated', randomUUID(), async (c) => (await c.query(`select count(*)::int as n from ${table}`)).rows[0].n);
        expect(n, table).toBe(0);
      }
    });

    it('anon and authenticated hold no table privilege beyond SELECT on the six readable tables', async () => {
      const held: string[] = [];
      for (const role of ['anon', 'authenticated']) {
        for (const table of [...ALL_TABLES, 'cap_period_total_mismatches']) {
          for (const priv of TABLE_PRIVILEGES) {
            const { rows } = await t.pool.query(`select has_table_privilege($1, $2, $3) as ok`, [role, 'public.' + table, priv]);
            const allowed = role === 'authenticated' && priv === 'SELECT' && TABLES.includes(table);
            if (rows[0].ok && !allowed) held.push(`${role}:${table}:${priv}`);
          }
        }
      }
      expect(held).toEqual([]);
    });

    it('service_role holds exactly the privileges the migration grants: no DELETE, TRUNCATE, REFERENCES, TRIGGER, MAINTAIN; no UPDATE on the append-only tables', async () => {
      const wrong: string[] = [];
      for (const table of ALL_TABLES) {
        for (const priv of TABLE_PRIVILEGES) {
          const { rows } = await t.pool.query(`select has_table_privilege('service_role', $1, $2) as ok`, ['public.' + table, priv]);
          if (rows[0].ok !== SERVICE_ROLE_TABLE_PRIVILEGES[table].includes(priv)) wrong.push(`${table}:${priv}:${rows[0].ok}`);
        }
      }
      expect(wrong).toEqual([]);
    });

    it('no role holds any privilege on the ledger sequences (an identity column needs none)', async () => {
      const held: string[] = [];
      for (const role of ROLES) {
        for (const seq of SEQUENCES) {
          for (const priv of ['USAGE', 'SELECT', 'UPDATE']) {
            const { rows } = await t.pool.query(`select has_sequence_privilege($1, $2, $3) as ok`, [role, 'public.' + seq, priv]);
            if (rows[0].ok) held.push(`${role}:${seq}:${priv}`);
          }
        }
      }
      expect(held).toEqual([]);
      await expect(as('authenticated', A.userId, (c) => c.query(`select setval('public.ledger_entries_id_seq', 1, false)`))).rejects.toMatchObject({ code: '42501' });
    });

    it('the ledger trigger functions are in a private schema nobody but the owner may use or call', async () => {
      const fns = await t.pool.query(
        `select p.oid::regprocedure::text as fn from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'ledger_private'`,
      );
      expect(fns.rows.length).toBeGreaterThanOrEqual(5);
      const held: string[] = [];
      for (const role of [...ROLES, 'public']) {
        if (role !== 'public') {
          const s = await t.pool.query(`select has_schema_privilege($1, 'ledger_private', 'USAGE') as ok`, [role]);
          if (s.rows[0].ok) held.push(`${role}:schema`);
        }
        for (const { fn } of fns.rows) {
          const { rows } = await t.pool.query(
            role === 'public'
              ? `select exists (select 1 from pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
                                 where p.oid = $1::regprocedure and a.grantee = 0) as ok`
              : `select has_function_privilege($2, $1::regprocedure, 'EXECUTE') as ok`,
            role === 'public' ? [fn] : [fn, role],
          );
          if (rows[0].ok) held.push(`${role}:${fn}`);
        }
      }
      expect(held).toEqual([]);
      const ledgerFnsInPublic = await t.pool.query(
        `select p.proname from pg_proc p join pg_namespace n on n.oid = p.pronamespace
          where n.nspname = 'public' and p.proname in ('channels_create_cap_records', 'reservations_guard_update',
                'ledger_entries_refuse_change', 'ledger_entries_check_release', 'refuse_delete_or_truncate')`,
      );
      expect(ledgerFnsInPublic.rows).toEqual([]);
    });

    it('the server-side role can still write through the library paths, and the triggers still fire for it', async () => {
      await session.query('begin');
      try {
        await session.query('set local role service_role');
        const r = await reserve(session, { channelId: A.channelIds[0], capKind: 'manual', worstCaseCostMicros: usd(1), operationKey: 'op-' + randomUUID() });
        expect(r.granted).toBe(true);
        if (!r.granted) return;
        await settle(session, { operationKey: r.reservation.operationKey, actualCostMicros: usd(1) });
        // A channel created by service_role gets its two caps from the trigger.
        const ch = await session.query(`insert into channels (creator_id) values ($1) returning id`, [A.creatorId]);
        const caps = await session.query(`select count(*)::int as n from budget_caps where channel_id = $1`, [ch.rows[0].id]);
        expect(caps.rows[0].n).toBe(2);
        await expect(session.query(`delete from reservations`)).rejects.toMatchObject({ code: '42501' });
      } finally {
        await session.query('rollback');
      }
    });
  });
}
