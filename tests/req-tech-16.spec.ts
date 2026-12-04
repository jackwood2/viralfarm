// REQ-TECH-16: the ledger is append-only; the database refuses UPDATE and DELETE; spend is taken back
// by a new entry of the opposite sign that names the entry it offsets.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomUUID } from 'node:crypto';
import { createLedgerTestDb, makeCreator, usd, type LedgerTestDb } from './helpers/ledger-db';
import { reserve, settle, endJob } from '../lib/ledger';

let t: LedgerTestDb;
beforeAll(async () => (t = await createLedgerTestDb('tech16')));
afterAll(async () => t?.drop());

async function oneSettledStage() {
  const { channelIds } = await makeCreator(t.pool, { manualCap: 100 });
  const jobId = randomUUID();
  const r = await reserve(t.pool, { channelId: channelIds[0], capKind: 'manual', worstCaseCostMicros: usd(20), jobId, stage: 'scene' });
  if (!r.granted) throw new Error('reservation refused');
  const s = await settle(t.pool, { operationKey: r.reservation.operationKey, actualCostMicros: usd(12) });
  if (s.outcome !== 'settled') throw new Error('not settled');
  return { jobId, entryId: s.entry.id, channelId: channelIds[0] };
}

describe('REQ-TECH-16 append-only ledger', () => {
  it('UPDATE, DELETE and TRUNCATE on a ledger entry are refused, even for the table owner', async () => {
    const { entryId } = await oneSettledStage();
    await expect(t.pool.query(`update ledger_entries set credits = 0 where id = $1`, [entryId])).rejects.toThrow(/append-only/);
    await expect(t.pool.query(`delete from ledger_entries where id = $1`, [entryId])).rejects.toThrow(/append-only/);
    await expect(t.pool.query(`truncate ledger_entries cascade`)).rejects.toThrow(/append-only/);
    const { rows } = await t.pool.query(`select credits::int from ledger_entries where id = $1`, [entryId]);
    expect(rows[0].credits).toBe(12);
  });

  it('the server role has no UPDATE or DELETE privilege on the ledger either', async () => {
    const { entryId } = await oneSettledStage();
    const c = await t.connect();
    try {
      await c.query('begin');
      await c.query('set local role service_role');
      await expect(c.query(`update ledger_entries set credits = 0 where id = $1`, [entryId])).rejects.toMatchObject({ code: '42501' });
      await c.query('rollback');
      await c.query('begin');
      await c.query('set local role service_role');
      await expect(c.query(`delete from ledger_entries where id = $1`, [entryId])).rejects.toMatchObject({ code: '42501' });
      await c.query('rollback');
    } finally {
      await c.end();
    }
  });

  it('under either of Supabase\'s default privileges, the server role holds no UPDATE, DELETE or TRUNCATE on the ledger', async () => {
    for (const variant of ['legacy', 'current'] as const) {
      const db = await createLedgerTestDb('tech16' + variant, { supabaseDefaults: variant });
      try {
        const { rows } = await db.pool.query(
          `select p as priv, has_table_privilege('service_role', 'public.ledger_entries', p) as held
             from unnest(array['UPDATE', 'DELETE', 'TRUNCATE', 'TRIGGER', 'REFERENCES']) p`,
        );
        expect(rows.filter((r) => r.held), variant).toEqual([]);
      } finally {
        await db.drop();
      }
    }
  });

  it('taking spend back adds an offsetting release entry and leaves the original as it was', async () => {
    const { jobId, entryId } = await oneSettledStage();
    await endJob(t.pool, { jobId, endState: 'refused' });
    const { rows } = await t.pool.query(
      `select id, kind, credits::int, provider_cost_micros::int as cost, offsets_entry_id from ledger_entries
        where job_id = $1 order by id`,
      [jobId],
    );
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ id: String(entryId), kind: 'spend', credits: 12, cost: usd(12), offsets_entry_id: null });
    expect(rows[1]).toMatchObject({ kind: 'release', credits: -12, cost: -usd(12), offsets_entry_id: String(entryId) });
  });

  it('a release entry that does not mirror its spend entry, or names none, is refused', async () => {
    const { entryId } = await oneSettledStage();
    const { rows } = await t.pool.query(`select * from ledger_entries where id = $1`, [entryId]);
    const s = rows[0];
    const ins = (credits: number, offsets: string | null) =>
      t.pool.query(
        `insert into ledger_entries (cap_id, creator_id, channel_id, job_id, stage, operation_key, kind, credits,
                                     provider_cost_micros, period_start, offsets_entry_id)
         values ($1, $2, $3, $4, $5, $6, 'release', $7, $8, $9, $10)`,
        [s.cap_id, s.creator_id, s.channel_id, s.job_id, s.stage, s.operation_key + ':x', credits, -Number(s.provider_cost_micros), s.period_start, offsets],
      );
    await expect(ins(-5, String(entryId))).rejects.toMatchObject({ code: '23514' });
    await expect(ins(-12, null)).rejects.toMatchObject({ code: '23514' });
  });
});
