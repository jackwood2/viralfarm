// lib/voice: the voice tool on ElevenLabs (REQ-PROD-61, 62), against a local stand-in speaking the documented shapes
// (tests/helpers/voice-elevenlabs.ts) and the real lib/credits on Postgres. Every setting is stated here; none is a
// product value.
//
// Proven: the price is charged before the request; a balance that does not cover it is refused with no request sent;
// a retryable failure is retried and charged once; when every try fails the charge is returned and the agent told;
// a 402 from ElevenLabs (our account, not the creator's) returns the charge, alerts the team and says voice is
// unavailable; a malformed alignment is a failed try; characters are grouped into words on our side (punctuation,
// several spaces); the files are written under voice/ and reported with their hash.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { balance } from '../lib/credits';
import { ElevenLabsVoice, groupWords, readVoiceConfig, wavSeconds, AlignmentError } from '../lib/voice';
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

async function setup(credits = 10, over: Record<string, string> = {}) {
  const { creatorId } = await creatorWithCredits(t.pool, credits);
  const projectId = randomUUID();
  const ws = fs.mkdtempSync(path.join(root, 'ws-'));
  const tool = new ElevenLabsVoice({ db: t.pool, env: env(over), backoffMs: () => 0 });
  const req = (text: string, name = 'narration'): VoiceRequest => ({ projectId, creatorId, turnId: 'turn-1', workspaceDir: ws, text, name, signal: new AbortController().signal });
  const entries = async () => (await t.pool.query(`select kind, micro_credits::bigint::text as m, project_id, returns_entry_id from credit_entries where creator_id = $1 and kind in ('voice', 'voice_return') order by id`, [creatorId])).rows;
  return { creatorId, projectId, ws, tool, req, entries };
}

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

  it('retryable failures (429, 503, a dropped connection) are retried; success is charged once', async () => {
    const s = await setup(10, { VOICE_RETRIES: '3' });
    el.plans.push({ kind: 'error', status: 429, code: 'rate_limit_exceeded' }, { kind: 'error', status: 503, code: 'service_unavailable' }, { kind: 'drop' });
    const before = el.requests.length;
    const r = await s.tool.speak(s.req('Third time lucky.'));
    expect(r).toMatchObject({ ok: true });
    expect(el.requests.length - before).toBe(4);
    expect((await s.entries()).map((e) => e.kind)).toEqual(['voice']);
  });

  it('every try fails: the charge is returned, the team alerted, the agent told', async () => {
    const s = await setup(10, { VOICE_RETRIES: '2' });
    el.plans.push({ kind: 'error', status: 500, code: 'internal_error' }, { kind: 'error', status: 429, code: 'system_busy' }, { kind: 'error', status: 500, code: 'internal_error' }, { kind: 'speak' });
    const before = el.requests.length;
    const failedBefore = (await alerts('voice_failed')).length;
    const r = await s.tool.speak(s.req('Never spoken.'));
    expect(r).toMatchObject({ ok: false, refused: 'failed', costMicroCredits: 0, message: expect.stringMatching(/failed 3 times.*the charge was returned/) });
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

  it('a malformed or missing alignment is a failed try: retried, then the charge returned', async () => {
    const s = await setup(10, { VOICE_RETRIES: '1' });
    el.plans.push({ kind: 'speak', alignment: { characters: ['a', 'b'], character_start_times_seconds: [0], character_end_times_seconds: [0.1, 0.2] } }, { kind: 'speak' });
    expect(await s.tool.speak(s.req('ab'))).toMatchObject({ ok: true });
    el.plans.push({ kind: 'speak', alignment: null }, { kind: 'raw', status: 200, body: '{"audio_base64": "", "alignment": null}' });
    const r = await s.tool.speak(s.req('cd'));
    expect(r).toMatchObject({ ok: false, refused: 'failed', message: expect.stringMatching(/no audio/) });
    expect((await s.entries()).map((x) => x.kind)).toEqual(['voice', 'voice', 'voice_return']);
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
