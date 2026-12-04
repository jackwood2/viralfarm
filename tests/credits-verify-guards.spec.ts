// Verifier (docs/ORCHESTRATION.md, role 3), 2026-12-04: attacks on the credit balance's own guards
// (supabase/migrations/20261204060000_credits.sql, lib/credits). Report:
// docs/verification/credits-gateway-2026-12-04.md.
//
// FAULT tests fail now and show a fault against a row's words or the module's README; RISK tests pass and
// record behaviour that breaks no row's words. Other tests pass and record attacks that were refused.
//
// The claim attacked first (lib/credits/README.md, chargeUpfront): "Atomic: inserts for one creator are
// serialized on a lock row (credit_accounts) and the database's insert trigger re-checks the cover for
// every writer, so two upfront charges that together exceed the balance cannot both pass." And REQ-PROD-62:
// "A step whose price is known beforehand (the voice, a renderer block) is not started unless the balance
// covers it."
//
// The lock serializes the inserts, but the trigger's cover check reads the balance with the transaction's
// snapshot. Under READ COMMITTED each statement takes a new snapshot, so the check sees every entry
// committed before the lock was granted. Under REPEATABLE READ the snapshot is the one taken at the
// transaction's first statement: an entry committed by the transaction that held the lock is not seen, and
// a row lock on credit_accounts (only locked, never updated, by the other) raises no serialization error.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import pg from 'pg';
import { createLedgerTestDb, allAtOnce, newCreator, project, key, env, CREDIT, sumOfEntries, entryCount, type LedgerTestDb } from './helpers/credits-db';
import { balance, chargeUpfront, purchaseCredits, returnCharge, charge, type UpfrontResult } from '../lib/credits';

let t: LedgerTestDb;
beforeAll(async () => (t = await createLedgerTestDb('cverifyguards')));
afterAll(async () => t?.drop());

const buy = (db: pg.Pool | pg.Client, creatorId: string, microCredits: number) =>
  purchaseCredits(db, { creatorId, microCredits, hasPaidPlan: true, verified: true, idempotencyKey: key() });

/** A pool whose sessions default to the given isolation level (a database or role setting would do the same). */
function poolAt(isolation: 'repeatable read' | 'serializable' | 'read committed', max = 4): pg.Pool {
  const p = new pg.Pool({ connectionString: t.url, max, options: `-c default_transaction_isolation=${isolation.replace(' ', '\\ ')}` });
  p.on('error', () => {});
  return p;
}

const outcome = (r: Promise<UpfrontResult>) => r.then((x) => (x.ok ? 'ok' : 'refused'), (e: { code?: string; message?: string }) => e.code ?? e.message ?? 'error');

