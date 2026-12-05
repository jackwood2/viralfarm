// lib/voice: the voice tool on ElevenLabs (REQ-PROD-61, 62), against a local stand-in speaking the documented shapes
// (tests/helpers/voice-elevenlabs.ts) and the real lib/credits on Postgres. Every setting is stated here; none is a
// product value.
//
// Proven (the rules in lib/voice/README.md, "Charges and retries"): the price is charged before the request; a balance
// that does not cover it is refused with no request sent; an attempt known NOT to have been billed (an HTTP error status,
// a connection refused before sending) has its charge carried to the retry and returned at the end; an attempt whose
// outcome is unknown (the connection cut after sending, a 200 with no audio, a stop mid-flight) keeps its charge, is
// alerted as voice_unconfirmed, and is not retried (REQ-PROD-80; tests/req-prod-80.spec.ts); a 200 with audio
// is never retried: its words come from alignment, else normalized_alignment, else are estimated (marked est: true);
// the charge is reconciled exactly to character-cost; an alert the database will not take is retried until written;
// a 402 from ElevenLabs (our account) returns the charge, alerts the team and says voice is unavailable; characters are
// grouped into words on our side; the files are written under voice/ and reported with their hash.
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { balance, purchaseCredits } from '../lib/credits';
import { ElevenLabsVoice, groupWords, estimateWords, readVoiceConfig, wavSeconds, AlignmentError, type VoiceLogEntry } from '../lib/voice';
import type { VoiceRequest } from '../lib/runner';
import { createLedgerTestDb, type LedgerTestDb } from './helpers/ledger-db';
import { ENV as CREDITS_ENV, expectedMicroCredits, sumOfEntries } from './helpers/credits-db';
import { creatorWithCredits, CREDIT } from './helpers/projects-fakes';
import { startElevenLabs, evenAlignment, type ElevenLabsStandIn } from './helpers/voice-elevenlabs';

let t: LedgerTestDb;
let el: ElevenLabsStandIn;
let root: string;
beforeAll(async () => {
  t = await createLedgerTestDb('voice');
  el = await startElevenLabs();
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-voice-'));
});
afterAll(async () => { await el?.close(); await t?.drop(); fs.rmSync(root, { recursive: true, force: true }); });
beforeEach(() => { el.plans.length = 0; });

const COVERS = Number(CREDITS_ENV.CREDIT_COVERS_USD_MICROS);
const PER_CHAR = 100;   // millionths of a dollar per character, a test value
const env = (over: Record<string, string> = {}) => ({
  ...CREDITS_ENV,
  VOICE_MODEL: 'test-model', VOICE_ID: 'test-voice', VOICE_USD_MICROS_PER_CHARACTER: String(PER_CHAR), VOICE_RETRIES: '2', VOICE_MAX_CHARACTERS: '200',
  ELEVENLABS_API_KEY: 'test-key', ELEVENLABS_BASE_URL: el.url, ...over,
});
const alerts = async (kind: string) => (await t.pool.query(`select detail from alerts where kind = $1 order by id`, [kind])).rows.map((r) => r.detail);

async function setup(credits = 10, over: Record<string, string> = {}, microCredits?: number) {
  const { creatorId } = await creatorWithCredits(t.pool, microCredits === undefined ? credits : 0);
  if (microCredits !== undefined) await purchaseCredits(t.pool, { creatorId, microCredits, hasPaidPlan: true, verified: true, idempotencyKey: `buy-${randomUUID()}` });
  const projectId = randomUUID();
  const ws = fs.mkdtempSync(path.join(root, 'ws-'));
  const tool = new ElevenLabsVoice({ db: t.pool, env: env(over), backoffMs: () => 0 });
  const req = (text: string, name = 'narration'): VoiceRequest => ({ projectId, creatorId, turnId: 'turn-1', workspaceDir: ws, text, name, signal: new AbortController().signal });
  const entries = async () => (await t.pool.query(`select kind, micro_credits::bigint::text as m, project_id, returns_entry_id from credit_entries where creator_id = $1 and kind in ('voice', 'voice_return') order by id`, [creatorId])).rows;
  const charged = async () => (microCredits ?? credits * CREDIT) - (await balance(t.pool, creatorId));
  return { creatorId, projectId, ws, tool, req, entries, charged };
}
const priceOf = (chars: number) => expectedMicroCredits(chars * PER_CHAR, COVERS);
const mine = async (kind: string, creatorId: string) => (await alerts(kind)).filter((d) => d.creatorId === creatorId);

