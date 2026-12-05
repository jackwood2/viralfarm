// Verifier's fifth-pass attacks on lib/voice as changed in 99ebcac (REQ-PROD-58, 60, 61): every request outcome against
// what is charged, returned, reconciled and raised; the reconcile step against the `character-cost` header absent,
// zero, non-numeric and absurd, and against a process that dies between its two writes. Against the local ElevenLabs
// stand-in (tests/helpers/voice-elevenlabs.ts) and lib/credits on Postgres. No real ElevenLabs request.
//
// A test showing a fault FAILS now and is titled FAULT; a recorded risk passes and is titled RISK.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { balance } from '../lib/credits';
import { creditsTasks } from '../lib/ops/scheduler';
import { ElevenLabsVoice } from '../lib/voice';
import type { VoiceRequest } from '../lib/runner';
import { createLedgerTestDb, type LedgerTestDb } from './helpers/ledger-db';
import { ENV as CREDITS_ENV, expectedMicroCredits } from './helpers/credits-db';
import { creatorWithCredits, CREDIT } from './helpers/projects-fakes';
import { startElevenLabs, type ElevenLabsStandIn } from './helpers/voice-elevenlabs';

let t: LedgerTestDb;
let el: ElevenLabsStandIn;
let root: string;
beforeAll(async () => {
  t = await createLedgerTestDb('voiceverify5');
  el = await startElevenLabs();
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-voice-verify5-'));
});
afterAll(async () => { await el?.close(); await t?.drop(); fs.rmSync(root, { recursive: true, force: true }); });
beforeEach(() => { el.plans.length = 0; });

const COVERS = Number(CREDITS_ENV.CREDIT_COVERS_USD_MICROS);
const PER_CHAR = 100;
const env = (over: Record<string, string> = {}) => ({
  ...CREDITS_ENV,
  VOICE_MODEL: 'test-model', VOICE_ID: 'test-voice', VOICE_USD_MICROS_PER_CHARACTER: String(PER_CHAR), VOICE_RETRIES: '2', VOICE_MAX_CHARACTERS: '500',
  ELEVENLABS_API_KEY: 'test-key', ELEVENLABS_BASE_URL: el.url, ...over,
});
const priceOf = (chars: number) => expectedMicroCredits(chars * PER_CHAR, COVERS);
const TEXT = 'Hello there, world.'; // 19 characters
const alertsOf = async (creatorId: string) => (await t.pool.query(`select kind, detail from alerts where detail->>'creatorId' = $1 order by id`, [creatorId])).rows.map((r) => r.kind as string);
const entriesOf = async (creatorId: string) => (await t.pool.query(
  `select kind, micro_credits::bigint as mc, idempotency_key as key from credit_entries where creator_id = $1 and kind in ('voice', 'voice_return') order by id`, [creatorId],
)).rows.map((r) => ({ kind: r.kind as string, mc: Number(r.mc), key: String(r.key).replace(/:[0-9a-f-]{36}$/, ':<uuid>').replace(/:\d+$/, ':<entry>') }));

async function setup(credits = 100, o: { db?: pg.Pool; fetch?: typeof fetch; over?: Record<string, string> } = {}) {
  const { creatorId } = await creatorWithCredits(t.pool, credits);
  const projectId = randomUUID();
  const ws = fs.mkdtempSync(path.join(root, 'ws-'));
  const tool = new ElevenLabsVoice({ db: o.db ?? t.pool, env: env(o.over), backoffMs: () => 0, ...(o.fetch ? { fetch: o.fetch } : {}) });
  const req = (text = TEXT, signal = new AbortController().signal): VoiceRequest => ({ projectId, creatorId, turnId: 'turn-1', workspaceDir: ws, text, name: 'narration', signal });
  const charged = async () => credits * CREDIT - (await balance(t.pool, creatorId));
  return { creatorId, projectId, ws, tool, req, charged };
}

