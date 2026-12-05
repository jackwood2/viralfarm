// REQ-PROD-58: ViralFarm absorbs no provider cost: whenever a provider is paid for a creator's work, that
// creator's balance is deducted. Here, the model-call half: the real gateway (lib/gateway) in front of the stand-in
// provider (tests/helpers/gateway.ts), charging the real credit balance (lib/credits/charger.ts) on Postgres.
//
// What this proves: each call is recorded before it is forwarded; the balance falls by exactly the priced cost
// after each reply, streamed or not; the call that takes the balance below zero completes and leaves a deficit;
// the next is refused with the 402 and nothing is forwarded; a purchase fills the deficit first and calls pass
// again; a reply whose usage cannot be priced exactly deducts its floor and is raised to the team; a call whose
// reply never arrives is raised with nothing deducted; a crash between the reply and the deduction leaves the
// open-call record for the team to find.
//
// What it does not prove: the voice, the renderer, the screening call, or work lost to a worker crash (the other
// halves of REQ-PROD-58; none is built), or anything against the real provider.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createLedgerTestDb, newCreator, project, key, env, CREDIT, sumOfEntries, type LedgerTestDb } from './helpers/credits-db';
import { startUpstream, send, jsonReply, sseReply, messageJson, wireUsage, sseEvents, ANTHROPIC_HEADERS, requestBody, type Upstream } from './helpers/gateway';
import { createGateway, type Gateway, type Charger } from '../lib/gateway';
import pg from 'pg';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  CreditsCharger, balance, purchaseCredits, unsettledModelCalls, modelCall, raiseOpenModelCalls, settleModelCallByHand,
  chargePendingModelCalls, chargePendingCalls,
} from '../lib/credits';
import { health, createScheduler, creditsTasks, loadCreditsTaskConfig } from '../lib/ops';
import { opsTestConfig, taskRuns, VirtualClock } from './helpers/ops-db';

const KEY = 'sk-ant-test-provider-key-58';
let t: LedgerTestDb;
let up: Upstream;
let gw: Gateway;
let url: string;
let charger: CreditsCharger;

beforeAll(async () => {
  t = await createLedgerTestDb('cprod58');
  up = await startUpstream();
  charger = new CreditsCharger(t.pool, { env: env() });
  gw = createGateway({ upstreamBaseUrl: up.url, providerApiKey: KEY, charger, closeRetryDelaysMs: [5, 5] });
  url = (await gw.listen(0, '127.0.0.1')).url;
});
afterAll(async () => {
  await gw?.close();
  await up?.close();
  await t?.drop();
});

const buy = (creatorId: string, microCredits: number) =>
  purchaseCredits(t.pool, { creatorId, microCredits, hasPaidPlan: true, verified: true, idempotencyKey: key() });

/** The test settings: a credit covers 500 millionths of a dollar, so 3,000 millionths is 6 credits. */
const SONNET_3000 = wireUsage({ input: 1000, output: 100 }); // Sonnet 5.5: 1000 x 2 + 100 x 10 = 3,000 millionths of a dollar

async function callsOf(creatorId: string) {
  const { rows } = await t.pool.query(`select call_id, outcome, cost_usd_micros::int as cost, entry_id, run_id, model, reason from credit_model_calls where creator_id = $1 order by opened_at, call_id`, [creatorId]);
  return rows;
}
async function alertsFor(creatorId: string) {
  const { rows } = await t.pool.query(`select kind, detail from alerts where detail->>'creatorId' = $1 order by id`, [creatorId]);
  return rows as { kind: string; detail: Record<string, unknown> }[];
}

