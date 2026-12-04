// REQ-TECH-77: every entry on a balance names its project; for any project and any creator the system
// can report the provider cost in dollars, the credits deducted and the difference at the rates then in
// force, by kind of cost (model, voice, renderer, screening). Not per stage.
// RTM: for a project with model, voice, renderer and screening charges, the report's provider cost,
// credits and difference per kind equal the balance's entries for that project, and the creator's report
// is the sum of their projects.
//
// The difference, as lib/credits computes it: for each entry, what its credits sold for, in millionths
// of a dollar, is micro_credits / credits_per_usd (the CREDITS_PER_USD recorded on the entry when it was
// made), rounded to the nearest millionth of a dollar, halves away from zero; the difference is the sum
// of those values less the sum of the provider costs. A voice deduction returned (voice_return) counts
// under voice, with the opposite sign. Refunds are reported apart, as credits given back.
//
// Also here, because the margin is what it protects: row-level security. A creator reads their own
// entries' credits but not the provider cost or either rate, cannot write, and sees no one else's.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type pg from 'pg';
import { createLedgerTestDb, newCreator, project, key, env, CREDIT, type LedgerTestDb } from './helpers/credits-db';
import { balance, charge, chargeUpfront, creatorReport, grantPlanCredits, projectReport, purchaseCredits, refund, returnCharge, type CostReport } from '../lib/credits';

const KINDS = ['model', 'voice', 'renderer', 'screening'] as const;

/** The report, computed here from the entries alone, independently of lib/credits. */
async function fromEntries(db: pg.Pool, where: string, arg: string) {
  const { rows } = await db.query(`select * from credit_entries where ${where} = $1`, [arg]);
  const line = () => ({ providerCostUsdMicros: 0, microCreditsDeducted: 0, creditsValueUsdMicros: 0, differenceUsdMicros: 0 });
  const byKind = Object.fromEntries(KINDS.map((k) => [k, line()])) as Record<(typeof KINDS)[number], ReturnType<typeof line>>;
  let refunded = 0;
  for (const r of rows) {
    if (r.kind === 'refund') refunded += Number(r.micro_credits);
    const k = r.kind === 'voice_return' ? 'voice' : r.kind;
    if (!(KINDS as readonly string[]).includes(k)) continue;
    const deducted = -Number(r.micro_credits);
    const rate = Number(r.credits_per_usd);
    // Round half away from zero, in BigInt.
    const n = BigInt(Math.abs(deducted));
    const d = BigInt(rate);
    const mag = Number((2n * n + d) / (2n * d));
    const value = deducted < 0 ? -mag : mag;
    const l = byKind[k as (typeof KINDS)[number]];
    l.providerCostUsdMicros += Number(r.provider_cost_usd_micros);
    l.microCreditsDeducted += deducted;
    l.creditsValueUsdMicros += value;
  }
  for (const k of KINDS) byKind[k].differenceUsdMicros = byKind[k].creditsValueUsdMicros - byKind[k].providerCostUsdMicros;
  return { byKind, refunded };
}

function expectReportMatches(report: CostReport, expected: Awaited<ReturnType<typeof fromEntries>>) {
  for (const k of KINDS) expect(report.byKind[k], k).toEqual(expected.byKind[k]);
  const sum = (f: keyof CostReport['total']) => KINDS.reduce((s, k) => s + report.byKind[k][f], 0);
  expect(report.total).toEqual({
    providerCostUsdMicros: sum('providerCostUsdMicros'),
    microCreditsDeducted: sum('microCreditsDeducted'),
    creditsValueUsdMicros: sum('creditsValueUsdMicros'),
    differenceUsdMicros: sum('differenceUsdMicros'),
  });
  expect(report.refundedMicroCredits).toBe(expected.refunded);
}

let t: LedgerTestDb;
beforeAll(async () => (t = await createLedgerTestDb('ctech77')));
afterAll(async () => t?.drop());

