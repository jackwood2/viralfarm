// REQ-PROD-58, REQ-TECH-70, decision 72 (ViralFarm absorbs no provider cost): a model call whose billing proxy died
// while the reply was streaming is charged automatically, from the usage the proxy had seen, exactly once.
//
//   - the proxy records on the OPEN call the usage the stream has reported so far: the input side as soon as
//     `message_start` passes, a grown output count paced by time or tokens, never holding the stream back;
//   - settleOpenModelCalls charges a call open longer than OPEN_MODEL_CALL_SETTLE_MINUTES whose proxy's heartbeat is
//     gone (stale, stopped, or absent) from that usage at the price table, settles it charged_late + partial, and raises
//     ONE model_call_settled_partial alert; never a call a live proxy holds; never a call with no usage seen (raised as
//     model_call_open for a person, saying nothing was charged);
//   - exactly once against two sweeps at once, a late closeCall (the rest is charged once), settleModelCallByHand;
//   - the database refuses any other change to an open call, and a partial settlement at anything but its seen usage;
//   - lib/ops' raise_open_model_calls task settles first, and judges only after reaching the database for a stale period.
// On a real Postgres (tests/helpers/ledger-db.ts) with the migrations; the provider is a local stand-in. No cost.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { createLedgerTestDb, newCreator, project, key, env, CREDIT, type LedgerTestDb } from './helpers/credits-db';
import { startUpstream, send, sseReply, wireUsage, ANTHROPIC_HEADERS, requestBody, sleep, type Upstream } from './helpers/gateway';
import { createGateway, type Gateway, type Charger } from '../lib/gateway';
import {
  CreditsCharger, modelCall, purchaseCredits, raiseOpenModelCalls, settleOpenModelCalls, settleModelCallByHand,
} from '../lib/credits';
import { creditsTasks, loadCreditsTaskConfig } from '../lib/ops';

const MODEL = 'claude-sonnet-5-5'; // evidence prices: input 2, output 10 millionths of a dollar a token
const ENV = env({ OPEN_MODEL_CALL_ALERT_MINUTES: '1' });
let t: LedgerTestDb;
let up: Upstream;
let charger: CreditsCharger;

beforeAll(async () => {
  t = await createLedgerTestDb('settleopen', { poolSize: 8 });
  up = await startUpstream();
  charger = new CreditsCharger(t.pool, { env: ENV });
});
afterAll(async () => {
  await up?.close();
  await t?.drop();
});

