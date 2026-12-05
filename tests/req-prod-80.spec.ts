// REQ-PROD-80 (decisions 98, 99): a voice attempt whose outcome is unknown is charged, logged, and not repeated by
// itself. RTM: "a dropped connection, a time limit and a reset each leave one charge, one alert and no second request to
// the provider; the agent's next request is a new charge; a refusal known not to be billed is returned as before".
//
// Against the local ElevenLabs stand-in (tests/helpers/voice-elevenlabs.ts) or a stand-in fetch, and the real
// lib/credits on Postgres. Every setting is a test value.
//
// The last block covers "our process died": a child process (tests/helpers/voice-attempt-child.ts) is killed with
// SIGKILL while its request waits on a stand-in that never answers; the attempt it recorded before charging stays
// awaiting the provider's answer, and lib/ops' scheduled task raise_voice_unconfirmed raises it once
// (lib/voice/attempts.ts, supabase/migrations/20261205140000_voice_attempts.sql).
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawn, type ChildProcess } from 'node:child_process';
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { balance } from '../lib/credits';
import { creditsTasks, loadCreditsTaskConfig, alertPayload } from '../lib/ops';
import { ElevenLabsVoice, readVoiceConfig, raiseUnansweredVoiceAttempts } from '../lib/voice';
import type { VoiceRequest } from '../lib/runner';
import { createLedgerTestDb, type LedgerTestDb } from './helpers/ledger-db';
import { ENV as CREDITS_ENV, expectedMicroCredits } from './helpers/credits-db';
import { creatorWithCredits, CREDIT } from './helpers/projects-fakes';
import { startElevenLabs, type ElevenLabsStandIn } from './helpers/voice-elevenlabs';

let t: LedgerTestDb;
let el: ElevenLabsStandIn;
let root: string;
/** A server that takes the request and never answers: the tool's own time limit must end the wait. */
let silent: http.Server;
let silentUrl: string;
let silentRequests = 0;
beforeAll(async () => {
  t = await createLedgerTestDb('reqprod80');
  el = await startElevenLabs();
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-req-prod-80-'));
  silent = http.createServer((req) => { req.resume(); req.on('end', () => { silentRequests += 1; }); });
  await new Promise<void>((r) => silent.listen(0, '127.0.0.1', r));
  silentUrl = `http://127.0.0.1:${(silent.address() as net.AddressInfo).port}`;
});
afterAll(async () => {
  await el?.close();
  silent?.closeAllConnections();
  await new Promise<void>((r) => (silent ? silent.close(() => r()) : r()));
  await t?.drop();
  fs.rmSync(root, { recursive: true, force: true });
});
beforeEach(() => { el.plans.length = 0; });

const COVERS = Number(CREDITS_ENV.CREDIT_COVERS_USD_MICROS);
const PER_CHAR = 100;
const env = (over: Record<string, string> = {}) => ({
  ...CREDITS_ENV,
  VOICE_MODEL: 'test-model', VOICE_ID: 'test-voice', VOICE_USD_MICROS_PER_CHARACTER: String(PER_CHAR), VOICE_RETRIES: '2', VOICE_MAX_CHARACTERS: '200',
  ELEVENLABS_API_KEY: 'test-key', ELEVENLABS_BASE_URL: el.url, ...over,
});
const priceOf = (chars: number) => expectedMicroCredits(chars * PER_CHAR, COVERS);

async function setup(over: Record<string, string> = {}, fetchImpl?: typeof fetch) {
  const { creatorId } = await creatorWithCredits(t.pool, 10);
  const projectId = randomUUID();
  const ws = fs.mkdtempSync(path.join(root, 'ws-'));
  const tool = new ElevenLabsVoice({ db: t.pool, env: env(over), backoffMs: () => 0, ...(fetchImpl ? { fetch: fetchImpl } : {}) });
  const req = (text: string): VoiceRequest => ({ projectId, creatorId, turnId: 'turn-1', workspaceDir: ws, text, name: 'narration', signal: new AbortController().signal });
  const entries = async () => (await t.pool.query(`select id, kind, micro_credits::bigint as m from credit_entries where creator_id = $1 and kind in ('voice', 'voice_return') order by id`, [creatorId])).rows;
  const alerts = async () => (await t.pool.query(`select kind, detail from alerts where detail->>'creatorId' = $1 order by id`, [creatorId])).rows as { kind: string; detail: Record<string, unknown> }[];
  const charged = async () => 10 * CREDIT - (await balance(t.pool, creatorId));
  return { creatorId, projectId, tool, req, entries, alerts, charged };
}