describe('lib/voice settings', () => {
  it('each product value is required; the format must be WAV or MP3', () => {
    for (const k of ['VOICE_MODEL', 'VOICE_ID', 'VOICE_USD_MICROS_PER_CHARACTER', 'VOICE_RETRIES', 'VOICE_MAX_CHARACTERS', 'ELEVENLABS_API_KEY']) {
      expect(() => readVoiceConfig({ ...env(), [k]: '' }), k).toThrow(new RegExp(k));
    }
    expect(() => readVoiceConfig(env({ VOICE_RETRIES: '-1' }))).toThrow(/VOICE_RETRIES/);
    expect(() => readVoiceConfig(env({ VOICE_OUTPUT_FORMAT: 'pcm_48000' }))).toThrow(/VOICE_OUTPUT_FORMAT/);
    expect(readVoiceConfig(env())).toMatchObject({ outputFormat: 'wav_48000', retries: 2, maxCharacters: 200, usdMicrosPerCharacter: PER_CHAR });
  });
});

describe('lib/voice the voice tool', () => {
  it('charges characters × rate BEFORE the request, then writes the voice and its words under voice/', async () => {
    const s = await setup(10);
    const text = 'Hello there, world.';
    const price = expectedMicroCredits([...text].length * PER_CHAR, COVERS);
    let atRequest: number | null = null;
    const tool = new ElevenLabsVoice({ db: t.pool, env: env(), backoffMs: () => 0, fetch: async (u, i) => { atRequest = await balance(t.pool, s.creatorId); return fetch(u, i); } });
    const r = await tool.speak(s.req(text));
    expect(atRequest).toBe(10 * CREDIT - price);   // already charged when the request left
    expect(r).toMatchObject({ ok: true, costMicroCredits: price, audio: { path: 'voice/narration.wav' }, words: { path: 'voice/narration.words.json' } });
    if (!r.ok) throw new Error('unreachable');
    expect(await balance(t.pool, s.creatorId)).toBe(10 * CREDIT - price);
    expect(await s.entries()).toEqual([{ kind: 'voice', m: String(-price), project_id: s.projectId, returns_entry_id: null }]);
    // what was sent
    expect(el.requests.at(-1)).toMatchObject({ method: 'POST', path: '/v1/text-to-speech/test-voice/with-timestamps', query: { output_format: 'wav_48000' }, key: 'test-key', body: { text, model_id: 'test-model' } });
    // what was written, and reported
    const audio = fs.readFileSync(path.join(s.ws, r.audio.path));
    const words = fs.readFileSync(path.join(s.ws, r.words.path));
    expect(r.audio).toMatchObject({ sha256: createHash('sha256').update(audio).digest('hex'), bytes: audio.length });
    expect(r.words).toMatchObject({ sha256: createHash('sha256').update(words).digest('hex'), bytes: words.length });
    expect(audio.readUInt32LE(24)).toBe(48_000);
    expect(r.seconds).toBeCloseTo(wavSeconds(audio)!, 6);
    expect(JSON.parse(words.toString())).toEqual([{ w: 'Hello', s: 0, e: 0.25 }, { w: 'there,', s: 0.3, e: 0.6 }, { w: 'world.', s: 0.65, e: 0.95 }]);
  });

  it('a balance that does not cover the price: refused, nothing charged, no request sent', async () => {
    const s = await setup(0);
    const before = el.requests.length;
    const r = await s.tool.speak(s.req('Not enough credits for this.'));
    expect(r).toMatchObject({ ok: false, refused: 'credits', costMicroCredits: 0 });
    expect(el.requests.length).toBe(before);
    expect(await s.entries()).toEqual([]);
    expect(fs.existsSync(path.join(s.ws, 'voice'))).toBe(false);
  });

  it('text over VOICE_MAX_CHARACTERS, or empty: refused as invalid, nothing charged, nothing sent', async () => {
    const s = await setup(10, { VOICE_MAX_CHARACTERS: '10' });
    const before = el.requests.length;
    expect(await s.tool.speak(s.req('eleven char'))).toMatchObject({ ok: false, refused: 'invalid', message: expect.stringMatching(/11 characters; one voice takes at most 10/) });
    expect(await s.tool.speak(s.req('   '))).toMatchObject({ ok: false, refused: 'invalid' });
    expect(el.requests.length).toBe(before);
    expect(await s.entries()).toEqual([]);
  });

  it('429 and 503 (known not billed): retried, the one charge carried to each retry; success is charged once', async () => {
    const s = await setup(10, { VOICE_RETRIES: '3' });
    el.plans.push({ kind: 'error', status: 429, code: 'rate_limit_exceeded' }, { kind: 'error', status: 503, code: 'service_unavailable' });
    const before = el.requests.length;
    const r = await s.tool.speak(s.req('Third time lucky.'));
    expect(r).toMatchObject({ ok: true, costMicroCredits: priceOf(17) });
    expect(el.requests.length - before).toBe(3);
    expect((await s.entries()).map((e) => e.kind)).toEqual(['voice']);
    expect(await s.charged()).toBe(priceOf(17));
  });

  it('a connection refused before the request was sent (known not billed): retried, then the charge returned', async () => {
    // A port just closed: nothing listens there, a real ECONNREFUSED.
    const port = await new Promise<number>((done) => { const srv = net.createServer().listen(0, '127.0.0.1', () => { const p = (srv.address() as net.AddressInfo).port; srv.close(() => done(p)); }); });
    const s = await setup(10, { VOICE_RETRIES: '1', ELEVENLABS_BASE_URL: `http://127.0.0.1:${port}` });
    const r = await s.tool.speak(s.req('Nobody home.'));
    expect(r).toMatchObject({ ok: false, refused: 'failed', costMicroCredits: 0, message: expect.stringMatching(/failed 2 times.*ECONNREFUSED.*The charge was returned/) });
    expect((await s.entries()).map((e) => e.kind)).toEqual(['voice', 'voice_return']);
    expect(await s.charged()).toBe(0);
    expect(await mine('voice_unconfirmed', s.creatorId)).toEqual([]);
  });

  it('the connection cut after the request was sent (outcome unknown): the charge STANDS and is alerted; no retry (REQ-PROD-80)', async () => {
    const s = await setup(10, { VOICE_RETRIES: '2' });
    el.plans.push({ kind: 'drop' }, { kind: 'speak' });
    const before = el.requests.length;
    const r = await s.tool.speak(s.req('Lost then found.'));
    expect(r).toMatchObject({ ok: false, refused: 'failed', costMicroCredits: priceOf(16), message: expect.stringMatching(/not made.*new charge/) });
    expect(el.requests.length - before).toBe(1);
    const e = await s.entries();
    expect(e.map((x) => x.kind)).toEqual(['voice']);
    expect(await s.charged()).toBe(priceOf(16));
    const a = await mine('voice_unconfirmed', s.creatorId);
    expect(a).toHaveLength(1);
    const first = (await t.pool.query(`select id from credit_entries where creator_id = $1 and kind = 'voice' order by id limit 1`, [s.creatorId])).rows[0].id;
    expect(a[0]).toMatchObject({ entryId: Number(first), projectId: s.projectId, creatorId: s.creatorId, turnId: 'turn-1', characters: 16, why: expect.stringMatching(/no answer/) });
    el.plans.length = 0;
  });

  it('a 200 with no audio is an unknown outcome too: the charge stands, no retry (REQ-PROD-80)', async () => {
    const s = await setup(0, {}, priceOf(16));   // exactly one try's worth
    el.plans.push({ kind: 'raw', status: 200, body: '{"audio_base64": "", "alignment": null}' }, { kind: 'speak' });
    const before = el.requests.length;
    const r = await s.tool.speak(s.req('Paid, never got.'));
    expect(r).toMatchObject({ ok: false, refused: 'failed', costMicroCredits: priceOf(16), message: expect.stringMatching(/not made.*stay charged/) });
    expect(el.requests.length - before).toBe(1);
    expect((await s.entries()).map((x) => x.kind)).toEqual(['voice']);
    expect(await mine('voice_unconfirmed', s.creatorId)).toEqual([expect.objectContaining({ why: expect.stringMatching(/no audio/) })]);
    el.plans.length = 0;
  });

  it('the turn stopped while the request is in flight: no retry, the charge stands and is alerted; stopped before sending: returned', async () => {
    const s = await setup(10);
    const ac = new AbortController();
    const hang = (async (_u: unknown, i?: RequestInit) => { setTimeout(() => ac.abort(), 10); return new Promise<Response>((_, no) => (i?.signal as AbortSignal).addEventListener('abort', () => no(new DOMException('aborted', 'AbortError')))); }) as typeof fetch;
    const tool = new ElevenLabsVoice({ db: t.pool, env: env(), backoffMs: () => 0, fetch: hang });
    const r = await tool.speak({ ...s.req('Stopped mid way.'), signal: ac.signal });
    expect(r).toMatchObject({ ok: false, refused: 'failed', costMicroCredits: priceOf(16), message: expect.stringMatching(/stopped/) });
    expect((await s.entries()).map((x) => x.kind)).toEqual(['voice']);
    expect(await mine('voice_unconfirmed', s.creatorId)).toHaveLength(1);

    // Stopped during the backoff after a 429: nothing more was sent, the carried charge goes back.
    const s2 = await setup(10);
    const ac2 = new AbortController();
    el.plans.push({ kind: 'error', status: 429, code: 'system_busy' });
    const slow = new ElevenLabsVoice({ db: t.pool, env: env(), backoffMs: () => { setTimeout(() => ac2.abort(), 5); return 60_000; } });
    const r2 = await slow.speak({ ...s2.req('Stopped between tries.'), signal: ac2.signal });
    expect(r2).toMatchObject({ ok: false, refused: 'failed', costMicroCredits: 0 });
    expect((await s2.entries()).map((x) => x.kind)).toEqual(['voice', 'voice_return']);
    expect(await s2.charged()).toBe(0);
  });

  it('every try fails: the charge is returned, the team alerted, the agent told', async () => {
    const s = await setup(10, { VOICE_RETRIES: '2' });
    el.plans.push({ kind: 'error', status: 500, code: 'internal_error' }, { kind: 'error', status: 429, code: 'system_busy' }, { kind: 'error', status: 500, code: 'internal_error' }, { kind: 'speak' });
    const before = el.requests.length;
    const failedBefore = (await alerts('voice_failed')).length;
    const r = await s.tool.speak(s.req('Never spoken.'));
    expect(r).toMatchObject({ ok: false, refused: 'failed', costMicroCredits: 0, message: expect.stringMatching(/failed 3 times.*The charge was returned/) });
    expect(el.requests.length - before).toBe(3);   // one try and two retries
    const e = await s.entries();
    expect(e.map((x) => x.kind)).toEqual(['voice', 'voice_return']);
    expect(Number(e[0].m) + Number(e[1].m)).toBe(0);
    expect(await balance(t.pool, s.creatorId)).toBe(10 * CREDIT);
    expect(await sumOfEntries(t.pool, s.creatorId)).toBe(10 * CREDIT);
    expect((await alerts('voice_failed')).length).toBe(failedBefore + 1);
    expect(fs.existsSync(path.join(s.ws, 'voice'))).toBe(false);
    el.plans.length = 0;
  });

  it('a 402 from ElevenLabs (ViralFarm\'s account is out of credit): no retry, the charge returned, the team alerted, voice unavailable', async () => {
    for (const plan of [{ kind: 'error' as const, status: 402, code: 'insufficient_credits', type: 'payment_required' }, { kind: 'error' as const, status: 400, code: 'quota_exceeded' }]) {
      const s = await setup(10);
      el.plans.push(plan);
      const before = el.requests.length;
      const alertsBefore = (await alerts('voice_provider_out_of_credits')).length;
      const r = await s.tool.speak(s.req('Out of credit upstream.'));
      expect(r).toMatchObject({ ok: false, refused: 'unavailable', costMicroCredits: 0, message: expect.stringMatching(/unavailable.*not the creator's.*returned/) });
      expect(el.requests.length - before).toBe(1);
      expect((await s.entries()).map((x) => x.kind)).toEqual(['voice', 'voice_return']);
      expect(await balance(t.pool, s.creatorId)).toBe(10 * CREDIT);
      const a = await alerts('voice_provider_out_of_credits');
      expect(a.length).toBe(alertsBefore + 1);
      expect(a.at(-1)).toMatchObject({ projectId: s.projectId, creatorId: s.creatorId, code: plan.code });
    }
  });

  it('a request refused for another reason (403 permission): no retry, charge returned, the team alerted', async () => {
    const s = await setup(10);
    el.plans.push({ kind: 'error', status: 403, code: 'insufficient_permissions', type: 'authorization_error' });
    const before = el.requests.length;
    const r = await s.tool.speak(s.req('Not allowed.'));
    expect(r).toMatchObject({ ok: false, refused: 'unavailable', costMicroCredits: 0 });
    expect(el.requests.length - before).toBe(1);
    expect((await s.entries()).map((x) => x.kind)).toEqual(['voice', 'voice_return']);
    expect((await alerts('voice_request_refused')).at(-1)).toMatchObject({ status: 403, code: 'insufficient_permissions' });
  });

  it('a 200 with audio is billed and never retried: an unreadable alignment falls back to normalized_alignment', async () => {
    const s = await setup(10, { VOICE_RETRIES: '2' });
    const text = 'Hi there';
    el.plans.push({ kind: 'speak', alignment: { characters: ['x'], character_start_times_seconds: [], character_end_times_seconds: [] }, normalized: evenAlignment(` ${text} `, 0.1) });
    const before = el.requests.length;
    const r = await s.tool.speak(s.req(text));
    expect(el.requests.length - before).toBe(1);
    expect(r).toMatchObject({ ok: true, costMicroCredits: priceOf(8) });
    expect(r).not.toHaveProperty('wordsEstimated');
    if (!r.ok) throw new Error('unreachable');
    expect(JSON.parse(fs.readFileSync(path.join(s.ws, r.words.path), 'utf8'))).toEqual([{ w: 'Hi', s: 0.1, e: 0.3 }, { w: 'there', s: 0.4, e: 0.9 }]);
  });

  it('neither alignment readable: the words are ESTIMATED over the audio length, each marked est: true; no second request', async () => {
    const s = await setup(10, { VOICE_RETRIES: '2' });
    const text = 'Hello there, world.';
    el.plans.push({ kind: 'speak', alignment: null, normalized: null, secondsPerCharacter: 0.1 });
    const before = el.requests.length;
    const logs: VoiceLogEntry[] = [];
    s.tool.log = (e) => logs.push(e);
    const r = await s.tool.speak(s.req(text));
    expect(el.requests.length - before).toBe(1);
    expect(r).toMatchObject({ ok: true, wordsEstimated: true, costMicroCredits: priceOf(19) });
    if (!r.ok) throw new Error('unreachable');
    const audio = fs.readFileSync(path.join(s.ws, r.audio.path));
    const words = JSON.parse(fs.readFileSync(path.join(s.ws, r.words.path), 'utf8'));
    expect(words).toEqual(estimateWords(text, wavSeconds(audio)!));
    expect(words.map((x: { w: string }) => x.w)).toEqual(['Hello', 'there,', 'world.']);
    for (const x of words) expect(x.est).toBe(true);
    expect(words.at(-1).e).toBeLessThanOrEqual(r.seconds + 1e-9);
    expect(logs.map((x) => x.event)).toContain('voice.words_estimated');
  });

  it('estimateWords: characters spread evenly, grouped like real timings, inside the length', () => {
    const w = estimateWords('ab cd', 1);
    expect(w).toEqual([{ w: 'ab', s: 0, e: 0.4, est: true }, { w: 'cd', s: 0.6, e: 1, est: true }]);
    expect(() => estimateWords('ab', 0)).toThrow(AlignmentError);
    expect(() => estimateWords('...', 1)).toThrow(AlignmentError);
  });

  it('an MP3 answer with no readable alignment: the length from bytes × 8 / bitrate', async () => {
    const s = await setup(10, { VOICE_OUTPUT_FORMAT: 'mp3_44100_128' });
    el.plans.push({ kind: 'speak', alignment: null, normalized: null });
    const r = await s.tool.speak(s.req('Mp3 here.'));
    expect(r).toMatchObject({ ok: true, wordsEstimated: true, audio: { path: 'voice/narration.mp3' } });
    if (!r.ok) throw new Error('unreachable');
    expect(r.seconds).toBeCloseTo((r.audio.bytes * 8) / 128_000, 9);
  });

  it('a 200 with audio but no length and no timings: failed, the charge KEPT (it was billed), the team alerted', async () => {
    const s = await setup(10);
    const garbage = Buffer.from('not a wav at all').toString('base64');
    el.plans.push({ kind: 'raw', status: 200, body: JSON.stringify({ audio_base64: garbage, alignment: null, normalized_alignment: null }) });
    const before = el.requests.length;
    const r = await s.tool.speak(s.req('No use.'));
    expect(el.requests.length - before).toBe(1);
    expect(r).toMatchObject({ ok: false, refused: 'failed', costMicroCredits: priceOf(7), message: expect.stringMatching(/made and billed.*cannot be used/) });
    expect((await s.entries()).map((x) => x.kind)).toEqual(['voice']);
    expect(await mine('voice_timings_unusable', s.creatorId)).toHaveLength(1);
    expect(fs.existsSync(path.join(s.ws, 'voice'))).toBe(false);
  });
});

describe('lib/voice reconciled to what ElevenLabs billed (character-cost)', () => {
  const text = 'Hello there, world.'; // 19 code points

  it('billed less than charged: the billed price charged, the first charge returned: exactly character-cost × rate', async () => {
    const s = await setup(10);
    el.plans.push({ kind: 'speak', headers: { 'character-cost': '10' } });
    const r = await s.tool.speak(s.req(text));
    expect(r).toMatchObject({ ok: true, costMicroCredits: priceOf(10) });
    expect(await s.charged()).toBe(priceOf(10));
    expect((await s.entries()).map((x) => [x.kind, Number(x.m)])).toEqual([['voice', -priceOf(19)], ['voice', -priceOf(10)], ['voice_return', priceOf(19)]]);
  });

  it('billed more than charged: exactly character-cost × rate', async () => {
    const s = await setup(10);
    el.plans.push({ kind: 'speak', headers: { 'character-cost': '30' } });
    const r = await s.tool.speak(s.req(text));
    expect(r).toMatchObject({ ok: true, costMicroCredits: priceOf(30) });
    expect(await s.charged()).toBe(priceOf(30));
  });

  it('billed more, and the balance covers only the remainder: the remainder taken alone', async () => {
    const s = await setup(0, {}, priceOf(19) + priceOf(5));
    el.plans.push({ kind: 'speak', headers: { 'character-cost': '24' } });
    const r = await s.tool.speak(s.req(text));
    expect(r).toMatchObject({ ok: true, costMicroCredits: priceOf(19) + priceOf(5) });
    expect((await s.entries()).map((x) => [x.kind, Number(x.m)])).toEqual([['voice', -priceOf(19)], ['voice', -priceOf(5)]]);
    expect(await mine('voice_cost_not_covered', s.creatorId)).toEqual([]);
  });

  it('billed more, and the balance covers nothing more: the charge kept, voice_cost_not_covered raised', async () => {
    const s = await setup(0, {}, priceOf(19));
    el.plans.push({ kind: 'speak', headers: { 'character-cost': '30' } });
    const r = await s.tool.speak(s.req(text));
    expect(r).toMatchObject({ ok: true, costMicroCredits: priceOf(19) });
    expect(await mine('voice_cost_not_covered', s.creatorId)).toEqual([expect.objectContaining({ characterCost: 30, chargedUsdMicros: 19 * PER_CHAR, billedUsdMicros: 30 * PER_CHAR })]);
  });

  it('billed less, and the balance cannot take the billed price first: the larger charge kept, voice_overcharged raised with the difference', async () => {
    const s = await setup(0, {}, priceOf(19));
    el.plans.push({ kind: 'speak', headers: { 'character-cost': '10' } });
    const r = await s.tool.speak(s.req(text));
    expect(r).toMatchObject({ ok: true, costMicroCredits: priceOf(19) });
    expect(await s.charged()).toBe(priceOf(19));
    expect(await mine('voice_overcharged', s.creatorId)).toEqual([expect.objectContaining({ differenceUsdMicros: 9 * PER_CHAR })]);
  });

  it('no character-cost header: the code-point price stands', async () => {
    const s = await setup(10);
    el.plans.push({ kind: 'speak', headers: { 'character-cost': '' } });
    const r = await s.tool.speak(s.req(text));
    expect(r).toMatchObject({ ok: true, costMicroCredits: priceOf(19) });
  });
});

describe('lib/voice alerts the database will not take', () => {
  it('are retried in the background until written; every failure logged; the tool does not wait', async () => {
    const s = await setup(10);
    let fails = 3;
    const written: { kind: string; detail: Record<string, unknown> }[] = [];
    const logs: VoiceLogEntry[] = [];
    const tool = new ElevenLabsVoice({
      db: t.pool, env: env(), backoffMs: () => 0, log: (e) => logs.push(e),
      alert: async (kind, detail) => { if (fails-- > 0) throw new Error('database down'); written.push({ kind, detail }); },
    });
    el.plans.push({ kind: 'error', status: 403, code: 'insufficient_permissions' });
    const r = await tool.speak(s.req('Refused.'));
    expect(r).toMatchObject({ ok: false, refused: 'unavailable', costMicroCredits: 0 });
    expect(written).toEqual([]);                  // not written yet, and the tool did not wait
    expect(tool.alertsPending).toBe(1);
    expect(await tool.alertsWritten(5_000)).toBe(true);
    expect(written).toEqual([{ kind: 'voice_request_refused', detail: expect.objectContaining({ creatorId: s.creatorId, status: 403 }) }]);
    expect(logs.filter((x) => x.event === 'voice.alert_failed').length).toBe(3);
    expect(logs.some((x) => x.event === 'voice.alert_written_late')).toBe(true);
  });

  it('the database down while a charge is returned: the charge stands, and its alert reaches the database once it is back', async () => {
    let down = false;
    const proxy = new Proxy(t.pool, {
      get(target, p, recv) {
        if (down && (p === 'query' || p === 'connect')) return () => Promise.reject(new Error('connect ECONNREFUSED (test: database down)'));
        const v = Reflect.get(target, p, recv);
        return typeof v === 'function' ? v.bind(target) : v;
      },
    });
    const s = await setup(10);
    const tool = new ElevenLabsVoice({ db: proxy, env: env(), backoffMs: () => 0, fetch: (async (u: string | URL | Request, i?: RequestInit) => { down = true; return fetch(u, i); }) as typeof fetch });
    el.plans.push({ kind: 'error', status: 403, code: 'insufficient_permissions' });
    const r = await tool.speak(s.req('Refused by the provider.'));
    expect(r).toMatchObject({ ok: false, refused: 'unavailable', costMicroCredits: priceOf(24) });
    down = false;
    expect(await tool.alertsWritten(5_000)).toBe(true);
    expect(await s.charged()).toBe(priceOf(24));
    expect(await mine('voice_charge_not_returned', s.creatorId)).toEqual([expect.objectContaining({ microCredits: priceOf(24) })]);
    expect(await mine('voice_request_refused', s.creatorId)).toHaveLength(1);
  });
});

describe('lib/voice characters into words', () => {
  it('splits on whitespace (several spaces, newlines), keeps punctuation in its word, and folds lone punctuation into the word before', () => {
    const text = '“Wait  —  what?”\n It\'s   5 p.m.!  ...';
    const w = groupWords(evenAlignment(text, 0.1));
    expect(w.map((x) => x.w)).toEqual(['“Wait—', 'what?”', 'It\'s', '5', 'p.m.!...']);
    // each word runs from its first character's start to its last character's end
    const at = (i: number) => +(i * 0.1).toFixed(3);
    expect(w[0]).toEqual({ w: '“Wait—', s: at(0), e: at(8) });   // the dash (character 7) joined "Wait"
    expect(w[1]).toEqual({ w: 'what?”', s: at(10), e: at(16) });
    expect(w[4]).toEqual({ w: 'p.m.!...', s: at(27), e: at(37) });
    for (let i = 1; i < w.length; i++) expect(w[i].s).toBeGreaterThanOrEqual(w[i - 1].e);
  });

  it('leading punctuation joins the first word; characters may be given as strings of several letters', () => {
    expect(groupWords({ characters: ['-', ' ', 'Go', ' ', 'now'], character_start_times_seconds: [0, 0.1, 0.2, 0.5, 0.6], character_end_times_seconds: [0.1, 0.2, 0.5, 0.6, 0.9] }))
      .toEqual([{ w: '-Go', s: 0, e: 0.5 }, { w: 'now', s: 0.6, e: 0.9 }]);
  });

  it('malformed alignments are refused, naming the fault', () => {
    for (const bad of [null, {}, { characters: ['a'], character_start_times_seconds: [0], character_end_times_seconds: [] },
      { characters: ['a'], character_start_times_seconds: [0.5], character_end_times_seconds: [0.2] },
      { characters: ['a'], character_start_times_seconds: [Number.NaN], character_end_times_seconds: [1] },
      { characters: [' ', '.'], character_start_times_seconds: [0, 0.1], character_end_times_seconds: [0.1, 0.2] },
      { characters: [], character_start_times_seconds: [], character_end_times_seconds: [] }]) {
      expect(() => groupWords(bad), JSON.stringify(bad)).toThrow(AlignmentError);
    }
  });
});
