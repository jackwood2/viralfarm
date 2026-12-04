// Verifier (docs/ORCHESTRATION.md, role 3), second pass, 2026-12-04: lib/credits after 68af603 (the cover check
// by a counter update, the gateway's Charger and its model-call records, the month's turn run late). Report:
// docs/verification/credits-gateway-2-2026-12-04.md. Re-judged after c503753 in docs/verification/credits-gateway-3-2026-12-04.md.
//
// FAULT tests fail now and show a row's words broken. RISK tests pass and record behaviour that breaks no row's
// words. The rest pass and record attacks that were refused.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import pg from 'pg';
import { randomUUID } from 'node:crypto';
import { createLedgerTestDb, allAtOnce, newCreator, project, key, env, CREDIT, sumOfEntries, type LedgerTestDb } from './helpers/credits-db';
import { asRole, codeAs, opsTestConfig } from './helpers/ops-db';
import { startUpstream, send, jsonReply, messageJson, wireUsage, ANTHROPIC_HEADERS, requestBody, type Upstream } from './helpers/gateway';
import { createGateway, type Charger } from '../lib/gateway';
import { balance, charge, grantPlanCredits, purchaseCredits, rollover, startBillingMonth, CreditsCharger, modelCall, unsettledModelCalls } from '../lib/credits';
import { health } from '../lib/ops';

let t: LedgerTestDb;
let up: Upstream;
beforeAll(async () => {
  t = await createLedgerTestDb('cverify2money', { poolSize: 20 });
  up = await startUpstream();
});
afterAll(async () => {
  await up?.close();
  await t?.drop();
});

const buy = (creatorId: string, microCredits: number) =>
  purchaseCredits(t.pool, { creatorId, microCredits, hasPaidPlan: true, verified: true, idempotencyKey: key() });
const poolAt = (level: string, max = 100) => {
  const p = new pg.Pool({ connectionString: t.url, max, options: `-c default_transaction_isolation=${level.replace(' ', '\\ ')}` });
  p.on('error', () => {});
  return p;
};
const USAGE = (input: number, output: number) => ({ model: 'claude-sonnet-5-5', inputTokens: input, outputTokens: output, cacheReadInputTokens: 0, cacheWrite5mInputTokens: 0, cacheWrite1hInputTokens: 0 });
const SONNET_3000 = wireUsage({ input: 1000, output: 100 }); // 3,000 millionths of a dollar = 6 credits at the test rate

async function outcomes(creatorId: string): Promise<Record<string, number>> {
  const { rows } = await t.pool.query(`select outcome, count(*)::int as n from credit_model_calls where creator_id = $1 group by 1 order by 1`, [creatorId]);
  return Object.fromEntries(rows.map((r) => [r.outcome, r.n]));
}