const later = (minutes: number) => new Date(Date.now() + minutes * 60_000);
const ev = (name: string, data: unknown) => Buffer.from(`event: ${name}\ndata: ${JSON.stringify(data)}\n\n`);
const start = (input: number, output = 1) => ev('message_start', { type: 'message_start', message: { id: 'msg_x', type: 'message', role: 'assistant', model: MODEL, content: [], stop_reason: null, stop_sequence: null, usage: { ...wireUsage({ input, output: 0 }), output_tokens: output } } });
const text = (s: string) => ev('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: s } });
const delta = (output: number, stop: string | null = null) => ev('message_delta', { type: 'message_delta', delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: output } });
const blockStart = ev('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
const blockStop = ev('content_block_stop', { type: 'content_block_stop', index: 0 });
const stop = ev('message_stop', { type: 'message_stop' });

async function funded(credits = 100): Promise<string> {
  const { creatorId } = await newCreator(t.pool);
  const r = await purchaseCredits(t.pool, { creatorId, microCredits: credits * CREDIT, hasPaidPlan: true, verified: true, idempotencyKey: key() }, { env: ENV });
  if (!r.ok) throw new Error(r.reason);
  return creatorId;
}
const rowOf = async (callId: string) => (await t.pool.query(`select * from credit_model_calls where call_id = $1`, [callId])).rows[0];
const callsOf = async (creatorId: string) => (await t.pool.query(`select * from credit_model_calls where creator_id = $1 order by opened_at`, [creatorId])).rows;
const chargedUsd = async (creatorId: string) => Number((await t.pool.query(`select coalesce(sum(provider_cost_usd_micros), 0)::text as s from credit_entries where creator_id = $1 and kind = 'model'`, [creatorId])).rows[0].s);
const alertsOf = async (callId: string) => (await t.pool.query(`select kind, detail from alerts where detail->>'callId' = $1 order by id`, [callId])).rows as { kind: string; detail: Record<string, unknown> }[];
async function beat(instance: string, o: { agoSeconds: number; stopped?: boolean }) {
  await t.pool.query(
    `insert into program_heartbeats (program, instance, started_at, beat_at, stopped_at) values ('worker', $1, now() - interval '1 hour', now() - make_interval(secs => $2), case when $3 then now() - make_interval(secs => $2) end)
     on conflict (program, instance) do update set beat_at = excluded.beat_at, stopped_at = excluded.stopped_at`,
    [instance, o.agoSeconds, o.stopped === true],
  );
}
/** An open call with the given usage seen, held by `instance`. */
async function openWithSeen(creatorId: string, instance: string | undefined, seen: { input: number; output: number } | null) {
  const callId = randomUUID();
  await charger.openCall({ callId, creatorId, projectId: project(), runId: 'run-x', model: MODEL, ...(instance ? { instance } : {}) });
  if (seen) await charger.recordUsage({ callId, providerRequestId: `req_${callId.slice(0, 8)}`, usage: { model: MODEL, inputTokens: seen.input, outputTokens: seen.output, cacheReadInputTokens: 0, cacheWrite5mInputTokens: 0, cacheWrite1hInputTokens: 0 } });
  return callId;
}

describe('the billing proxy records the usage seen so far on the open call', () => {
  it('the input side at message_start, the output as it grows (by tokens at once, by time after a pause), with the provider\'s request id; the stream is passed on as it comes; the end settles the call in full', async () => {
    const gw = createGateway({ upstreamBaseUrl: up.url, providerApiKey: 'sk-ant-test-settle', charger, instance: 'host/1/abc', usageRecordEveryMs: 400, usageRecordEveryTokens: 1000 });
    const url = (await gw.listen(0, '127.0.0.1')).url;
    try {
      const creatorId = await funded();
      const token = gw.issueRunCredential({ creatorId, projectId: project() });
      const seenAt: Record<string, unknown>[] = [];
      const snap = async () => { const [c] = await callsOf(creatorId); seenAt.push({ outcome: c?.outcome, seen: c?.seen_usage ? { i: c.seen_usage.inputTokens, o: c.seen_usage.outputTokens } : null, rid: c?.provider_request_id ?? null, inst: c?.proxy_instance }); };
      const chunks = [start(1000), blockStart, text('a'), delta(1500), text('b'), delta(1600), text('c'), blockStop, delta(1700, 'end_turn'), stop];
      up.handle(sseReply(chunks, {
        gapMs: 5,
        beforeChunk: async (i) => {
          // before chunk i: let the previous chunk's write land, then look at the row
          if (i === 2 || i === 4 || i === 6) { await sleep(150); await snap(); }
          if (i === 7) { await sleep(600); await snap(); } // past usageRecordEveryMs: the held-back 1600 is written by the timer
        },
      }));
      const reply = await send(url, { headers: ANTHROPIC_HEADERS(token), body: requestBody(MODEL, true) });
      await gw.settled();
      expect(reply.status).toBe(200);
      expect(reply.body.toString()).toContain('message_stop');
      expect(seenAt).toEqual([
        { outcome: 'open', seen: { i: 1000, o: 1 }, rid: 'req_018EeWyXxfu5pfWkrYcMdjWG', inst: 'host/1/abc' }, // message_start: at once
        { outcome: 'open', seen: { i: 1000, o: 1500 }, rid: 'req_018EeWyXxfu5pfWkrYcMdjWG', inst: 'host/1/abc' }, // +1499 tokens: at once
        { outcome: 'open', seen: { i: 1000, o: 1500 }, rid: 'req_018EeWyXxfu5pfWkrYcMdjWG', inst: 'host/1/abc' }, // +100 within 400 ms: held back
        { outcome: 'open', seen: { i: 1000, o: 1600 }, rid: 'req_018EeWyXxfu5pfWkrYcMdjWG', inst: 'host/1/abc' }, // the pause is over: written
      ]);
      const [c] = await callsOf(creatorId);
      expect(c).toMatchObject({ outcome: 'charged', partial: false });
      expect(Number(c.cost_usd_micros)).toBe(1000 * 2 + 1700 * 10);
      expect(await chargedUsd(creatorId)).toBe(1000 * 2 + 1700 * 10);
      gw.endRun(token);
    } finally { await gw.close(); }
  });

  it('a recordUsage that never answers holds nothing back: the client gets the whole stream and the call is charged', async () => {
    const hung: Charger = {
      canSpend: (c) => charger.canSpend(c), openCall: (c) => charger.openCall(c), closeCall: (c) => charger.closeCall(c), abandonCall: (c) => charger.abandonCall(c),
      recordUsage: () => new Promise<void>(() => {}),
    };
    const gw = createGateway({ upstreamBaseUrl: up.url, providerApiKey: 'sk-ant-test-settle', charger: hung, instance: 'host/2/def', usageRecordEveryMs: 1 });
    const url = (await gw.listen(0, '127.0.0.1')).url;
    try {
      const creatorId = await funded();
      const token = gw.issueRunCredential({ creatorId, projectId: project() });
      up.handle(sseReply([start(500), blockStart, text('x'), delta(50), blockStop, delta(60, 'end_turn'), stop]));
      const t0 = Date.now();
      const reply = await send(url, { headers: ANTHROPIC_HEADERS(token), body: requestBody(MODEL, true) });
      await gw.settled();
      expect(Date.now() - t0).toBeLessThan(5000);
      expect(reply.body.toString()).toContain('message_stop');
      const [c] = await callsOf(creatorId);
      expect(c.outcome).toBe('charged');
      expect(c.seen_usage).toBeNull();
      gw.endRun(token);
    } finally { await gw.close(); }
  });
});

describe('a proxy killed mid-stream: its call is settled from the usage seen, once', () => {
  it('a gateway process SIGKILLed after message_start and one message_delta leaves the call open with that usage; once its heartbeat is stale the sweep charges exactly it, settles charged_late + partial and raises one alert; two sweeps at once, a hand settlement at the same cost and a late closeCall with the full figure never charge twice', async () => {
    const creatorId = await funded();
    const projectId = project();
    const instance = `test-host/killed/${randomUUID().slice(0, 8)}`;
    // The provider sends message_start and one message_delta, then keeps the stream open: the child is killed mid-reply.
    up.handle(async (_req, res) => {
      res.writeHead(200, ['Content-Type', 'text/event-stream', 'request-id', 'req_killed_000001']);
      res.flushHeaders();
      for (const c of [start(3000), blockStart, text('one'), delta(2400)]) { res.write(c); await sleep(20); }
      await new Promise<void>((r) => res.once('close', () => r()));
    });
    const code = `
      import { createGateway } from './lib/gateway/index.ts';
      import { CreditsCharger } from './lib/credits/index.ts';
      import pg from 'pg';
      const pool = new pg.Pool({ connectionString: process.env.CHILD_DB_URL });
      const gw = createGateway({ upstreamBaseUrl: process.env.CHILD_UPSTREAM, providerApiKey: 'sk-ant-child-settle', charger: new CreditsCharger(pool, { env: JSON.parse(process.env.CHILD_CREDITS_ENV) }), instance: process.env.CHILD_INSTANCE, usageRecordEveryTokens: 1000 });
      const { url } = await gw.listen(0, '127.0.0.1');
      const token = gw.issueRunCredential({ creatorId: process.env.CHILD_CREATOR, projectId: process.env.CHILD_PROJECT, runId: 'run-killed' });
      process.stdout.write(JSON.stringify({ url, token }) + '\\n');
    `;
    const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', code], {
      env: { ...process.env, CHILD_DB_URL: t.url, CHILD_CREDITS_ENV: JSON.stringify(ENV), CHILD_UPSTREAM: up.url, CHILD_CREATOR: creatorId, CHILD_PROJECT: projectId, CHILD_INSTANCE: instance },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let callId = '';
    try {
      const first = await new Promise<string>((resolve, reject) => {
        let out = '';
        child.stdout.on('data', (d) => { out += d; const i = out.indexOf('\n'); if (i >= 0) resolve(out.slice(0, i)); });
        child.on('exit', (c) => reject(new Error(`the child exited (${c})`)));
      });
      const { url: curl, token } = JSON.parse(first);
      const sent = send(curl, { headers: ANTHROPIC_HEADERS(token), body: requestBody(MODEL, true) }).catch(() => null);
      // wait until the proxy has recorded the delta's 2400 output tokens
      const t0 = Date.now();
      for (;;) {
        const [c] = await callsOf(creatorId);
        if (c?.seen_usage?.outputTokens === 2400) { callId = c.call_id; break; }
        if (Date.now() - t0 > 15_000) throw new Error(`usage never recorded: ${JSON.stringify(c)}`);
        await sleep(25);
      }
      child.kill('SIGKILL');
      await sent;
    } finally { child.kill('SIGKILL'); }
    const before = await rowOf(callId);
    expect(before).toMatchObject({ outcome: 'open', proxy_instance: instance, provider_request_id: 'req_killed_000001', partial: false });
    expect(before.seen_usage).toMatchObject({ model: MODEL, inputTokens: 3000, outputTokens: 2400 });

    // The proxy is dead: its last beat is older than the stale period. Not yet old enough (1 minute): nothing.
    await beat(instance, { agoSeconds: 120 });
    expect((await settleOpenModelCalls(t.pool, { staleSeconds: 20, env: ENV })).settled.map((s) => s.callId)).not.toContain(callId);
    // Old enough: two sweeps at once, then a third: settled once.
    const runs = await Promise.all([settleOpenModelCalls(t.pool, { staleSeconds: 20, env: ENV, now: later(2) }), settleOpenModelCalls(t.pool, { staleSeconds: 20, env: ENV, now: later(2) })]);
    const third = await settleOpenModelCalls(t.pool, { staleSeconds: 20, env: ENV, now: later(3) });
    const mine = [...runs, third].flatMap((r) => r.settled).filter((s) => s.callId === callId);
    const seenCost = 3000 * 2 + 2400 * 10;
    expect(mine).toHaveLength(1);
    expect(mine[0].costUsdMicros).toBe(seenCost);
    const after = await rowOf(callId);
    expect(after).toMatchObject({ outcome: 'charged_late', partial: true });
    expect(Number(after.cost_usd_micros)).toBe(seenCost);
    expect(after.usage).toEqual(after.seen_usage);
    expect(after.reason).toMatch(/partial usage/);
    expect(await chargedUsd(creatorId)).toBe(seenCost);
    const alerts = await alertsOf(callId);
    expect(alerts.map((a) => a.kind)).toEqual(['model_call_settled_partial']);
    expect(alerts[0].detail).toMatchObject({ costUsdMicros: seenCost, creatorId, projectId, outputTokens: 2400, inputTokens: 3000 });
    expect(String(alerts[0].detail.reason)).toMatch(/may be slightly higher/);
    // The open-call alert does not come on top of it.
    await raiseOpenModelCalls(t.pool, { env: ENV, now: later(5), staleSeconds: 20 });
    expect((await alertsOf(callId)).map((a) => a.kind)).toEqual(['model_call_settled_partial']);

    // A person runs settleModelCallByHand as well: at the same cost nothing changes; at another cost it is refused.
    expect((await settleModelCallByHand(t.pool, { callId, costUsdMicros: seenCost, settledBy: 'team@x', reason: 'checked' }, { env: ENV })).outcome).toBe('charged_late');
    await expect(settleModelCallByHand(t.pool, { callId, costUsdMicros: seenCost + 5000, settledBy: 'team@x', reason: 'console' }, { env: ENV })).rejects.toThrow(/settled automatically/);
    expect(await chargedUsd(creatorId)).toBe(seenCost);

    // The proxy comes back after all (a spill file replayed) with the full figure: the rest is charged once.
    const full = { callId, costUsdMicros: 3000 * 2 + 2600 * 10, usage: { model: MODEL, inputTokens: 3000, outputTokens: 2600, cacheReadInputTokens: 0, cacheWrite5mInputTokens: 0, cacheWrite1hInputTokens: 0 }, providerRequestId: 'req_killed_000001', confirmed: true as const };
    await Promise.all([charger.closeCall(full), charger.closeCall(full)]);
    await charger.closeCall(full);
    await charger.abandonCall({ callId, reason: 'late', measured: { costUsdMicros: full.costUsdMicros, usage: full.usage, providerRequestId: null, confirmed: true } });
    expect(await chargedUsd(creatorId)).toBe(full.costUsdMicros);
    const done = await modelCall(t.pool, callId);
    expect(done).toMatchObject({ outcome: 'charged_late', partial: true, costUsdMicros: seenCost, topupCostUsdMicros: 2000 });
    expect((await alertsOf(callId)).map((a) => a.kind)).toEqual(['model_call_settled_partial', 'model_call_rest_charged']);
    // A figure no larger than what was charged changes nothing.
    await charger.closeCall({ ...full, costUsdMicros: seenCost - 1 });
    expect(await chargedUsd(creatorId)).toBe(full.costUsdMicros);
  }, 60_000);

  it('never a call a live proxy holds, however old the call; a stopped or vanished proxy counts as gone; a call naming no proxy is left to the alert', async () => {
    const creatorId = await funded();
    const live = `live/${randomUUID().slice(0, 8)}`;
    const stopped = `stopped/${randomUUID().slice(0, 8)}`;
    const vanished = `vanished/${randomUUID().slice(0, 8)}`;
    const cLive = await openWithSeen(creatorId, live, { input: 100, output: 1 });
    const cStopped = await openWithSeen(creatorId, stopped, { input: 100, output: 1 });
    const cVanished = await openWithSeen(creatorId, vanished, { input: 100, output: 1 });
    const cNone = await openWithSeen(creatorId, undefined, { input: 100, output: 1 });
    await beat(live, { agoSeconds: 2 });
    await beat(stopped, { agoSeconds: 2, stopped: true });
    // `now` ages the calls (a day); the heartbeats are judged by the database's own clock.
    const r = await settleOpenModelCalls(t.pool, { staleSeconds: 20, env: ENV, now: later(24 * 60) });
    const ids = r.settled.map((s) => s.callId);
    expect(ids).toContain(cStopped);
    expect(ids).toContain(cVanished);
    expect(ids).not.toContain(cLive);
    expect(ids).not.toContain(cNone);
    expect((await rowOf(cLive)).outcome).toBe('open');
    // the call naming no proxy is raised as open, as before; the live proxy's too (still being read: as before)
    const raised = (await raiseOpenModelCalls(t.pool, { env: ENV, now: later(24 * 60), staleSeconds: 20 })).map((a) => a.callId);
    expect(raised).toContain(cNone);
    expect(raised).toContain(cLive);
    expect(raised).not.toContain(cStopped);
  });

  it('a call whose proxy died before message_start reached it has no usage: nothing is charged, it is raised as model_call_open saying so', async () => {
    const creatorId = await funded();
    const gone = `gone/${randomUUID().slice(0, 8)}`;
    const callId = await openWithSeen(creatorId, gone, null);
    await beat(gone, { agoSeconds: 300 });
    const r = await settleOpenModelCalls(t.pool, { staleSeconds: 20, env: ENV, now: later(2) });
    expect(r.settled.map((s) => s.callId)).not.toContain(callId);
    const raised = await raiseOpenModelCalls(t.pool, { env: ENV, now: later(2), staleSeconds: 20 });
    expect(raised.map((a) => a.callId)).toContain(callId);
    const [a] = await alertsOf(callId);
    expect(a.kind).toBe('model_call_open');
    expect(a.detail).toMatchObject({ usageSeen: false, proxyInstance: gone });
    expect(String(a.detail.reason)).toMatch(/NOTHING has been charged/);
    expect(await chargedUsd(creatorId)).toBe(0);
    // A person can still settle it by hand.
    expect((await settleModelCallByHand(t.pool, { callId, costUsdMicros: 1234, settledBy: 'team@x', reason: 'from the console' }, { env: ENV })).outcome).toBe('charged_by_hand');
  });

  it('OPEN_MODEL_CALL_SETTLE_MINUTES (default: OPEN_MODEL_CALL_ALERT_MINUTES) sets the age; with it longer than the alert\'s, the call due for settlement is not raised as open meanwhile', async () => {
    const creatorId = await funded();
    const gone = `gone2/${randomUUID().slice(0, 8)}`;
    const callId = await openWithSeen(creatorId, gone, { input: 10, output: 1 });
    await beat(gone, { agoSeconds: 300 });
    const E = env({ OPEN_MODEL_CALL_ALERT_MINUTES: '1', OPEN_MODEL_CALL_SETTLE_MINUTES: '10' });
    expect((await settleOpenModelCalls(t.pool, { staleSeconds: 20, env: E, now: later(5) })).settled.map((s) => s.callId)).not.toContain(callId);
    expect((await raiseOpenModelCalls(t.pool, { env: E, now: later(5), staleSeconds: 20 })).map((a) => a.callId)).not.toContain(callId);
    expect((await settleOpenModelCalls(t.pool, { staleSeconds: 20, env: E, now: later(11) })).settled.map((s) => s.callId)).toContain(callId);
    expect((await alertsOf(callId)).map((a) => a.kind)).toEqual(['model_call_settled_partial']);
    await expect(settleOpenModelCalls(t.pool, { staleSeconds: 20, env: env({ OPEN_MODEL_CALL_SETTLE_MINUTES: '0' }) })).rejects.toThrow(/OPEN_MODEL_CALL_SETTLE_MINUTES/);
  });
});

describe('the database guards the new moves', () => {
  it('an open call takes only its seen usage; a partial settlement must be at its seen usage; nothing is recorded seen at insert', async () => {
    const creatorId = await funded();
    const callId = await openWithSeen(creatorId, 'guard/1', { input: 10, output: 1 });
    await expect(t.pool.query(`update credit_model_calls set reason = 'x' where call_id = $1`, [callId])).rejects.toThrow(/only have the usage seen/);
    await expect(t.pool.query(`update credit_model_calls set proxy_instance = 'other' where call_id = $1`, [callId])).rejects.toThrow(/identity/);
    await expect(t.pool.query(`update credit_model_calls set outcome = 'charged_late', partial = true, cost_usd_micros = 1, usage = '{"model":"x"}', reason = 'r' where call_id = $1`, [callId])).rejects.toThrow();
    await expect(t.pool.query(`update credit_model_calls set outcome = 'charged_late', partial = false, cost_usd_micros = 0, usage = seen_usage, reason = 'r' where call_id = $1`, [callId])).rejects.toThrow();
    await expect(t.pool.query(`insert into credit_model_calls (call_id, creator_id, project_id, run_id, model, seen_usage) values ($1, $2, $3, 'r', 'm', '{}')`, [randomUUID(), creatorId, project()])).rejects.toThrow(/nothing seen/);
    expect((await rowOf(callId)).outcome).toBe('open');
  });
});

describe('lib/ops raise_open_model_calls settles first, and only after reaching the database for a stale period', () => {
  it('the first run after start judges no proxy dead (and raises nothing due for settlement); a run a stale period later settles it; the open-call alert is never added', async () => {
    const creatorId = await funded();
    const gone = `gone3/${randomUUID().slice(0, 8)}`;
    // Opened "long ago": the guard sets opened_at to now(), so the threshold is made short instead.
    const E = env({ OPEN_MODEL_CALL_ALERT_MINUTES: '1', OPEN_MODEL_CALL_SETTLE_MINUTES: '1' });
    const callId = await openWithSeen(creatorId, gone, { input: 10, output: 1 });
    await t.pool.query(`alter table credit_model_calls disable trigger credit_model_calls_guard`);
    try { await t.pool.query(`update credit_model_calls set opened_at = now() - interval '5 minutes' where call_id = $1`, [callId]); } finally {
      await t.pool.query(`alter table credit_model_calls enable trigger credit_model_calls_guard`);
    }
    await beat(gone, { agoSeconds: 300 });
    const task = creditsTasks(t.pool, { config: loadCreditsTaskConfig({ RAISE_OPEN_MODEL_CALLS_INTERVAL_SECONDS: '1' }), env: E, heartbeatStaleSeconds: 1 }).find((x) => x.name === 'raise_open_model_calls')!;
    const r1 = await task.run();
    expect(r1).toMatchObject({ judged: 0, settledFromSeen: 0 });
    expect((await rowOf(callId)).outcome).toBe('open');
    expect(await alertsOf(callId)).toEqual([]);
    await sleep(1100);
    const r2 = await task.run();
    expect(r2).toMatchObject({ judged: 1 });
    expect((r2 as { settledFromSeen: number }).settledFromSeen).toBeGreaterThanOrEqual(1);
    expect((await rowOf(callId)).outcome).toBe('charged_late');
    expect((await alertsOf(callId)).map((a) => a.kind)).toEqual(['model_call_settled_partial']);
  });
});
