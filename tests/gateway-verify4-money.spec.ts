// Verifier (docs/ORCHESTRATION.md, role 3), fourth pass, 2026-12-04: the gateway's side of "measured but not yet
// taken" after 4a63054 (closeCall retried from memory for pendingRetryMs, the spill file and replaySpill), through
// lib/credits' CreditsCharger on a real database, and the client write deadline (clientStallMs).
// Report: docs/verification/credits-gateway-4-2026-12-04.md.
//
// FAULT tests fail now and show a row's words broken. RISK tests pass and record behaviour that breaks no row's
// words. The rest pass and record attacks that were refused. Nothing talks to a real provider. The database is made
// unreachable by a pool whose queries are refused until a set time (as the third pass did).
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import pg from 'pg';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { createLedgerTestDb, newCreator, project, key, env, CREDIT, type LedgerTestDb } from './helpers/credits-db';
import { startUpstream, send, jsonReply, messageJson, wireUsage, sseEvents, ANTHROPIC_HEADERS, requestBody, sleep, FakeCharger, type Upstream } from './helpers/gateway';
import { createGateway, type Charger, type GatewayLogEntry, type GatewayOptions } from '../lib/gateway';
import { CreditsCharger, balance, purchaseCredits, raiseOpenModelCalls, settleModelCallByHand, chargePendingModelCalls } from '../lib/credits';

const KEY = 'sk-ant-verify4-money-000000';
const SONNET_3000 = wireUsage({ input: 1000, output: 100 }); // 3,000 millionths of a dollar = 6 credits at the test rate
let t: LedgerTestDb;
let up: Upstream;
let dir: string;

beforeAll(async () => {
  t = await createLedgerTestDb('gverify4money', { poolSize: 30 });
  up = await startUpstream();
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-gw4-'));
});
afterAll(async () => {
  await up?.close();
  await t?.drop();
  fs.rmSync(dir, { recursive: true, force: true });
});

function flakyPool(real: pg.Pool) {
  const down = { until: 0, hang: false };
  const flaky = Object.create(real) as pg.Pool;
  const refused = () => Promise.reject(Object.assign(new Error('connect ECONNREFUSED (database unreachable)'), { code: 'ECONNREFUSED' }));
  flaky.query = ((...a: unknown[]) => (Date.now() < down.until ? refused() : (real.query as (...x: unknown[]) => unknown).apply(real, a))) as typeof real.query;
  flaky.connect = ((...a: unknown[]) => (Date.now() < down.until ? refused() : (real.connect as (...x: unknown[]) => unknown).apply(real, a))) as typeof real.connect;
  return { flaky, down };
}
const buy = (creatorId: string, microCredits: number) => purchaseCredits(t.pool, { creatorId, microCredits, hasPaidPlan: true, verified: true, idempotencyKey: key() });
async function callsOf(creatorId: string) {
  const { rows } = await t.pool.query(`select call_id, outcome, cost_usd_micros, entry_id from credit_model_calls where creator_id = $1 order by opened_at`, [creatorId]);
  return rows.map((r) => ({ callId: r.call_id as string, outcome: r.outcome as string, cost: r.cost_usd_micros === null ? null : Number(r.cost_usd_micros), entry: r.entry_id }));
}
async function entriesOf(creatorId: string) {
  const { rows } = await t.pool.query(`select kind, micro_credits from credit_entries where creator_id = $1 and kind <> 'purchase' order by id`, [creatorId]);
  return rows.map((r) => [r.kind, Number(r.micro_credits)]);
}
async function waitFor(f: () => Promise<boolean>, ms: number) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await f()) return true; await sleep(200); }
  return false;
}
async function gateway(charger: Charger, more: Partial<GatewayOptions> = {}) {
  const logs: GatewayLogEntry[] = [];
  const g = createGateway({ upstreamBaseUrl: up.url, providerApiKey: KEY, charger, log: (e) => logs.push(e), ...more });
  const url = (await g.listen(0, '127.0.0.1')).url;
  return { g, url, logs };
}
/** A creator with 100 credits, a run credential, and one request answered while the database goes down for `downMs`. */
async function oneCallWhileDown(o: { downMs: number; more?: Partial<GatewayOptions> }) {
  const { flaky, down } = flakyPool(t.pool);
  const { creatorId } = await newCreator(t.pool);
  await buy(creatorId, 100 * CREDIT);
  const gw = await gateway(new CreditsCharger(flaky, { env: env() }), o.more);
  const token = gw.g.issueRunCredential({ creatorId, projectId: project() });
  up.handle((req, res) => { down.until = Date.now() + o.downMs; jsonReply(messageJson('claude-sonnet-5-5', SONNET_3000))(req, res); });
  const r = await send(gw.url, { headers: ANTHROPIC_HEADERS(token), body: requestBody('claude-sonnet-5-5', false) });
  expect(r.status).toBe(200);
  await gw.g.settled();
  return { ...gw, creatorId, down };
}
const spillPath = (name: string) => path.join(dir, `${name}-${randomUUID()}.jsonl`);