describe('REQ-PROD-58 every model call is deducted from its creator, through the gateway, on the real balance', () => {
  it('recorded before forwarding; deducted by exactly the priced cost; a deficit from the call in flight; then 402; a purchase fills the deficit first and calls pass again', async () => {
    const { creatorId } = await newCreator(t.pool);
    const projectId = project();
    await buy(creatorId, 10 * CREDIT);
    const token = gw.issueRunCredential({ creatorId, projectId, runId: 'run-58-a' });

    // 1. A plain reply. What the database holds at the moment the provider is reached is captured.
    let atForwarding: unknown[] = [];
    up.handle(async (req, res) => {
      atForwarding = (await t.pool.query(`select creator_id, project_id, run_id, model, outcome from credit_model_calls where creator_id = $1`, [creatorId])).rows;
      jsonReply(messageJson('claude-sonnet-5-5', SONNET_3000))(req, res);
    });
    expect((await send(url, { headers: ANTHROPIC_HEADERS(token), body: requestBody('claude-sonnet-5-5', false) })).status).toBe(200);
    await gw.settled();
    expect(atForwarding).toEqual([{ creator_id: creatorId, project_id: projectId, run_id: 'run-58-a', model: 'claude-sonnet-5-5', outcome: 'open' }]);
    expect(await balance(t.pool, creatorId)).toBe(4 * CREDIT);

    // 2. A streamed reply that costs more than is left: it completes, and leaves a deficit.
    up.handle(sseReply(sseEvents('claude-sonnet-5-5', { ...SONNET_3000, output_tokens: 1 }, 100).map((e) => Buffer.from(e))));
    expect((await send(url, { headers: ANTHROPIC_HEADERS(token), body: requestBody('claude-sonnet-5-5', true) })).status).toBe(200);
    await gw.settled();
    expect(await balance(t.pool, creatorId)).toBe(-2 * CREDIT);

    // 3. At a deficit the next call is refused with the 402, and nothing is forwarded or recorded.
    const forwardedBefore = up.requests.length;
    const refused = await send(url, { headers: ANTHROPIC_HEADERS(token), body: requestBody('claude-sonnet-5-5', false) });
    expect(refused.status).toBe(402);
    expect(JSON.parse(refused.body.toString())).toMatchObject({ error: { type: 'billing_error' } });
    expect(up.requests.length).toBe(forwardedBefore);
    expect(await callsOf(creatorId)).toHaveLength(2);

    // 4. A purchase fills the deficit first; calls pass again.
    await buy(creatorId, 5 * CREDIT);
    expect(await balance(t.pool, creatorId)).toBe(3 * CREDIT);
    up.handle(jsonReply(messageJson('claude-sonnet-5-5', SONNET_3000)));
    expect((await send(url, { headers: ANTHROPIC_HEADERS(token), body: requestBody('claude-sonnet-5-5', false) })).status).toBe(200);
    await gw.settled();
    expect(await balance(t.pool, creatorId)).toBe(-3 * CREDIT);
    expect(await sumOfEntries(t.pool, creatorId)).toBe(-3 * CREDIT);

    // Each call is a settled record tied to its charge, and each charge records the provider cost and names the project.
    const calls = await callsOf(creatorId);
    expect(calls.map((c) => [c.outcome, c.cost, c.run_id])).toEqual([['charged', 3000, 'run-58-a'], ['charged', 3000, 'run-58-a'], ['charged', 3000, 'run-58-a']]);
    const { rows: entries } = await t.pool.query(`select id, kind, project_id, micro_credits::int as mc, provider_cost_usd_micros::int as cost, idempotency_key from credit_entries where creator_id = $1 and kind = 'model' order by id`, [creatorId]);
    expect(entries.map((e) => [e.kind, e.project_id, e.mc, e.cost])).toEqual(Array(3).fill(['model', projectId, -6 * CREDIT, 3000]));
    expect(entries.map((e) => String(e.id)).sort()).toEqual(calls.map((c) => String(c.entry_id)).sort());
    expect(entries.map((e) => e.idempotency_key).sort()).toEqual(calls.map((c) => `model_call:${c.call_id}`).sort());
    expect(await alertsFor(creatorId)).toEqual([]);
    gw.endRun(token);
  });

  it('a reply whose usage cannot be priced exactly deducts its floor (never zero), is raised to the team, and the creator at zero is stopped by the next check', async () => {
    const { creatorId } = await newCreator(t.pool);
    await buy(creatorId, 1 * CREDIT);
    const token = gw.issueRunCredential({ creatorId, projectId: project() });
    up.handle(jsonReply(messageJson('claude-sonnet-5-5', { ...SONNET_3000, speed: 'fast' })));
    expect((await send(url, { headers: ANTHROPIC_HEADERS(token), body: requestBody('claude-sonnet-5-5', false) })).status).toBe(200);
    await gw.settled();
    expect(await balance(t.pool, creatorId)).toBe(1 * CREDIT - 6 * CREDIT);
    const [call] = await callsOf(creatorId);
    expect(call).toMatchObject({ outcome: 'charged_floor', cost: 3000 });
    expect(call.reason).toContain('speed');
    const alerts = await alertsFor(creatorId);
    expect(alerts.map((a) => a.kind)).toEqual(['model_call_floor']);
    expect(alerts[0].detail).toMatchObject({ callId: call.call_id, costUsdMicros: 3000, model: 'claude-sonnet-5-5' });
    expect((await send(url, { headers: ANTHROPIC_HEADERS(token), body: requestBody('claude-sonnet-5-5', false) })).status).toBe(402);
    gw.endRun(token);
  });

  it('a request asking for what has no price is refused before anything is recorded: no row, no charge', async () => {
    const { creatorId } = await newCreator(t.pool);
    await buy(creatorId, 10 * CREDIT);
    const token = gw.issueRunCredential({ creatorId, projectId: project() });
    const forwardedBefore = up.requests.length;
    const r = await send(url, { headers: ANTHROPIC_HEADERS(token), body: JSON.stringify({ model: 'claude-opus-5-5', max_tokens: 10, speed: 'fast', messages: [{ role: 'user', content: 'x' }] }) });
    expect(r.status).toBe(400);
    expect(up.requests.length).toBe(forwardedBefore);
    expect(await callsOf(creatorId)).toEqual([]);
    expect(await balance(t.pool, creatorId)).toBe(10 * CREDIT);
    gw.endRun(token);
  });

  it('a stream cut off by the provider is abandoned and raised: nothing deducted, the record says why', async () => {
    const { creatorId } = await newCreator(t.pool);
    await buy(creatorId, 10 * CREDIT);
    const token = gw.issueRunCredential({ creatorId, projectId: project() });
    const events = sseEvents('claude-sonnet-5-5', { ...SONNET_3000, output_tokens: 1 }, 100);
    up.handle(sseReply(events.slice(0, 3).map((e) => Buffer.from(e)), { endWith: 'destroy' }));
    await send(url, { headers: ANTHROPIC_HEADERS(token), body: requestBody('claude-sonnet-5-5', true) });
    await gw.settled();
    expect(await balance(t.pool, creatorId)).toBe(10 * CREDIT);
    const [call] = await callsOf(creatorId);
    expect(call).toMatchObject({ outcome: 'abandoned', entry_id: null });
    expect(call.reason).toContain('dropped');
    expect((await alertsFor(creatorId)).map((a) => a.kind)).toEqual(['model_call_abandoned']);
    gw.endRun(token);
  });

  it('a deduction that fails once is retried and charged once; one that fails every time is abandoned with the measured cost on the record', async () => {
    const { creatorId } = await newCreator(t.pool);
    await buy(creatorId, 10 * CREDIT);
    const flaky: Charger = Object.create(charger);
    let n = 0;
    flaky.closeCall = async (c) => { if (++n === 1) throw new Error('connection reset'); return charger.closeCall(c); };
    const g = createGateway({ upstreamBaseUrl: up.url, providerApiKey: KEY, charger: flaky, closeRetryDelaysMs: [5, 5, 5] });
    const gurl = (await g.listen(0, '127.0.0.1')).url;
    const token = g.issueRunCredential({ creatorId, projectId: project() });
    up.handle(jsonReply(messageJson('claude-sonnet-5-5', SONNET_3000)));
    await send(gurl, { headers: ANTHROPIC_HEADERS(token), body: requestBody('claude-sonnet-5-5', false) });
    await g.settled();
    expect(await balance(t.pool, creatorId)).toBe(4 * CREDIT);

    flaky.closeCall = async () => { throw new Error('database unreachable'); };
    await send(gurl, { headers: ANTHROPIC_HEADERS(token), body: requestBody('claude-sonnet-5-5', false) });
    await g.settled();
    await g.close();
    expect(await balance(t.pool, creatorId)).toBe(4 * CREDIT);
    const calls = await callsOf(creatorId);
    expect(calls.map((c) => [c.outcome, c.cost])).toEqual([['charged', 3000], ['abandoned', 3000]]);
    const rec = await modelCall(t.pool, calls[1].call_id);
    expect(rec?.usage).toMatchObject({ inputTokens: 1000, outputTokens: 100 });
    expect(rec?.reason).toContain('deduction failed 4 times');
  });

  it('closeCall is idempotent: the same settlement again changes nothing; a different one is refused', async () => {
    const { creatorId } = await newCreator(t.pool);
    await buy(creatorId, 10 * CREDIT);
    const callId = (await import('node:crypto')).randomUUID();
    await charger.openCall({ callId, creatorId, projectId: project(), runId: 'r', model: 'claude-sonnet-5-5' });
    const usage = { model: 'claude-sonnet-5-5', inputTokens: 1000, outputTokens: 100, cacheReadInputTokens: 0, cacheWrite5mInputTokens: 0, cacheWrite1hInputTokens: 0 };
    const close = { callId, costUsdMicros: 3000, usage, providerRequestId: 'req_1', confirmed: true as const };
    await charger.closeCall(close);
    await charger.closeCall(close);
    expect(await balance(t.pool, creatorId)).toBe(4 * CREDIT);
    await expect(charger.closeCall({ ...close, costUsdMicros: 1 })).rejects.toMatchObject({ code: 'already_settled' });
    await charger.abandonCall({ callId, reason: 'late' }); // a settled call is left as it is
    expect((await modelCall(t.pool, callId))?.outcome).toBe('charged');
    // the record cannot be rewritten or removed by hand
    await expect(t.pool.query(`update credit_model_calls set cost_usd_micros = 0 where call_id = $1`, [callId])).rejects.toMatchObject({ code: '42501' });
    await expect(t.pool.query(`delete from credit_model_calls where call_id = $1`, [callId])).rejects.toMatchObject({ code: '42501' });
  });

  it('a crash between the provider\'s reply and the deduction leaves the open-call record, found by the team, and nothing deducted', async () => {
    const { creatorId } = await newCreator(t.pool);
    const projectId = project();
    await buy(creatorId, 10 * CREDIT);
    // The process "dies" after the reply: neither the deduction nor the abandonment ever reaches the database.
    const dying: Charger = Object.create(charger);
    dying.closeCall = async () => { throw new Error('the process died'); };
    dying.abandonCall = async () => { throw new Error('the process died'); };
    const g = createGateway({ upstreamBaseUrl: up.url, providerApiKey: KEY, charger: dying, closeRetryDelaysMs: [1] });
    const gurl = (await g.listen(0, '127.0.0.1')).url;
    const token = g.issueRunCredential({ creatorId, projectId, runId: 'run-crash' });
    up.handle(jsonReply(messageJson('claude-sonnet-5-5', SONNET_3000)));
    const before = new Date(Date.now() - 1000);
    expect((await send(gurl, { headers: ANTHROPIC_HEADERS(token), body: requestBody('claude-sonnet-5-5', false) })).status).toBe(200);
    await g.settled();
    await g.close();
    expect(await balance(t.pool, creatorId)).toBe(10 * CREDIT);
    const open = (await unsettledModelCalls(t.pool, { openedBefore: new Date(Date.now() + 1000) })).filter((c) => c.creatorId === creatorId);
    expect(open).toHaveLength(1);
    expect(open[0]).toMatchObject({ creatorId, projectId, runId: 'run-crash', model: 'claude-sonnet-5-5', outcome: 'open', costUsdMicros: null });
    expect(open[0].openedAt.getTime()).toBeGreaterThan(before.getTime());
    // Calls opened after the cut-off are left out (they may still be in flight).
    expect((await unsettledModelCalls(t.pool, { openedBefore: before })).filter((c) => c.creatorId === creatorId)).toEqual([]);
    // The team can settle it afterwards through the same adapter.
    await charger.closeCall({ callId: open[0].callId, costUsdMicros: 3000, usage: { model: 'claude-sonnet-5-5', inputTokens: 1000, outputTokens: 100, cacheReadInputTokens: 0, cacheWrite5mInputTokens: 0, cacheWrite1hInputTokens: 0 }, providerRequestId: null, confirmed: true });
    expect(await balance(t.pool, creatorId)).toBe(4 * CREDIT);
  });
});