describe('credits: the cover check of an upfront charge under each isolation level', () => {
  it('FAULT (medium): with sessions at REPEATABLE READ, two upfront charges that together exceed the balance both pass (lib/credits through a pool)', async () => {
    // Postgres and Supabase default to READ COMMITTED; a database, role or session setting changes it. The
    // README's "Atomic" and the migration's "holds for every writer" carry no such condition.
    const rr = poolAt('repeatable read');
    const overdrawn: number[] = [];
    try {
      for (let round = 0; round < 5; round++) {
        const { creatorId } = await newCreator(t.pool);
        await buy(t.pool, creatorId, 10 * CREDIT);
        // Each is 6 credits ($0.003 at 500 micros a credit); together 12 > 10.
        await allAtOnce(2, async (i, ready) => {
          await ready;
          return outcome(chargeUpfront(rr, { creatorId, projectId: project(), kind: i ? 'voice' : 'renderer', providerCostUsdMicros: 3_000, idempotencyKey: key() }, { env: env() }));
        });
        const b = await balance(t.pool, creatorId);
        if (b < 0) overdrawn.push(b);
      }
    } finally {
      await rr.end();
    }
    // REQ-PROD-62: an upfront step is not started unless the balance covers it, so the balance can never be
    // taken below zero by upfront charges alone. Observed: every round ends at -2 credits.
    expect(overdrawn).toEqual([]);
  });

  it('FAULT (medium): a caller\'s REPEATABLE READ transaction (the README: "a client inside the caller\'s transaction") lets a second upfront charge pass a balance already spent', async () => {
    const { creatorId } = await newCreator(t.pool);
    await buy(t.pool, creatorId, 10 * CREDIT);
    const c1 = await t.connect();
    const c2 = await t.connect();
    try {
      await c1.query('begin isolation level repeatable read');
      await c2.query('begin isolation level repeatable read');
      await c1.query('select 1');
      await c2.query('select 1'); // c2's snapshot: the balance is 10 credits
      const a = await chargeUpfront(c1, { creatorId, projectId: project(), kind: 'voice', providerCostUsdMicros: 3_000, idempotencyKey: key() }, { env: env() });
      expect(a.ok).toBe(true);
      const second = outcome(chargeUpfront(c2, { creatorId, projectId: project(), kind: 'voice', providerCostUsdMicros: 3_000, idempotencyKey: key() }, { env: env() }));
      await new Promise((r) => setTimeout(r, 200)); // c2 now waits on c1's lock
      await c1.query('commit');
      const b = await second;
      await c2.query('commit').catch(() => c2.query('rollback'));
      // A refusal, or an error that writes nothing, would both be right. Observed: 'ok', balance -2 credits.
      expect(b).not.toBe('ok');
      expect(await balance(t.pool, creatorId)).toBeGreaterThanOrEqual(0);
    } finally {
      await c1.end();
      await c2.end();
    }
  });

  it('FAULT (medium): the trigger\'s own re-check does not hold for a direct writer at REPEATABLE READ either', async () => {
    const { creatorId } = await newCreator(t.pool);
    await buy(t.pool, creatorId, 10 * CREDIT);
    const ins = () =>
      `insert into credit_entries (creator_id, project_id, kind, micro_credits, provider_cost_usd_micros, credit_covers_usd_micros, credits_per_usd, idempotency_key)
       values ('${creatorId}', gen_random_uuid(), 'renderer', -6000000, 3000, 500, 1000, '${key()}')`;
    const c1 = await t.connect();
    const c2 = await t.connect();
    try {
      await c1.query('begin isolation level repeatable read');
      await c2.query('begin isolation level repeatable read');
      await c1.query('select 1');
      await c2.query('select 1');
      await c1.query(ins());
      const second = c2.query(ins()).then(() => 'inserted', (e) => e.code);
      await new Promise((r) => setTimeout(r, 200));
      await c1.query('commit');
      const r = await second;
      await c2.query('commit').catch(() => c2.query('rollback'));
      expect(r).not.toBe('inserted');
      expect(await sumOfEntries(t.pool, creatorId)).toBeGreaterThanOrEqual(0);
    } finally {
      await c1.end();
      await c2.end();
    }
  });

  it('RISK: at SERIALIZABLE the overdraft is prevented, but the loser gets a serialization error (40001) thrown, not a refusal', async () => {
    const sz = poolAt('serializable');
    const seen = new Set<string>();
    try {
      for (let round = 0; round < 4; round++) {
        const { creatorId } = await newCreator(t.pool);
        await buy(t.pool, creatorId, 10 * CREDIT);
        const rs = await allAtOnce(2, async (_i, ready) => {
          await ready;
          return outcome(chargeUpfront(sz, { creatorId, projectId: project(), kind: 'voice', providerCostUsdMicros: 3_000, idempotencyKey: key() }, { env: env() }));
        });
        rs.forEach((r) => seen.add(r));
        expect(rs.filter((r) => r === 'ok')).toHaveLength(1);
        expect(await balance(t.pool, creatorId)).toBe(4 * CREDIT);
      }
    } finally {
      await sz.end();
    }
    expect([...seen].every((s) => s === 'ok' || s === 'refused' || s === '40001')).toBe(true);
  });

  it('at READ COMMITTED (the default) forty upfront charges, purchases and voice returns at once on one creator never take it below zero, and every refusal wrote nothing', async () => {
    for (const seed of [1, 2, 3]) {
      const { creatorId } = await newCreator(t.pool);
      await buy(t.pool, creatorId, 30 * CREDIT);
      // Two voice charges to return during the storm.
      const v1 = await chargeUpfront(t.pool, { creatorId, projectId: project(), kind: 'voice', providerCostUsdMicros: 1_000, idempotencyKey: key() }, { env: env() });
      const v2 = await chargeUpfront(t.pool, { creatorId, projectId: project(), kind: 'voice', providerCostUsdMicros: 1_500, idempotencyKey: key() }, { env: env() });
      if (!v1.ok || !v2.ok) throw new Error('setup refused');
      const clients = await Promise.all(Array.from({ length: 40 }, () => t.connect()));
      const before = await entryCount(t.pool, creatorId);
      let oks = 0;
      let additions = 0;
      try {
        const rs = await allAtOnce(40, async (i, ready) => {
          await ready;
          const c = clients[i];
          if (i % 10 === 3) return buy(c, creatorId, 3 * CREDIT + seed).then(() => 'add');
          if (i === 7) return returnCharge(c, { entryId: v1.entry.id }).then((r) => (r.duplicate ? 'dup' : 'add'));
          if (i === 17) return returnCharge(c, { entryId: v2.entry.id }).then((r) => (r.duplicate ? 'dup' : 'add'));
          return outcome(chargeUpfront(c, { creatorId, projectId: project(), kind: i % 2 ? 'voice' : 'renderer', providerCostUsdMicros: 500 + ((i * 37 * seed) % 2_000), idempotencyKey: key() }, { env: env() }));
        });
        oks = rs.filter((r) => r === 'ok').length;
        additions = rs.filter((r) => r === 'add').length;
        expect(rs.every((r) => ['ok', 'refused', 'add'].includes(r))).toBe(true);
      } finally {
        await Promise.all(clients.map((c) => c.end()));
      }
      expect(await entryCount(t.pool, creatorId)).toBe(before + oks + additions);
      expect(await balance(t.pool, creatorId)).toBeGreaterThanOrEqual(0);
      expect(await balance(t.pool, creatorId)).toBe(await sumOfEntries(t.pool, creatorId));
    }
  });
});

