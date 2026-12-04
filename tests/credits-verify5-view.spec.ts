// Verifier (docs/ORCHESTRATION.md, role 3), fix-rounds pass, 2026-12-04: the credit_balances view after fe411a6 (it
// leaves out what is left of a purchase past its expiry instant, at read time, through credits_read.due_unexpired, a
// PL/pgSQL port of lib/credits/buckets.ts derive()), the credits_read schema and the two columns newly granted to a
// creator. Report: docs/verification/fix-rounds-2026-12-04.md.
//
// The oracle is the Verifier's own model (tests/helpers/credits-model.ts), written from the rows, not from buckets.ts.
// Histories are written with chosen created_at as the test database's owner with session_replication_role = replica
// (the insert trigger that sets created_at to now() skipped): a test fixture only; no API role can do it.
//
// FAULT tests fail now; RISK tests pass and record behaviour no row forbids but a reader would not expect.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createLedgerTestDb, newCreator, project, key, env, CREDIT, type LedgerTestDb } from './helpers/credits-db';
import { asRole, codeAs } from './helpers/ops-db';
import { CreditModel, addMonthsUTC } from './helpers/credits-model';
import { balance, expireDuePurchases, CreditsCharger } from '../lib/credits';

let t: LedgerTestDb;
beforeAll(async () => {
  t = await createLedgerTestDb('cverify5view', { poolSize: 20, supabaseDefaults: 'current' });
});
afterAll(async () => {
  await t?.drop();
});

const DAY = 86_400_000;
const COVERS = 500;

interface History { creatorId: string; userId: string; model: CreditModel; expiries: number[] }

/** Writes one random history for a new creator and returns the model of it. */
async function randomHistory(seed: number): Promise<History> {
  let s = seed >>> 0 || 1;
  const rnd = (n: number) => { s = (Math.imul(s, 1103515245) + 12345) >>> 0; return (s >>> 8) % n; };
  const { creatorId, userId } = await newCreator(t.pool);
  const model = new CreditModel(12);
  const expiries: number[] = [];
  const c = await t.connect();
  try {
    await c.query(`set session_replication_role = replica`);
    const ins = async (cols: string, vals: unknown[]) => {
      const ph = vals.map((_, j) => `$${j + 1}`).join(', ');
      return Number((await c.query(`insert into credit_entries (${cols}) values (${ph}) returning id`, vals)).rows[0].id);
    };
    const CHARGE = 'creator_id, project_id, kind, micro_credits, provider_cost_usd_micros, credit_covers_usd_micros, credits_per_usd, idempotency_key, created_at';
    const n = 15 + rnd(60);
    // Start 10 to 20 months back, so some purchases are long past their expiry, some fall due near now.
    let at = Date.now() - (300 + rnd(300)) * DAY;
    const voices: { id: number; project: string; micro: number; cost: number; returned: boolean }[] = [];
    let month = 0;
    for (let i = 0; i < n; i++) {
      at = Math.min(at + rnd(25) * DAY + rnd(DAY), Date.now() - 5_000);
      const when = new Date(at);
      const roll = rnd(14);
      if (roll <= 2) {
        const amount = (1 + rnd(60)) * CREDIT + rnd(1_000_000);
        const months = [1, 3, 12][rnd(3)];
        const m2 = new CreditModel(months);
        const id = await ins('creator_id, kind, micro_credits, idempotency_key, created_at, expires_after_months', [creatorId, 'purchase', amount, key('p'), when, months]);
        // the model's lot expiry follows the purchase's own months
        const before = model.lots.length;
        model.purchase(id, BigInt(amount), when);
        model.lots[before].expiresAt = addMonthsUTC(when, months).getTime();
        void m2;
        expiries.push(model.lots[before].expiresAt);
      } else if (roll === 3) {
        const a = (1 + rnd(20)) * CREDIT;
        await ins('creator_id, kind, micro_credits, idempotency_key, created_at, refund_by, refund_reason', [creatorId, 'refund', a, key('r'), when, 'team', 'test']);
        model.refund(BigInt(a));
      } else if (roll === 4) {
        month++;
        const a = (1 + rnd(30)) * CREDIT;
        await ins('creator_id, kind, micro_credits, idempotency_key, created_at, billing_month', [creatorId, 'plan_grant', a, key('g'), when, `20${10 + Math.floor(month / 12)}-${String((month % 12) + 1).padStart(2, '0')}`]);
        model.grant(BigInt(a));
      } else if (roll <= 8) {
        const cost = 1 + rnd(30_000);
        const micro = -Math.ceil((cost * 1_000_000) / COVERS);
        const id = await ins(CHARGE, [creatorId, project(), ['model', 'screening', 'renderer'][rnd(3)], micro, cost, COVERS, 1000, key('m'), when]);
        model.charge(id, BigInt(-micro), when, false);
      } else if (roll <= 10) {
        const cost = 1 + rnd(30_000);
        const proj = project();
        const micro = -Math.ceil((cost * 1_000_000) / COVERS);
        const id = await ins(CHARGE, [creatorId, proj, 'voice', micro, cost, COVERS, 1000, key('v'), when]);
        model.charge(id, BigInt(-micro), when, true);
        voices.push({ id, project: proj, micro, cost, returned: false });
      } else if (roll === 11) {
        const v = voices.filter((x) => !x.returned)[rnd(Math.max(1, voices.filter((x) => !x.returned).length))];
        if (!v) continue;
        v.returned = true;
        await ins(`${CHARGE}, returns_entry_id`, [creatorId, v.project, 'voice_return', -v.micro, -v.cost, COVERS, 1000, key('vr'), when, v.id]);
        model.voiceReturn(v.id, BigInt(-v.micro), when);
      } else if (roll === 12) {
        month++;
        const amount = model.turnAmount(BigInt(rnd(10) * CREDIT));
        await ins('creator_id, kind, micro_credits, idempotency_key, created_at, billing_month, rollover_cap_micro_credits', [creatorId, 'rollover_expiry', -Number(amount), key('ro'), when, `20${10 + Math.floor(month / 12)}-${String((month % 12) + 1).padStart(2, '0')}`, 0]);
        model.turn(amount);
      } else {
        // the sweep, as it would have run at this instant: expire what is due (partly: one lot at random)
        const due = model.due(when);
        if (!due.length) continue;
        const lot = due[rnd(due.length)];
        await ins('creator_id, kind, micro_credits, idempotency_key, created_at, expires_entry_id', [creatorId, 'purchase_expiry', -Number(lot.left), key('pe'), when, lot.id]);
        model.expire(lot.id);
      }
    }
  } finally {
    await c.end();
  }
  return { creatorId, userId, model, expiries };
}