// ---------------------------------------------------------------------------------------------------------------
describe('gateway fourth pass: a measured cost the database could not take (C3-1 as fixed)', () => {
  it('the database down 1 s when the reply ends: charged once by closeCall\'s own retries; nothing kept in memory', async () => {
    const { g, creatorId } = await oneCallWhileDown({ downMs: 1000 });
    try {
      expect((await callsOf(creatorId)).map((c) => [c.outcome, c.cost])).toEqual([['charged', 3000]]);
      expect(g.stats().pendingSettlements).toBe(0);
      expect(await balance(t.pool, creatorId)).toBe(94 * CREDIT);
    } finally { await g.close(); }
  });

  it('the database down 30 s at the default delays: closeCall and abandonCall each fail for about 2.6 s, the settlement is kept in memory, and the retry from memory charges it once (charged, not charged_late) about half a minute later', async () => {
    const { g, creatorId, logs } = await oneCallWhileDown({ downMs: 30_000 });
    try {
      expect(g.stats().pendingSettlements).toBe(1);
      expect((await callsOf(creatorId)).map((c) => c.outcome)).toEqual(['open']);
      expect(await waitFor(async () => (await callsOf(creatorId))[0].outcome !== 'open', 45_000)).toBe(true);
      expect((await callsOf(creatorId)).map((c) => [c.outcome, c.cost])).toEqual([['charged', 3000]]);
      expect(await entriesOf(creatorId)).toEqual([['model', -6 * CREDIT]]);
      expect(g.stats().pendingSettlements).toBe(0);
      expect(logs.some((l) => l.event === 'call.closed_late')).toBe(true);
    } finally { await g.close(); }
  }, 70_000);

  it('RISK: the database down past pendingRetryMs (here 1.5 s for 15 minutes) while the gateway keeps running: once it is back, the call stays open with nothing deducted until the process restarts and replays its spill file, or the team settles it; without a spill file (none is set by default, and no code in lib/ creates the gateway) the measured cost is only in a log line, the call is raised as open, and settleModelCallByHand at that cost charges it once', async () => {
    // with a spill file
    const spillFile = spillPath('window');
    const a = await oneCallWhileDown({ downMs: 6_000, more: { closeRetryDelaysMs: [5], pendingRetryMs: 1_500, spillFile } });
    try {
      await sleep(8_000);
      expect(a.g.stats().pendingSettlements).toBe(0);
      expect(a.logs.some((l) => l.event === 'call.pending_given_up')).toBe(true);
      expect((await callsOf(a.creatorId)).map((c) => c.outcome)).toEqual(['open']);
      expect(fs.readFileSync(spillFile, 'utf8').trim().split('\n')).toHaveLength(1);
      const next = createGateway({ upstreamBaseUrl: up.url, providerApiKey: KEY, charger: new CreditsCharger(t.pool, { env: env() }), spillFile });
      expect(await next.replaySpill()).toEqual({ replayed: 1, failed: 0, dropped: 0 });
      expect((await callsOf(a.creatorId)).map((c) => [c.outcome, c.cost])).toEqual([['charged', 3000]]);
      await next.close();
    } finally { await a.g.close(); }
    // without one
    const b = await oneCallWhileDown({ downMs: 6_000, more: { closeRetryDelaysMs: [5], pendingRetryMs: 1_500 } });
    try {
      await sleep(8_000);
      const [call] = await callsOf(b.creatorId);
      expect(call.outcome).toBe('open');
      const logged = b.logs.find((l) => l.event === 'call.settlement_pending' && l.callId === call.callId);
      expect(logged?.costUsdMicros).toBe(3000);
      const raised = await raiseOpenModelCalls(t.pool, { now: new Date(Date.now() + 2 * 3600_000), env: env() });
      expect(raised.map((r) => r.callId)).toContain(call.callId);
      await settleModelCallByHand(t.pool, { callId: call.callId, costUsdMicros: logged!.costUsdMicros!, settledBy: 'ops', reason: 'from the gateway log' }, { env: env() });
      expect(await entriesOf(b.creatorId)).toEqual([['model', -6 * CREDIT]]);
    } finally { await b.g.close(); }
  }, 60_000);

  it('close() makes one last try of what is kept in memory: the database back before the first retry from memory, close() charges the call before it returns (mutant S19)', async () => {
    const { g, creatorId } = await oneCallWhileDown({ downMs: 300, more: { closeRetryDelaysMs: [5] } });
    expect(g.stats().pendingSettlements).toBe(1);
    await sleep(450); // the database answers again; the retry from memory is not due until about 1 s
    await g.close();
    expect((await callsOf(creatorId)).map((c) => [c.outcome, c.cost])).toEqual([['charged', 3000]]);
  });

  it('a settlement kept in memory whose call the team settles by hand meanwhile is let go at its next try (already settled), not retried for the rest of the window; the call is charged once, at the team\'s cost (mutant S14)', async () => {
    const { g, creatorId, logs } = await oneCallWhileDown({ downMs: 300, more: { closeRetryDelaysMs: [5] } });
    try {
      await sleep(400);
      const [call] = await callsOf(creatorId);
      await settleModelCallByHand(t.pool, { callId: call.callId, costUsdMicros: 5000, settledBy: 'ops', reason: 'console' }, { env: env() });
      expect(await waitFor(async () => g.stats().pendingSettlements === 0, 3_000)).toBe(true);
      expect(logs.some((l) => l.event === 'call.pending_dropped')).toBe(true);
      expect(await entriesOf(creatorId)).toEqual([['model', -10 * CREDIT]]);
    } finally { await g.close(); }
  });

  it('a settlement kept while the spill file cannot be written (its folder is gone) is logged call.spill_failed and still charged once from memory when the database is back within the window', async () => {
    const spillFile = path.join(dir, 'no-such-folder', 'settlements.jsonl');
    const { g, creatorId, logs } = await oneCallWhileDown({ downMs: 2_500, more: { closeRetryDelaysMs: [5], spillFile } });
    try {
      expect(logs.some((l) => l.event === 'call.spill_failed')).toBe(true);
      expect(await waitFor(async () => (await callsOf(creatorId))[0].outcome === 'charged', 15_000)).toBe(true);
      expect(await entriesOf(creatorId)).toEqual([['model', -6 * CREDIT]]);
    } finally { await g.close(); }
  }, 30_000);
});