describe('the reconcile step against the character-cost header', () => {
  it('header absent: the charge taken before the request stands (characters x rate), nothing raised', async () => {
    const s = await setup();
    el.plans.push({ kind: 'speak', headers: { 'character-cost': '' } });
    const r = await s.tool.speak(s.req());
    expect(r).toMatchObject({ ok: true, costMicroCredits: priceOf(19) });
    expect(await s.charged()).toBe(priceOf(19));
    expect(await alertsOf(s.creatorId)).toEqual([]);
  });

  it('header not a whole number ("12.5", "-3", "abc", "1e3", "19 19"): the estimate stands, nothing else written', async () => {
    for (const h of ['12.5', '-3', 'abc', '1e3', '19 19', '0x13']) {
      const s = await setup();
      el.plans.push({ kind: 'speak', headers: { 'character-cost': h } });
      const r = await s.tool.speak(s.req());
      expect(r, h).toMatchObject({ ok: true, costMicroCredits: priceOf(19) });
      expect(await s.charged(), h).toBe(priceOf(19));
      expect((await entriesOf(s.creatorId)).length, h).toBe(1);
    }
  });

  it('header "0" (ElevenLabs says it billed nothing): the creator ends up charged nothing, the audio kept, one zero entry and one return', async () => {
    const s = await setup();
    el.plans.push({ kind: 'speak', headers: { 'character-cost': '0' } });
    const r = await s.tool.speak(s.req());
    console.log(`[verify] character-cost 0: ${JSON.stringify(r).slice(0, 200)}; entries ${JSON.stringify(await entriesOf(s.creatorId))}`);
    expect(r).toMatchObject({ ok: true, costMicroCredits: 0 });
    expect(await s.charged()).toBe(0);
  });

  it('header lower than the characters sent (10 of 19), the balance covering both: charged exactly 10 x rate (billed charged, first returned)', async () => {
    const s = await setup();
    el.plans.push({ kind: 'speak', headers: { 'character-cost': '10' } });
    const r = await s.tool.speak(s.req());
    expect(r).toMatchObject({ ok: true, costMicroCredits: priceOf(10) });
    expect(await s.charged()).toBe(priceOf(10));
    expect(await entriesOf(s.creatorId)).toEqual([
      { kind: 'voice', mc: -priceOf(19), key: 'voice:turn-1:<uuid>' },
      { kind: 'voice', mc: -priceOf(10), key: 'voice_billed:<entry>' },
      { kind: 'voice_return', mc: priceOf(19), key: 'voice_return:<entry>' },
    ]);
  });

  it('RISK: header lower than the characters sent while the balance covers only the first charge: the creator stays overcharged (19 for 10 billed) until the team refunds; raised voice_overcharged', async () => {
    // a balance of exactly the first charge: the billed charge, taken before the first is returned, is refused
    const { creatorId } = await creatorWithCredits(t.pool, 0);
    const projectId = randomUUID();
    const credits = priceOf(19);
    await (await import('../lib/credits')).purchaseCredits(t.pool, { creatorId, microCredits: credits, hasPaidPlan: true, verified: true, idempotencyKey: `buy-${randomUUID()}` });
    const ws = fs.mkdtempSync(path.join(root, 'ws-'));
    const tool = new ElevenLabsVoice({ db: t.pool, env: env(), backoffMs: () => 0 });
    el.plans.push({ kind: 'speak', headers: { 'character-cost': '10' } });
    const r = await tool.speak({ projectId, creatorId, turnId: 'turn-1', workspaceDir: ws, text: TEXT, name: 'narration', signal: new AbortController().signal });
    expect(r).toMatchObject({ ok: true, costMicroCredits: priceOf(19) });
    expect(await balance(t.pool, creatorId)).toBe(0);
    expect(await alertsOf(creatorId)).toEqual(['voice_overcharged']);
  });

  it('RISK: an absurd header (1,000 x the characters sent) is believed with no bound: a creator whose balance covers it is charged 19,000 characters for 19 sent', async () => {
    const s = await setup(5_000);
    el.plans.push({ kind: 'speak', headers: { 'character-cost': '19000' } });
    const r = await s.tool.speak(s.req());
    console.log(`[verify] character-cost 19000 for 19 characters: charged ${(await s.charged()) / CREDIT} credits (${priceOf(19) / CREDIT} for 19); alerts ${JSON.stringify(await alertsOf(s.creatorId))}`);
    expect(r).toMatchObject({ ok: true });
    expect(await s.charged()).toBe(priceOf(19_000));
    expect(await alertsOf(s.creatorId)).toEqual([]);   // nothing raised: the team is not told the header was out of bounds
  });

  it('an absurd header the balance does not cover: the first charge stands, the shortfall raised voice_cost_not_covered (ViralFarm carries it, visibly)', async () => {
    const s = await setup(5);
    el.plans.push({ kind: 'speak', headers: { 'character-cost': '19000' } });
    const r = await s.tool.speak(s.req());
    expect(r).toMatchObject({ ok: true, costMicroCredits: priceOf(19) });
    expect(await s.charged()).toBe(priceOf(19));
    expect(await alertsOf(s.creatorId)).toEqual(['voice_cost_not_covered']);
  });
});