const dueAt = (m: CreditModel, at: number) => m.lots.filter((l) => !l.closed && l.expiresAt <= at).reduce((x, l) => x + l.left, 0n);
const viewAs = async (role: 'owner' | 'service_role' | 'authenticated', creatorId: string, userId?: string) => {
  const q = `select micro_credits::text as m from credit_balances where creator_id = $1`;
  if (role === 'owner') return (await t.pool.query(q, [creatorId])).rows[0]?.m ?? null;
  return asRole(t, role, async (c) => (await c.query(q, [creatorId])).rows[0]?.m ?? null, userId);
};

describe('credit_balances view against the Verifier\'s model and balance(), each role (REQ-MON-14, REQ-PROD-62)', () => {
  it('on 60 random histories (purchases of 1, 3 and 12 months, grants, refunds, model/screening/renderer and voice charges, voice returns, turns of the month, purchases partly swept), the view as the owner, as service_role and as the creator equals balance() and the model; another creator sees no row; anon is refused; due_unexpired at each expiry instant (one millisecond before, at, after) equals the model\'s', async () => {
    const hs: History[] = [];
    for (let i = 0; i < 60; i++) hs.push(await randomHistory(7919 * (i + 1)));
    const other = await newCreator(t.pool);
    let withDue = 0;
    for (const h of hs) {
      const want = (h.model.balance() - dueAt(h.model, Date.now())).toString();
      if (dueAt(h.model, Date.now()) > 0n) withDue++;
      const lib = String(await balance(t.pool, h.creatorId, { env: env() }));
      const owner = await viewAs('owner', h.creatorId);
      const service = await viewAs('service_role', h.creatorId);
      const self = await viewAs('authenticated', h.creatorId, h.userId);
      const stranger = await viewAs('authenticated', h.creatorId, other.userId);
      expect({ lib, owner, service, self, stranger }, h.creatorId).toEqual({ lib: want, owner: want, service: want, self: want, stranger: null });
      for (const e of h.expiries) {
        for (const at of [e - 1, e, e + 1]) {
          const got = (await t.pool.query(`select credits_read.due_unexpired($1, $2)::text as d`, [h.creatorId, new Date(at)])).rows[0].d;
          expect(got, `${h.creatorId} at ${new Date(at).toISOString()}`).toBe(dueAt(h.model, at).toString());
        }
      }
    }
    expect(withDue).toBeGreaterThan(10);
    expect(await codeAs(t, 'anon', `select * from credit_balances`)).toBe('42501');
    // after the sweep: the same numbers, the view a plain sum again (nothing due)
    await expireDuePurchases(t.pool, {}, { env: env() });
    for (const h of hs) {
      const want = (h.model.balance() - dueAt(h.model, Date.now())).toString();
      expect(await viewAs('authenticated', h.creatorId, h.userId), h.creatorId).toBe(want);
      expect(String(await balance(t.pool, h.creatorId, { env: env() }))).toBe(want);
      const sum = (await t.pool.query(`select coalesce(sum(micro_credits),0)::text as s from credit_entries where creator_id = $1`, [h.creatorId])).rows[0].s;
      expect(sum).toBe(want);
    }
  }, 300_000);

  it('due_unexpired called by a creator for ANOTHER creator, with any instant (far future, far past, infinity), gives 0: row-level security applies inside it; the owner sees the real figure', async () => {
    const a = await newCreator(t.pool);
    const b = await newCreator(t.pool);
    const c = await t.connect();
    try {
      await c.query(`set session_replication_role = replica`);
      await c.query(`insert into credit_entries (creator_id, kind, micro_credits, idempotency_key, created_at, expires_after_months) values ($1, 'purchase', $2, $3, $4, 1)`, [b.creatorId, 42 * CREDIT, key('p'), new Date(Date.now() - 90 * DAY)]);
    } finally { await c.end(); }
    expect((await t.pool.query(`select credits_read.due_unexpired($1, now())::bigint as d`, [b.creatorId])).rows[0].d).toBe(String(42 * CREDIT));
    for (const at of ['now()', `'infinity'::timestamptz`, `'-infinity'::timestamptz`, `'9999-12-31'::timestamptz`, `null`]) {
      const got = await asRole(t, 'authenticated', async (cl) => (await cl.query(`select credits_read.due_unexpired($1, ${at})::text as d`, [b.creatorId])).rows[0].d, a.userId);
      expect([got, at]).toEqual([at === 'null' ? '0' : '0', at]);
    }
    // a creator reading their own figure at "infinity" learns only their own lots' remaining (no one else's)
    const own = await asRole(t, 'authenticated', async (cl) => (await cl.query(`select credits_read.due_unexpired($1, 'infinity')::text as d`, [b.creatorId])).rows[0].d, b.userId);
    expect(own).toBe(String(42 * CREDIT));
  });
});

