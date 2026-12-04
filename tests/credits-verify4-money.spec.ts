// Verifier (docs/ORCHESTRATION.md, role 3), fourth pass, 2026-12-04: lib/credits, lib/ops' credit sweeps and the
// credits migration after 4a63054 (a measured cost the database could not take kept and charged later; a purchase past
// its expiry left out of every balance check on the UTC calendar; the sweeps on lib/ops' scheduler; a run credential's
// kind). Report: docs/verification/credits-gateway-4-2026-12-04.md.
//
// FAULT tests fail now and show a row's words broken. RISK tests pass and record behaviour that breaks no row's words
// but that a reader would not expect. The rest pass and record attacks that were refused.
//
// Some tests write entries with a chosen created_at (a purchase bought a year ago): the test database's owner inserts
// them with session_replication_role = replica, which skips the insert trigger that sets created_at to now(). That is
// a test fixture only; no API role can do it. Fixtures record expires_after_months, as lib/credits does.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomUUID } from 'node:crypto';
import { createLedgerTestDb, allAtOnce, newCreator, project, key, env, CREDIT, sumOfEntries, expectedMicroCredits, type LedgerTestDb } from './helpers/credits-db';
import { asRole, codeAs, VirtualClock, taskRuns } from './helpers/ops-db';
import { addMonthsUTC } from './helpers/credits-model';
import {
  balance, balanceParts, canSpend, charge, chargeUpfront, expireDuePurchases, expirePurchases, purchaseCredits, refund,
  startBillingMonth, CreditsCharger, modelCall, raiseOpenModelCalls, settleModelCallByHand, chargePendingModelCalls,
} from '../lib/credits';
import { createScheduler, creditsTasks, loadCreditsTaskConfig, health } from '../lib/ops';
import { createProject } from '../lib/projects';
import { screeningRunId } from '../lib/screening';

let t: LedgerTestDb;
beforeAll(async () => {
  t = await createLedgerTestDb('cverify4money', { poolSize: 40 });
});
afterAll(async () => {
  await t?.drop();
});

const DAY = 86_400_000;
const COVERS = Number(env().CREDIT_COVERS_USD_MICROS);
const USAGE = { model: 'claude-sonnet-5-5', inputTokens: 1000, outputTokens: 100, cacheReadInputTokens: 0, cacheWrite5mInputTokens: 0, cacheWrite1hInputTokens: 0 };
const buy = (creatorId: string, microCredits: number) =>
  purchaseCredits(t.pool, { creatorId, microCredits, hasPaidPlan: true, verified: true, idempotencyKey: key() }, { env: env() });
const give = (creatorId: string, microCredits: number) =>
  refund(t.pool, { creatorId, microCredits, givenBy: 'team', reason: 'test credits', idempotencyKey: key() });

/** A purchase bought at `at`, recording `months` (a test fixture: see the top of this file). Returns its entry id. */
async function boughtAt(creatorId: string, microCredits: number, at: Date, months = 12): Promise<number> {
  const c = await t.connect();
  try {
    await c.query(`set session_replication_role = replica`);
    const { rows } = await c.query(
      `insert into credit_entries (creator_id, kind, micro_credits, idempotency_key, created_at, expires_after_months) values ($1, 'purchase', $2, $3, $4, $5) returning id`,
      [creatorId, microCredits, key('backdated'), at, months],
    );
    return Number(rows[0].id);
  } finally {
    await c.end();
  }
}

/** A call recorded open and then abandoned WITH its measured cost, as the gateway leaves it when closeCall fails every try. */
async function pendingCall(creatorId: string, cost: number, kind: 'model' | 'screening' = 'model'): Promise<string> {
  const charger = new CreditsCharger(t.pool, { env: env() });
  const callId = randomUUID();
  await charger.openCall({ callId, creatorId, projectId: project(), runId: 'run-v4', model: 'claude-sonnet-5-5', kind });
  await charger.abandonCall({ callId, reason: 'the deduction failed every retry', measured: { costUsdMicros: cost, usage: USAGE as never, providerRequestId: 'req_v4', confirmed: true } });
  return callId;
}

const entriesOfCall = async (callId: string) =>
  (await t.pool.query(`select kind, micro_credits::bigint as m, provider_cost_usd_micros::bigint as usd from credit_entries where idempotency_key = $1`, [`model_call:${callId}`])).rows
    .map((r) => ({ kind: r.kind as string, m: Number(r.m), usd: Number(r.usd) }));