/** A fetch whose connection is reset after the request was written (ECONNRESET), counting the requests. */
function resettingFetch() {
  const f = Object.assign((async () => {
    f.sent += 1;
    const e = new TypeError('fetch failed');
    (e as { cause?: unknown }).cause = Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' });
    throw e;
  }) as unknown as typeof fetch, { sent: 0 });
  return f as typeof fetch & { sent: number };
}

async function expectOneUnconfirmed(s: Awaited<ReturnType<typeof setup>>, chars: number, r: Awaited<ReturnType<ElevenLabsVoice['speak']>>) {
  // One charge, standing.
  const e = await s.entries();
  expect(e.map((x) => x.kind)).toEqual(['voice']);
  expect(await s.charged()).toBe(priceOf(chars));
  // One alert, naming the creator, the project and the amount.
  const a = await s.alerts();
  expect(a.map((x) => x.kind)).toEqual(['voice_unconfirmed']);
  expect(a[0].detail).toMatchObject({ creatorId: s.creatorId, projectId: s.projectId, entryId: Number(e[0].id), microCredits: priceOf(chars), providerCostUsdMicros: chars * PER_CHAR });
  // The agent told: not made, the charge stands, asking again is a new charge.
  expect(r).toMatchObject({ ok: false, refused: 'failed', costMicroCredits: priceOf(chars) });
  expect((r as { message: string }).message).toMatch(/was not made/);
  expect((r as { message: string }).message).toMatch(/new charge/);
}

describe('REQ-PROD-80: an attempt of unknown outcome is charged once, raised once, and not repeated by the tool', () => {
  it('a dropped connection (the stand-in closes the socket after the request): one charge, one alert, no second request', async () => {
    const s = await setup({ VOICE_RETRIES: '3' });
    el.plans.push({ kind: 'drop' }, { kind: 'speak' });
    const before = el.requests.length;
    const r = await s.tool.speak(s.req('Dropped on the way.'));
    expect(el.requests.length - before).toBe(1);
    await expectOneUnconfirmed(s, 19, r);
  });

  it('a time limit passed (a server that never answers, VOICE_REQUEST_TIMEOUT_MS): one charge, one alert, no second request', async () => {
    const s = await setup({ VOICE_RETRIES: '3', ELEVENLABS_BASE_URL: silentUrl, VOICE_REQUEST_TIMEOUT_MS: '300' });
    const before = silentRequests;
    const t0 = Date.now();
    const r = await s.tool.speak(s.req('Waited too long.'));
    expect(Date.now() - t0).toBeLessThan(5_000);
    expect(silentRequests - before).toBe(1);
    await expectOneUnconfirmed(s, 16, r);
    expect((await s.alerts())[0].detail.why).toMatch(/time limit/);
  });

  it('a reset (ECONNRESET after the request was written): one charge, one alert, no second request', async () => {
    const f = resettingFetch();
    const s = await setup({ VOICE_RETRIES: '3' }, f);
    const r = await s.tool.speak(s.req('Reset by peer.'));
    expect(f.sent).toBe(1);
    await expectOneUnconfirmed(s, 14, r);
    expect((await s.alerts())[0].detail.why).toMatch(/ECONNRESET/);
  });

  it('the agent asking again is a new request at a new charge; the first charge still stands', async () => {
    const s = await setup();
    el.plans.push({ kind: 'drop' });
    const first = await s.tool.speak(s.req('Second time pays.'));
    expect(first.ok).toBe(false);
    el.plans.push({ kind: 'speak' });
    const second = await s.tool.speak(s.req('Second time pays.'));
    expect(second).toMatchObject({ ok: true, costMicroCredits: priceOf(17) });
    expect((await s.entries()).map((x) => x.kind)).toEqual(['voice', 'voice']);
    expect(await s.charged()).toBe(2 * priceOf(17));
    expect((await s.alerts()).map((x) => x.kind)).toEqual(['voice_unconfirmed']);
  });

  it('known not billed, as before: an error status is retried on the one charge; a connection refused before sending is retried, then returned', async () => {
    const s = await setup({ VOICE_RETRIES: '2' });
    el.plans.push({ kind: 'error', status: 500, code: 'internal_error' }, { kind: 'error', status: 429, code: 'system_busy' }, { kind: 'speak' });
    const before = el.requests.length;
    const r = await s.tool.speak(s.req('Busy, then fine.'));
    expect(r).toMatchObject({ ok: true, costMicroCredits: priceOf(16) });
    expect(el.requests.length - before).toBe(3);
    expect((await s.entries()).map((x) => x.kind)).toEqual(['voice']);
    expect(await s.alerts()).toEqual([]);

    const port = await new Promise<number>((done) => { const srv = net.createServer().listen(0, '127.0.0.1', () => { const p = (srv.address() as net.AddressInfo).port; srv.close(() => done(p)); }); });
    const s2 = await setup({ VOICE_RETRIES: '1', ELEVENLABS_BASE_URL: `http://127.0.0.1:${port}` });
    const r2 = await s2.tool.speak(s2.req('Nobody home.'));
    expect(r2).toMatchObject({ ok: false, refused: 'failed', costMicroCredits: 0 });
    expect((await s2.entries()).map((x) => x.kind)).toEqual(['voice', 'voice_return']);
    expect(await s2.charged()).toBe(0);
    expect((await s2.alerts()).map((x) => x.kind)).toEqual(['voice_failed']);
  });

  it('an error status after an unknown outcome is never reached: the tool stops at the first unknown, even with retries left', async () => {
    const s = await setup({ VOICE_RETRIES: '5' });
    el.plans.push({ kind: 'error', status: 503, code: 'service_unavailable' }, { kind: 'raw', status: 200, body: '{}' }, { kind: 'speak' });
    const before = el.requests.length;
    const r = await s.tool.speak(s.req('Busy then lost.'));
    expect(el.requests.length - before).toBe(2);   // the 503 (not billed, retried on the same charge), then the unknown
    await expectOneUnconfirmed(s, 15, r);
    el.plans.length = 0;
  });

  it('VOICE_REQUEST_TIMEOUT_MS: default 60,000; a whole number of at least 1', () => {
    const base = env();
    expect(readVoiceConfig(base).requestTimeoutMs).toBe(60_000);
    expect(readVoiceConfig({ ...base, VOICE_REQUEST_TIMEOUT_MS: '1500' }).requestTimeoutMs).toBe(1500);
    expect(() => readVoiceConfig({ ...base, VOICE_REQUEST_TIMEOUT_MS: '0' })).toThrow(/VOICE_REQUEST_TIMEOUT_MS/);
    expect(() => readVoiceConfig({ ...base, VOICE_REQUEST_TIMEOUT_MS: 'soon' })).toThrow(/VOICE_REQUEST_TIMEOUT_MS/);
  });
});

