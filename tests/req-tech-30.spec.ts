// REQ-TECH-30: only server-side code writes to the ledger, reservations, cap records or cost log. A
// creator's own session cannot insert, change or delete a row in any of them, and reads only its own.
// The session is played as Supabase does it: role `authenticated`, the user's id in the JWT claims
// (tests/sql/supabase-shim.sql stands in for Supabase on plain Postgres).
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { createLedgerTestDb, makeCreator, usd, type LedgerTestDb, type CreatorFixture } from './helpers/ledger-db';
import { reserve, settle, logProviderCost } from '../lib/ledger';

let t: LedgerTestDb;
let A: CreatorFixture;
let B: CreatorFixture;
let session: pg.Client;

const TABLES = ['creators', 'channels', 'budget_caps', 'cap_periods', 'reservations', 'ledger_entries'];
// A plain column per table to try to change (an identity column would fail for another reason).
const SOME_COLUMN: Record<string, string> = {
  creators: 'has_active_plan', channels: 'created_at', budget_caps: 'cap_credits', cap_periods: 'spent_credits',
  reservations: 'credits', ledger_entries: 'credits', cost_log: 'cost_micros', alerts: 'kind',
};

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
async function as<T>(role: 'authenticated' | 'anon', sub: string | null, fn: (c: pg.Client) => Promise<T>): Promise<T> {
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
  t = await createLedgerTestDb('tech30');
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

describe('REQ-TECH-30 a creator session can only read its own ledger rows', () => {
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

  it('insert, update and delete are refused on every ledger table, even on its own rows', async () => {
    for (const table of [...TABLES, 'cost_log', 'alerts']) {
      for (const stmt of [`update ${table} set ${SOME_COLUMN[table]} = ${SOME_COLUMN[table]}`, `delete from ${table}`, `insert into ${table} default values`]) {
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
    for (const table of [...TABLES, 'cost_log']) {
      await expect(as('anon', null, (c) => c.query(`select * from ${table}`)), table).rejects.toMatchObject({ code: '42501' });
    }
  });

  it('a signed-in user with no creator account sees nothing', async () => {
    for (const table of TABLES) {
      const n = await as('authenticated', randomUUID(), async (c) => (await c.query(`select count(*)::int as n from ${table}`)).rows[0].n);
      expect(n, table).toBe(0);
    }
  });

  it('the server-side role can still write through the library paths', async () => {
    await session.query('begin');
    try {
      await session.query('set local role service_role');
      const r = await reserve(session, { channelId: A.channelIds[0], capKind: 'manual', worstCaseCostMicros: usd(1), operationKey: 'op-' + randomUUID() });
      expect(r.granted).toBe(true);
    } finally {
      await session.query('rollback');
    }
  });
});