// ---------------------------------------------------------------------------------------------------------------
describe('credits fourth pass: a measured cost not yet taken (C3-1 as fixed; REQ-PROD-58, REQ-TECH-70)', () => {
  it('the sweep (twice at once), a late closeCall and settleModelCallByHand at the measured cost, all racing on each of 20 pending calls: exactly one charge per call, at the measured cost; no racer fails with anything but already_settled', async () => {
    const { creatorId } = await newCreator(t.pool);
    await buy(creatorId, 1_000 * CREDIT);
    const costs = Array.from({ length: 20 }, (_, i) => 1_000 + 137 * i);
    const ids = [] as string[];
    for (const c of costs) ids.push(await pendingCall(creatorId, c));
    const charger = new CreditsCharger(t.pool, { env: env() });
    const work: (() => Promise<unknown>)[] = [
      () => chargePendingModelCalls(t.pool, { env: env() }),
      () => chargePendingModelCalls(t.pool, { env: env() }),
      ...ids.flatMap((callId, i) => [
        () => charger.closeCall({ callId, costUsdMicros: costs[i], usage: USAGE as never, providerRequestId: 'req_v4', confirmed: true }),
        () => settleModelCallByHand(t.pool, { callId, costUsdMicros: costs[i], settledBy: 'ops', reason: 'measured cost on the record' }, { env: env() }),
      ]),
    ];
    const results = await allAtOnce(work.length, async (i, ready) => { await ready; return work[i]().then(() => 'ok', (e) => (e as { code?: string }).code ?? String(e)); });
    expect(results.filter((r) => r !== 'ok' && r !== 'already_settled')).toEqual([]);
    for (const [i, callId] of ids.entries()) {
      expect(await entriesOfCall(callId), callId).toEqual([{ kind: 'model', m: -expectedMicroCredits(costs[i], COVERS), usd: costs[i] }]);
      expect(['charged_late', 'charged_by_hand']).toContain((await modelCall(t.pool, callId))?.outcome);
    }
    const due = costs.reduce((s, c) => s + expectedMicroCredits(c, COVERS), 0);
    expect(await balance(t.pool, creatorId, { env: env() })).toBe(1_000 * CREDIT - due);
    // run again, and replayed from the spill file: nothing more
    await chargePendingModelCalls(t.pool, { env: env() });
    for (const [i, callId] of ids.entries()) {
      await charger.closeCall({ callId, costUsdMicros: costs[i], usage: USAGE as never, providerRequestId: 'req_v4', confirmed: true }).catch(() => {});
    }
    expect(await balance(t.pool, creatorId, { env: env() })).toBe(1_000 * CREDIT - due);
  });

  it('the team settles a pending call by hand at another cost while the sweep runs: one charge, at whichever landed first; a late closeCall at the measured cost afterwards is refused already_settled (the gateway then drops it) and deducts nothing', async () => {
    const { creatorId } = await newCreator(t.pool);
    await buy(creatorId, 100 * CREDIT);
    for (let round = 0; round < 10; round++) {
      const callId = await pendingCall(creatorId, 3_000);
      const [, hand] = await Promise.all([
        chargePendingModelCalls(t.pool, { env: env() }),
        settleModelCallByHand(t.pool, { callId, costUsdMicros: 2_000, settledBy: 'ops', reason: 'console says 2,000' }, { env: env() }).then(() => 'ok', (e) => e.code),
      ]);
      const e = await entriesOfCall(callId);
      expect(e).toHaveLength(1);
      const outcome = (await modelCall(t.pool, callId))?.outcome;
      expect(hand === 'ok' ? [outcome, e[0].usd] : [outcome, e[0].usd, hand]).toEqual(hand === 'ok' ? ['charged_by_hand', 2_000] : ['charged_late', 3_000, 'already_settled']);
      const late = await new CreditsCharger(t.pool, { env: env() })
        .closeCall({ callId, costUsdMicros: 3_000, usage: USAGE as never, providerRequestId: 'req_v4', confirmed: true }).then(() => 'ok', (x) => x.code);
      expect(late).toBe(hand === 'ok' ? 'already_settled' : 'ok');
      expect(await entriesOfCall(callId)).toHaveLength(1);
    }
  });

  it('a call left open (the process killed) and settled by hand is never swept; a spill line for it replayed later at the measured cost is refused already_settled, and a line at the hand cost is a replay: one charge', async () => {
    const charger = new CreditsCharger(t.pool, { env: env() });
    const { creatorId } = await newCreator(t.pool);
    await buy(creatorId, 100 * CREDIT);
    const callId = randomUUID();
    await charger.openCall({ callId, creatorId, projectId: project(), runId: 'r', model: 'claude-sonnet-5-5' });
    await settleModelCallByHand(t.pool, { callId, costUsdMicros: 2_500, settledBy: 'ops', reason: 'from the logs' }, { env: env() });
    await chargePendingModelCalls(t.pool, { env: env() });
    await expect(charger.closeCall({ callId, costUsdMicros: 3_000, usage: USAGE as never, providerRequestId: null, confirmed: true })).rejects.toMatchObject({ code: 'already_settled' });
    await expect(charger.abandonCall({ callId, reason: 'late', measured: { costUsdMicros: 3_000, usage: USAGE as never, providerRequestId: null, confirmed: true } })).resolves.toBeUndefined();
    expect(await entriesOfCall(callId)).toEqual([{ kind: 'model', m: -expectedMicroCredits(2_500, COVERS), usd: 2_500 }]);
    expect((await modelCall(t.pool, callId))?.outcome).toBe('charged_by_hand');
  });

  it('a pending charge of a creator in deficit is still taken (a model charge is never refused), and a pending screening call is charged as screening', async () => {
    const { creatorId } = await newCreator(t.pool);
    await charge(t.pool, { creatorId, projectId: project(), kind: 'model', providerCostUsdMicros: 10_000, idempotencyKey: key() }, { env: env() });
    const a = await pendingCall(creatorId, 3_000);
    const s = await pendingCall(creatorId, 1_000, 'screening');
    await chargePendingModelCalls(t.pool, { env: env() });
    expect(await entriesOfCall(a)).toEqual([{ kind: 'model', m: -6 * CREDIT, usd: 3_000 }]);
    expect(await entriesOfCall(s)).toEqual([{ kind: 'screening', m: -2 * CREDIT, usd: 1_000 }]);
    expect(await balance(t.pool, creatorId, { env: env() })).toBe(-28 * CREDIT);
  });

  it('the guard, by direct SQL as each role: authenticated and anon cannot read or change a call; service_role cannot re-cost a pending call, settle it charged_late at another cost or without its entry, reopen it, change its kind, or move a charged_late call again', async () => {
    const { creatorId, userId } = await newCreator(t.pool);
    await buy(creatorId, 100 * CREDIT);
    const p = await pendingCall(creatorId, 3_000);
    const late = await pendingCall(creatorId, 3_000);
    await chargePendingModelCalls(t.pool, { env: env() });
    const p2 = await pendingCall(creatorId, 3_000);
    const nothing = randomUUID();
    const ch = new CreditsCharger(t.pool, { env: env() });
    await ch.openCall({ callId: nothing, creatorId, projectId: project(), runId: 'r', model: 'claude-sonnet-5-5' });
    await ch.abandonCall({ callId: nothing, reason: 'cut before usage' });
    for (const role of ['authenticated', 'anon'] as const) {
      expect(await codeAs(t, role, `select * from credit_model_calls where call_id = $1`, [p2], userId), role).toBe('42501');
      expect(await codeAs(t, role, `update credit_model_calls set outcome = 'charged_by_hand', settled_by = 'me', reason = 'x', cost_usd_micros = 0 where call_id = $1`, [p2], userId), role).toBe('42501');
    }
    const refusedAsService = [
      [`update credit_model_calls set cost_usd_micros = 1 where call_id = $1`, [p2]],
      [`update credit_model_calls set outcome = 'charged_late', cost_usd_micros = 1 where call_id = $1`, [p2]],
      [`update credit_model_calls set outcome = 'charged_late' where call_id = $1`, [p2]],
      [`update credit_model_calls set outcome = 'open', settled_at = null, reason = null where call_id = $1`, [p2]],
      [`update credit_model_calls set kind = 'screening', outcome = 'charged_by_hand', settled_by = 'x', cost_usd_micros = 0 where call_id = $1`, [p2]],
      [`update credit_model_calls set outcome = 'charged_late', cost_usd_micros = 0 where call_id = $1`, [nothing]],
      [`update credit_model_calls set outcome = 'charged_by_hand', settled_by = 'x', cost_usd_micros = 0, entry_id = null where call_id = $1`, [late]],
      [`update credit_model_calls set cost_usd_micros = 0 where call_id = $1`, [late]],
      [`delete from credit_model_calls where call_id = $1`, [p]],
    ] as const;
    for (const [sql, params] of refusedAsService) expect(await codeAs(t, 'service_role', sql, [...params]), sql).not.toBe('ok');
    expect((await modelCall(t.pool, p2))?.outcome).toBe('abandoned');
    // the call's own charge, written by hand at another cost than measured, cannot be named as charged_late
    const own = await charge(t.pool, { creatorId, projectId: (await modelCall(t.pool, p2))!.projectId, kind: 'model', providerCostUsdMicros: 1_000, idempotencyKey: `model_call:${p2}` }, { env: env() });
    expect(await codeAs(t, 'service_role', `update credit_model_calls set outcome = 'charged_late', cost_usd_micros = 1000, entry_id = $2 where call_id = $1`, [p2, own.entry.id])).not.toBe('ok');
    // an open call cannot go to charged_late (only an abandoned one with its measured cost)
    const op = randomUUID();
    await ch.openCall({ callId: op, creatorId, projectId: project(), runId: 'r', model: 'claude-sonnet-5-5' });
    expect(await codeAs(t, 'service_role', `update credit_model_calls set outcome = 'charged_late', settled_at = now(), cost_usd_micros = 0, reason = 'x' where call_id = $1`, [op])).not.toBe('ok');
  });

  it('the guard refuses a settlement naming an entry under the call\'s own key but of another kind (a screening entry for a model call), at the right cost', async () => {
    const { creatorId } = await newCreator(t.pool);
    await buy(creatorId, 100 * CREDIT);
    const ch = new CreditsCharger(t.pool, { env: env() });
    const callId = randomUUID();
    const projectId = project();
    await ch.openCall({ callId, creatorId, projectId, runId: 'r', model: 'claude-sonnet-5-5' });
    const other = await charge(t.pool, { creatorId, projectId, kind: 'screening', providerCostUsdMicros: 3_000, idempotencyKey: `model_call:${callId}` }, { env: env() });
    expect(await codeAs(t, 'service_role', `update credit_model_calls set outcome = 'charged_by_hand', settled_at = now(), settled_by = 'x', reason = 'y', cost_usd_micros = 3000, entry_id = $2 where call_id = $1`, [callId, other.entry.id])).not.toBe('ok');
  });

  it('a late closeCall of a pending call at a cost other than the one measured is refused (already_settled) and deducts nothing; the sweep then takes the measured cost', async () => {
    const { creatorId } = await newCreator(t.pool);
    await buy(creatorId, 100 * CREDIT);
    const p = await pendingCall(creatorId, 3_000);
    await expect(new CreditsCharger(t.pool, { env: env() }).closeCall({ callId: p, costUsdMicros: 9_000, usage: USAGE as never, providerRequestId: null, confirmed: true }))
      .rejects.toMatchObject({ code: 'already_settled' });
    expect(await entriesOfCall(p)).toEqual([]);
    await chargePendingModelCalls(t.pool, { env: env() });
    expect(await entriesOfCall(p)).toEqual([{ kind: 'model', m: -6 * CREDIT, usd: 3_000 }]);
  });

  it('RISK: a pending call whose charge can never be written (its key model_call:<id> already used by another entry, written around lib/credits) fails the sweep every minute for ever, raised only as the task\'s failed heartbeat, and keeps one of the 500 places of every run (oldest first); the other pending calls are still charged', async () => {
    const { creatorId } = await newCreator(t.pool);
    await buy(creatorId, 100 * CREDIT);
    const bad = await pendingCall(creatorId, 3_000);
    const good = await pendingCall(creatorId, 2_000);
    await t.pool.query(
      `insert into credit_entries (creator_id, project_id, kind, micro_credits, provider_cost_usd_micros, credit_covers_usd_micros, credits_per_usd, idempotency_key)
       values ($1, $2, 'model', -2000, 1, 500, 1000, $3)`,
      [creatorId, project(), `model_call:${bad}`],
    );
    const r = await chargePendingModelCalls(t.pool, { env: env() });
    expect(r.failed.map((f) => f.callId)).toContain(bad);
    expect(r.charged.map((c) => c.callId)).toContain(good);
    expect((await chargePendingModelCalls(t.pool, { env: env() })).failed.map((f) => f.callId)).toContain(bad);
    expect((await modelCall(t.pool, bad))?.outcome).toBe('abandoned');
  });

  it('RISK: service_role may still close a pending call by plain SQL with nothing deducted (charged_by_hand at cost 0, as the team\'s hand settlement): the measured cost is then never charged', async () => {
    const { creatorId } = await newCreator(t.pool);
    await buy(creatorId, 100 * CREDIT);
    const p = await pendingCall(creatorId, 3_000);
    expect(await asRole(t, 'service_role', async (c) => {
      await c.query(`update credit_model_calls set outcome = 'charged_by_hand', settled_by = 'someone', reason = 'written off', cost_usd_micros = 0 where call_id = $1`, [p]);
      return 'ok';
    })).toBe('ok');
    // (asRole rolls back; the same as the owner, committed)
    await t.pool.query(`update credit_model_calls set outcome = 'charged_by_hand', settled_by = 'someone', reason = 'written off', cost_usd_micros = 0 where call_id = $1`, [p]);
    await chargePendingModelCalls(t.pool, { env: env() });
    expect(await entriesOfCall(p)).toEqual([]);
    expect(await balance(t.pool, creatorId, { env: env() })).toBe(100 * CREDIT);
  });

  it('RISK: a pending charge is not in the balance until the sweep (up to a minute) or the gateway\'s retry takes it: a creator with 10 credits and 60 credits pending can still send model calls, and ends 50 in deficit though no call was in flight when the next was sent', async () => {
    const { creatorId } = await newCreator(t.pool);
    await buy(creatorId, 10 * CREDIT);
    await pendingCall(creatorId, 30_000); // 60 credits
    expect(await canSpend(t.pool, creatorId, { env: env() })).toBe(true);
    await chargePendingModelCalls(t.pool, { env: env() });
    expect(await balance(t.pool, creatorId, { env: env() })).toBe(-50 * CREDIT);
  });
});