describe('credits second pass: the cover check by a counter update (C1) at each isolation level', () => {
  it('F4, closed in c503753: at SERIALIZABLE or REPEATABLE READ session defaults, model calls of one creator answered at once are all deducted (lib/credits begins its own transactions at READ COMMITTED)', async () => {
    // A model charge is never refused (README, REQ-PROD-61); REQ-PROD-58: "ViralFarm absorbs no provider cost". At
    // READ COMMITTED (the default) all 200 are charged. At the stricter levels each deduction updates the creator's
    // lock row, every writer whose snapshot predates another's commit gets 40001, lib/credits retries 8 times and the
    // gateway 4 times (closeRetryDelaysMs 5 ms here, to make it quick; with the default 100/500/2000 ms fewer are lost),
    // then abandons with the measured cost on the record. Observed: about a third of 200 abandoned.
    const lost: Record<string, number> = {};
    for (const level of ['serializable', 'repeatable read']) {
      const pool = poolAt(level);
      const charger = new CreditsCharger(pool, { env: env() });
      const gw = createGateway({ upstreamBaseUrl: up.url, providerApiKey: 'sk-ant-verify2-money', charger, closeRetryDelaysMs: [5, 5, 5] });
      const url = (await gw.listen(0, '127.0.0.1')).url;
      try {
        const { creatorId } = await newCreator(t.pool);
        await buy(creatorId, 10_000 * CREDIT);
        const token = gw.issueRunCredential({ creatorId, projectId: project() });
        up.handle(jsonReply(messageJson('claude-sonnet-5-5', SONNET_3000)));
        await Promise.all(Array.from({ length: 200 }, () => send(url, { headers: ANTHROPIC_HEADERS(token), body: requestBody('claude-sonnet-5-5', false) })));
        await gw.settled();
        const o = await outcomes(creatorId);
        lost[level] = o.abandoned ?? 0;
        // nothing is charged twice: the balance is exactly the charged calls
        expect(await balance(t.pool, creatorId)).toBe(10_000 * CREDIT - (o.charged ?? 0) * 6 * CREDIT);
      } finally {
        await gw.close();
        await pool.end();
      }
    }
    expect(lost).toEqual({ serializable: 0, 'repeatable read': 0 });
  });

  it('lib/credits charge() through a pool at REPEATABLE READ, 40 at once for one creator: all charged once each (READ COMMITTED forced since c503753; the earlier RISK of 40001 thrown is gone)', async () => {
    const pool = poolAt('repeatable read', 40);
    try {
      const { creatorId } = await newCreator(t.pool);
      await buy(creatorId, 100 * CREDIT);
      const rs = await allAtOnce(40, async (_i, ready) => {
        await ready;
        return charge(pool, { creatorId, projectId: project(), kind: 'model', providerCostUsdMicros: 500, idempotencyKey: key() }, { env: env() }).then(() => 'ok', (e) => e.code);
      });
      const ok = rs.filter((r) => r === 'ok').length;
      expect(rs.every((r) => r === 'ok')).toBe(true);
      expect(await balance(t.pool, creatorId)).toBe(100 * CREDIT - ok * CREDIT);
      expect(ok).toBe(40);
    } finally {
      await pool.end();
    }
  });

  it('at READ COMMITTED (the default), 200 model calls of one creator answered at once are all charged, once each', async () => {
    const charger = new CreditsCharger(t.pool, { env: env() });
    const gw = createGateway({ upstreamBaseUrl: up.url, providerApiKey: 'sk-ant-verify2-money', charger, closeRetryDelaysMs: [5, 5, 5] });
    const url = (await gw.listen(0, '127.0.0.1')).url;
    try {
      const { creatorId } = await newCreator(t.pool);
      await buy(creatorId, 10_000 * CREDIT);
      const token = gw.issueRunCredential({ creatorId, projectId: project() });
      up.handle(jsonReply(messageJson('claude-sonnet-5-5', SONNET_3000)));
      await Promise.all(Array.from({ length: 200 }, () => send(url, { headers: ANTHROPIC_HEADERS(token), body: requestBody('claude-sonnet-5-5', false) })));
      await gw.settled();
      expect(await outcomes(creatorId)).toEqual({ charged: 200 });
      expect(await balance(t.pool, creatorId)).toBe((10_000 - 1_200) * CREDIT);
    } finally {
      await gw.close();
    }
  });

  it('two callers\' transactions charging two creators in opposite order: one call gets a deadlock (40P01) and undoes only itself (its savepoint); each caller then commits what it holds, and the sums agree', async () => {
    const A = await newCreator(t.pool);
    const B = await newCreator(t.pool);
    const c1 = await t.connect();
    const c2 = await t.connect();
    const ch = (c: pg.Client, creatorId: string) => charge(c, { creatorId, projectId: project(), kind: 'model', providerCostUsdMicros: 500, idempotencyKey: key() }, { env: env() });
    try {
      await c1.query('begin');
      await c2.query('begin');
      await ch(c1, A.creatorId);
      await ch(c2, B.creatorId);
      // the loser commits as soon as it has its answer, which lets the winner go on
      const run = (c: pg.Client, creatorId: string) => ch(c, creatorId).then(() => 'ok', async (e) => { await c.query('commit'); return e.code; });
      const r = await Promise.all([run(c1, B.creatorId), run(c2, A.creatorId)]);
      expect([...r].sort()).toEqual(['40P01', 'ok']);
      for (const [i, c] of [c1, c2].entries()) if (r[i] === 'ok') await c.query('commit');
      // three charges landed, one per call that answered ok
      expect((await sumOfEntries(t.pool, A.creatorId)) + (await sumOfEntries(t.pool, B.creatorId))).toBe(-3 * CREDIT);
    } finally {
      await c1.end();
      await c2.end();
    }
  });

  it('a caller\'s REPEATABLE READ transaction whose snapshot predates the creator\'s first entry gets a serialization failure on a charge, not a pass on a stale view', async () => {
    const { creatorId } = await newCreator(t.pool);
    const c = await t.connect();
    try {
      await c.query('begin isolation level repeatable read');
      await c.query('select 1'); // snapshot: no lock row, no entries
      await buy(creatorId, 10 * CREDIT); // creates the lock row, committed after the snapshot
      const r = await charge(c, { creatorId, projectId: project(), kind: 'model', providerCostUsdMicros: 500, idempotencyKey: key() }, { env: env() }).then(() => 'ok', (e) => e.code);
      await c.query('rollback');
      expect(r).toBe('40001');
      expect(await balance(t.pool, creatorId)).toBe(10 * CREDIT);
    } finally {
      await c.end();
    }
  });
});