// ---------------------------------------------------------------------------------------------------------------
describe('gateway fourth pass: the spill file and replaySpill()', () => {
  /** A real spill line, written by a gateway that stopped while the database was down. Returns it and its call. */
  async function realLine() {
    const spillFile = spillPath('real');
    const a = await oneCallWhileDown({ downMs: 60_000, more: { closeRetryDelaysMs: [5], spillFile } });
    await a.g.close();
    a.down.until = 0;
    const text = fs.readFileSync(spillFile, 'utf8');
    const mode = fs.statSync(spillFile).mode & 0o777;
    fs.rmSync(spillFile);
    return { line: JSON.parse(text.trim()) as { creatorId: string; projectId: string; close: { callId: string; costUsdMicros: number } }, creatorId: a.creatorId, mode };
  }
  const replayer = (spillFile: string, charger: Charger = new CreditsCharger(t.pool, { env: env() })) =>
    createGateway({ upstreamBaseUrl: up.url, providerApiKey: KEY, charger, spillFile });

  it('the file is created with mode 600 and holds no key or credential; a torn last line (a crash mid-write) is dropped, a line already settled by an earlier replay deducts nothing more, and the good line is charged once', async () => {
    const a = await realLine();
    const b = await realLine();
    expect(a.mode).toBe(0o600);
    expect(JSON.stringify(a.line)).not.toContain(KEY);
    expect(JSON.stringify(a.line)).not.toContain('vfrun_');
    const spillFile = spillPath('torn');
    const good = JSON.stringify(a.line);
    fs.writeFileSync(spillFile, `${good}\n${good}\n${JSON.stringify(b.line).slice(0, 60)}`);
    const g = replayer(spillFile);
    expect(await g.replaySpill()).toEqual({ replayed: 1, failed: 0, dropped: 1 });
    expect((await callsOf(a.creatorId)).map((c) => [c.outcome, c.cost])).toEqual([['charged', 3000]]);
    expect((await callsOf(b.creatorId)).map((c) => c.outcome)).toEqual(['open']); // b's torn line is gone; its call is raised as open
    fs.writeFileSync(spillFile, `${good}\n`);
    expect(await g.replaySpill()).toEqual({ replayed: 1, failed: 0, dropped: 0 }); // counted "replayed", but nothing deducted
    expect(await entriesOf(a.creatorId)).toEqual([['model', -6 * CREDIT]]);
    await g.close();
  }, 30_000);

  it('two gateways replaying one file at once charge each line once (the file is renamed aside first); a line whose call the team settled by hand at another cost is dropped; a line whose call the charge-pending sweep took deducts nothing more', async () => {
    const lines = [await realLine(), await realLine(), await realLine()];
    // the second call: settled by hand at 5,000 meanwhile
    await settleModelCallByHand(t.pool, { callId: lines[1].line.close.callId, costUsdMicros: 5000, settledBy: 'ops', reason: 'console' }, { env: env() });
    const spillFile = spillPath('two');
    fs.writeFileSync(spillFile, lines.slice(0, 2).map((l) => JSON.stringify(l.line) + '\n').join(''));
    const [r1, r2] = await Promise.all([replayer(spillFile).replaySpill(), replayer(spillFile).replaySpill()]);
    expect([r1, r2].sort((x, y) => y.replayed + y.dropped - x.replayed - x.dropped)).toEqual([{ replayed: 1, failed: 0, dropped: 1 }, { replayed: 0, failed: 0, dropped: 0 }]);
    expect(await entriesOf(lines[0].creatorId)).toEqual([['model', -6 * CREDIT]]);
    expect(await entriesOf(lines[1].creatorId)).toEqual([['model', -10 * CREDIT]]);
    // the third: abandoned with its measured cost (closeCall refused, abandonCall landed), taken by the sweep, then replayed
    const third = lines[2];
    const inner = new CreditsCharger(t.pool, { env: env() });
    await inner.abandonCall({ callId: third.line.close.callId, reason: 'test', measured: { ...(third.line.close as object), confirmed: true } as never });
    expect((await chargePendingModelCalls(t.pool, { env: env() })).charged.map((c) => c.callId)).toContain(third.line.close.callId);
    fs.writeFileSync(spillFile, JSON.stringify(third.line) + '\n');
    await replayer(spillFile).replaySpill();
    expect((await callsOf(third.creatorId)).map((c) => [c.outcome, c.cost])).toEqual([['charged_late', 3000]]);
    expect(await entriesOf(third.creatorId)).toEqual([['model', -6 * CREDIT]]);
  }, 60_000);

  it('RISK: a spill line is trusted as written: one naming another creator, with any cost, charges an OPEN call\'s own creator at that cost (the line\'s creatorId is ignored); only the file\'s permissions (600 when the gateway creates it; a file that already exists keeps its own mode) stand between whoever can write it and a creator\'s balance. A line for a call already settled, or abandoned with another measured cost, changes nothing', async () => {
    const a = await realLine();
    const { creatorId: bob } = await newCreator(t.pool);
    const forged = { ...a.line, creatorId: bob, close: { ...a.line.close, costUsdMicros: 400_000 } };
    const spillFile = spillPath('forged');
    fs.writeFileSync(spillFile, '', { mode: 0o644 });
    fs.chmodSync(spillFile, 0o644);
    fs.writeFileSync(spillFile, JSON.stringify(forged) + '\n');
    expect(await replayer(spillFile).replaySpill()).toEqual({ replayed: 1, failed: 0, dropped: 0 });
    expect(await entriesOf(a.creatorId)).toEqual([['model', -800 * CREDIT]]);
    expect(await entriesOf(bob)).toEqual([]);
    // the honest line now finds the call settled at another cost: dropped
    fs.writeFileSync(spillFile, JSON.stringify(a.line) + '\n');
    expect(await replayer(spillFile).replaySpill()).toEqual({ replayed: 0, failed: 0, dropped: 1 });
    expect(await entriesOf(a.creatorId)).toEqual([['model', -800 * CREDIT]]);
  }, 30_000);

  it('RISK: a replay that does not finish (the process killed, or a Charger call that never returns, while it runs) leaves its lines in a file renamed aside ("<spill>.replaying-<pid>-<time>") that no later replaySpill() reads: the calls stay open, raised to the team, and are charged only by hand. A line whose call id is not a UUID is kept and written back at every replay, forever', async () => {
    const a = await realLine();
    const spillFile = spillPath('orphan');
    fs.writeFileSync(spillFile, JSON.stringify(a.line) + '\n' + JSON.stringify({ ...a.line, close: { ...a.line.close, callId: 'not-a-uuid' } }) + '\n');
    const hung: Charger = Object.create(new CreditsCharger(t.pool, { env: env() }));
    hung.closeCall = () => new Promise<void>(() => {}); // the database hangs: the replay never finishes
    void replayer(spillFile, hung).replaySpill();
    await sleep(300);
    const aside = fs.readdirSync(path.dirname(spillFile)).filter((f) => f.startsWith(path.basename(spillFile) + '.replaying-'));
    expect(aside).toHaveLength(1);
    expect(fs.existsSync(spillFile)).toBe(false);
    // "restarted": the next process's replay finds nothing to do
    expect(await replayer(spillFile).replaySpill()).toEqual({ replayed: 0, failed: 0, dropped: 0 });
    expect((await callsOf(a.creatorId)).map((c) => c.outcome)).toEqual(['open']);
    // the line with a malformed call id: kept and written back each time
    fs.renameSync(path.join(path.dirname(spillFile), aside[0]), spillFile);
    const g = replayer(spillFile);
    expect(await g.replaySpill()).toEqual({ replayed: 1, failed: 1, dropped: 0 });
    expect(await g.replaySpill()).toEqual({ replayed: 0, failed: 1, dropped: 0 });
    expect(fs.readFileSync(spillFile, 'utf8')).toContain('not-a-uuid');
  }, 30_000);

  it('a spill file of 2,000 lines (2,000 open calls) is replayed at start-up in seconds, one closeCall at a time, each charged once', async () => {
    const { creatorId } = await newCreator(t.pool);
    await buy(creatorId, 100_000 * CREDIT);
    const charger = new CreditsCharger(t.pool, { env: env() });
    const template = (await realLine()).line;
    const lines: string[] = [];
    for (let i = 0; i < 2000; i++) {
      const callId = randomUUID();
      await charger.openCall({ callId, creatorId, projectId: template.projectId, runId: 'r', model: 'claude-sonnet-5-5' });
      lines.push(JSON.stringify({ ...template, creatorId, close: { ...template.close, callId } }));
    }
    const spillFile = spillPath('big');
    fs.writeFileSync(spillFile, lines.join('\n') + '\n');
    const t0 = Date.now();
    expect(await replayer(spillFile).replaySpill()).toEqual({ replayed: 2000, failed: 0, dropped: 0 });
    const ms = Date.now() - t0;
    console.log(`replaySpill of 2,000 lines: ${ms} ms`);
    expect(ms).toBeLessThan(60_000);
    expect((await t.pool.query(`select count(*)::int as n, sum(micro_credits)::bigint as s from credit_entries where creator_id = $1 and kind = 'model'`, [creatorId])).rows[0]).toEqual({ n: 2000, s: String(-2000 * 6 * CREDIT) });
  }, 120_000);
});