// ---------------------------------------------------------------------------------------------------------------
describe('credits fourth pass: a purchase past its expiry (C3-2 as fixed; REQ-MON-14, REQ-PROD-62)', () => {
  const ZONES = ['UTC', 'Pacific/Honolulu', 'America/New_York', 'Asia/Kolkata', 'Australia/Lord_Howe', 'Pacific/Kiritimati', 'Europe/London', 'America/St_Johns'];
  const CASES: [string, number][] = [
    ['2027-01-31T23:59:59.999Z', 1], ['2027-01-31T23:59:59.999Z', 13], ['2028-02-29T00:00:00.000Z', 12], ['2028-02-29T00:00:00.000Z', 48],
    ['2027-08-31T12:00:00.000Z', 6], ['2027-04-30T23:30:00.000Z', 10], ['2026-10-31T23:30:00.000Z', 1], ['2027-03-28T01:30:00.000Z', 12],
    ['2027-11-07T06:30:00.000Z', 12], ['2027-12-31T23:59:59.000Z', 2],
  ];

  it('the expiry instant equals the UTC calendar (month ends clamp, a leap day, daylight saving) from sessions in eight time zones; nothing expires a millisecond before it, exactly one expiry at it, in every zone', async () => {
    const made: { creatorId: string; at: Date; months: number; id: number }[] = [];
    for (const [iso, months] of CASES) {
      const { creatorId } = await newCreator(t.pool);
      made.push({ creatorId, at: new Date(iso), months, id: await boughtAt(creatorId, 10 * CREDIT, new Date(iso), months) });
    }
    for (const tz of ZONES) {
      const c = await t.connect({ timezone: tz });
      try {
        for (const m of made) {
          const edge = addMonthsUTC(m.at, m.months);
          const ctx = `${tz} ${m.at.toISOString()} +${m.months}`;
          expect((await balanceParts(c, m.creatorId, { env: env() })).purchases[0].expiresAt.toISOString(), ctx).toBe(edge.toISOString());
          expect(await expirePurchases(c, { creatorId: m.creatorId, now: new Date(edge.getTime() - 1) }, { env: env() }), ctx).toEqual([]);
        }
      } finally {
        await c.end();
      }
    }
    // the sweep over every creator, from a session in each zone in turn, in order of the instants: not a millisecond early, once
    made.sort((a, b) => addMonthsUTC(a.at, a.months).getTime() - addMonthsUTC(b.at, b.months).getTime());
    for (const [i, m] of made.entries()) {
      const edge = addMonthsUTC(m.at, m.months);
      const c = await t.connect({ timezone: ZONES[i % ZONES.length] });
      try {
        const mine = async (now: Date) => (await expireDuePurchases(c, { now }, { env: env() })).expired.filter((w) => w.entry.creatorId === m.creatorId && !w.duplicate).map((w) => w.entry.expiresEntryId);
        expect(await mine(new Date(edge.getTime() - 1)), ZONES[i % ZONES.length]).toEqual([]);
        expect(await mine(edge), ZONES[i % ZONES.length]).toEqual([m.id]);
        expect(await expirePurchases(c, { creatorId: m.creatorId, now: new Date(edge.getTime() + 400 * DAY) }, { env: env() })).toEqual([]);
      } finally {
        await c.end();
      }
    }
  });

  it('at the real instant (the database\'s clock), from Honolulu and New York sessions: counted a moment before, left out a moment after by balance, canSpend and balanceParts; the database refuses a direct upfront insert; chargeUpfront expires it first and refuses', async () => {
    const dbNow = async () => (await t.pool.query(`select now() as n`)).rows[0].n as Date;
    const out: Record<string, unknown>[] = [];
    for (const tz of ['Pacific/Honolulu', 'America/New_York']) {
      const { creatorId } = await newCreator(t.pool);
      const edge = new Date((await dbNow()).getTime() + 1_500);
      const at = addMonthsUTC(edge, -12);
      expect(addMonthsUTC(at, 12).getTime()).toBe(edge.getTime()); // no month-end clamp in the way
      await boughtAt(creatorId, 10 * CREDIT, at, 12);
      const c = await t.connect({ timezone: tz });
      try {
        const before = { balance: await balance(c, creatorId, { env: env() }), canSpend: await canSpend(c, creatorId, { env: env() }), bought: (await balanceParts(c, creatorId, { env: env() })).boughtMicroCredits };
        while ((await dbNow()).getTime() < edge.getTime() + 50) await new Promise((r) => setTimeout(r, 100));
        const after = { balance: await balance(c, creatorId, { env: env() }), canSpend: await canSpend(c, creatorId, { env: env() }), bought: (await balanceParts(c, creatorId, { env: env() })).boughtMicroCredits };
        const direct = await codeAs(t, 'service_role', `insert into credit_entries (creator_id, project_id, kind, micro_credits, provider_cost_usd_micros, credit_covers_usd_micros, credits_per_usd, idempotency_key)
          values ($1, $2, 'voice', -1000000, 500, 500, 1000, $3)`, [creatorId, project(), key()]);
        const upfront = await chargeUpfront(c, { creatorId, projectId: project(), kind: 'voice', providerCostUsdMicros: 500, idempotencyKey: key() }, { env: env() });
        out.push({ tz, before, after, direct, upfront: upfront.ok, sum: await sumOfEntries(t.pool, creatorId) });
      } finally {
        await c.end();
      }
    }
    expect(out).toEqual(['Pacific/Honolulu', 'America/New_York'].map((tz) => ({
      tz, before: { balance: 10 * CREDIT, canSpend: true, bought: 10 * CREDIT }, after: { balance: 0, canSpend: false, bought: 0 }, direct: '23514', upfront: false, sum: 0,
    })));
  });

  it('the database\'s own cover check judges the instant on the UTC calendar from a New York session across daylight saving (the wall-clock calendar would put it an hour off): a direct upfront insert just after the instant is refused', async () => {
    const dbNow = async () => (await t.pool.query(`select now() as n`)).rows[0].n as Date;
    const offset = (d: Date) => { const p = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hour: 'numeric', hourCycle: 'h23' }).formatToParts(d); return (Number(p.find((x) => x.type === 'hour')!.value) - d.getUTCHours() + 24) % 24; };
    const edge = new Date((await dbNow()).getTime() + 2_000);
    let months = 1;
    while (months < 12 && offset(addMonthsUTC(edge, -months)) === offset(edge)) months++;
    expect(offset(addMonthsUTC(edge, -months))).not.toBe(offset(edge)); // a purchase made across a daylight-saving change
    const { creatorId } = await newCreator(t.pool);
    await give(creatorId, 50 * CREDIT);
    await boughtAt(creatorId, 10 * CREDIT, addMonthsUTC(edge, -months), months);
    while ((await dbNow()).getTime() < edge.getTime() + 50) await new Promise((r) => setTimeout(r, 100));
    const c = await t.connect({ timezone: 'America/New_York' });
    try {
      await c.query('begin');
      await c.query('set local role service_role');
      const code = await c.query(
        `insert into credit_entries (creator_id, project_id, kind, micro_credits, provider_cost_usd_micros, credit_covers_usd_micros, credits_per_usd, idempotency_key)
         values ($1, $2, 'voice', -1000000, 500, 500, 1000, $3)`, [creatorId, project(), key()],
      ).then(() => 'ok', (e) => `${e.code}:${e.detail}`);
      await c.query('rollback');
      expect(code).toBe('23514:purchase_expiry_due');
      expect(await balance(c, creatorId, { env: env() })).toBe(50 * CREDIT);
    } finally {
      await c.end();
    }
  });

  it('upfront charges fired across the instant from three connections: each that passed started before the instant and drew on the lot; none after; no deficit; the expiry takes exactly what was left', async () => {
    const { creatorId } = await newCreator(t.pool);
    const n0 = (await t.pool.query(`select now() as n`)).rows[0].n as Date;
    const edge = new Date(n0.getTime() + 1_000);
    const lot = await boughtAt(creatorId, 1_000 * CREDIT, addMonthsUTC(edge, -12), 12);
    const stopAt = edge.getTime() + 600;
    const results = await Promise.all([0, 1, 2].map(async () => {
      const got: boolean[] = [];
      while (Date.now() < stopAt) {
        const r = await chargeUpfront(t.pool, { creatorId, projectId: project(), kind: 'voice', providerCostUsdMicros: 250, idempotencyKey: key() }, { env: env() }); // half a credit
        got.push(r.ok);
        await new Promise((x) => setTimeout(x, 15));
      }
      return got;
    }));
    const { rows } = await t.pool.query(`select kind, micro_credits::bigint as m, created_at from credit_entries where creator_id = $1 order by id`, [creatorId]);
    const voices = rows.filter((r) => r.kind === 'voice');
    const expiry = rows.filter((r) => r.kind === 'purchase_expiry');
    const passed = results.flat().filter(Boolean).length;
    expect(passed).toBe(voices.length);
    expect(passed).toBeGreaterThan(0);
    expect(results.flat().length).toBeGreaterThan(passed); // some ran after the instant and were refused
    expect(voices.filter((v) => (v.created_at as Date).getTime() >= edge.getTime())).toEqual([]);
    expect(expiry.map((e) => Number(e.m))).toEqual([voices.length * CREDIT / 2 - 1_000 * CREDIT]);
    const parts = await balanceParts(t.pool, creatorId, { env: env() });
    expect({ deficit: parts.deficitMicroCredits, balance: parts.balanceMicroCredits, lot: parts.purchases.find((l) => l.purchaseEntryId === lot)?.remaining }).toEqual({ deficit: 0, balance: 0, lot: 0 });
  });

  // Rewritten in the fix-rounds pass: this was a RISK (the view a plain sum, showing the lot until the sweep); fe411a6
  // made the view leave the lot out at read time (credits_read.due_unexpired), as the fourth report asked.
  it('the credit_balances view, which a creator\'s own client reads, leaves out a purchase past its expiry before the sweep writes the expiry, as every check does (the fourth pass\'s RISK, closed in fe411a6)', async () => {
    const { creatorId, userId } = await newCreator(t.pool);
    await boughtAt(creatorId, 100 * CREDIT, new Date(Date.now() - 400 * DAY), 12);
    const seen = () => asRole(t, 'authenticated', async (c) => Number((await c.query(`select micro_credits from credit_balances where creator_id = $1`, [creatorId])).rows[0]?.micro_credits ?? 0), userId);
    expect({ view: await seen(), balance: await balance(t.pool, creatorId, { env: env() }) }).toEqual({ view: 0, balance: 0 });
    await expireDuePurchases(t.pool, {}, { env: env() });
    expect(await seen()).toBe(0);
  });
});