describe('REQ-TECH-77 cost, credits and difference per project and per creator, by kind', () => {
  it('a project with model, voice, renderer and screening charges: the report per kind equals its entries', async () => {
    const { creatorId } = await newCreator(t.pool);
    await grantPlanCredits(t.pool, { creatorId, billingMonth: '2026-12', hasPaidPlan: true }, { env: env() });
    const p = project();
    await charge(t.pool, { creatorId, projectId: p, kind: 'screening', providerCostUsdMicros: 333, idempotencyKey: key() }, { env: env() });
    await charge(t.pool, { creatorId, projectId: p, kind: 'model', providerCostUsdMicros: 12_345, idempotencyKey: key() }, { env: env() });
    await charge(t.pool, { creatorId, projectId: p, kind: 'model', providerCostUsdMicros: 7, idempotencyKey: key() }, { env: env({ CREDIT_COVERS_USD_MICROS: '3' }) });
    await chargeUpfront(t.pool, { creatorId, projectId: p, kind: 'voice', providerCostUsdMicros: 4_000, idempotencyKey: key() }, { env: env() });
    await chargeUpfront(t.pool, { creatorId, projectId: p, kind: 'renderer', providerCostUsdMicros: 60_000, idempotencyKey: key() }, { env: env() });

    const report = await projectReport(t.pool, p);
    expectReportMatches(report, await fromEntries(t.pool, 'project_id', p));
    // Spelled out for one kind, at CREDIT_COVERS_USD_MICROS 500 and CREDITS_PER_USD 1000: the renderer's
    // $0.06 is 120 credits, which sold for $0.12, a difference of $0.06.
    expect(report.byKind.renderer).toEqual({ providerCostUsdMicros: 60_000, microCreditsDeducted: 120 * CREDIT, creditsValueUsdMicros: 120_000, differenceUsdMicros: 60_000 });
    // The grant names no project and is not a cost.
    expect(report.total.providerCostUsdMicros).toBe(333 + 12_345 + 7 + 4_000 + 60_000);
  });

  it('each entry is valued at the rates recorded on it, not at today\'s settings', async () => {
    const { creatorId } = await newCreator(t.pool);
    const p = project();
    await charge(t.pool, { creatorId, projectId: p, kind: 'model', providerCostUsdMicros: 1_000, idempotencyKey: key() }, { env: env({ CREDITS_PER_USD: '1000' }) });
    await charge(t.pool, { creatorId, projectId: p, kind: 'model', providerCostUsdMicros: 1_000, idempotencyKey: key() }, { env: env({ CREDITS_PER_USD: '4000', CREDIT_COVERS_USD_MICROS: '250' }) });
    const report = await projectReport(t.pool, p);
    // 2 credits sold at 1,000 a dollar ($0.002) and 4 credits at 4,000 a dollar ($0.001).
    expect(report.byKind.model).toEqual({ providerCostUsdMicros: 2_000, microCreditsDeducted: 6 * CREDIT, creditsValueUsdMicros: 3_000, differenceUsdMicros: 1_000 });
  });

  it('a returned voice deduction cancels its charge under voice; a refund is reported apart', async () => {
    const { creatorId } = await newCreator(t.pool);
    await purchaseCredits(t.pool, { creatorId, microCredits: 100 * CREDIT, hasPaidPlan: true, verified: true, idempotencyKey: key() });
    const p = project();
    const v = await chargeUpfront(t.pool, { creatorId, projectId: p, kind: 'voice', providerCostUsdMicros: 1_001, idempotencyKey: key() }, { env: env({ CREDITS_PER_USD: '3' }) });
    if (!v.ok) throw new Error('refused');
    await returnCharge(t.pool, { entryId: v.entry.id });
    await refund(t.pool, { creatorId, projectId: p, microCredits: 5 * CREDIT, givenBy: 'team:yesh', reason: 'test', idempotencyKey: key() });
    const report = await projectReport(t.pool, p);
    expect(report.byKind.voice).toEqual({ providerCostUsdMicros: 0, microCreditsDeducted: 0, creditsValueUsdMicros: 0, differenceUsdMicros: 0 });
    expect(report.refundedMicroCredits).toBe(5 * CREDIT);
    expectReportMatches(report, await fromEntries(t.pool, 'project_id', p));
  });

  it('the creator\'s report is the sum of their projects\' reports, and counts no other creator\'s', async () => {
    const { creatorId } = await newCreator(t.pool);
    const other = await newCreator(t.pool);
    await purchaseCredits(t.pool, { creatorId, microCredits: 10_000 * CREDIT, hasPaidPlan: true, verified: true, idempotencyKey: key() });
    const projects = [project(), project(), project()];
    let i = 0;
    for (const p of projects) {
      for (const kind of ['screening', 'model'] as const) {
        await charge(t.pool, { creatorId, projectId: p, kind, providerCostUsdMicros: 101 + 37 * i++, idempotencyKey: key() }, { env: env({ CREDITS_PER_USD: String(700 + i) }) });
      }
      for (const kind of ['voice', 'renderer'] as const) {
        await chargeUpfront(t.pool, { creatorId, projectId: p, kind, providerCostUsdMicros: 99 + 41 * i++, idempotencyKey: key() }, { env: env({ CREDITS_PER_USD: String(900 + i) }) });
      }
    }
    await charge(t.pool, { creatorId: other.creatorId, projectId: projects[0], kind: 'model', providerCostUsdMicros: 5_000, idempotencyKey: key() }, { env: env() });

    const own = await creatorReport(t.pool, creatorId);
    expectReportMatches(own, await fromEntries(t.pool, 'creator_id', creatorId));
    const parts: CostReport[] = [];
    for (const p of projects) parts.push(await projectReport(t.pool, p, { creatorId }));
    for (const k of KINDS) {
      for (const f of ['providerCostUsdMicros', 'microCreditsDeducted', 'creditsValueUsdMicros', 'differenceUsdMicros'] as const) {
        expect(own.byKind[k][f], `${k}.${f}`).toBe(parts.reduce((s, r) => s + r.byKind[k][f], 0));
      }
    }
    // Without the creator named, a project's report covers every entry naming the project.
    const p0 = await projectReport(t.pool, projects[0]);
    expect(p0.byKind.model.providerCostUsdMicros).toBe(parts[0].byKind.model.providerCostUsdMicros + 5_000);
  });

  it('every charge names a project; only additions with none (a grant, a purchase, an expiry) may leave it empty', async () => {
    const { rows } = await t.pool.query(
      `select kind, count(*)::int as n from credit_entries where project_id is null group by kind order by kind`,
    );
    for (const r of rows) expect(['plan_grant', 'purchase', 'rollover_expiry', 'refund']).toContain(r.kind);
    expect(await balance(t.pool, (await newCreator(t.pool)).creatorId)).toBe(0);
  });
});