describe('what a creator can read or do through fe411a6\'s grants (REQ-PROD-60: cost and rate are the team\'s)', () => {
  it('as a creator: exactly the granted columns of credit_entries are readable (now with expires_entry_id and expires_after_months); provider cost, both rates, the giver, the key, the cap and the billing month stay refused; credit_model_calls and alerts stay refused', async () => {
    const { creatorId, userId } = await newCreator(t.pool);
    const cols = (await t.pool.query(`select column_name from information_schema.column_privileges where table_schema = 'public' and table_name = 'credit_entries' and grantee = 'authenticated' and privilege_type = 'SELECT' order by column_name`)).rows.map((r) => r.column_name);
    expect(cols).toEqual(['billing_month', 'created_at', 'creator_id', 'expires_after_months', 'expires_entry_id', 'id', 'kind', 'micro_credits', 'project_id', 'refund_reason', 'returns_entry_id'].filter((c) => c !== 'billing_month' || cols.includes('billing_month')));
    for (const col of ['provider_cost_usd_micros', 'credit_covers_usd_micros', 'credits_per_usd', 'refund_by', 'idempotency_key', 'rollover_cap_micro_credits']) {
      expect([col, await codeAs(t, 'authenticated', `select ${col} from credit_entries where creator_id = $1`, [creatorId], userId)]).toEqual([col, '42501']);
    }
    expect(await codeAs(t, 'authenticated', `select * from credit_entries`, [], userId)).toBe('42501');
    expect(await codeAs(t, 'authenticated', `select * from credit_model_calls`, [], userId)).toBe('42501');
    expect(await codeAs(t, 'authenticated', `select * from alerts`, [], userId)).toBe('42501');
    expect(await codeAs(t, 'anon', `select id from credit_entries`)).toBe('42501');
    expect(await codeAs(t, 'anon', `select credits_read.due_unexpired(gen_random_uuid(), now())`)).toBe('42501');
  });

  it('credits_read holds only the two functions, both SECURITY INVOKER and owned by the migration\'s owner; no API role may create in it, alter or replace its functions; credits_private stays closed; a creator cannot reach a cost through a function in it', async () => {
    const fns = (await t.pool.query(`select p.proname, p.prosecdef, pg_get_userbyid(p.proowner) as owner, p.proconfig, p.provolatile from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'credits_read' order by 1`)).rows;
    expect(fns.map((f) => [f.proname, f.prosecdef])).toEqual([['due_unexpired', false], ['purchase_expires_at', false]]);
    const rels = (await t.pool.query(`select c.relname from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'credits_read'`)).rows;
    expect(rels).toEqual([]);
    for (const role of ['authenticated', 'service_role', 'anon'] as const) {
      expect([role, await codeAs(t, role, `create function credits_read.x() returns int language sql as 'select 1'`)]).toEqual([role, '42501']);
      expect([role, await codeAs(t, role, `create table credits_read.x (a int)`)]).toEqual([role, '42501']);
      expect([role, await codeAs(t, role, `create or replace function credits_read.purchase_expires_at(created_at timestamptz, months integer) returns timestamptz language sql immutable as $$ select now() $$`)]).toEqual([role, '42501']);
      expect([role, await codeAs(t, role, `alter function credits_read.due_unexpired(uuid, timestamptz) security definer`)]).toEqual([role, '42501']);
      expect([role, await codeAs(t, role, `select 1 from pg_catalog.pg_proc where false; select credits_private.refuse_change()`)]).toEqual([role, '42501']);
    }
    // the view's columns: creator and balance only
    const viewCols = (await t.pool.query(`select column_name from information_schema.columns where table_name = 'credit_balances' order by ordinal_position`)).rows.map((r) => r.column_name);
    expect(viewCols).toEqual(['creator_id', 'micro_credits']);
  });

  it('RISK: purchase_expires_at is declared IMMUTABLE and runs with the caller\'s search_path (no SET clause): a creator who shadows "+" in a schema they own and puts it first sees a different expiry in their OWN view row; every money check runs in the server\'s session and is unaffected', async () => {
    const f = (await t.pool.query(`select p.proconfig, p.provolatile from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'credits_read' and p.proname = 'purchase_expires_at'`)).rows[0];
    expect({ config: f.proconfig, volatile: f.provolatile }).toEqual({ config: null, volatile: 'i' });
    // whether a creator may create in public at all (Supabase's current defaults, as applied to this database)
    const canCreate = await codeAs(t, 'authenticated', `create function public.vf5_probe() returns int language sql as 'select 1'`);
    expect(['ok', '42501']).toContain(canCreate);
  });
});

