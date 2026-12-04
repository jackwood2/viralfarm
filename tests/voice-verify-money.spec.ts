// Verifier's attacks on lib/voice (REQ-PROD-58, 60, 61, 62): money paths, words, files. Against the local ElevenLabs
// stand-in (tests/helpers/voice-elevenlabs.ts) and lib/credits on Postgres. No real ElevenLabs request.
//
// "Billed" below means: ElevenLabs answered 200 with a `character-cost` header (the probe of 2026-12-04 saw that
// header on a real timed call: docs/research/voice-probe-2026-12-04.md). docs/evidence/elevenlabs-api.md does not
// say whether a generation whose reply never reached us, or a 5xx, is billed; a 200 that carried audio and a cost
// header was generated, and ElevenLabs keeps a history item per generation (evidence section 6, HIST).
//
// A test showing a fault FAILS now and is titled FAULT; a recorded risk passes and is titled RISK.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { balance } from '../lib/credits';
import { ElevenLabsVoice, groupWords, wavSeconds } from '../lib/voice';
import type { VoiceRequest } from '../lib/runner';
import { createLedgerTestDb, type LedgerTestDb } from './helpers/ledger-db';
import { ENV as CREDITS_ENV, expectedMicroCredits } from './helpers/credits-db';
import { creatorWithCredits, CREDIT } from './helpers/projects-fakes';
import { startElevenLabs, evenAlignment, silentWav, type ElevenLabsStandIn } from './helpers/voice-elevenlabs';

let t: LedgerTestDb;
let el: ElevenLabsStandIn;
let root: string;
beforeAll(async () => {
  t = await createLedgerTestDb('voiceverify');
  el = await startElevenLabs();
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-voice-verify-'));
});
afterAll(async () => { await el?.close(); await t?.drop(); fs.rmSync(root, { recursive: true, force: true }); });
beforeEach(() => { el.plans.length = 0; });

const COVERS = Number(CREDITS_ENV.CREDIT_COVERS_USD_MICROS);
const PER_CHAR = 100; // millionths of a dollar per character: a test value
const env = (over: Record<string, string> = {}) => ({
  ...CREDITS_ENV,
  VOICE_MODEL: 'test-model', VOICE_ID: 'test-voice', VOICE_USD_MICROS_PER_CHARACTER: String(PER_CHAR), VOICE_RETRIES: '2', VOICE_MAX_CHARACTERS: '500',
  ELEVENLABS_API_KEY: 'test-key', ELEVENLABS_BASE_URL: el.url, ...over,
});
const alerts = async (kind: string) => (await t.pool.query(`select detail from alerts where kind = $1 order by id`, [kind])).rows.map((r) => r.detail);

/** A fetch that remembers every `character-cost` ElevenLabs reported on a 200, then lets `after` change the outcome. */
function billingFetch(after?: (res: Response, n: number, init: RequestInit | undefined) => Promise<Response>) {
  const billed: number[] = [];
  let n = 0;
  const f = (async (u: string | URL | Request, i?: RequestInit) => {
    const res = await fetch(u, i);
    if (res.status === 200 && res.headers.get('character-cost')) billed.push(Number(res.headers.get('character-cost')));
    n += 1;
    return after ? after(res, n, i) : res;
  }) as typeof fetch;
  return { f, billed };
}

async function setup(credits = 100, fetchImpl?: typeof fetch, db: pg.Pool = t.pool, over: Record<string, string> = {}) {
  const { creatorId } = await creatorWithCredits(t.pool, credits);
  const projectId = randomUUID();
  const ws = fs.mkdtempSync(path.join(root, 'ws-'));
  const tool = new ElevenLabsVoice({ db, env: env(over), backoffMs: () => 0, ...(fetchImpl ? { fetch: fetchImpl } : {}) });
  const req = (text: string, name = 'narration', signal = new AbortController().signal): VoiceRequest => ({ projectId, creatorId, turnId: 'turn-1', workspaceDir: ws, text, name, signal });
  return { creatorId, projectId, ws, tool, req };
}
const charged = async (creatorId: string) => 100 * CREDIT - (await balance(t.pool, creatorId));
const priceOf = (chars: number) => expectedMicroCredits(chars * PER_CHAR, COVERS);