// ---------------------------------------------------------------------------------------------------------------
describe('gateway fourth pass: the client write deadline (clientStallMs)', () => {
  // Rewritten in the fix-rounds pass (docs/verification/fix-rounds-2026-12-04.md): this was a RISK (the deadline did not
  // fire while the provider streamed); fe411a6 measures progress as bytesWritten - writableLength, as the README now says.
  it('clientStallMs fires while the provider is still streaming (the fourth pass\'s RISK, closed in fe411a6): deadline 0.5 s, a provider streaming about 6 MB/s for 4 s, the client never reading: dropped well before the provider\'s last byte, with far less held than the 21 MB the fourth pass saw; the reply still read to its end and the call charged once', async () => {
    const evs = sseEvents('claude-sonnet-5-5', SONNET_3000, 100);
    const filler = Buffer.from('event: ping\ndata: {"type": "ping"}\n\n'.repeat(1700)); // about 60 KB
    let providerDoneAt = 0;
    up.handle(async (_req, res) => {
      res.writeHead(200, ['content-type', 'text/event-stream']);
      res.write(evs[0]);
      const end = Date.now() + 4000;
      while (Date.now() < end) { res.write(filler); await sleep(10); }
      for (const e of evs.slice(1)) res.write(e);
      res.end();
      providerDoneAt = Date.now();
    });
    const charger = new FakeCharger({ alice: 1e12 });
    const g = createGateway({ upstreamBaseUrl: up.url, providerApiKey: KEY, charger, clientStallMs: 500, clientBufferBytes: 256 * 2 ** 20, clientBufferCreatorBytes: 256 * 2 ** 20, clientBufferTotalBytes: 512 * 2 ** 20 });
    const u = new URL('/v1/messages', (await g.listen(0, '127.0.0.1')).url);
    const token = g.issueRunCredential({ creatorId: 'alice', projectId: 'p' });
    const body = Buffer.from(requestBody('claude-sonnet-5-5', true));
    const req = http.request({ host: u.hostname, port: u.port, method: 'POST', path: u.pathname, agent: false, headers: { 'x-api-key': token, 'anthropic-version': '2023-06-01', 'content-type': 'application/json', 'content-length': String(body.length) } }, (res) => {
      res.pause();
    });
    req.on('error', () => {});
    req.end(body);
    const start = Date.now();
    const samples: { at: number; held: number; stalled: number }[] = [];
    while (Date.now() - start < 6000) { await sleep(250); samples.push({ at: Date.now() - start, held: g.stats().clientBufferedBytes, stalled: g.stats().stalledClients }); }
    await g.settled();
    try {
      const seen = JSON.stringify({ providerDone: providerDoneAt - start, samples });
      expect(g.stats().stalledClients, seen).toBe(1);
      const firstStalled = samples.find((s) => s.stalled === 1)!.at;
      expect(firstStalled, seen).toBeLessThan(providerDoneAt - start - 1000); // dropped while the provider still streams
      expect(firstStalled, seen).toBeLessThan(2500);
      expect(Math.max(...samples.map((s) => s.held)), seen).toBeLessThan(10 * 2 ** 20);
      expect(charger.list().map((c) => [c.state, c.costUsdMicros])).toEqual([['closed', 3000]]);
    } finally {
      req.destroy();
      await g.close();
    }
  }, 30_000);
});