describe('REQ-PROD-58, REQ-TECH-70: a call left open is raised to the team once and settled by hand; deductions are never lost to the isolation level', () => {
  const later = (minutes: number) => new Date(Date.now() + minutes * 60_000);

  it('raiseOpenModelCalls raises each call open longer than OPEN_MODEL_CALL_ALERT_MINUTES exactly once, with creator, project, model and age; the health report counts and flags it', async () => {
    const { creatorId } = await newCreator(t.pool);
    const projectId = project();
    const callId = randomUUID();
    await charger.openCall({ callId, creatorId, projectId, runId: 'run-crashed', model: 'claude-sonnet-5-5' });
    // not yet old enough (default 90 minutes)
    expect((await raiseOpenModelCalls(t.pool, { now: later(60), env: env() })).filter((a) => a.callId === callId)).toEqual([]);
    // run twice, and twice at once: one alert
    const runs = await Promise.all([raiseOpenModelCalls(t.pool, { now: later(120), env: env() }), raiseOpenModelCalls(t.pool, { now: later(120), env: env() })]);
    const again = await raiseOpenModelCalls(t.pool, { now: later(240), env: env() });
    const mine = [...runs.flat(), ...again].filter((a) => a.callId === callId);
    expect(mine).toHaveLength(1);
    expect(mine[0]).toMatchObject({ creatorId, projectId, model: 'claude-sonnet-5-5', runId: 'run-crashed' });
    expect(mine[0].ageSeconds).toBeGreaterThanOrEqual(119 * 60);
    const { rows } = await t.pool.query(`select kind from alerts where detail->>'callId' = $1`, [callId]);
    expect(rows.map((r) => r.kind)).toEqual(['model_call_open']);
    // a setting changes the threshold
    const c2 = randomUUID();
    await charger.openCall({ callId: c2, creatorId, projectId, runId: 'r', model: 'claude-sonnet-5-5' });
    expect((await raiseOpenModelCalls(t.pool, { now: later(6), env: env({ OPEN_MODEL_CALL_ALERT_MINUTES: '5' }) })).map((a) => a.callId)).toContain(c2);
    const h = await health(t.pool, { now: later(120), config: opsTestConfig(), alertDeliveryConfigured: true, tasks: [] });
    expect(h.providerCalls.modelCalls.open).toBeGreaterThanOrEqual(2);
    expect(h.providerCalls.modelCalls.staleOpen).toBeGreaterThanOrEqual(2);
    expect(h.providerCalls.notYetCounted.open).toBeGreaterThanOrEqual(2);
    expect(h.flags).toContain('model_calls_open_stale');
  });

  it('settleModelCallByHand deducts the stated cost as the call\'s own model charge and records who and why; a replay changes nothing; a settled call is refused', async () => {
    const { creatorId } = await newCreator(t.pool);
    await buy(creatorId, 10 * CREDIT);
    const callId = randomUUID();
    await charger.openCall({ callId, creatorId, projectId: project(), runId: 'r', model: 'claude-sonnet-5-5' });
    const input = { callId, costUsdMicros: 3000, settledBy: 'ops@team', reason: 'provider console: req_01 billed $0.003' };
    const rec = await settleModelCallByHand(t.pool, input, { env: env() });
    expect(rec).toMatchObject({ outcome: 'charged_by_hand', costUsdMicros: 3000, settledBy: 'ops@team' });
    expect(await settleModelCallByHand(t.pool, input, { env: env() })).toMatchObject({ outcome: 'charged_by_hand' });
    expect(await balance(t.pool, creatorId)).toBe(4 * CREDIT);
    await expect(settleModelCallByHand(t.pool, { ...input, costUsdMicros: 1 }, { env: env() })).rejects.toMatchObject({ code: 'already_settled' });
    await expect(settleModelCallByHand(t.pool, { ...input, settledBy: ' ' }, { env: env() })).rejects.toMatchObject({ code: 'invalid' });
  });

  it('the database refuses a settlement naming an entry that is not the call\'s own model charge at its cost (another creator\'s, another call\'s, another amount)', async () => {
    const A = await newCreator(t.pool);
    const projectId = project();
    const callId = randomUUID();
    await charger.openCall({ callId, creatorId: A.creatorId, projectId, runId: 'r', model: 'claude-sonnet-5-5' });
    const other = randomUUID();
    await charger.openCall({ callId: other, creatorId: A.creatorId, projectId, runId: 'r', model: 'claude-sonnet-5-5' });
    await charger.closeCall({ callId: other, costUsdMicros: 500, usage: { model: 'claude-sonnet-5-5', inputTokens: 250, outputTokens: 0, cacheReadInputTokens: 0, cacheWrite5mInputTokens: 0, cacheWrite1hInputTokens: 0 }, providerRequestId: null, confirmed: true });
    const otherEntry = (await modelCall(t.pool, other))!.entryId;
    const r = await t.pool.query(`update credit_model_calls set outcome = 'charged', cost_usd_micros = 500, entry_id = $2, usage = '{}'::jsonb where call_id = $1`, [callId, otherEntry]).then(() => 'ok', (e) => e.code);
    expect(r).toBe('23514');
    expect((await modelCall(t.pool, callId))!.outcome).toBe('open');
  });

  it('F4: at SERIALIZABLE and REPEATABLE READ session defaults, the charger\'s own transactions run at READ COMMITTED: 100 calls of one creator answered at once are all charged', async () => {
    for (const level of ['serializable', 'repeatable\\ read']) {
      const pool = new pg.Pool({ connectionString: t.url, max: 50, options: `-c default_transaction_isolation=${level}` });
      const g = createGateway({ upstreamBaseUrl: up.url, providerApiKey: KEY, charger: new CreditsCharger(pool, { env: env() }), closeRetryDelaysMs: [] });
      const gurl = (await g.listen(0, '127.0.0.1')).url;
      try {
        const { creatorId } = await newCreator(t.pool);
        await buy(creatorId, 1_000 * CREDIT);
        const token = g.issueRunCredential({ creatorId, projectId: project() });
        up.handle(jsonReply(messageJson('claude-sonnet-5-5', SONNET_3000)));
        await Promise.all(Array.from({ length: 100 }, () => send(gurl, { headers: ANTHROPIC_HEADERS(token), body: requestBody('claude-sonnet-5-5', false) })));
        await g.settled();
        const { rows } = await t.pool.query(`select outcome, count(*)::int as n from credit_model_calls where creator_id = $1 group by 1`, [creatorId]);
        expect(rows, level).toEqual([{ outcome: 'charged', n: 100 }]);
        expect(await balance(t.pool, creatorId)).toBe(400 * CREDIT);
      } finally {
        await g.close();
        await pool.end();
      }
    }
  });
});