describe('credits second pass: the lock row and its guard', () => {
  it('no API role can bump, reset or create a lock row with another count by an update; authenticated and anon cannot lock it', async () => {
    const { creatorId } = await newCreator(t.pool);
    await buy(creatorId, CREDIT);
    for (const sql of [
      `update credit_accounts set entry_count = entry_count + 1 where creator_id = '${creatorId}'`,
      `update credit_accounts set entry_count = 0 where creator_id = '${creatorId}'`,
      `insert into credit_accounts (creator_id, entry_count) values ('${creatorId}', 0) on conflict (creator_id) do update set entry_count = 0`,
    ]) expect(await codeAs(t, 'service_role', sql), sql).toBe('42501');
    for (const role of ['anon', 'authenticated'] as const) {
      expect(await codeAs(t, role, `select 1 from credit_accounts for update`)).toBe('42501');
      expect(await codeAs(t, role, `lock table credit_accounts in exclusive mode`)).toBe('42501');
      expect(await codeAs(t, role, `lock table credit_entries in exclusive mode`)).toBe('42501');
    }
  });

  it('RISK: the guard lets any trigger at depth 2 raise a count by one: the owner (or any role that may create a trigger) can bump a creator\'s count from a trigger of its own, which only makes writers at REPEATABLE READ retry', async () => {
    const { creatorId } = await newCreator(t.pool);
    await buy(creatorId, CREDIT);
    const c = await t.connect();
    try {
      await c.query('begin');
      await c.query(`create temp table bump (x int)`);
      await c.query(`create function pg_temp.bump() returns trigger language plpgsql as $$ begin update public.credit_accounts set entry_count = entry_count + 1 where creator_id = '${creatorId}'; return new; end $$`);
      await c.query(`create trigger bump before insert on bump for each row execute function pg_temp.bump()`);
      await c.query(`insert into bump values (1)`);
      const { rows } = await c.query(`select entry_count::int as n from credit_accounts where creator_id = $1`, [creatorId]);
      expect(rows[0].n).toBe(2);
      // but not reset it, or move it by more than one, even from a trigger
      await c.query(`create function pg_temp.reset() returns trigger language plpgsql as $$ begin update public.credit_accounts set entry_count = 0 where creator_id = '${creatorId}'; return new; end $$`);
      await c.query(`create trigger reset before update on bump for each row execute function pg_temp.reset()`);
      const r = await c.query(`update bump set x = 2`).then(() => 'ok', (e) => e.code);
      expect(r).toBe('42501');
      await c.query('rollback');
    } finally {
      await c.end();
    }
  });

  it('RISK: service_role may hold the lock rows (FOR UPDATE, LOCK TABLE: it has UPDATE for the insert trigger), and while it does every charge of that creator, model charges included, waits', async () => {
    const { creatorId } = await newCreator(t.pool);
    await buy(creatorId, CREDIT);
    const r = await asRole(t, 'service_role', async (c) => {
      await c.query(`lock table credit_accounts in exclusive mode`);
      const other = await t.connect();
      try {
        await other.query(`set statement_timeout = 300`);
        return await charge(other, { creatorId, projectId: project(), kind: 'model', providerCostUsdMicros: 500, idempotencyKey: key() }, { env: env() }).then(() => 'ok', (e) => e.code);
      } finally {
        await other.end();
      }
    });
    expect(r).toBe('57014'); // statement timeout: the charge waited on the lock
  });
});