// ---------------------------------------------------------------------------------------------------------------
describe('gateway fourth pass: what the real Agent SDK does when the gateway drops it mid-reply', () => {
  it('RISK: the real Agent SDK (0.3.336, against a stand-in provider) re-sends a request whose streamed reply was cut: dropped by the gateway once (here clientBufferBytes 1 KiB and one 4 MB provider write), the reply is read to its end and charged, and the SDK\'s retry is charged again: one turn, two charges. No row protects the creator from this; REQ-PROD-58 charges work done again. At the defaults a client reading at all is not dropped (section on the slow reader in the report)', async () => {
    const { query } = await import('@anthropic-ai/claude-agent-sdk');
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-gw4-sdk-'));
    fs.mkdirSync(path.join(home, '.claude'));
    fs.mkdirSync(path.join(home, 'work'));
    const seen: boolean[] = [];
    up.handle(async (req, res) => {
      const b = JSON.parse(req.body.toString());
      if (req.url.includes('count_tokens')) { res.writeHead(200, ['content-type', 'application/json']); res.end('{"input_tokens":10}'); return; }
      seen.push(!!b.stream);
      if (!b.stream) { jsonReply(messageJson(b.model, SONNET_3000, 'ok'))(req, res); return; }
      const evs = sseEvents(b.model, wireUsage({ input: 1000, output: 1 }), 100);
      res.writeHead(200, ['content-type', 'text/event-stream']);
      res.write(evs[0]);
      if (seen.length === 1) res.write(Buffer.from('event: ping\ndata: {"type": "ping"}\n\n'.repeat(120_000)));
      for (const e of evs.slice(1)) { res.write(e); await sleep(5); }
      res.end();
    });
    const charger = new FakeCharger({ alice: 1e12 });
    const g = createGateway({ upstreamBaseUrl: up.url, providerApiKey: KEY, charger, clientBufferBytes: 1024 });
    await g.listen(0, '127.0.0.1');
    const tok = g.issueRunCredential({ creatorId: 'alice', projectId: 'p' });
    const env2 = g.agentEnvironment(tok, { PATH: process.env.PATH, LANG: 'C.UTF-8', HOME: home }, { CLAUDE_CONFIG_DIR: path.join(home, '.claude'), ENABLE_TOOL_SEARCH: 'false' });
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 60_000);
    const retries: number[] = [];
    let result = '';
    try {
      for await (const m of query({ prompt: 'Say hi.', options: { model: 'claude-sonnet-5-5', systemPrompt: 'Be brief.', tools: [], settingSources: [], maxTurns: 1, env: env2, cwd: path.join(home, 'work'), abortController: ac, strictMcpConfig: true, title: 'x' } as never })) {
        const mm = m as { type: string; subtype?: string; attempt?: number };
        if (mm.type === 'system' && mm.subtype === 'api_retry') retries.push(mm.attempt!);
        if (mm.type === 'result') result = mm.subtype!;
      }
    } finally {
      clearTimeout(timer);
      await g.settled();
      await g.close();
      fs.rmSync(home, { recursive: true, force: true });
    }
    expect(result).toBe('success');
    expect(g.stats().droppedClients).toBe(1);
    expect(retries).toEqual([1]);
    expect(seen).toEqual([true, true]);
    expect(charger.list().map((c) => [c.state, c.costUsdMicros])).toEqual([['closed', 3000], ['closed', 3000]]);
  }, 90_000);
});