// ---------------------------------------------------------------------------------------------------------------
// C3-1 of docs/verification/credits-gateway-3-2026-12-04.md: a measured cost the database could not take is a charge
// pending, never a loss.
// ---------------------------------------------------------------------------------------------------------------
const USAGE_3000 = { model: 'claude-sonnet-5-5', inputTokens: 1000, outputTokens: 100, cacheReadInputTokens: 0, cacheWrite5mInputTokens: 0, cacheWrite1hInputTokens: 0 };

/** A pool that refuses every query and connection while `down.until` is in the future (a database failover). */
function flakyPool(real: pg.Pool) {
  const down = { until: 0 };
  const flaky = Object.create(real) as pg.Pool;
  const refused = () => Promise.reject(Object.assign(new Error('connect ECONNREFUSED (a database failover)'), { code: 'ECONNREFUSED' }));
  flaky.query = ((...a: unknown[]) => (Date.now() < down.until ? refused() : (real.query as (...x: unknown[]) => unknown).apply(real, a))) as typeof real.query;
  flaky.connect = ((...a: unknown[]) => (Date.now() < down.until ? refused() : (real.connect as (...x: unknown[]) => unknown).apply(real, a))) as typeof real.connect;
  return { flaky, down };
}

describe('REQ-PROD-58, REQ-TECH-70 (C3-1): a measured cost the database could not take is charged once it answers', () => {
  it('a call abandoned WITH its measured cost is a charge pending: the sweep takes exactly that cost once (two sweeps at once), settles it charged_late; a late closeCall or a hand settlement at that cost then changes nothing', async () => {
    const { creatorId } = await newCreator(t.pool);
    await buy(creatorId, 100 * CREDIT);
    const ids = [randomUUID(), randomUUID()];
    for (const callId of ids) await charger.openCall({ callId, creatorId, projectId: project(), runId: 'r', model: 'claude-sonnet-5-5' });
    for (const callId of ids) await charger.abandonCall({ callId, reason: 'the deduction failed 4 times', measured: { costUsdMicros: 3000, usage: USAGE_3000, providerRequestId: 'req_p', confirmed: true } });
    expect((await chargePendingCalls(t.pool)).filter((c) => c.creatorId === creatorId).map((c) => c.costUsdMicros)).toEqual([3000, 3000]);
    expect(await balance(t.pool, creatorId)).toBe(100 * CREDIT);
    const [a, b] = await Promise.all([chargePendingModelCalls(t.pool, { env: env() }), chargePendingModelCalls(t.pool, { env: env() })]);
    const mine = [...a.charged, ...b.charged].filter((c) => c.creatorId === creatorId);
    expect(mine.map((c) => c.outcome).sort()).toEqual(['charged_late', 'charged_late']);
    expect(await balance(t.pool, creatorId)).toBe(88 * CREDIT);
    expect((await chargePendingModelCalls(t.pool, { env: env() })).charged.filter((c) => c.creatorId === creatorId)).toEqual([]);
    // the gateway's late settlement (from memory or its spill file) and the team's at the same cost: nothing more
    await charger.closeCall({ callId: ids[0], costUsdMicros: 3000, usage: USAGE_3000, providerRequestId: 'req_p', confirmed: true });
    expect((await settleModelCallByHand(t.pool, { callId: ids[1], costUsdMicros: 3000, settledBy: 'ops', reason: 'console' }, { env: env() })).outcome).toBe('charged_late');
    await expect(settleModelCallByHand(t.pool, { callId: ids[1], costUsdMicros: 2999, settledBy: 'ops', reason: 'console' }, { env: env() })).rejects.toMatchObject({ code: 'already_settled' });
    expect(await balance(t.pool, creatorId)).toBe(88 * CREDIT);
    const rec = (await modelCall(t.pool, ids[0]))!;
    expect(rec).toMatchObject({ outcome: 'charged_late', costUsdMicros: 3000, reason: 'the deduction failed 4 times' });
    const { rows } = await t.pool.query(`select kind, idempotency_key, provider_cost_usd_micros::int as cost from credit_entries where id = $1`, [rec.entryId]);
    expect(rows).toEqual([{ kind: 'model', idempotency_key: `model_call:${ids[0]}`, cost: 3000 }]);
    // the database lets an abandoned call move only to charged_late at its measured cost, or charged_by_hand
    await expect(t.pool.query(`update credit_model_calls set outcome = 'charged' where call_id = $1`, [ids[0]])).rejects.toMatchObject({ code: '42501' });
  });

  it('abandoned with nothing measured stays for the team: the sweep leaves it; settleModelCallByHand charges it (charged_by_hand); a call open is never swept', async () => {
    const { creatorId } = await newCreator(t.pool);
    await buy(creatorId, 100 * CREDIT);
    const cut = randomUUID();
    const open = randomUUID();
    await charger.openCall({ callId: cut, creatorId, projectId: project(), runId: 'r', model: 'claude-sonnet-5-5' });
    await charger.openCall({ callId: open, creatorId, projectId: project(), runId: 'r', model: 'claude-sonnet-5-5' });
    await charger.abandonCall({ callId: cut, reason: 'the provider connection dropped before the reply ended' });
    await chargePendingModelCalls(t.pool, { env: env() });
    expect((await modelCall(t.pool, cut))!.outcome).toBe('abandoned');
    expect((await modelCall(t.pool, open))!.outcome).toBe('open');
    expect(await balance(t.pool, creatorId)).toBe(100 * CREDIT);
    const r = await settleModelCallByHand(t.pool, { callId: cut, costUsdMicros: 1500, settledBy: 'ops', reason: 'billed per the console' }, { env: env() });
    expect(r).toMatchObject({ outcome: 'charged_by_hand', costUsdMicros: 1500, settledBy: 'ops' });
    expect(await balance(t.pool, creatorId)).toBe(97 * CREDIT);
  });

  it('the database unreachable for longer than every retry: the gateway keeps the measured settlement in memory and charges it once the database answers (charged, once)', async () => {
    const { flaky, down } = flakyPool(t.pool);
    const g = createGateway({ upstreamBaseUrl: up.url, providerApiKey: KEY, charger: new CreditsCharger(flaky, { env: env() }), closeRetryDelaysMs: [5, 5, 5] });
    const gurl = (await g.listen(0, '127.0.0.1')).url;
    try {
      const { creatorId } = await newCreator(t.pool);
      await buy(creatorId, 100 * CREDIT);
      const token = g.issueRunCredential({ creatorId, projectId: project() });
      up.handle((req, res) => { down.until = Date.now() + 2_500; jsonReply(messageJson('claude-sonnet-5-5', SONNET_3000))(req, res); });
      expect((await send(gurl, { headers: ANTHROPIC_HEADERS(token), body: requestBody('claude-sonnet-5-5', false) })).status).toBe(200);
      await g.settled();
      expect(g.stats().pendingSettlements).toBe(1);
      const t0 = Date.now();
      while (g.stats().pendingSettlements && Date.now() - t0 < 15_000) await new Promise((r) => setTimeout(r, 100));
      expect(g.stats().pendingSettlements).toBe(0);
      expect((await callsOf(creatorId)).map((c) => [c.outcome, c.cost])).toEqual([['charged', 3000]]);
      expect(await balance(t.pool, creatorId)).toBe(94 * CREDIT);
    } finally {
      down.until = 0;
      await g.close();
    }
  }, 30_000);

  it('the database still unreachable when the gateway stops: the settlement is in the spill file; at start-up replaySpill() charges it once, and a second replay finds nothing', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-spill-'));
    const spillFile = path.join(dir, 'settlements.jsonl');
    const { flaky, down } = flakyPool(t.pool);
    const { creatorId } = await newCreator(t.pool);
    await buy(creatorId, 100 * CREDIT);
    try {
      const g = createGateway({ upstreamBaseUrl: up.url, providerApiKey: KEY, charger: new CreditsCharger(flaky, { env: env() }), closeRetryDelaysMs: [5], spillFile });
      const gurl = (await g.listen(0, '127.0.0.1')).url;
      const token = g.issueRunCredential({ creatorId, projectId: project() });
      up.handle((req, res) => { down.until = Date.now() + 60_000; jsonReply(messageJson('claude-sonnet-5-5', SONNET_3000))(req, res); });
      expect((await send(gurl, { headers: ANTHROPIC_HEADERS(token), body: requestBody('claude-sonnet-5-5', false) })).status).toBe(200);
      await g.settled();
      await g.close(); // the last try fails: the line stays in the file
      const lines = fs.readFileSync(spillFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
      expect(lines.map((l) => [l.creatorId, l.close.costUsdMicros, l.close.confirmed])).toEqual([[creatorId, 3000, true]]);
      expect(JSON.stringify(lines)).not.toContain(KEY);
      expect((await callsOf(creatorId)).map((c) => c.outcome)).toEqual(['open']);
      // the database answers again; the next process starts with the replay
      down.until = 0;
      const g2 = createGateway({ upstreamBaseUrl: up.url, providerApiKey: KEY, charger: new CreditsCharger(t.pool, { env: env() }), spillFile });
      expect(await g2.replaySpill()).toEqual({ replayed: 1, failed: 0, dropped: 0 });
      expect(await g2.replaySpill()).toEqual({ replayed: 0, failed: 0, dropped: 0 });
      // the same line replayed again (a file restored from a backup) deducts nothing more
      fs.writeFileSync(spillFile, JSON.stringify(lines[0]) + '\n');
      expect(await g2.replaySpill()).toEqual({ replayed: 1, failed: 0, dropped: 0 });
      await g2.close();
      expect((await callsOf(creatorId)).map((c) => [c.outcome, c.cost])).toEqual([['charged', 3000]]);
      expect(await balance(t.pool, creatorId)).toBe(94 * CREDIT);
    } finally {
      down.until = 0;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  it('the fourth report\'s RISK, spill lines trusted as written: with a spillKey each line carries a keyed checksum; a line edited (another cost), forged without the key, or written under another key is not settled, is kept in <spill>.rejected and raised to the team (an alerts row, a spill.rejected log line); the honest line is charged once; the file is owner-only (600), an existing wider one set to 600', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-spill-mac-'));
    const spillFile = path.join(dir, 'settlements.jsonl');
    const spillKey = 'test-spill-key-0123456789abcdef-0123456789';
    const { flaky, down } = flakyPool(t.pool);
    const { creatorId } = await newCreator(t.pool);
    await buy(creatorId, 100 * CREDIT);
    try {
      // an existing file with a wider mode: the gateway's first append sets it to 600
      fs.writeFileSync(spillFile, '', { mode: 0o644 });
      fs.chmodSync(spillFile, 0o644);
      // the balance check and the record on the database; every settlement while it is "down"
      const real = new CreditsCharger(t.pool, { env: env() });
      const settleDown = new CreditsCharger(flaky, { env: env() });
      const split: Charger = { canSpend: (c) => real.canSpend(c), openCall: (c) => real.openCall(c), closeCall: (c) => settleDown.closeCall(c), abandonCall: (c) => settleDown.abandonCall(c) };
      const g = createGateway({ upstreamBaseUrl: up.url, providerApiKey: KEY, charger: split, closeRetryDelaysMs: [5], spillFile, spillKey });
      const gurl = (await g.listen(0, '127.0.0.1')).url;
      const token = g.issueRunCredential({ creatorId, projectId: project() });
      up.handle((req, res) => { down.until = Date.now() + 60_000; jsonReply(messageJson('claude-sonnet-5-5', SONNET_3000))(req, res); });
      for (let i = 0; i < 3; i++) expect((await send(gurl, { headers: ANTHROPIC_HEADERS(token), body: requestBody('claude-sonnet-5-5', false) })).status).toBe(200);
      await g.settled();
      await g.close();
      expect(fs.statSync(spillFile).mode & 0o777).toBe(0o600);
      const lines = fs.readFileSync(spillFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
      expect(lines).toHaveLength(3);
      expect(lines.every((l) => typeof l.mac === 'string' && /^[0-9a-f]{64}$/.test(l.mac))).toBe(true);
      expect(JSON.stringify(lines)).not.toContain(KEY);
      expect(JSON.stringify(lines)).not.toContain(spillKey);
      const [honest, edited, unsigned] = lines;
      edited.close.costUsdMicros = 400_000; // someone who can write the file raises a cost
      delete unsigned.mac; // a line forged without the key
      fs.writeFileSync(spillFile, [honest, edited, unsigned].map((l) => JSON.stringify(l)).join('\n') + '\n');
      down.until = 0;
      const logs: { event: string; level: string }[] = [];
      const g2 = createGateway({ upstreamBaseUrl: up.url, providerApiKey: KEY, charger: new CreditsCharger(t.pool, { env: env() }), spillFile, spillKey, log: (e) => logs.push(e) });
      expect(await g2.replaySpill()).toEqual({ replayed: 1, failed: 0, dropped: 2 });
      await g2.close();
      const calls = await callsOf(creatorId);
      expect(calls.map((c) => [c.call_id, c.outcome, c.cost])).toEqual(
        expect.arrayContaining([[honest.close.callId, 'charged', 3000], [edited.close.callId, 'open', null], [unsigned.close.callId, 'open', null]]),
      );
      expect(await balance(t.pool, creatorId)).toBe(94 * CREDIT);
      const rejected = fs.readFileSync(`${spillFile}.rejected`, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
      expect(rejected.map((l) => l.close.callId).sort()).toEqual([edited.close.callId, unsigned.close.callId].sort());
      expect(fs.statSync(`${spillFile}.rejected`).mode & 0o777).toBe(0o600);
      const raised = (await alertsFor(creatorId)).filter((a) => a.kind === 'gateway_spill_rejected');
      expect(raised.map((a) => [a.detail.callId, a.detail.claimedCostUsdMicros]).sort()).toEqual([[edited.close.callId, 400_000], [unsigned.close.callId, 3000]].sort());
      expect(logs.filter((l) => l.event === 'spill.rejected' && l.level === 'error')).toHaveLength(2);
      // a line signed under another key is rejected too; the same honest line again deducts nothing more
      const otherSigned = { ...honest, mac: honest.mac.replace(/^./, (c: string) => (c === '0' ? '1' : '0')) };
      fs.writeFileSync(spillFile, JSON.stringify(otherSigned) + '\n' + JSON.stringify(honest) + '\n');
      const g3 = createGateway({ upstreamBaseUrl: up.url, providerApiKey: KEY, charger: new CreditsCharger(t.pool, { env: env() }), spillFile, spillKey });
      expect(await g3.replaySpill()).toEqual({ replayed: 1, failed: 0, dropped: 1 });
      await g3.close();
      expect(await balance(t.pool, creatorId)).toBe(94 * CREDIT);
      // a key too short is refused when the gateway is made
      expect(() => createGateway({ upstreamBaseUrl: up.url, providerApiKey: KEY, charger, spillFile, spillKey: 'short' })).toThrow(/spillKey/);
    } finally {
      down.until = 0;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);
});

// ---------------------------------------------------------------------------------------------------------------
// Item 5: the sweeps are scheduled (lib/ops creditsTasks), safe from two schedulers at once and to repeat.
// ---------------------------------------------------------------------------------------------------------------
describe('REQ-PROD-58, REQ-TECH-70: the charge-pending sweep and the open-call alert run on lib/ops\' scheduler', () => {
  it('two schedulers at once: each task runs once (the other is busy), writes its heartbeat, takes each pending charge once and raises each stale open call once; run again, they change nothing', async () => {
    const pool = new pg.Pool({ connectionString: t.url, max: 20 });
    try {
      const { creatorId } = await newCreator(t.pool);
      await buy(creatorId, 100 * CREDIT);
      const pending = randomUUID();
      const stale = randomUUID();
      await charger.openCall({ callId: pending, creatorId, projectId: project(), runId: 'r', model: 'claude-sonnet-5-5' });
      await charger.abandonCall({ callId: pending, reason: 'the deduction failed 4 times', measured: { costUsdMicros: 3000, usage: USAGE_3000, providerRequestId: null, confirmed: true } });
      // An open call two hours old: a test fixture written as the database's owner with the insert trigger skipped
      // (session_replication_role = replica), since the trigger stamps opened_at with now(). No API role can do this.
      const c = await t.connect();
      try {
        await c.query(`set session_replication_role = replica`);
        await c.query(`insert into credit_model_calls (call_id, creator_id, project_id, run_id, model, opened_at) values ($1, $2, $3, 'r', 'claude-sonnet-5-5', now() - interval '2 hours')`, [stale, creatorId, project()]);
      } finally {
        await c.end();
      }
      const tasks = creditsTasks(pool, { env: env(), config: loadCreditsTaskConfig({}) });
      // raise_voice_unconfirmed (REQ-PROD-80, lib/voice/attempts.ts) joined the credits sweeps
      expect(tasks.map((x) => x.name)).toEqual(['charge_pending_model_calls', 'expire_due_purchases', 'raise_open_model_calls', 'raise_voice_unconfirmed']);
      const clock = new VirtualClock(new Date());
      const ac = new AbortController();
      const s1 = createScheduler(pool, tasks, { clock, signal: ac.signal, timeoutSeconds: 30, schedulerId: 'credits-a' });
      const s2 = createScheduler(pool, tasks, { clock, signal: ac.signal, timeoutSeconds: 30, schedulerId: 'credits-b' });
      const [r1, r2] = await Promise.all([s1.tick(), s2.tick()]);
      for (const name of tasks.map((x) => x.name)) {
        const outcomes = [...r1, ...r2].filter((o) => o.task === name).map((o) => o.outcome).sort();
        expect(outcomes.filter((o) => o === 'ok').length, name).toBeGreaterThanOrEqual(1);
        expect(outcomes.every((o) => o === 'ok' || o === 'busy'), name).toBe(true);
      }
      expect((await modelCall(t.pool, pending))!.outcome).toBe('charged_late');
      expect(await balance(t.pool, creatorId)).toBe(94 * CREDIT);
      const runs = (await taskRuns(pool)).filter((r) => r.task === 'charge_pending_model_calls' && r.ok);
      expect(runs.length).toBeGreaterThanOrEqual(1);
      expect(runs.some((r) => Number(r.summary.charged) >= 1)).toBe(true);
      // again, both schedulers, later: nothing more is taken or raised
      const raised = async () => (await t.pool.query(`select count(*)::int as n from alerts where kind = 'model_call_open' and detail->>'callId' = $1`, [stale])).rows[0].n;
      expect(await raised()).toBe(1);
      clock.advance(10 * 60);
      await Promise.all([s1.tick(), s2.tick()]);
      expect(await balance(t.pool, creatorId)).toBe(94 * CREDIT);
      expect(await raised()).toBe(1);
      expect((await taskRuns(pool)).filter((r) => r.task === 'raise_open_model_calls' && r.ok).length).toBeGreaterThanOrEqual(2);
      ac.abort();
    } finally {
      await pool.end();
    }
  }, 60_000);

  // The fourth report's RISK: nothing started the scheduler. tools/ops/run-scheduler.ts is that process; here two
  // copies of it run as child processes against the test database, as two deployments would.
  it('tools/ops/run-scheduler.ts, two copies at once: each logs every task\'s result, the pending charge is taken once, and each exits 0 on SIGTERM', async () => {
    const { creatorId } = await newCreator(t.pool);
    await buy(creatorId, 100 * CREDIT);
    const pending = randomUUID();
    await charger.openCall({ callId: pending, creatorId, projectId: project(), runId: 'r', model: 'claude-sonnet-5-5' });
    await charger.abandonCall({ callId: pending, reason: 'the deduction failed 4 times', measured: { costUsdMicros: 3000, usage: USAGE_3000, providerRequestId: null, confirmed: true } });
    const childEnv = {
      ...process.env,
      ...env(),
      DATABASE_URL: t.url,
      ALERT_WEBHOOK_URL: '',
      SCHEDULER_POLL_MS: '100',
      CHARGE_PENDING_INTERVAL_SECONDS: '1',
      EXPIRE_PURCHASES_INTERVAL_SECONDS: '1',
      RAISE_OPEN_MODEL_CALLS_INTERVAL_SECONDS: '1',
    };
    const copies = [0, 1].map(() => {
      const proc = spawn(process.execPath, ['--import', 'tsx', path.join(process.cwd(), 'tools', 'ops', 'run-scheduler.ts')], { env: childEnv, stdio: ['ignore', 'pipe', 'pipe'] });
      const lines: Record<string, unknown>[] = [];
      let buf = '';
      let err = '';
      proc.stdout!.on('data', (d: Buffer) => {
        buf += d.toString();
        let i;
        while ((i = buf.indexOf('\n')) >= 0) {
          lines.push(JSON.parse(buf.slice(0, i)));
          buf = buf.slice(i + 1);
        }
      });
      proc.stderr!.on('data', (d: Buffer) => (err += d.toString()));
      const exited = new Promise<number | null>((resolve) => proc.on('exit', (code) => resolve(code)));
      return { proc, lines, exited, stderr: () => err };
    });
    try {
      const TASKS = ['expire_leases', 'sweep_stale_jobs', 'deliver_alerts', 'charge_pending_model_calls', 'expire_due_purchases', 'raise_open_model_calls'];
      const results = () => copies.flatMap((c) => c.lines.filter((l) => l.message === 'task result'));
      const deadline = Date.now() + 30_000;
      // every task run ok somewhere, and the 1-second credits tasks run at least three times between the two copies
      while (
        Date.now() < deadline &&
        !(TASKS.every((name) => results().some((l) => l.task === name && l.outcome === 'ok')) &&
          results().filter((l) => l.task === 'charge_pending_model_calls' && l.outcome === 'ok').length >= 3)
      ) {
        await new Promise((r) => setTimeout(r, 100));
      }
      for (const c of copies) expect(c.lines[0], c.stderr()).toMatchObject({ message: 'scheduler started' });
      for (const name of TASKS) expect(results().some((l) => l.task === name && l.outcome === 'ok'), name).toBe(true);
      expect(results().filter((l) => l.outcome !== 'ok' && l.outcome !== 'busy')).toEqual([]);
      const okCharges = results().filter((l) => l.task === 'charge_pending_model_calls' && l.outcome === 'ok');
      expect(okCharges.length).toBeGreaterThanOrEqual(3);
      expect(okCharges.map((l) => Number((l.summary as Record<string, unknown>).charged)).reduce((a, b) => a + b, 0)).toBe(1);
      expect((await modelCall(t.pool, pending))!.outcome).toBe('charged_late');
      expect(await balance(t.pool, creatorId)).toBe(94 * CREDIT);
      // each copy wrote heartbeats under its own id
      const ids = new Set((await taskRuns(t.pool)).filter((r) => r.task === 'charge_pending_model_calls').map((r) => r.scheduler_id));
      for (const c of copies) expect(ids.has(String(c.lines[0].schedulerId))).toBe(true);
    } finally {
      for (const c of copies) c.proc.kill('SIGTERM');
    }
    for (const c of copies) {
      expect(await c.exited, c.stderr()).toBe(0);
      expect(c.lines.at(-1)).toMatchObject({ message: 'scheduler stopped' });
    }
  }, 60_000);

  it('the health report counts a pending charge and flags it once it has waited longer than twice the sweep\'s interval', async () => {
    const { creatorId } = await newCreator(t.pool);
    const callId = randomUUID();
    await charger.openCall({ callId, creatorId, projectId: project(), runId: 'r', model: 'claude-sonnet-5-5' });
    await charger.abandonCall({ callId, reason: 'the deduction failed 4 times', measured: { costUsdMicros: 3000, usage: USAGE_3000, providerRequestId: null, confirmed: true } });
    const now = await health(t.pool, { config: opsTestConfig(), alertDeliveryConfigured: true });
    expect(now.providerCalls.modelCalls.chargePending.count).toBeGreaterThanOrEqual(1);
    const later = await health(t.pool, { config: opsTestConfig(), alertDeliveryConfigured: true, now: new Date(Date.now() + 3 * loadCreditsTaskConfig().intervals.charge_pending_model_calls * 1000) });
    expect(later.providerCalls.modelCalls.chargePending.overdue).toBeGreaterThanOrEqual(1);
    expect(later.flags).toContain('model_calls_charge_pending');
    await chargePendingModelCalls(t.pool, { env: env() });
    const after = await health(t.pool, { config: opsTestConfig(), alertDeliveryConfigured: true, now: new Date(Date.now() + 3 * loadCreditsTaskConfig().intervals.charge_pending_model_calls * 1000) });
    expect(after.providerCalls.modelCalls.chargePending.count).toBe(0);
    expect(after.flags).not.toContain('model_calls_charge_pending');
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Item 7: a run credential carries the kind; one charger and one record serve the agent's and the screener's calls.
// ---------------------------------------------------------------------------------------------------------------
describe('REQ-PROD-58, 68: a screening run\'s calls are charged as kind screening by the same charger', () => {
  it('a credential issued with kind screening: the call is recorded kind screening and charged as a screening entry naming the project; without a kind, model', async () => {
    const { creatorId } = await newCreator(t.pool);
    await buy(creatorId, 100 * CREDIT);
    const projectId = project();
    const screening = gw.issueRunCredential({ creatorId, projectId, runId: 'screening:input-1:1', kind: 'screening' });
    const agent = gw.issueRunCredential({ creatorId, projectId, runId: 'turn-1' });
    expect(() => gw.issueRunCredential({ creatorId, projectId, kind: 'voice' as never })).toThrow(/model or screening/);
    up.handle(jsonReply(messageJson('claude-sonnet-5-5', SONNET_3000)));
    for (const tok of [screening, agent]) expect((await send(url, { headers: ANTHROPIC_HEADERS(tok), body: requestBody('claude-sonnet-5-5', false) })).status).toBe(200);
    await gw.settled();
    const { rows } = await t.pool.query(
      `select c.run_id, c.kind as call_kind, c.outcome, e.kind as entry_kind, e.project_id, e.idempotency_key = 'model_call:' || c.call_id as own
         from credit_model_calls c join credit_entries e on e.id = c.entry_id where c.creator_id = $1 order by c.run_id`,
      [creatorId],
    );
    expect(rows).toEqual([
      { run_id: 'screening:input-1:1', call_kind: 'screening', outcome: 'charged', entry_kind: 'screening', project_id: projectId, own: true },
      { run_id: 'turn-1', call_kind: 'model', outcome: 'charged', entry_kind: 'model', project_id: projectId, own: true },
    ]);
    expect(await balance(t.pool, creatorId)).toBe(88 * CREDIT);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// G3-1, second half: on a real crash, every request in flight is already recorded as open, for the team to find.
// ---------------------------------------------------------------------------------------------------------------
describe('REQ-PROD-58, REQ-TECH-70: a gateway process killed mid-request leaves each request in flight findable', () => {
  it('three requests in flight (each forwarded, none answered), the gateway process SIGKILLed: each is an open call naming its creator, project and run', async () => {
    const { creatorId } = await newCreator(t.pool);
    await buy(creatorId, 100 * CREDIT);
    const projectId = project();
    let forwarded = 0;
    up.handle(() => { forwarded++; return new Promise<void>(() => {}); }); // the provider never answers
    const code = `
      import { createGateway } from './lib/gateway/index.ts';
      import { CreditsCharger } from './lib/credits/index.ts';
      import pg from 'pg';
      const pool = new pg.Pool({ connectionString: process.env.CHILD_DB_URL });
      const env = JSON.parse(process.env.CHILD_CREDITS_ENV);
      const gw = createGateway({ upstreamBaseUrl: process.env.CHILD_UPSTREAM, providerApiKey: 'sk-ant-child-58', charger: new CreditsCharger(pool, { env }) });
      const { url } = await gw.listen(0, '127.0.0.1');
      const token = gw.issueRunCredential({ creatorId: process.env.CHILD_CREATOR, projectId: process.env.CHILD_PROJECT, runId: 'run-killed' });
      process.stdout.write(JSON.stringify({ url, token }) + '\\n');
    `;
    const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', code], {
      env: { ...process.env, CHILD_DB_URL: t.url, CHILD_CREDITS_ENV: JSON.stringify(env()), CHILD_UPSTREAM: up.url, CHILD_CREATOR: creatorId, CHILD_PROJECT: projectId },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    try {
      const first = await new Promise<string>((resolve, reject) => {
        let out = '';
        child.stdout.on('data', (d) => { out += d; const i = out.indexOf('\n'); if (i >= 0) resolve(out.slice(0, i)); });
        child.on('exit', (c) => reject(new Error(`the child exited (${c})`)));
      });
      const { url: curl, token } = JSON.parse(first);
      const before = forwarded;
      const sent = Array.from({ length: 3 }, () => send(curl, { headers: ANTHROPIC_HEADERS(token), body: requestBody('claude-sonnet-5-5', true) }).catch(() => null));
      const t0 = Date.now();
      while (forwarded - before < 3 && Date.now() - t0 < 10_000) await new Promise((r) => setTimeout(r, 20));
      expect(forwarded - before).toBe(3);
      child.kill('SIGKILL');
      await Promise.all(sent);
    } finally {
      child.kill('SIGKILL');
    }
    const open = (await unsettledModelCalls(t.pool)).filter((c) => c.creatorId === creatorId);
    expect(open.map((c) => [c.projectId, c.runId, c.outcome, c.costUsdMicros])).toEqual(Array(3).fill([projectId, 'run-killed', 'open', null]));
    expect(await balance(t.pool, creatorId)).toBe(100 * CREDIT);
  }, 60_000);
});