describe('REQ-PROD-80: our process dies during the request', () => {
  const attempts = async (creatorId: string) => (await t.pool.query(`select id, state, settled_by, charge_key, characters, provider_cost_usd_micros::bigint as usd from voice_attempts where creator_id = $1 order by id`, [creatorId])).rows;

  it('every charge is recorded first as an attempt and settled when its end is known: answered, returned, unconfirmed, not charged', async () => {
    const s = await setup({ VOICE_RETRIES: '1' });
    el.plans.push({ kind: 'speak' });
    expect((await s.tool.speak(s.req('Made.'))).ok).toBe(true);
    el.plans.push({ kind: 'drop' });
    await s.tool.speak(s.req('Lost.'));
    el.plans.push({ kind: 'error', status: 500, code: 'internal_error' }, { kind: 'error', status: 500, code: 'internal_error' });
    await s.tool.speak(s.req('Refused twice.'));
    expect((await attempts(s.creatorId)).map((a) => [a.state, a.settled_by])).toEqual([['answered', 'tool'], ['unconfirmed', 'tool'], ['returned', 'tool']]);
    // the scheduler finds nothing open and raises nothing more
    expect((await raiseUnansweredVoiceAttempts(t.pool, { afterSeconds: 0 })).raised.filter((x) => x.creatorId === s.creatorId)).toEqual([]);
    expect((await s.alerts()).map((x) => x.kind)).toEqual(['voice_unconfirmed', 'voice_failed']);

    // a balance that does not cover it: the attempt was recorded, nothing was taken, it is settled as not charged
    const { creatorId: poorId } = await creatorWithCredits(t.pool, 0);
    const r = await s.tool.speak({ ...s.req('Too dear.'), creatorId: poorId });
    expect(r).toMatchObject({ ok: false, refused: 'credits' });
    expect((await attempts(poorId)).map((a) => [a.state, a.settled_by])).toEqual([['not_charged', 'tool']]);
  });

  it('killed mid-request: the charge stands, the attempt stays open, and the scheduled task raises ONE voice_unconfirmed naming the creator, the project and the amount', async () => {
    const s = await setup({ VOICE_RETRIES: '3', ELEVENLABS_BASE_URL: silentUrl, VOICE_REQUEST_TIMEOUT_MS: '600000' });
    const text = 'Killed while waiting.';
    const sentBefore = silentRequests;
    const ws = fs.mkdtempSync(path.join(root, 'ws-kill-'));
    let child: ChildProcess | null = null;
    try {
      child = spawn(process.execPath, ['--import', 'tsx', path.join(__dirname, 'helpers', 'voice-attempt-child.ts'), JSON.stringify({
        dbUrl: t.url, env: env({ VOICE_RETRIES: '3', ELEVENLABS_BASE_URL: silentUrl, VOICE_REQUEST_TIMEOUT_MS: '600000' }),
        creatorId: s.creatorId, projectId: s.projectId, turnId: 'turn-killed', workspaceDir: ws, text,
      })], { stdio: ['ignore', 'pipe', 'pipe'] });
      let out = '';
      child.stdout!.on('data', (d) => { out += String(d); });
      child.stderr!.on('data', (d) => { out += String(d); });
      // the request has reached the provider (the stand-in counts it when its body has arrived) and the charge is written
      const until = Date.now() + 60_000;
      while ((!out.includes('CHARGED') || silentRequests - sentBefore < 1) && Date.now() < until) await new Promise((r) => setTimeout(r, 25));
      expect(out).toContain('CHARGED');
      expect(silentRequests - sentBefore).toBe(1);
      child.kill('SIGKILL');
      await new Promise<void>((r) => (child!.exitCode !== null || child!.signalCode !== null ? r() : child!.once('exit', () => r())));
      expect(out).not.toContain('ENDED');
    } finally {
      if (child && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    }
    expect(silentRequests - sentBefore).toBe(1); // one request, never repeated

    // the charge stands; no alert yet; the attempt awaits the provider's answer
    expect(await s.charged()).toBe(priceOf([...text].length));
    expect(await s.alerts()).toEqual([]);
    expect((await attempts(s.creatorId)).map((a) => a.state)).toEqual(['awaiting_answer']);

    // not yet past the time limit: nothing raised
    const young = creditsTasks(t.pool, { env: CREDITS_ENV, config: { ...loadCreditsTaskConfig({}), voiceUnconfirmedAfterSeconds: 3600 } }).find((x) => x.name === 'raise_voice_unconfirmed')!;
    await young.run();
    expect(await s.alerts()).toEqual([]);

    // past it (VOICE_UNCONFIRMED_AFTER_SECONDS read from the settings, a test value of 1 s): one alert, from the scheduler's own task list
    await new Promise((r) => setTimeout(r, 1_100));
    const cfg = loadCreditsTaskConfig({ VOICE_UNCONFIRMED_AFTER_SECONDS: '1' });
    expect(cfg.voiceUnconfirmedAfterSeconds).toBe(1);
    const task = creditsTasks(t.pool, { env: CREDITS_ENV, config: cfg }).find((x) => x.name === 'raise_voice_unconfirmed')!;
    const summary = await task.run();
    expect(summary).toMatchObject({ raised: expect.any(Number) });
    const [entry] = await s.entries();
    const a = await s.alerts();
    expect(a.map((x) => x.kind)).toEqual(['voice_unconfirmed']);
    expect(a[0].detail).toMatchObject({ creatorId: s.creatorId, projectId: s.projectId, turnId: 'turn-killed', entryId: Number(entry.id), microCredits: priceOf([...text].length), providerCostUsdMicros: [...text].length * PER_CHAR, raisedBy: 'scheduler' });
    expect((await attempts(s.creatorId)).map((x) => [x.state, x.settled_by])).toEqual([['unconfirmed', 'scheduler']]);
    // what the team reads names them and the cost
    const p = alertPayload({ id: 1, kind: 'voice_unconfirmed', job_id: null, created_at: new Date(), detail: a[0].detail });
    expect(p).toMatchObject({ creatorId: s.creatorId, projectId: s.projectId });
    expect(p.cost).toMatch(/credits/);

    // exactly once: run again, and from two schedulers at once
    await Promise.all([task.run(), task.run(), raiseUnansweredVoiceAttempts(t.pool, { afterSeconds: 0 })]);
    expect((await s.alerts()).length).toBe(1);
    // the charge still stands (the team gives it back by hand)
    expect(await s.charged()).toBe(priceOf([...text].length));
  }, 120_000);

  it('VOICE_UNCONFIRMED_AFTER_SECONDS: a whole number of at least 1, placeholder 900', () => {
    expect(loadCreditsTaskConfig({}).voiceUnconfirmedAfterSeconds).toBe(900);
    expect(() => loadCreditsTaskConfig({ VOICE_UNCONFIRMED_AFTER_SECONDS: 'soon' })).toThrow(/VOICE_UNCONFIRMED_AFTER_SECONDS/);
  });
});