describe('credits second pass: the model-call records (charger.ts)', () => {
  it('a closeCall whose commit succeeded but whose answer was lost is retried by the gateway and deducts once; a floor raises exactly one alert', async () => {
    class CommitThenFail extends pg.Pool {
      failures = 0;
      // @ts-expect-error pg's overloads
      connect(cb?: (e: Error | undefined, c: pg.PoolClient | undefined, done: () => void) => void) {
        if (cb) return super.connect((e, c, done) => { if (c) this.wrap(c); cb(e, c, done); });
        return super.connect().then((c) => this.wrap(c));
      }
      wrap(c: pg.PoolClient) {
        const w = c as pg.PoolClient & { __q?: pg.PoolClient['query'] };
        const q = w.__q ?? c.query.bind(c);
        w.__q = q;
        (w as { query: unknown }).query = async (...a: unknown[]) => {
          const r = await (q as (...x: unknown[]) => Promise<unknown>)(...a);
          if (a[0] === 'commit' && this.failures-- > 0) throw new Error('connection lost after commit');
          return r;
        };
        return c;
      }
    }
    const pool = new CommitThenFail({ connectionString: t.url, max: 4 });
    const charger = new CreditsCharger(pool as unknown as ConstructorParameters<typeof CreditsCharger>[0], { env: env() });
    const gw = createGateway({ upstreamBaseUrl: up.url, providerApiKey: 'sk-ant-verify2-money', charger, closeRetryDelaysMs: [5, 5, 5] });
    const url = (await gw.listen(0, '127.0.0.1')).url;
    try {
      const { creatorId } = await newCreator(t.pool);
      await buy(creatorId, 100 * CREDIT);
      const token = gw.issueRunCredential({ creatorId, projectId: project() });
      // exact, once lost; a floor, once lost; a floor whose every answer is lost (then the abandon's too)
      for (const [n, usage] of [[1, SONNET_3000], [1, { ...SONNET_3000, speed: 'fast' }], [100, { ...SONNET_3000, speed: 'fast' }]] as const) {
        up.handle(jsonReply(messageJson('claude-sonnet-5-5', usage)));
        pool.failures = n;
        await send(url, { headers: ANTHROPIC_HEADERS(token), body: requestBody('claude-sonnet-5-5', false) });
        await gw.settled();
      }
      pool.failures = 0;
      const { rows } = await t.pool.query(`select outcome from credit_model_calls where creator_id = $1 order by opened_at, call_id`, [creatorId]);
      expect(rows.map((r) => r.outcome).sort()).toEqual(['charged', 'charged_floor', 'charged_floor']);
      const alerts = await t.pool.query(`select kind from alerts where detail->>'creatorId' = $1`, [creatorId]);
      expect(alerts.rows.map((r) => r.kind)).toEqual(['model_call_floor', 'model_call_floor']);
      expect(await balance(t.pool, creatorId)).toBe((100 - 18) * CREDIT);
    } finally {
      await gw.close();
      await pool.end();
    }
  });

  it('F5, closed in c503753: a call left open by a crash between the reply and the deduction is counted by the health report (raiseOpenModelCalls raises it once; neither is on a timer yet)', async () => {
    const charger = new CreditsCharger(t.pool, { env: env() });
    const dying: Charger = Object.create(charger);
    dying.closeCall = async () => { throw new Error('the process died'); };
    dying.abandonCall = async () => { throw new Error('the process died'); };
    const gw = createGateway({ upstreamBaseUrl: up.url, providerApiKey: 'sk-ant-verify2-money', charger: dying, closeRetryDelaysMs: [1] });
    const url = (await gw.listen(0, '127.0.0.1')).url;
    const { creatorId } = await newCreator(t.pool);
    await buy(creatorId, 10 * CREDIT);
    const token = gw.issueRunCredential({ creatorId, projectId: project() });
    up.handle(jsonReply(messageJson('claude-sonnet-5-5', SONNET_3000)));
    await send(url, { headers: ANTHROPIC_HEADERS(token), body: requestBody('claude-sonnet-5-5', false) });
    await gw.settled();
    await gw.close();
    const later = new Date(Date.now() + 24 * 3600 * 1000);
    const open = (await unsettledModelCalls(t.pool, { openedBefore: later })).filter((c) => c.creatorId === creatorId);
    expect(open).toHaveLength(1);
    // What the team can see without knowing to call unsettledModelCalls: an alert, or the health report.
    const alerts = await t.pool.query(`select kind from alerts where detail->>'callId' = $1`, [open[0].callId]);
    const h = await health(t.pool, { now: later, config: opsTestConfig(), alertDeliveryConfigured: true, tasks: [] });
    expect({ alerts: alerts.rows.length, openInHealth: h.providerCalls.notYetCounted.open + (h.providerCalls.oldestOpen ? 1 : 0) }).not.toEqual({ alerts: 0, openInHealth: 0 });
  });

  it('RISK: a call left open by a crash keeps no measured cost and no provider request id: the team cannot settle it from the record alone', async () => {
    const { creatorId } = await newCreator(t.pool);
    const callId = randomUUID();
    await new CreditsCharger(t.pool, { env: env() }).openCall({ callId, creatorId, projectId: project(), runId: 'r', model: 'claude-sonnet-5-5' });
    const rec = await modelCall(t.pool, callId);
    expect(rec).toMatchObject({ outcome: 'open', costUsdMicros: null, usage: null, providerRequestId: null });
  });

  it('service_role cannot settle an open call with the entry of another call, another creator or another amount: the guard ties the entry to the call (risk e of the second report, closed in c503753)', async () => {
    const A = await newCreator(t.pool);
    const B = await newCreator(t.pool);
    await buy(A.creatorId, 10 * CREDIT);
    const other = await charge(t.pool, { creatorId: B.creatorId, projectId: project(), kind: 'model', providerCostUsdMicros: 1, idempotencyKey: key() }, { env: env() });
    const callId = randomUUID();
    const projectId = project();
    await new CreditsCharger(t.pool, { env: env() }).openCall({ callId, creatorId: A.creatorId, projectId, runId: 'r', model: 'claude-sonnet-5-5' });
    // A's own entry under the call's key but at another cost, and an entry of A's under another key
    const own = await charge(t.pool, { creatorId: A.creatorId, projectId, kind: 'model', providerCostUsdMicros: 7, idempotencyKey: `model_call:${callId}` }, { env: env() });
    const unrelated = await charge(t.pool, { creatorId: A.creatorId, projectId, kind: 'model', providerCostUsdMicros: 999_999, idempotencyKey: key() }, { env: env() });
    for (const [entryId, cost] of [[other.entry.id, 1], [unrelated.entry.id, 999_999], [own.entry.id, 8]] as const) {
      const code = await asRole(t, 'service_role', async (c) =>
        c.query(`update credit_model_calls set outcome = 'charged', cost_usd_micros = $3, entry_id = $2, usage = '{}'::jsonb where call_id = $1`, [callId, entryId, cost]).then(() => 'ok', (e) => e.code));
      expect(code, `entry ${entryId}`).toBe('23514');
    }
    expect((await modelCall(t.pool, callId))!.outcome).toBe('open');
    // the call's own charge at its cost is accepted
    const ok = await asRole(t, 'service_role', async (c) =>
      c.query(`update credit_model_calls set outcome = 'charged', cost_usd_micros = 7, entry_id = $2, usage = '{}'::jsonb where call_id = $1`, [callId, own.entry.id]).then(() => 'ok', (e) => e.code));
    expect(ok).toBe('ok');
  });

  it('a creator reads no model-call record and no alert: the provider cost is not reachable through either; service_role cannot delete or rewrite a settled record', async () => {
    const { creatorId, userId } = await newCreator(t.pool);
    for (const sql of [`select * from credit_model_calls`, `select cost_usd_micros from credit_model_calls`, `select * from alerts`, `select count(*) from credit_model_calls`]) {
      expect(await codeAs(t, 'authenticated', sql, [], userId), sql).toBe('42501');
      expect(await codeAs(t, 'anon', sql), sql).toBe('42501');
    }
    const callId = randomUUID();
    const charger = new CreditsCharger(t.pool, { env: env() });
    await charger.openCall({ callId, creatorId, projectId: project(), runId: 'r', model: 'claude-sonnet-5-5' });
    await charger.closeCall({ callId, costUsdMicros: 0, usage: USAGE(0, 0), providerRequestId: null, confirmed: true });
    for (const sql of [
      `update credit_model_calls set outcome = 'abandoned', reason = 'x' where call_id = '${callId}'`,
      `update credit_model_calls set cost_usd_micros = 5 where call_id = '${callId}'`,
      `delete from credit_model_calls where call_id = '${callId}'`,
      `insert into credit_model_calls (call_id, creator_id, project_id, run_id, model, outcome, settled_at, cost_usd_micros, usage) values (gen_random_uuid(), '${creatorId}', gen_random_uuid(), 'r', 'm', 'charged', now(), 0, '{}')`,
    ]) expect(await codeAs(t, 'service_role', sql), sql).not.toBe('ok');
  });
});