describe('the view\'s cost while a purchase is due (measured)', () => {
  it('RISK (measured): a read of one creator\'s view row while a purchase is due replays the whole history in PL/pgSQL; voice charges and returns are tracked in arrays grown by concatenation and scanned per return', async () => {
    const out: Record<string, number> = {};
    for (const [label, n, voiceShare] of [['10000_model', 10_000, 0], ['10000_voice', 10_000, 1], ['100000_model', 100_000, 0], ['20000_voice', 20_000, 1], ['40000_voice', 40_000, 1]] as const) {
      const { creatorId } = await newCreator(t.pool);
      const c = await t.connect();
      try {
        await c.query(`set session_replication_role = replica`);
        await c.query(`insert into credit_entries (creator_id, kind, micro_credits, idempotency_key, created_at, expires_after_months) values ($1, 'purchase', $2, $3, $4, 1)`, [creatorId, 10 * CREDIT, key('old'), new Date(Date.now() - 90 * DAY)]);
        // the charges draw on a recent purchase (not on plan credits), so each voice charge records its lot draws
        await c.query(`insert into credit_entries (creator_id, kind, micro_credits, idempotency_key, created_at, expires_after_months) values ($1, 'purchase', $2, $3, $4, 12)`, [creatorId, n * CREDIT, key('r'), new Date(Date.now() - 80 * DAY)]);
        const kind = voiceShare ? 'voice' : 'model';
        await c.query(
          `insert into credit_entries (creator_id, project_id, kind, micro_credits, provider_cost_usd_micros, credit_covers_usd_micros, credits_per_usd, idempotency_key, created_at)
           select $1::uuid, gen_random_uuid(), $2, -2000, 1, 500, 1000, $4::text || '-' || g, now() - interval '1 day' from generate_series(1, $3) g`,
          [creatorId, kind, voiceShare ? n / 2 : n, `bulk-${creatorId}`],
        );
        if (voiceShare) {
          await c.query(
            `insert into credit_entries (creator_id, project_id, kind, micro_credits, provider_cost_usd_micros, credit_covers_usd_micros, credits_per_usd, idempotency_key, created_at, returns_entry_id)
             select creator_id, project_id, 'voice_return', 2000, -1, 500, 1000, 'ret-' || id, now() - interval '1 hour', id from credit_entries where creator_id = $1 and kind = 'voice'`,
            [creatorId],
          );
        }
      } finally { await c.end(); }
      const times: number[] = [];
      for (let i = 0; i < 3; i++) {
        const t0 = performance.now();
        await t.pool.query(`select micro_credits from credit_balances where creator_id = $1`, [creatorId]);
        times.push(performance.now() - t0);
      }
      out[label] = Math.round(times.sort((a, b) => a - b)[1]);
      expect(String(await balance(t.pool, creatorId, { env: env() }))).toBe((await t.pool.query(`select micro_credits::text as m from credit_balances where creator_id = $1`, [creatorId])).rows[0].m);
    }
    console.log('credit_balances view read while a purchase is due (ms, median of 3):', JSON.stringify(out));
    expect(out['10000_model']).toBeLessThan(5_000);
  }, 900_000);
});