/**
 * A pool that "dies" (every later connect never resolves, as a process killed at that point would never go on) right
 * after the transaction that wrote the reconcile's `voice_billed:` charge committed.
 */
function dyingAfterBilled(target: pg.Pool): { db: pg.Pool; died: () => boolean } {
  let dead = false;
  const db = new Proxy(target, {
    get(o, prop, recv) {
      if (prop === 'connect') {
        return async () => {
          if (dead) return new Promise(() => {});
          const c = await o.connect();
          let sawBilled = false;
          const q = c.query.bind(c);
          (c as unknown as { query: unknown }).query = async (...a: unknown[]) => {
            const params = a[1];
            if (Array.isArray(params) && params.some((p) => typeof p === 'string' && p.startsWith('voice_billed:'))) sawBilled = true;
            const res = await (q as (...x: unknown[]) => Promise<unknown>)(...a);
            if (sawBilled && typeof a[0] === 'string' && /^\s*commit\b/i.test(a[0])) dead = true;
            return res;
          };
          return c;
        };
      }
      if (prop === 'query') {
        return (...a: unknown[]) => (dead ? new Promise(() => {}) : (o.query as (...x: unknown[]) => unknown)(...a));
      }
      return Reflect.get(o, prop, recv);
    },
  });
  return { db, died: () => dead };
}

describe('a process that dies between the reconcile\'s two writes', () => {
  // Was: "FAULT (low): the billed charge is written, the first charge is never returned ..." (V5-1). Closed by 3ec0430
  // (lib/credits swapVoiceCharge: one transaction); the session killed before each of the swap's queries is in
  // tests/credits-verify6-swap.spec.ts. Retitled by the day-2 Verifier (docs/verification/day2-2026-12-05.md).
  it('a process that dies right after the reconcile\'s commit leaves the billed charge AND the first charge\'s return (one transaction): the creator pays the 10 billed characters once', async () => {
    const { db, died } = dyingAfterBilled(t.pool);
    const s = await setup(100, { db });
    el.plans.push({ kind: 'speak', headers: { 'character-cost': '10' } });
    void s.tool.speak(s.req());                         // never settles: the process "died"
    const until = Date.now() + 10_000;
    while (!died() && Date.now() < until) await new Promise((r) => setTimeout(r, 20));
    expect(died()).toBe(true);
    // A new process: every scheduled credits task runs (none looks at voice charges).
    for (const task of creditsTasks(t.pool, { config: { intervals: { charge_pending_model_calls: 60, expire_due_purchases: 60, raise_open_model_calls: 60 } } as never, env: env() })) await task.run();
    const entries = await entriesOf(s.creatorId);
    const alerts = await alertsOf(s.creatorId);
    console.log(`[verify] died between the reconcile's writes: entries ${JSON.stringify(entries)}; charged ${(await s.charged()) / CREDIT} credits for ${priceOf(10) / CREDIT} billed; alerts ${JSON.stringify(alerts)}`);
    // One generation of 10 billed characters: the creator should end up paying 10 x rate, or the team should be told.
    const told = alerts.length > 0;
    const charged = await s.charged();
    expect(charged === priceOf(10) || told, `charged ${charged} for ${priceOf(10)} billed; told ${told}`).toBe(true);
  }, 30_000);
});