// ---------------------------------------------------------------------------------------------------------------
describe('credits fourth pass: the sweeps on lib/ops\' scheduler', () => {
  it('one task failing every run (the credits settings missing from the scheduler\'s environment) stops neither the other two nor the scheduler; its heartbeat records the failure and the next run takes the charge once the settings are back', async () => {
    const { creatorId } = await newCreator(t.pool);
    await buy(creatorId, 100 * CREDIT);
    const p = await pendingCall(creatorId, 3_000);
    const due = await newCreator(t.pool);
    const lotId = await boughtAt(due.creatorId, 5 * CREDIT, new Date(Date.now() - 400 * DAY), 12);
    const open = randomUUID();
    await new CreditsCharger(t.pool, { env: env() }).openCall({ callId: open, creatorId, projectId: project(), runId: 'r', model: 'claude-sonnet-5-5' });
    await t.pool.query(`alter table credit_model_calls disable trigger user`);
    try {
      await t.pool.query(`update credit_model_calls set opened_at = now() - interval '3 hours' where call_id = $1`, [open]);
    } finally {
      await t.pool.query(`alter table credit_model_calls enable trigger user`);
    }
    const broken = { ...env(), CREDIT_COVERS_USD_MICROS: undefined };
    const clock = new VirtualClock(new Date());
    const ac = new AbortController();
    const s = createScheduler(t.pool, creditsTasks(t.pool, { env: broken, config: loadCreditsTaskConfig({}) }), { clock, signal: ac.signal, timeoutSeconds: 30, schedulerId: 'v4-broken' });
    const first = await s.tick();
    const byTask = Object.fromEntries(first.map((r) => [r.task, r.outcome]));
    expect(byTask).toEqual({ charge_pending_model_calls: 'error', expire_due_purchases: 'ok', raise_open_model_calls: 'ok' });
    expect(await entriesOfCall(p)).toEqual([]);
    const { rows } = await t.pool.query(`select count(*)::int as n from credit_entries where expires_entry_id = $1`, [lotId]);
    expect(rows[0].n).toBe(1);
    const alerts = await t.pool.query(`select count(*)::int as n from alerts where kind = 'model_call_open' and detail->>'callId' = $1`, [open]);
    expect(alerts.rows[0].n).toBe(1);
    clock.advance(61);
    expect((await s.tick()).map((r) => r.task)).toContain('charge_pending_model_calls');
    const good = createScheduler(t.pool, creditsTasks(t.pool, { env: env(), config: loadCreditsTaskConfig({}) }), { clock, signal: ac.signal, timeoutSeconds: 30, schedulerId: 'v4-good' });
    clock.advance(400);
    const r = await good.tick();
    // (its outcome is 'error' while another test's stuck pending call is in this database: see the RISK above)
    expect(r.find((x) => x.task === 'charge_pending_model_calls')?.outcome).toMatch(/^(ok|error)$/);
    expect(await entriesOfCall(p)).toEqual([{ kind: 'model', m: -6 * CREDIT, usd: 3_000 }]);
    const runs = (await taskRuns(t.pool)).filter((x) => x.scheduler_id.startsWith('v4-'));
    expect(runs.filter((x) => x.task === 'charge_pending_model_calls' && !x.ok).length).toBeGreaterThanOrEqual(2);
  });

  it('RISK: the health report\'s default task list is the three ops tasks only: a credit sweep that never runs is not flagged task_overdue (only a pending charge older than two minutes and a stale open call are flagged); and no process in the repository starts a scheduler (creditsTasks, like opsTasks, is called only by tests)', async () => {
    const h = await health(t.pool);
    const names = h.scheduler.map((x) => x.task);
    expect(names).not.toContain('expire_due_purchases');
    expect(names).not.toContain('charge_pending_model_calls');
    const withThem = await health(t.pool, { tasks: creditsTasks(t.pool, { env: env(), config: loadCreditsTaskConfig({}) }).map((x) => ({ name: x.name, intervalSeconds: x.intervalSeconds })) });
    expect(withThem.scheduler.map((x) => x.task).sort()).toEqual(['charge_pending_model_calls', 'expire_due_purchases', 'raise_open_model_calls']);
  });
});