// ---------------------------------------------------------------------------------------------------------------
describe('gateway fourth pass: the buffer bounds engaged (G3-2 as fixed)', () => {
  // On loopback the kernel takes about 3.4 MB of a reply a client never reads, so a 3 MiB reply leaves nothing waiting
  // in the gateway (the Implementer's req-tech-72 cases and the third pass's G3-2 case use 3 MiB replies: their bounds
  // are never reached on this machine). An 8 MiB reply leaves about 4.6 MiB waiting, a 5 MiB reply about 1.7 MiB.
  const FILLER = Buffer.from('event: ping\ndata: {"type": "ping"}\n\n'.repeat(1800));
  const bodyOf = (mib: number) => JSON.stringify({ model: 'claude-sonnet-5-5', max_tokens: 10, stream: true, metadata: { user_id: String(mib) }, messages: [{ role: 'user', content: 'x' }] });
  const bigStreams = () => up.handle(async (req, res) => {
    const mib = Number(JSON.parse(req.body.toString()).metadata.user_id);
    const ev = sseEvents('claude-sonnet-5-5', SONNET_3000, 100);
    res.writeHead(200, ['content-type', 'text/event-stream']);
    res.write(ev.slice(0, 2).join(''));
    for (let i = Math.round((mib * 2 ** 20) / FILLER.length); i > 0; i--) { if (res.destroyed) return; if (!res.write(FILLER)) await new Promise((r) => res.once('drain', r)); }
    res.end(ev.slice(2).join(''));
  });
  const stalledClient = (gurl: string, tok: string, mib: number) => {
    const u = new URL(gurl);
    const b = bodyOf(mib);
    const req = http.request({ host: u.hostname, port: u.port, method: 'POST', path: '/v1/messages', agent: false, headers: { 'x-api-key': tok, 'anthropic-version': '2023-06-01', 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(b)) } }, (res) => res.pause());
    req.on('error', () => {});
    req.end(b);
    return req;
  };

  it('when all clients together pass clientBufferTotalBytes, the creator holding the most loses a connection and the one holding less keeps its own (mutant S6); past clientBufferCreatorBytes, that creator\'s largest connection is dropped (mutant S5); a client that goes away releases its count at once (mutant S8); every call charged once', async () => {
    bigStreams();
    const MiB = 2 ** 20;
    const logs: GatewayLogEntry[] = [];
    const charger = new FakeCharger({ mallory: 1e12, bob: 1e12, carol: 1e12 });
    const g = createGateway({ upstreamBaseUrl: up.url, providerApiKey: KEY, charger, log: (e) => logs.push(e), clientBufferBytes: 64 * MiB, clientBufferTotalBytes: 10 * MiB, clientBufferCreatorBytes: 64 * MiB });
    const gurl = (await g.listen(0, '127.0.0.1')).url;
    const settledCount = (n: number) => waitFor(async () => charger.list().filter((x) => x.state !== 'open').length >= n, 20_000);
    const reqs: http.ClientRequest[] = [];
    try {
      reqs.push(stalledClient(gurl, g.issueRunCredential({ creatorId: 'bob', projectId: 'p' }), 5));
      await settledCount(1);
      await sleep(200);
      const bobHeld = g.stats().clientBufferedBytes;
      expect(bobHeld).toBeGreaterThan(MiB);
      const m = g.issueRunCredential({ creatorId: 'mallory', projectId: 'p' });
      reqs.push(stalledClient(gurl, m, 8), stalledClient(gurl, m, 8));
      await settledCount(3);
      await g.settled();
      const dropped = logs.filter((e) => e.event === 'call.client_dropped').map((e) => e.creatorId);
      expect(dropped.length).toBeGreaterThanOrEqual(1);
      expect(dropped.every((c) => c === 'mallory')).toBe(true);
      expect(g.stats().clientBufferedBytes).toBeLessThanOrEqual(10 * MiB);
      // bob goes away: his count is released at once
      const withBob = g.stats().clientBufferedBytes;
      reqs[0].destroy();
      expect(await waitFor(async () => g.stats().clientBufferedBytes <= withBob - bobHeld + 65536, 2_000)).toBe(true);
      for (const r of reqs) r.destroy();
      expect(await waitFor(async () => g.stats().clientBufferedBytes === 0, 2_000)).toBe(true);
    } finally {
      for (const r of reqs) r.destroy();
      await g.close();
    }
    // the per-creator bound alone: carol's two connections together may hold 6 MiB
    const logs2: GatewayLogEntry[] = [];
    const g2 = createGateway({ upstreamBaseUrl: up.url, providerApiKey: KEY, charger, log: (e) => logs2.push(e), clientBufferBytes: 64 * MiB, clientBufferTotalBytes: 512 * MiB, clientBufferCreatorBytes: 6 * MiB });
    const gurl2 = (await g2.listen(0, '127.0.0.1')).url;
    const ct = g2.issueRunCredential({ creatorId: 'carol', projectId: 'p' });
    const creqs = [stalledClient(gurl2, ct, 8), stalledClient(gurl2, ct, 8)];
    try {
      await settledCount(5);
      await g2.settled();
      expect(logs2.filter((e) => e.event === 'call.client_dropped').length).toBeGreaterThanOrEqual(1);
      expect(g2.stats().peakClientBufferedBytes).toBeLessThanOrEqual(6 * MiB + 65536);
    } finally {
      for (const r of creqs) r.destroy();
      await g2.close();
    }
    expect(charger.list().map((x) => [x.state, x.costUsdMicros])).toEqual(Array(5).fill(['closed', 3000]));
  }, 60_000);
});