// ---------------------------------------------------------------------------------------------
// Row-level security, under both of Supabase's default-privilege set-ups.
// ---------------------------------------------------------------------------------------------
for (const defaults of ['legacy', 'current'] as const) {
  describe(`REQ-TECH-77 the margin is the team's: row-level security (${defaults} Supabase defaults)`, () => {
    let d: LedgerTestDb;
    let session: pg.Client;
    let A: { creatorId: string; userId: string };
    let B: { creatorId: string; userId: string };
    let entryA: number;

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
      d = await createLedgerTestDb(`ctech77rls${defaults}`, { supabaseDefaults: defaults, poolSize: 4 });
      session = await d.connect();
      A = await newCreator(d.pool);
      B = await newCreator(d.pool);
      for (const c of [A, B]) {
        await purchaseCredits(d.pool, { creatorId: c.creatorId, microCredits: 10 * CREDIT, hasPaidPlan: true, verified: true, idempotencyKey: key() });
        const r = await charge(d.pool, { creatorId: c.creatorId, projectId: project(), kind: 'model', providerCostUsdMicros: 1_000, idempotencyKey: key() }, { env: env() });
        if (c === A) entryA = r.entry.id;
      }
    });
    afterAll(async () => {
      await session?.end();
      await d?.drop();
    });

    it('a creator reads their own entries\' credits and their balance, and no one else\'s', async () => {
      const rows = await as('authenticated', A.userId, async (c) =>
        (await c.query(`select creator_id, kind, micro_credits::text from credit_entries order by id`)).rows,
      );
      expect(rows).toEqual([
        { creator_id: A.creatorId, kind: 'purchase', micro_credits: String(10 * CREDIT) },
        { creator_id: A.creatorId, kind: 'model', micro_credits: String(-2 * CREDIT) },
      ]);
      const bal = await as('authenticated', A.userId, async (c) => (await c.query(`select creator_id, micro_credits::text from credit_balances`)).rows);
      expect(bal).toEqual([{ creator_id: A.creatorId, micro_credits: String(8 * CREDIT) }]);
      const none = await as('anon', null, async (c) => c.query(`select micro_credits from credit_entries`).then(() => 'read', (e) => e.code));
      expect(none).toBe('42501');
    });

    it('a creator cannot read the provider cost, either rate, who gave a refund, or the key', async () => {
      for (const col of ['provider_cost_usd_micros', 'credit_covers_usd_micros', 'credits_per_usd', 'refund_by', 'idempotency_key', '*']) {
        const code = await as('authenticated', A.userId, async (c) => c.query(`select ${col} from credit_entries`).then(() => 'read', (e) => e.code));
        expect(code, col).toBe('42501');
      }
    });

    it('a creator cannot insert, update or delete an entry, and no API role can update, delete or truncate one', async () => {
      const tries = [
        `insert into credit_entries (creator_id, kind, micro_credits, idempotency_key, refund_by, refund_reason) values ('${A.creatorId}', 'refund', 1000000000, 'x', 'me', 'me')`,
        `update credit_entries set micro_credits = 0 where id = ${entryA}`,
        `delete from credit_entries where id = ${entryA}`,
        `truncate credit_entries`,
      ];
      for (const role of ['anon', 'authenticated', 'service_role']) {
        for (const sql of tries) {
          if (role === 'service_role' && sql.startsWith('insert')) continue;
          const code = await as(role, A.userId, async (c) => c.query(sql).then(() => 'done', (e) => e.code));
          expect(code, `${role}: ${sql.slice(0, 30)}`).toBe('42501');
        }
      }
      for (const table of ['credit_accounts', 'credit_model_calls']) {
        for (const role of ['anon', 'authenticated']) {
          const code = await as(role, A.userId, async (c) => c.query(`select * from ${table}`).then(() => 'read', (e) => e.code));
          expect(code, `${role} reads ${table}`).toBe('42501');
        }
      }
      // The lock rows: no API role may change or remove one either.
      for (const sql of [`update credit_accounts set created_at = now()`, `update credit_accounts set entry_count = entry_count + 1`, `delete from credit_accounts`, `truncate credit_accounts`, `delete from credit_model_calls`, `truncate credit_model_calls`]) {
        const code = await as('service_role', null, async (c) => c.query(sql).then(() => 'done', (e) => e.code));
        expect(code, `service_role: ${sql}`).toBe('42501');
      }
      expect(await balance(d.pool, A.creatorId)).toBe(8 * CREDIT);
    });

    it('the trigger functions are in a private schema, not SECURITY DEFINER, and no API role may use or call them', async () => {
      const { rows } = await d.pool.query(
        `select p.proname, p.prosecdef,
                has_function_privilege('anon', p.oid, 'EXECUTE') or has_function_privilege('authenticated', p.oid, 'EXECUTE')
                  or has_function_privilege('service_role', p.oid, 'EXECUTE') as exec
           from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'credits_private' order by 1`,
      );
      expect(rows).toEqual([
        { proname: 'credit_accounts_guard_update', prosecdef: false, exec: false },
        { proname: 'credit_entries_guard_insert', prosecdef: false, exec: false },
        { proname: 'credit_model_calls_guard', prosecdef: false, exec: false },
        { proname: 'refuse_change', prosecdef: false, exec: false },
      ]);
      for (const role of ['anon', 'authenticated', 'service_role']) {
        const u = await d.pool.query(`select has_schema_privilege($1, 'credits_private', 'USAGE') as u, has_schema_privilege($1, 'credits_private', 'CREATE') as c`, [role]);
        expect(u.rows[0], role).toEqual({ u: false, c: false });
        for (const priv of ['USAGE', 'SELECT', 'UPDATE']) {
          const s = await d.pool.query(`select has_sequence_privilege($1, 'public.credit_entries_id_seq', $2) as ok`, [role, priv]);
          expect(s.rows[0].ok, `${role} ${priv} on the sequence`).toBe(false);
        }
      }
    });

    it('the server (service_role) can write an entry, and the database\'s guards still apply to it', async () => {
      const ok = await as('service_role', null, async (c) => {
        await c.query(
          `insert into credit_entries (creator_id, kind, micro_credits, idempotency_key, refund_by, refund_reason) values ($1, 'refund', 1, $2, 'team', 'rls test')`,
          [A.creatorId, key()],
        );
        return (await c.query(`select provider_cost_usd_micros from credit_entries where creator_id = $1`, [A.creatorId])).rowCount;
      });
      expect(ok).toBe(3);
      const code = await as('service_role', null, async (c) =>
        c.query(
          `insert into credit_entries (creator_id, project_id, kind, micro_credits, provider_cost_usd_micros, credit_covers_usd_micros, credits_per_usd, idempotency_key)
           values ($1, gen_random_uuid(), 'voice', -100000000, 50000, 500, 1000, $2)`,
          [A.creatorId, key()],
        ).then(() => 'done', (e) => e.code),
      );
      expect(code).toBe('23514');
    });
  });
}