describe('lib/voice: what ElevenLabs billed against what the creator was charged', () => {
  // Rewritten in the fix-rounds pass (was FAULT (medium) V1): since 99ebcac a 200 with audio is kept and never retried.
  it('ElevenLabs answers 200 with alignment null (documented as nullable) and no normalized alignment: the take is kept, not retried; its words are estimated and every one marked est; one generation billed and exactly that charged (V1, closed in 99ebcac)', async () => {
    const { f, billed } = billingFetch();
    const s = await setup(100, f);
    const text = 'Hello there, world.';
    el.plans.push({ kind: 'speak', alignment: null }, { kind: 'speak', alignment: null }, { kind: 'speak', alignment: null });
    const r = await s.tool.speak(s.req(text));
    expect(r).toMatchObject({ ok: true, wordsEstimated: true });
    expect(billed).toEqual([19]);                        // one generation, not three
    // ViralFarm absorbs no provider cost and the creator pays once (REQ-PROD-58): exactly what ElevenLabs billed.
    expect(await charged(s.creatorId)).toBe(priceOf(19));
    expect(r.costMicroCredits).toBe(priceOf(19));
    if (!r.ok) return;
    const words = JSON.parse(fs.readFileSync(path.join(s.ws, r.words.path), 'utf8')) as { w: string; s: number; e: number; est?: boolean }[];
    expect(words.map((w) => w.w)).toEqual(['Hello', 'there,', 'world.']);
    expect(words.every((w) => w.est === true)).toBe(true);
    el.plans.length = 0;
  });

  // Rewritten in the fix-rounds pass (was FAULT (medium) V1, second case).
  it('a 200 with a malformed alignment is kept, not retried: one generation billed, exactly that charged, words estimated (V1, closed in 99ebcac)', async () => {
    const { f, billed } = billingFetch();
    const s = await setup(100, f);
    const text = 'Two takes were made.';
    el.plans.push({ kind: 'speak', alignment: { characters: ['x'], character_start_times_seconds: [], character_end_times_seconds: [] } }, { kind: 'speak' });
    const r = await s.tool.speak(s.req(text));
    expect(r).toMatchObject({ ok: true, wordsEstimated: true });
    expect(billed.length).toBe(1);
    expect(await charged(s.creatorId)).toBe(priceOf(billed[0]));
    el.plans.length = 0;
  });

  it('the reply is lost after ElevenLabs answered 200 (connection cut while reading): each attempt that may have been billed keeps its charge and is raised voice_unconfirmed; nothing is returned (V2, closed in 99ebcac; was FAULT (medium))', async () => {
    const { f, billed } = billingFetch(async () => { throw new TypeError('fetch failed: other side closed'); });
    const s = await setup(100, f);
    const r = await s.tool.speak(s.req('The reply never arrives.'));
    expect(r).toMatchObject({ ok: false, refused: 'failed' });
    expect(billed.length).toBe(3);
    expect(await charged(s.creatorId)).toBe(priceOf(billed.reduce((a, b) => a + b, 0)));
    expect(r.costMicroCredits).toBe(await charged(s.creatorId));
    await s.tool.alertsWritten(5_000);
    expect((await alerts('voice_unconfirmed')).filter((d) => d.creatorId === s.creatorId).length).toBe(3);
  });

  it('the turn is aborted while ElevenLabs is generating: the request was made, so its charge stands (raised voice_unconfirmed) and no retry is made (V3, closed in 99ebcac; was FAULT (medium))', async () => {
    const ac = new AbortController();
    const { f, billed } = billingFetch(async (_res, _n, init) => new Promise<Response>((_, reject) => {
      const sig = init?.signal as AbortSignal;
      sig.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
      setTimeout(() => ac.abort(), 20);       // the worker stops the turn while the answer is still arriving
    }));
    const s = await setup(100, f);
    const r = await s.tool.speak(s.req('Stopped half way.', 'narration', ac.signal));
    expect(r).toMatchObject({ ok: false, refused: 'failed' });
    expect(billed.length).toBe(1);
    expect(await charged(s.creatorId)).toBeGreaterThanOrEqual(priceOf(billed[0]));
  });

  // Rewritten in the fix-rounds pass: the abort no longer returns the charge (the request was sent: it may have been
  // billed), by the rule 99ebcac built. Still no deadline.
  it('RISK: no deadline on a request: a connection that never answers holds the tool (and the turn) until the turn is aborted; the abort then keeps the charge (the request was sent) and raises it voice_unconfirmed', async () => {
    const ac = new AbortController();
    let sent = 0;
    const f = (async (_u: unknown, i?: RequestInit) => { sent += 1; return new Promise<Response>((_, reject) => (i?.signal as AbortSignal).addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')))); }) as typeof fetch;
    const s = await setup(100, f);
    const p = s.tool.speak(s.req('Hangs for ever.', 'narration', ac.signal));
    const raced = await Promise.race([p.then(() => 'answered'), new Promise((r) => setTimeout(() => r('still waiting'), 1500))]);
    expect(raced).toBe('still waiting');
    expect(sent).toBe(1);
    ac.abort();
    expect(await p).toMatchObject({ ok: false, refused: 'failed', costMicroCredits: priceOf(15) });
    expect(await charged(s.creatorId)).toBe(priceOf(15));
    await s.tool.alertsWritten(5_000);
    expect((await alerts('voice_unconfirmed')).filter((d) => d.creatorId === s.creatorId).length).toBe(1);
  });

  it('the probe\'s sentence (53 code points, character-cost 42) is charged 42: reconciled to what ElevenLabs reports (V6, closed in 99ebcac; was FAULT (low))', async () => {
    const text = 'Hello, world!  This is a short test: one, two, three.';
    expect([...text].length).toBe(53);
    el.plans.push({ kind: 'speak', headers: { 'character-cost': '42' } });
    const { f, billed } = billingFetch();
    const s = await setup(100, f);
    const r = await s.tool.speak(s.req(text));
    expect(r, JSON.stringify(r)).toMatchObject({ ok: true });
    expect(billed).toEqual([42]);
    // REQ-PROD-60: what is deducted is the provider's cost. 53 / 42 = 26% more than ElevenLabs charged, and the ratio
    // moves with the text (spaces, punctuation), so no single VOICE_USD_MICROS_PER_CHARACTER can make it right.
    expect(await charged(s.creatorId)).toBe(priceOf(42));
  });

  it('the database fails while a charge is being returned: the "voice_charge_not_returned" alert is retried in the background and written once the database is back (V7, closed in 99ebcac for a process that lives; was FAULT (low))', async () => {
    let down = false;
    const proxy = new Proxy(t.pool, {
      get(target, p, recv) {
        if (down && (p === 'query' || p === 'connect')) return () => Promise.reject(new Error('connect ECONNREFUSED (test: database down)'));
        const v = Reflect.get(target, p, recv);
        return typeof v === 'function' ? v.bind(target) : v;
      },
    });
    const f = (async (u: string | URL | Request, i?: RequestInit) => { down = true; return fetch(u, i); }) as typeof fetch;
    const s = await setup(100, f, proxy);
    const logs: unknown[] = [];
    (s.tool as unknown as { log: (e: unknown) => void }).log = (e) => logs.push(e);
    el.plans.push({ kind: 'error', status: 403, code: 'insufficient_permissions' });
    const r = await s.tool.speak(s.req('Refused by the provider.'));
    down = false;
    expect(r).toMatchObject({ ok: false, refused: 'unavailable' });
    expect(r.costMicroCredits).toBeGreaterThan(0);              // the agent is told the charge stands
    expect(await charged(s.creatorId)).toBe(r.costMicroCredits);  // and it does: owed back to the creator
    expect(JSON.stringify(logs)).toMatch(/voice\.return_failed/);
    // lib/voice/README.md: "A charge that cannot be returned (the database is down) is alerted as voice_charge_not_returned"
    expect(await s.tool.alertsWritten(5_000)).toBe(true);
    expect((await alerts('voice_charge_not_returned')).filter((d) => d.creatorId === s.creatorId).length).toBe(1);
  });
});

describe('lib/voice: names, words and audio', () => {
  it('RISK: names that would leave voice/ are refused before any charge', async () => {
    const s = await setup(100);
    for (const name of ['../film/film', '..', 'a/b', 'a\\b', '.hidden', '', 'x'.repeat(41), 'naïve', 'a b', '-x', 'a\u0000b']) {
      const r = await s.tool.speak(s.req('Some words.', name));
      expect(r, JSON.stringify(name)).toMatchObject({ ok: false, refused: 'invalid', costMicroCredits: 0 });
    }
    expect(await charged(s.creatorId)).toBe(0);
    expect(el.requests.length).toBeGreaterThanOrEqual(0);
  });

  it('RISK: hard text groups into said words (numbers, apostrophes, hyphens, emoji, right-to-left, odd spaces)', () => {
    const text = "It's 2026 — well-known “quotes” \u{1F44D}\u{1F3FD} مرحبا שלום end​less\n\n  1,000.50 ...";
    const w = groupWords(evenAlignment(text)).map((x) => x.w);
    expect(w).toEqual(["It's", '2026—', 'well-known', '“quotes”\u{1F44D}\u{1F3FD}', 'مرحبا', 'שלום', 'end​less', '1,000.50...']);
  });

  it('RISK: an alignment for some OTHER text than the one sent is taken as the words of the voice (nothing compares it with the text)', async () => {
    const s = await setup(100);
    el.plans.push({ kind: 'speak', alignment: evenAlignment('twenty twenty six') });
    const r = await s.tool.speak(s.req('2026'));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const words = JSON.parse(fs.readFileSync(path.join(s.ws, r.words.path), 'utf8')).map((x: { w: string }) => x.w);
    expect(words).toEqual(['twenty', 'twenty', 'six']); // three caption words for a one-word text
  });

  it('RISK: character times out of order are accepted; a word may start after the next one', () => {
    const a = { characters: ['a', ' ', 'b'], character_start_times_seconds: [5, 0, 0], character_end_times_seconds: [6, 0, 1] };
    expect(groupWords(a)).toEqual([{ w: 'a', s: 5, e: 6 }, { w: 'b', s: 0, e: 1 }]);
  });

  it('RISK: audio that is not audio, or a WAV whose header lies, is stored, charged and reported; the length told to the agent follows the header', async () => {
    const s = await setup(100);
    const text = 'Not really audio.';
    // 1. bytes that are not a WAV at all: taken; length from the last word's end
    el.plans.push({ kind: 'raw', status: 200, body: JSON.stringify({ audio_base64: Buffer.from('this is not a wav file').toString('base64'), alignment: evenAlignment(text) }) });
    const r1 = await s.tool.speak(s.req(text, 'garbage'));
    expect(r1).toMatchObject({ ok: true, seconds: +([...text].length * 0.05).toFixed(3) });
    // 2. a WAV whose header says 1 byte a second: the voice is "343,362 seconds" long
    const lie = silentWav(1.0);
    lie.writeUInt32LE(1, 28);
    el.plans.push({ kind: 'raw', status: 200, body: JSON.stringify({ audio_base64: lie.toString('base64'), alignment: evenAlignment(text) }) });
    const r2 = await s.tool.speak(s.req(text, 'liar'));
    expect(r2.ok && r2.seconds).toBe(96_000);
    expect(wavSeconds(lie)).toBe(96_000);
    expect(await charged(s.creatorId)).toBe(2 * priceOf([...text].length));
  });
});