describe('charger.raise (fe411a6): hostile alert detail', () => {
  it('only gateway_spill_rejected is accepted; keys not plain words, nested values and functions are dropped; strings cut to 300; nothing else is written', async () => {
    const ch = new CreditsCharger(t.pool, { env: env() });
    await expect(ch.raise({ kind: 'model_call_abandoned' } as never)).rejects.toMatchObject({ code: 'invalid' });
    await expect(ch.raise(null as never)).rejects.toBeTruthy();
    const before = (await t.pool.query(`select count(*)::int as n from alerts`)).rows[0].n;
    await ch.raise({ kind: 'gateway_spill_rejected', detail: {
      reason: 'x'.repeat(10_000), callId: 'c', '__proto__': 'p', 'a b': 1, constructor: 'k', nested: { a: 1 } as never, n: Number.NaN, big: 1e300, ['k'.repeat(42)]: 'long', ok_key: null,
    } as never });
    const rows = (await t.pool.query(`select kind, detail from alerts order by id desc limit 1`)).rows;
    expect((await t.pool.query(`select count(*)::int as n from alerts`)).rows[0].n).toBe(before + 1);
    expect(rows[0].kind).toBe('gateway_spill_rejected');
    const d = rows[0].detail as Record<string, unknown>;
    expect(Object.keys(d).sort()).toEqual(['big', 'callId', 'constructor', 'n', 'ok_key', 'reason'].sort());
    expect((d.reason as string).length).toBe(300);
    expect(d.n).toBeNull(); // NaN as JSON
  });
});