describe('credits: what the database refuses to a direct writer (as the owner)', () => {
  it('upfront entries inserted at once by direct writers on separate connections (READ COMMITTED) never take the balance below zero: the trigger\'s own lock serializes them', async () => {
    // Without lib/credits in the path, only the trigger's lock and cover check stand between twenty writers
    // and an overdraft (a mutant that drops the trigger's lock survived every other test).
    for (const seed of [1, 2]) {
      const { creatorId } = await newCreator(t.pool);
      await buy(t.pool, creatorId, 50 * CREDIT);
      const clients = await Promise.all(Array.from({ length: 20 }, () => t.connect()));
      try {
        await allAtOnce(20, async (i, ready) => {
          await ready;
          return clients[i]
            .query(
              `insert into credit_entries (creator_id, project_id, kind, micro_credits, provider_cost_usd_micros, credit_covers_usd_micros, credits_per_usd, idempotency_key)
               values ($1, gen_random_uuid(), 'renderer', $2, $3, 500, 1000, $4)`,
              [creatorId, -(6 + seed) * CREDIT, (6 + seed) * 500, key()],
            )
            .then(() => 'inserted', (e) => e.code);
        });
      } finally {
        await Promise.all(clients.map((c) => c.end()));
      }
      expect(await sumOfEntries(t.pool, creatorId)).toBeGreaterThanOrEqual(0);
    }
  });

  it('two upfront entries in one statement (data-modifying CTEs, a multi-row insert) are each checked: refused together when they exceed the balance', async () => {
    const { creatorId } = await newCreator(t.pool);
    await buy(t.pool, creatorId, 10 * CREDIT);
    const row = () => `('${creatorId}', gen_random_uuid(), 'voice', -6000000, 3000, 500, 1000, '${key()}')`;
    const cols = '(creator_id, project_id, kind, micro_credits, provider_cost_usd_micros, credit_covers_usd_micros, credits_per_usd, idempotency_key)';
    const cte = `with a as (insert into credit_entries ${cols} values ${row()} returning 1), b as (insert into credit_entries ${cols} values ${row()} returning 1) select (select count(*) from a) + (select count(*) from b)`;
    await expect(t.pool.query(cte)).rejects.toMatchObject({ code: '23514' });
    await expect(t.pool.query(`insert into credit_entries ${cols} values ${row()}, ${row()}`)).rejects.toMatchObject({ code: '23514' });
    expect(await balance(t.pool, creatorId)).toBe(10 * CREDIT);
  });

  it('truncating creators with cascade is refused by the entries\' truncate trigger', async () => {
    const { creatorId } = await newCreator(t.pool);
    await buy(t.pool, creatorId, CREDIT);
    await expect(t.pool.query('truncate creators cascade')).rejects.toMatchObject({ code: '42501' });
    expect(await balance(t.pool, creatorId)).toBe(CREDIT);
  });

  it('a return of a return, a return of another creator\'s charge, a return with a different project, and a charge whose credits do not follow from its cost are refused', async () => {
    const A = await newCreator(t.pool);
    const B = await newCreator(t.pool);
    await buy(t.pool, A.creatorId, 100 * CREDIT);
    const v = await chargeUpfront(t.pool, { creatorId: A.creatorId, projectId: project(), kind: 'voice', providerCostUsdMicros: 3_000, idempotencyKey: key() }, { env: env() });
    if (!v.ok) throw new Error('refused');
    const ret = await returnCharge(t.pool, { entryId: v.entry.id });
    await expect(returnCharge(t.pool, { entryId: ret.entry.id })).rejects.toMatchObject({ code: 'invalid' });
    const cols = '(creator_id, project_id, kind, micro_credits, provider_cost_usd_micros, credit_covers_usd_micros, credits_per_usd, idempotency_key, returns_entry_id)';
    const tryIns = (creator: string, proj: string | null, micro: number, cost: number, returns: number) =>
      t.pool.query(`insert into credit_entries ${cols} values ($1, $2, 'voice_return', $3, $4, 500, 1000, $5, $6)`, [creator, proj, micro, cost, key(), returns]).then(() => 'inserted', (e) => e.code);
    expect(await tryIns(A.creatorId, ret.entry.projectId, -6 * CREDIT, 3_000, ret.entry.id)).toBe('23514'); // a return of the return
    const v2 = await chargeUpfront(t.pool, { creatorId: A.creatorId, projectId: project(), kind: 'voice', providerCostUsdMicros: 3_000, idempotencyKey: key() }, { env: env() });
    if (!v2.ok) throw new Error('refused');
    expect(await tryIns(B.creatorId, v2.entry.projectId, 6 * CREDIT, -3_000, v2.entry.id)).toBe('23514'); // to another creator
    expect(await tryIns(A.creatorId, project(), 6 * CREDIT, -3_000, v2.entry.id)).toBe('23514'); // another project
    // A model charge whose credits do not follow from its cost and rate.
    const bad = await t.pool
      .query(
        `insert into credit_entries (creator_id, project_id, kind, micro_credits, provider_cost_usd_micros, credit_covers_usd_micros, credits_per_usd, idempotency_key)
         values ($1, gen_random_uuid(), 'model', -1, 1000, 500, 1000, $2)`,
        [A.creatorId, key()],
      )
      .then(() => 'inserted', (e) => e.code);
    expect(bad).toBe('23514');
    // A refund with a negative amount, a grant with a project, a positive expiry.
    for (const sql of [
      `insert into credit_entries (creator_id, kind, micro_credits, idempotency_key, refund_by, refund_reason) values ($1, 'refund', -5, $2, 'x', 'y')`,
      `insert into credit_entries (creator_id, project_id, kind, micro_credits, idempotency_key, billing_month) values ($1, gen_random_uuid(), 'plan_grant', 5, $2, '2026-12')`,
      `insert into credit_entries (creator_id, kind, micro_credits, idempotency_key, billing_month) values ($1, 'rollover_expiry', 5, $2, '2026-12')`,
    ]) {
      expect(await t.pool.query(sql, [A.creatorId, key()]).then(() => 'inserted', (e) => e.code), sql.slice(0, 80)).toBe('23514');
    }
  });

  it('RISK: the table\'s owner can still switch the append-only triggers off and rewrite an entry (as in the earlier migrations; "the owner included" holds only while the triggers are on)', async () => {
    const { creatorId } = await newCreator(t.pool);
    const r = await charge(t.pool, { creatorId, projectId: project(), kind: 'model', providerCostUsdMicros: 1_000, idempotencyKey: key() }, { env: env() });
    const c = await t.connect();
    try {
      await c.query('begin');
      await c.query('alter table credit_entries disable trigger credit_entries_no_update_or_delete');
      const n = (await c.query('update credit_entries set micro_credits = micro_credits where id = $1', [r.entry.id])).rowCount;
      await c.query('rollback');
      expect(n).toBe(1);
    } finally {
      await c.end();
    }
  });
});