// ---------------------------------------------------------------------------------------------------------------
describe('credits fourth pass: large histories (timings)', () => {
  async function bulk(creatorId: string, n: number) {
    const c = await t.connect();
    try {
      await c.query(`set session_replication_role = replica`);
      await c.query(
        `insert into credit_entries (creator_id, project_id, kind, micro_credits, provider_cost_usd_micros, credit_covers_usd_micros, credits_per_usd, idempotency_key)
         select $1::uuid, gen_random_uuid(), 'model', -2000, 1, 500, 1000, 'bulk-' || $1::text || '-' || g from generate_series(1, $2::int) g`,
        [creatorId, n],
      );
    } finally {
      await c.end();
    }
    await t.pool.query(`analyze credit_entries`);
  }
  const time = async (f: () => Promise<unknown>, reps = 5) => {
    const xs: number[] = [];
    for (let i = 0; i < reps; i++) { const s = performance.now(); await f(); xs.push(performance.now() - s); }
    xs.sort((a, b) => a - b);
    return Math.round(xs[Math.floor(xs.length / 2)] * 10) / 10;
  };

  it('RISK (measured): a charge, an upfront charge and the balance check at 10,000 and 100,000 entries, with and without a purchase past its expiry and not yet swept; the sweep over 2,000 creators; the pending-charge sweep over 500 calls', async () => {
    const report: Record<string, Record<string, number>> = {};
    for (const n of [10_000, 100_000]) {
      const { creatorId } = await newCreator(t.pool);
      await buy(creatorId, 10_000_000 * CREDIT);
      await bulk(creatorId, n);
      const ch = new CreditsCharger(t.pool, { env: env() });
      const r: Record<string, number> = {};
      r.charge = await time(() => charge(t.pool, { creatorId, projectId: project(), kind: 'model', providerCostUsdMicros: 500, idempotencyKey: key() }, { env: env() }));
      r.gatewayCall = await time(async () => {
        const callId = randomUUID();
        await ch.canSpend(creatorId);
        await ch.openCall({ callId, creatorId, projectId: project(), runId: 'r', model: 'claude-sonnet-5-5' });
        await ch.closeCall({ callId, costUsdMicros: 3_000, usage: USAGE as never, providerRequestId: null, confirmed: true });
      });
      r.canSpend = await time(() => canSpend(t.pool, creatorId, { env: env() }));
      r.upfront = await time(() => chargeUpfront(t.pool, { creatorId, projectId: project(), kind: 'voice', providerCostUsdMicros: 500, idempotencyKey: key() }, { env: env() }));
      r.balanceParts = await time(() => balanceParts(t.pool, creatorId, { env: env() }), 3);
      r.startBillingMonth = await time(() => startBillingMonth(t.pool, { creatorId, billingMonth: '2027-01', hasPaidPlan: true }, { env: env() }), 1);
      // a purchase past its expiry and not yet swept: every balance check reads the whole history
      await boughtAt(creatorId, 5 * CREDIT, new Date(Date.now() - 400 * DAY), 12);
      r.canSpendWhileDue = await time(() => canSpend(t.pool, creatorId, { env: env() }), 3);
      r.gatewayCallWhileDue = await time(async () => {
        const callId = randomUUID();
        await ch.canSpend(creatorId);
        await ch.openCall({ callId, creatorId, projectId: project(), runId: 'r', model: 'claude-sonnet-5-5' });
        await ch.closeCall({ callId, costUsdMicros: 3_000, usage: USAGE as never, providerRequestId: null, confirmed: true });
      }, 3);
      r.upfrontExpiringFirst = await time(() => chargeUpfront(t.pool, { creatorId, projectId: project(), kind: 'voice', providerCostUsdMicros: 500, idempotencyKey: key() }, { env: env() }), 1);
      r.canSpendAfterExpiry = await time(() => canSpend(t.pool, creatorId, { env: env() }));
      report[`entries_${n}`] = r;
    }
    // 2,000 creators each with one purchase past its expiry
    const creators: string[] = [];
    for (let i = 0; i < 2_000; i++) creators.push((await newCreator(t.pool)).creatorId);
    const c = await t.connect();
    try {
      await c.query(`set session_replication_role = replica`);
      await c.query(
        `insert into credit_entries (creator_id, kind, micro_credits, idempotency_key, created_at, expires_after_months)
         select x, 'purchase', 1000000, 'bulk-p-' || x::text, now() - interval '400 days', 12 from unnest($1::uuid[]) x`,
        [creators],
      );
    } finally {
      await c.end();
    }
    const s0 = performance.now();
    const swept = await expireDuePurchases(t.pool, {}, { env: env() });
    const sweepMs = Math.round(performance.now() - s0);
    expect(swept.creators).toBeGreaterThanOrEqual(2_000);
    // 500 pending charges
    const { creatorId } = await newCreator(t.pool);
    await buy(creatorId, 10_000 * CREDIT);
    for (let i = 0; i < 500; i++) await pendingCall(creatorId, 100);
    const s1 = performance.now();
    const pend = await chargePendingModelCalls(t.pool, { env: env() });
    const pendingMs = Math.round(performance.now() - s1);
    // a run takes at most 500, oldest first; calls stuck from earlier tests in this database (the RISK above) take
    // places in it, so the last of these may wait for the next run
    expect(pend.charged.length).toBeGreaterThanOrEqual(490);
    await chargePendingModelCalls(t.pool, { env: env() });
    const left = await t.pool.query(`select count(*)::int as n from credit_model_calls where creator_id = $1 and outcome = 'abandoned'`, [creatorId]);
    expect(left.rows[0].n).toBe(0);
    report.sweeps = { expireDuePurchases_2000_creators: sweepMs, chargePendingModelCalls_500: pendingMs };
    console.log('credits fourth pass timings (ms, median):', JSON.stringify(report));
    expect(report.entries_100000.charge).toBeLessThan(200);
    expect(report.entries_100000.canSpend).toBeLessThan(500);
  }, 600_000);
});