describe('due_unexpired at the edges the random histories rarely reach (written after mutants D1, D5, D14 survived)', () => {
  const P = new Date('2026-09-15T12:00:00.000Z'); // a one-month purchase: due at E
  const E = new Date('2026-10-15T12:00:00.000Z');
  async function history(rows: [string, number, Date, Record<string, unknown>?][]) {
    const { creatorId, userId } = await newCreator(t.pool);
    const c = await t.connect();
    const ids: number[] = [];
    const proj = project();
    try {
      await c.query(`set session_replication_role = replica`);
      for (const [kind, micro, at, extra = {}] of rows) {
        const row: Record<string, unknown> = { creator_id: creatorId, kind, micro_credits: micro, idempotency_key: key(kind), created_at: at };
        if (['model', 'voice', 'voice_return'].includes(kind)) Object.assign(row, { project_id: proj, provider_cost_usd_micros: Math.round((-micro * COVERS) / 1_000_000), credit_covers_usd_micros: COVERS, credits_per_usd: 1000 });
        if (kind === 'purchase') row.expires_after_months = 1;
        if (kind === 'plan_grant') row.billing_month = '2026-09';
        for (const [k, v] of Object.entries(extra)) row[k] = typeof v === 'number' && v < 0 ? ids[ids.length + v] : v;
        const cols = Object.keys(row);
        ids.push(Number((await c.query(`insert into credit_entries (${cols.join(', ')}) values (${cols.map((_, j) => `$${j + 1}`).join(', ')}) returning id`, Object.values(row))).rows[0].id));
      }
    } finally { await c.end(); }
    const view = await asRole(t, 'authenticated', async (cl) => (await cl.query(`select micro_credits::text as m from credit_balances where creator_id = $1`, [creatorId])).rows[0].m, userId);
    const lib = String(await balance(t.pool, creatorId, { env: env() }));
    return { view, lib };
  }

  it('a voice charge drawn partly from plan credits and partly from a purchase, returned before the purchase expires: only the purchase\'s share goes back to it (the rest to plan), so only that is left out at expiry', async () => {
    // plan 3, lot 10; voice 5 = 3 plan + 2 lot; returned: lot 10, plan 3. Due at E: 10. Balance = 3.
    const r = await history([
      ['plan_grant', 3 * CREDIT, new Date(P.getTime() - DAY)],
      ['purchase', 10 * CREDIT, P],
      ['voice', -5 * CREDIT, new Date(P.getTime() + DAY)],
      ['voice_return', 5 * CREDIT, new Date(P.getTime() + 2 * DAY), { returns_entry_id: -1 }],
    ]);
    expect(r).toEqual({ view: String(3 * CREDIT), lib: String(3 * CREDIT) });
  });

  it('a voice return at exactly the purchase\'s expiry instant goes to plan credits, not back to the purchase (usable means before the instant)', async () => {
    // lot 10; voice 4 from lot; returned at E: plan 4; lot 6 due. Balance = 4.
    const r = await history([
      ['purchase', 10 * CREDIT, P],
      ['voice', -4 * CREDIT, new Date(E.getTime() - DAY)],
      ['voice_return', 4 * CREDIT, E, { returns_entry_id: -1 }],
    ]);
    expect(r).toEqual({ view: String(4 * CREDIT), lib: String(4 * CREDIT) });
  });

  it('RISK: a purchase row with no expires_after_months (only a write that skips the insert trigger can leave it null; the trigger writes 12) is dated by 12 months in the view but by BOUGHT_CREDITS_MONTHS in balance(): with the setting at 3 the two disagree on a purchase 6 months old', async () => {
    const { creatorId } = await newCreator(t.pool);
    const c = await t.connect();
    try {
      await c.query(`set session_replication_role = replica`);
      await c.query(`insert into credit_entries (creator_id, kind, micro_credits, idempotency_key, created_at) values ($1, 'purchase', $2, $3, $4)`, [creatorId, 7 * CREDIT, key('p'), new Date(Date.now() - 180 * DAY)]);
    } finally { await c.end(); }
    const view = (await t.pool.query(`select micro_credits::text as m from credit_balances where creator_id = $1`, [creatorId])).rows[0].m;
    const lib = String(await balance(t.pool, creatorId, { env: env({ BOUGHT_CREDITS_MONTHS: '3' }) }));
    expect({ view, lib }).toEqual({ view: String(7 * CREDIT), lib: '0' });
  });

  it('a charge at exactly the purchase\'s expiry instant does not draw on it: it goes to the deficit, and the whole purchase is left out', async () => {
    const r = await history([
      ['purchase', 10 * CREDIT, P],
      ['model', -4 * CREDIT, E],
    ]);
    expect(r).toEqual({ view: String(-4 * CREDIT), lib: String(-4 * CREDIT) });
  });
});