// The grants and row-level security under plain Postgres (the Implementer's tests cover the two Supabase
// default-privilege set-ups), plus reads the Implementer's tests do not try.
for (const defaults of [undefined, 'legacy', 'current'] as const) {
  describe(`credits: API roles (${defaults ?? 'plain'} Postgres privileges)`, () => {
    let d: LedgerTestDb;
    let s: pg.Client;
    let A: { creatorId: string; userId: string };
    let B: { creatorId: string; userId: string };
    let entryB: number;

    async function as<T>(role: string, sub: string | null, fn: (c: pg.Client) => Promise<T>): Promise<T> {
      await s.query('begin');
      try {
        await s.query(`select set_config('request.jwt.claim.sub', $1, true)`, [sub ?? '']);
        await s.query(`set local role ${role}`);
        return await fn(s);
      } finally {
        await s.query('rollback');
      }
    }
    const code = (p: Promise<unknown>) => p.then(() => 'done', (e) => e.code as string);

    beforeAll(async () => {
      d = await createLedgerTestDb(`cverifyroles${defaults ?? 'plain'}`, { supabaseDefaults: defaults, poolSize: 4 });
      s = await d.connect();
      A = await newCreator(d.pool);
      B = await newCreator(d.pool);
      await buy(d.pool, A.creatorId, 10 * CREDIT);
      await buy(d.pool, B.creatorId, 10 * CREDIT);
      const r = await charge(d.pool, { creatorId: B.creatorId, projectId: project(), kind: 'model', providerCostUsdMicros: 1_000, idempotencyKey: key() }, { env: env() });
      entryB = r.entry.id;
    });
    afterAll(async () => {
      await s?.end();
      await d?.drop();
    });

    it('a creator sees no other creator\'s entry or balance, by any route tried', async () => {
      const seen = await as('authenticated', A.userId, async (c) => ({
        byId: (await c.query(`select id from credit_entries where id = $1`, [entryB])).rowCount,
        byCreator: (await c.query(`select count(*)::int as n from credit_entries where creator_id = $1`, [B.creatorId])).rows[0].n,
        sum: (await c.query(`select coalesce(sum(micro_credits), 0)::text as s from credit_entries where creator_id <> $1`, [A.creatorId])).rows[0].s,
        view: (await c.query(`select count(*)::int as n from credit_balances where creator_id = $1`, [B.creatorId])).rows[0].n,
      }));
      expect(seen).toEqual({ byId: 0, byCreator: 0, sum: '0', view: 0 });
    });

    it('a creator cannot read cost or rate columns by any expression, lock entries, or touch the lock rows', async () => {
      for (const sql of [
        `select sum(provider_cost_usd_micros) from credit_entries`,
        `select count(*) from credit_entries where credits_per_usd > 0`,
        `select count(*) from credit_entries where credit_covers_usd_micros > 0`,
        `select count(*) from credit_entries where refund_by is not null`,
        `select id from credit_entries order by idempotency_key`,
        `select credit_entries from credit_entries`,
        `select id from credit_entries for update`,
        `select * from credit_accounts`,
        `insert into credit_accounts (creator_id) values ('${A.creatorId}')`,
        `lock table credit_entries`,
      ]) {
        expect(await as('authenticated', A.userId, (c) => code(c.query(sql))), sql).toBe('42501');
      }
    });

    it('anon reads and writes nothing; service_role cannot update, delete or truncate entries, nor use the sequence', async () => {
      for (const sql of [`select micro_credits from credit_entries`, `select * from credit_balances`, `insert into credit_entries (creator_id, kind, micro_credits, idempotency_key) values ('${A.creatorId}', 'purchase', 1, 'x')`]) {
        expect(await as('anon', null, (c) => code(c.query(sql))), sql).toBe('42501');
      }
      for (const sql of [`update credit_entries set micro_credits = 0`, `delete from credit_entries`, `truncate credit_entries`, `select nextval('credit_entries_id_seq')`, `delete from credit_accounts`]) {
        expect(await as('service_role', null, (c) => code(c.query(sql))), sql).toBe('42501');
      }
      expect(await balance(d.pool, B.creatorId)).toBe(8 * CREDIT);
    });
  });
}