describe('every request outcome against the money (one speak, VOICE_RETRIES 2)', () => {
  /** What each outcome does: charged (net), the alerts raised, the result. */
  const cases: { name: string; plans: Parameters<ElevenLabsStandIn['plans']['push']>; ok: boolean; net: number; alerts: string[]; requests: number }[] = [
    { name: '200 with audio', plans: [{ kind: 'speak' }], ok: true, net: priceOf(19), alerts: [], requests: 1 },
    { name: '429 then 200', plans: [{ kind: 'error', status: 429, code: 'too_many_concurrent_requests' }, { kind: 'speak' }], ok: true, net: priceOf(19), alerts: [], requests: 2 },
    { name: '500, 503, 429 (all fail)', plans: [{ kind: 'error', status: 500, code: 'x' }, { kind: 'error', status: 503, code: 'x' }, { kind: 'error', status: 429, code: 'x' }], ok: false, net: 0, alerts: ['voice_failed'], requests: 3 },
    { name: '402 (our account out of credit)', plans: [{ kind: 'error', status: 402, code: 'payment_required' }], ok: false, net: 0, alerts: ['voice_provider_out_of_credits'], requests: 1 },
    { name: '401 quota_exceeded', plans: [{ kind: 'error', status: 401, code: 'quota_exceeded' }], ok: false, net: 0, alerts: ['voice_provider_out_of_credits'], requests: 1 },
    { name: '400 refused', plans: [{ kind: 'error', status: 400, code: 'invalid_text' }], ok: false, net: 0, alerts: ['voice_request_refused'], requests: 1 },
    { name: 'connection dropped, then 200', plans: [{ kind: 'drop' }, { kind: 'speak' }], ok: true, net: 2 * priceOf(19), alerts: ['voice_unconfirmed'], requests: 2 },
    { name: '200 without audio x3', plans: [{ kind: 'raw', status: 200, body: '{}' }, { kind: 'raw', status: 200, body: '{}' }, { kind: 'raw', status: 200, body: '{}' }], ok: false, net: 3 * priceOf(19), alerts: ['voice_unconfirmed', 'voice_unconfirmed', 'voice_unconfirmed', 'voice_failed'], requests: 3 },
    { name: '200 with an unreadable body, then 500, then 200', plans: [{ kind: 'raw', status: 200, body: '{not json' }, { kind: 'error', status: 500, code: 'x' }, { kind: 'speak' }], ok: true, net: 2 * priceOf(19), alerts: ['voice_unconfirmed'], requests: 3 },
  ];
  for (const c of cases) {
    it(`${c.name}: net charge ${c.net / priceOf(19)} x the price, alerts ${c.alerts.join(', ') || 'none'}`, async () => {
      const s = await setup();
      const before = el.requests.length;
      el.plans.push(...c.plans);
      const r = await s.tool.speak(s.req());
      expect(await s.tool.alertsWritten(5_000)).toBe(true);
      expect(r.ok).toBe(c.ok);
      expect(el.requests.length - before).toBe(c.requests);
      expect(await s.charged()).toBe(c.net);
      expect(r.costMicroCredits).toBe(c.net);
      expect(await alertsOf(s.creatorId)).toEqual(c.alerts);
      // the books add up: every voice charge either stands or is returned once
      const e = await entriesOf(s.creatorId);
      expect(e.filter((x) => x.kind === 'voice_return').length).toBe(e.filter((x) => x.kind === 'voice').length - c.net / priceOf(19));
    });
  }

  it('a connection refused before anything was sent (ECONNREFUSED) on every try: nothing charged, the charge carried then returned once', async () => {
    const refused = (async () => { const e = new TypeError('fetch failed'); (e as { cause?: unknown }).cause = Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }); throw e; }) as typeof fetch;
    const s = await setup(100, { fetch: refused });
    const r = await s.tool.speak(s.req());
    expect(r).toMatchObject({ ok: false, costMicroCredits: 0 });
    expect(await s.charged()).toBe(0);
    expect(await entriesOf(s.creatorId)).toEqual([
      { kind: 'voice', mc: -priceOf(19), key: 'voice:turn-1:<uuid>' },
      { kind: 'voice_return', mc: priceOf(19), key: 'voice_return:<entry>' },
    ]);
  });

  it('RISK: a socket reset after the request was written (ECONNRESET) counts as unknown on every try: 3 tries, 3 charges stand for a voice the creator never got (each raised voice_unconfirmed)', async () => {
    const reset = (async () => { const e = new TypeError('fetch failed'); (e as { cause?: unknown }).cause = Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }); throw e; }) as typeof fetch;
    const s = await setup(100, { fetch: reset });
    const r = await s.tool.speak(s.req());
    expect(await s.tool.alertsWritten(5_000)).toBe(true);
    expect(r).toMatchObject({ ok: false, costMicroCredits: 3 * priceOf(19) });
    expect(await s.charged()).toBe(3 * priceOf(19));
    expect(await alertsOf(s.creatorId)).toEqual(['voice_unconfirmed', 'voice_unconfirmed', 'voice_unconfirmed', 'voice_failed']);
  });

  it('the balance covers the first try only: a 500 carries the charge (no second charge needed), the 200 is paid once', async () => {
    const { creatorId } = await creatorWithCredits(t.pool, 0);
    await (await import('../lib/credits')).purchaseCredits(t.pool, { creatorId, microCredits: priceOf(19), hasPaidPlan: true, verified: true, idempotencyKey: `buy-${randomUUID()}` });
    const ws = fs.mkdtempSync(path.join(root, 'ws-'));
    const tool = new ElevenLabsVoice({ db: t.pool, env: env(), backoffMs: () => 0 });
    el.plans.push({ kind: 'error', status: 500, code: 'x' }, { kind: 'speak' });
    const r = await tool.speak({ projectId: randomUUID(), creatorId, turnId: 'turn-1', workspaceDir: ws, text: TEXT, name: 'narration', signal: new AbortController().signal });
    expect(r).toMatchObject({ ok: true, costMicroCredits: priceOf(19) });
    expect(await balance(t.pool, creatorId)).toBe(0);
  });

  it('the balance covers the first try only, which is unknown (dropped): the retry is refused for credits, nothing more sent, the first charge stands and is raised', async () => {
    const { creatorId } = await creatorWithCredits(t.pool, 0);
    await (await import('../lib/credits')).purchaseCredits(t.pool, { creatorId, microCredits: priceOf(19), hasPaidPlan: true, verified: true, idempotencyKey: `buy-${randomUUID()}` });
    const ws = fs.mkdtempSync(path.join(root, 'ws-'));
    const tool = new ElevenLabsVoice({ db: t.pool, env: env(), backoffMs: () => 0 });
    const before = el.requests.length;
    el.plans.push({ kind: 'drop' }, { kind: 'speak' });
    const r = await tool.speak({ projectId: randomUUID(), creatorId, turnId: 'turn-1', workspaceDir: ws, text: TEXT, name: 'narration', signal: new AbortController().signal });
    expect(await tool.alertsWritten(5_000)).toBe(true);
    expect(r).toMatchObject({ ok: false, refused: 'credits', costMicroCredits: priceOf(19) });
    expect(el.requests.length - before).toBe(1);
    expect(await balance(t.pool, creatorId)).toBe(0);
    expect(await alertsOf(creatorId)).toEqual(['voice_unconfirmed']);
    el.plans.length = 0;
  });
});