describe('credits second pass: the month\'s turn run late (REQ-MON-14)', () => {
  // Plan credits only (the test grant is 20,000, the cap 5,000): what the amended row says of bought credits is
  // judged in credits-verify-months.
  const grant = (creatorId: string, m: string) => grantPlanCredits(t.pool, { creatorId, billingMonth: m, hasPaidPlan: true }, { env: env() });
  const turn = (creatorId: string, m: string) => rollover(t.pool, { creatorId, billingMonth: m, hasPaidPlan: true }, { env: env() });

  // Re-judged in docs/verification/credits-gateway-3-2026-12-04.md against REQ-MON-14 as amended by DECISIONS-PENDING
  // 84: the cap is applied to the plan credits as they stand when a billing month starts (startBillingMonth: the turn
  // of the month before, then the grant, as one operation); nothing is computed as of a past month's end.
  const start = (creatorId: string, m: string) => startBillingMonth(t.pool, { creatorId, billingMonth: m, hasPaidPlan: true }, { env: env() });

  it('F2, closed in c503753: three billing months started late, in order or out of order, leave what starts on time leave (25,000): no excess is expired twice', async () => {
    const onTime = await newCreator(t.pool);
    for (const m of ['2026-10', '2026-11', '2026-12']) await start(onTime.creatorId, m);
    expect(await balance(t.pool, onTime.creatorId)).toBe(25_000 * CREDIT);
    for (const order of [['2026-10', '2026-11', '2026-12'], ['2026-12', '2026-10', '2026-11'], ['2026-11', '2026-12', '2026-10']]) {
      const late = await newCreator(t.pool);
      for (const m of order) await start(late.creatorId, m);
      for (const m of order) await start(late.creatorId, m); // replays
      expect(await balance(t.pool, late.creatorId), order.join(',')).toBe(25_000 * CREDIT);
      const { rows } = await t.pool.query(`select kind, count(*)::int as n from credit_entries where creator_id = $1 group by 1 order by 1`, [late.creatorId]);
      expect(rows).toEqual([{ kind: 'plan_grant', n: 3 }, { kind: 'rollover_expiry', n: 3 }]);
    }
  });

  it('F2, closed: a month turned late after the next one was granted is refused since 4a63054 (out_of_order, nothing written), so no excess is expired twice; through startBillingMonth the same months, late and out of order, give the on-time result', async () => {
    // Re-judged in docs/verification/credits-gateway-4-2026-12-04.md: the old order (grant, grant, late turn) is now
    // refused at the second grant and at the late turn, which is REQ-MON-14's "trimmed ... and then the new month's
    // plan credits are added, as one operation".
    const { creatorId } = await newCreator(t.pool);
    await grant(creatorId, '2026-10');
    await expect(grant(creatorId, '2026-11')).rejects.toMatchObject({ code: 'out_of_order' });
    await start(creatorId, '2026-11'); // turns October (20,000 -> 5,000), grants November: 25,000
    await start(creatorId, '2026-12'); // 25,000 -> 5,000, then 20,000: 25,000
    await expect(turn(creatorId, '2026-10')).resolves.toMatchObject({ duplicate: true }); // turned already: a replay
    expect(await balance(t.pool, creatorId)).toBe(25_000 * CREDIT);
    const g = await newCreator(t.pool);
    await grant(g.creatorId, '2026-12');
    await expect(turn(g.creatorId, '2026-10')).rejects.toMatchObject({ code: 'out_of_order' }); // a later month granted
    expect(await balance(t.pool, g.creatorId)).toBe(20_000 * CREDIT);
    const other = await newCreator(t.pool);
    await start(other.creatorId, '2026-10');
    await start(other.creatorId, '2026-12');
    await start(other.creatorId, '2026-11');
    expect(await balance(t.pool, other.creatorId)).toBe(25_000 * CREDIT);
  });

  it('a start run twice is a replay; a charge between the month\'s end and a late start is counted, since the cap applies to the balance as it stands', async () => {
    const { creatorId } = await newCreator(t.pool);
    await start(creatorId, '2026-12');
    await charge(t.pool, { creatorId, projectId: project(), kind: 'model', providerCostUsdMicros: 5_000_000, idempotencyKey: key() }, { env: env() }); // 10,000
    const r1 = await start(creatorId, '2027-01'); // 10,000 held -> 5,000, then 20,000
    const r2 = await start(creatorId, '2027-01');
    expect(r1.turn?.expiredMicroCredits).toBe(5_000 * CREDIT);
    expect(r2).toMatchObject({ duplicate: true, turn: null });
    expect(await balance(t.pool, creatorId)).toBe(25_000 * CREDIT);
  });
});
