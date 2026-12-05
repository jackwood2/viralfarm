// Fix round 5 for lib/voice: tests that kill the mutation survivors docs/verification/fix-rounds-2026-12-04.md section 8
// calls real gaps. No behaviour changed for these. Against a local HTTP server and the ElevenLabs stand-in
// (tests/helpers/voice-elevenlabs.ts), lib/credits on Postgres. No real ElevenLabs request.
//
//   VM9   a turn stopped while a 200's body is being read: speakOnce throws (the caller records "the turn was stopped
//         while the request was in flight"), it does not report an unreadable answer; a stopped error answer does not throw
//   VM13  the words come from `alignment` (our text as sent) when it is readable, `normalized_alignment` only when not
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { randomUUID } from 'node:crypto';
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { ElevenLabsVoice } from '../lib/voice';
import { speakOnce } from '../lib/voice/elevenlabs';
import { createLedgerTestDb, type LedgerTestDb } from './helpers/ledger-db';
import { ENV as CREDITS_ENV } from './helpers/credits-db';
import { creatorWithCredits } from './helpers/projects-fakes';
import { startElevenLabs, evenAlignment, type ElevenLabsStandIn } from './helpers/voice-elevenlabs';

let t: LedgerTestDb;
let el: ElevenLabsStandIn;
let root: string;
/** A server that answers with `status`, sends the start of a body, and never finishes it. */
let stall: http.Server;
let stallUrl = '';
let stallStatus = 200;
beforeAll(async () => {
  t = await createLedgerTestDb('voicefix5');
  el = await startElevenLabs();
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-voice-fix5-'));
  stall = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(stallStatus, { 'content-type': 'application/json', 'request-id': 'req-stalled' });
      res.write('{"audio_base64":"UklGR');   // the body starts, and stalls
    });
  });
  await new Promise<void>((r) => stall.listen(0, '127.0.0.1', r));
  stallUrl = `http://127.0.0.1:${(stall.address() as AddressInfo).port}`;
});
afterAll(async () => {
  stall?.closeAllConnections?.();
  await new Promise((r) => stall?.close(r));
  await el?.close(); await t?.drop(); fs.rmSync(root, { recursive: true, force: true });
});
beforeEach(() => { el.plans.length = 0; });

const TEXT = 'Hello there, world.';
const env = (base: string) => ({
  ...CREDITS_ENV,
  VOICE_MODEL: 'test-model', VOICE_ID: 'test-voice', VOICE_USD_MICROS_PER_CHARACTER: '100', VOICE_RETRIES: '2', VOICE_MAX_CHARACTERS: '500',
  ELEVENLABS_API_KEY: 'test-key', ELEVENLABS_BASE_URL: base,
});
/** fetch that aborts `ac` as soon as the answer's head has arrived (while its body is being read). */
const abortingAfterHead = (ac: AbortController) => (async (u: string | URL | Request, i?: RequestInit) => {
  const res = await fetch(u, i);
  setTimeout(() => ac.abort(), 20);
  return res;
}) as typeof fetch;
const req = (signal: AbortSignal) => ({ baseUrl: stallUrl, apiKey: 'k', voiceId: 'v', model: 'm', outputFormat: 'wav_48000', text: TEXT, signal });

describe('VM9: the turn stopped while an answer\'s body is being read', () => {
  it('a 200: speakOnce throws (the outcome is "stopped in flight", not "unreadable")', async () => {
    stallStatus = 200;
    const ac = new AbortController();
    await expect(speakOnce(req(ac.signal), abortingAfterHead(ac))).rejects.toThrow();
  });

  it('an error status (500): no throw; it is what its status says (known not billed, worth another try)', async () => {
    stallStatus = 500;
    const ac = new AbortController();
    await expect(speakOnce(req(ac.signal), abortingAfterHead(ac))).resolves.toMatchObject({ kind: 'retry', status: 500 });
  });

  it('through the tool: one voice_unconfirmed naming the stop, the charge stands, no retry, the agent told the turn was stopped', async () => {
    stallStatus = 200;
    const { creatorId } = await creatorWithCredits(t.pool, 100);
    const ac = new AbortController();
    let requests = 0;
    const f = abortingAfterHead(ac);
    const tool = new ElevenLabsVoice({ db: t.pool, env: env(stallUrl), backoffMs: () => 0, fetch: (async (u: string | URL | Request, i?: RequestInit) => { requests++; return f(u, i); }) as typeof fetch });
    const ws = fs.mkdtempSync(path.join(root, 'ws-'));
    const r = await tool.speak({ projectId: randomUUID(), creatorId, turnId: 'turn-1', workspaceDir: ws, text: TEXT, name: 'narration', signal: ac.signal });
    expect(await tool.alertsWritten(5_000)).toBe(true);
    expect(requests).toBe(1);
    expect(r).toMatchObject({ ok: false, refused: 'failed', message: expect.stringMatching(/^the turn was stopped\./) });
    expect(r.costMicroCredits).toBeGreaterThan(0);
    const alerts = (await t.pool.query(`select kind, detail from alerts where detail->>'creatorId' = $1 order by id`, [creatorId])).rows;
    expect(alerts.map((a) => a.kind)).toEqual(['voice_unconfirmed']);
    expect(alerts[0].detail.why).toBe('the turn was stopped while the request was in flight');
  });
});

describe('VM13: which alignment the words come from', () => {
  async function wordsOf(plan: { alignment?: unknown; normalized?: unknown }) {
    const { creatorId } = await creatorWithCredits(t.pool, 100);
    const ws = fs.mkdtempSync(path.join(root, 'ws-'));
    const tool = new ElevenLabsVoice({ db: t.pool, env: env(el.url), backoffMs: () => 0 });
    el.plans.push({ kind: 'speak', ...plan });
    const r = await tool.speak({ projectId: randomUUID(), creatorId, turnId: 'turn-1', workspaceDir: ws, text: TEXT, name: 'narration', signal: new AbortController().signal });
    expect(r.ok).toBe(true);
    return JSON.parse(fs.readFileSync(path.join(ws, 'voice', 'narration.words.json'), 'utf8')) as { w: string; s: number; e: number; est?: boolean }[];
  }

  it('both readable and different: the words are `alignment`\'s (our text as sent), not `normalized_alignment`\'s', async () => {
    const words = await wordsOf({ alignment: evenAlignment(TEXT, 0.05), normalized: evenAlignment(TEXT, 0.1) });
    expect(words.map((w) => w.w)).toEqual(['Hello', 'there,', 'world.']);
    expect(words.at(-1)!.e).toBe(0.95);
    expect(words.some((w) => w.est)).toBe(false);
  });

  it('`alignment` unreadable: the words are `normalized_alignment`\'s', async () => {
    const words = await wordsOf({ alignment: null, normalized: evenAlignment(TEXT, 0.1) });
    expect(words.at(-1)!.e).toBe(1.9);
    expect(words.some((w) => w.est)).toBe(false);
  });
});