// ---------------------------------------------------------------------------------------------------------------
// Rewritten in the fix-rounds pass (docs/verification/fix-rounds-2026-12-04.md): 99ebcac removed lib/screening's
// ScreeningCharger and its table on purpose; the screener's run credential now carries kind 'screening' and lib/credits'
// CreditsCharger records and charges it. These tests attack that path: the two FAULTs above it (C4-1, C4-2) asked that a
// screening call abandoned with its measured cost end up charged exactly once, and that an open one be raised.
describe('credits: the screener\'s calls on lib/credits\' charger, kind screening (C4-1 and C4-2 as fixed in 99ebcac)', () => {
  async function screeningCall() {
    const { creatorId } = await newCreator(t.pool);
    await buy(creatorId, 100 * CREDIT);
    const { projectId } = await createProject(t.pool, { creatorId });
    const charger = new CreditsCharger(t.pool, { env: env() });
    const callId = randomUUID();
    await charger.openCall({ callId, creatorId, projectId, runId: screeningRunId(randomUUID(), 1), model: 'claude-haiku-5-5', kind: 'screening' });
    return { creatorId, projectId, callId, charger };
  }

  it('a screening call abandoned with its measured cost is charged exactly once, as screening and naming its project, whichever of two sweeps, a late closeCall from a restarted charger and a hand settlement at the same cost lands first; nothing else succeeds', async () => {
    for (let round = 0; round < 5; round++) {
      const { creatorId, projectId, callId, charger } = await screeningCall();
      await charger.abandonCall({ callId, reason: 'the deduction failed every retry', measured: { costUsdMicros: 3_000, usage: USAGE as never, providerRequestId: 'req_s', confirmed: true } });
      const restarted = new CreditsCharger(t.pool, { env: env() });
      const work: (() => Promise<unknown>)[] = [
        () => chargePendingModelCalls(t.pool, { env: env() }),
        () => chargePendingModelCalls(t.pool, { env: env() }),
        () => restarted.closeCall({ callId, costUsdMicros: 3_000, usage: USAGE as never, providerRequestId: 'req_s', confirmed: true }),
        () => settleModelCallByHand(t.pool, { callId, costUsdMicros: 3_000, settledBy: 'ops', reason: 'measured cost on the record' }, { env: env() }),
      ];
      const results = await allAtOnce(work.length, async (i, ready) => { await ready; return work[i]().then(() => 'ok', (e: { code?: string }) => e?.code ?? String(e)); });
      expect(results.filter((r) => r !== 'ok' && r !== 'already_settled')).toEqual([]);
      const rows = (await t.pool.query(`select kind, project_id, micro_credits::bigint::text as m, provider_cost_usd_micros::bigint::text as usd from credit_entries where idempotency_key = $1`, [`model_call:${callId}`])).rows;
      expect(rows).toEqual([{ kind: 'screening', project_id: projectId, m: String(-expectedMicroCredits(3_000, COVERS)), usd: '3000' }]);
      expect(await balance(t.pool, creatorId, { env: env() })).toBe(100 * CREDIT - expectedMicroCredits(3_000, COVERS));
      expect(['charged_late', 'charged_by_hand']).toContain((await modelCall(t.pool, callId))?.outcome);
      // a second late close at another cost is refused, nothing more taken
      const again = await restarted.closeCall({ callId, costUsdMicros: 9_000, usage: USAGE as never, providerRequestId: 'req_s', confirmed: true }).then(() => 'ok', (e: { code?: string }) => e?.code ?? String(e));
      expect(again).not.toBe('ok');
      expect(await balance(t.pool, creatorId, { env: env() })).toBe(100 * CREDIT - expectedMicroCredits(3_000, COVERS));
    }
  });

  it('a screening call left open (the gateway killed between the reply and the charge) is raised by raiseOpenModelCalls once it is older than OPEN_MODEL_CALL_ALERT_MINUTES, and counted stale by the health report; a settlement replayed after a restart charges it once as screening', async () => {
    const { creatorId, projectId, callId } = await screeningCall();
    const later = new Date(Date.now() + 3 * 3_600_000);
    const raised = await raiseOpenModelCalls(t.pool, { now: later, env: env() });
    const alerts = (await t.pool.query(`select count(*)::int as n from alerts where detail::text like '%' || $1 || '%'`, [callId])).rows[0].n;
    expect(raised.some((a) => a.callId === callId) || alerts > 0).toBe(true);
    const h = await health(t.pool, { now: later });
    expect(h.providerCalls.modelCalls.staleOpen).toBeGreaterThanOrEqual(1);
    const restarted = new CreditsCharger(t.pool, { env: env() });
    await restarted.closeCall({ callId, costUsdMicros: 3_000, usage: USAGE as never, providerRequestId: 'req_s', confirmed: true });
    await restarted.closeCall({ callId, costUsdMicros: 3_000, usage: USAGE as never, providerRequestId: 'req_s', confirmed: true });
    const rows = (await t.pool.query(`select kind, project_id from credit_entries where idempotency_key = $1`, [`model_call:${callId}`])).rows;
    expect(rows).toEqual([{ kind: 'screening', project_id: projectId }]);
    expect(await balance(t.pool, creatorId, { env: env() })).toBe(100 * CREDIT - expectedMicroCredits(3_000, COVERS));
  });
});
