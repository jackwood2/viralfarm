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
import { CreditsCharger, balance, purchaseCredits, unsettledModelCalls, modelCall } from '../lib/credits';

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
