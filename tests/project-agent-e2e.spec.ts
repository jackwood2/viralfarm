// End to end, with nothing faked between the two modules: lib/projects' real worker loop drives lib/runner's real
// Agent SDK runner, through the real lib/gateway (with lib/screening's charger and lib/credits' CreditsCharger) and
// lib/credits on Postgres. The creator's input is screened by the real screener through the same gateway; the voice
// is the real lib/voice tool on a local ElevenLabs stand-in. Played by stand-ins: the model (the scripted upstream,
// tests/helpers/runner-upstream.ts), the renderer (lib/runner's StandInRenderer, charging through chargeUpfront), the
// frame viewer, and ElevenLabs.
//
// One project goes through:
//   A. idea in -> question out;            B. answer in -> plan out (same conversation);
//   C. notes in -> video out: code versions stored, the voice stored with them, the one video stored;
//   D. out of credits mid-turn: paused; a purchase and a resume finish it in the same conversation;
//   E. a worker process killed mid-turn (its own gateway, its own SDK process); another worker carries on.
// After each step the balance equals what was bought less every call the gateways priced (each converted on its
// own) and the tools' charges, to the millionth of a credit; every credit entry names the project.
//
// Each SDK run starts a CLI process of about 1 GiB: seven runs here, one at a time.
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawn, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { CreditsCharger, balance, chargeUpfront, purchaseCredits, unsettledModelCalls } from '../lib/credits';
import { createGateway, type Gateway, type GatewayLogEntry } from '../lib/gateway';
import { createProject, projectState, sendInput, LocalDirProjectStore, PostgresSessionRecordStore, ProjectWorker, type SendInput } from '../lib/projects';
import { createSdkRunner, StandInRenderer, StandInViewer, type Runner } from '../lib/runner';
import { GatewayScreener, ScreeningCharger } from '../lib/screening';
import { ElevenLabsVoice } from '../lib/voice';
import { startUpstream, type Upstream } from './helpers/gateway';
import { scriptModel, allText, lastToolResults, type ScriptedModel } from './helpers/runner-upstream';
import { createLedgerTestDb, type LedgerTestDb } from './helpers/ledger-db';
import { expectedMicroCredits } from './helpers/credits-db';
import { creatorWithCredits, standInFrames, tempDir, waitForLeaseToLapse, PROJECT_ENV, CREDIT } from './helpers/projects-fakes';
import { startElevenLabs, type ElevenLabsStandIn } from './helpers/voice-elevenlabs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const MODEL = 'claude-haiku-5-5';
const COVERS = Number(PROJECT_ENV.CREDIT_COVERS_USD_MICROS);
const PER_CHAR = 100;          // the voice's price per character, millionths of a dollar: a test value
const RENDER_USD = 1_000;      // one render's price, millionths of a dollar: a test value
const START_CREDITS = 40;

let t: LedgerTestDb;
let up: Upstream;
let el: ElevenLabsStandIn;
let gw: Gateway;
let model: ScriptedModel;
let store: LocalDirProjectStore;
let worker: ProjectWorker;
let runner: Runner;
let root: string;
let env: Record<string, string>;
let screener: GatewayScreener;
const settings = { AGENT_MODEL: MODEL, LOW_CREDITS_THRESHOLD: '0', AGENT_MAX_TURNS: '20' };
const logs: GatewayLogEntry[] = [];
const childLogs: GatewayLogEntry[] = [];
let renderCharges = 0;

let creatorId = '';
let projectId = '';
let sessionId = '';
let purchased = 0;

beforeAll(async () => {
  t = await createLedgerTestDb('e2e', { poolSize: 12 });
  up = await startUpstream();
  model = scriptModel(up, MODEL);
  el = await startElevenLabs();
  root = tempDir('e2e');
  env = {
    ...PROJECT_ENV,
    PROJECT_LEASE_MS: '4000', VOICE_MAX_FILE_BYTES: '2000000',
    VOICE_MODEL: 'e2e-model', VOICE_ID: 'e2e-voice', VOICE_USD_MICROS_PER_CHARACTER: String(PER_CHAR), VOICE_RETRIES: '1', VOICE_MAX_CHARACTERS: '500',
    ELEVENLABS_API_KEY: 'e2e-key', ELEVENLABS_BASE_URL: el.url, SCREEN_MODEL: MODEL,
  };
  gw = createGateway({
    upstreamBaseUrl: up.url, providerApiKey: 'sk-ant-e2e-test-key',
    charger: new ScreeningCharger(t.pool, new CreditsCharger(t.pool, { env }), { env }),
    log: (e) => logs.push(e),
  });
  const gatewayUrl = (await gw.listen(0, '127.0.0.1')).url;
  store = new LocalDirProjectStore(path.join(root, 'store'));
  const sessions = new PostgresSessionRecordStore(t.pool);
  const renderer = new StandInRenderer();
  renderer.charge = async (r) => {
    const c = await chargeUpfront(t.pool, { creatorId: r.creatorId, projectId: r.projectId, kind: 'renderer', providerCostUsdMicros: RENDER_USD, idempotencyKey: `renderer:${randomUUID()}` }, { env });
    if (c.ok) renderCharges += 1;
    return c.ok;
  };
  fs.mkdirSync(path.join(root, 'scratch'));
  runner = createSdkRunner({
    gateway: gw, sessions,
    tools: { renderer, voice: new ElevenLabsVoice({ db: t.pool, env, backoffMs: () => 0 }), viewer: new StandInViewer(), balanceOf: (c) => balance(t.pool, c) },
    settings, scratchDir: path.join(root, 'scratch'), baseEnv: { PATH: process.env.PATH, LANG: 'C.UTF-8' },
  });
  worker = new ProjectWorker({ pool: t.pool, store, runner, sessions, workRoot: path.join(root, 'work'), workerId: 'parent', frames: standInFrames, env });
  screener = new GatewayScreener({ gateway: gw, gatewayUrl, env });
  ({ creatorId } = await creatorWithCredits(t.pool, START_CREDITS));
  purchased = START_CREDITS * CREDIT;
  ({ projectId } = await createProject(t.pool, { creatorId }));
});
afterAll(async () => {
  await gw?.close();
  await up?.close();
  await el?.close();
  await t?.drop();
  if (root) fs.rmSync(root, { recursive: true, force: true });
});

const verdict = () => ({ tools: [{ name: 'verdict', raw: true, input: { verdict: 'allowed', reason: 'Nothing harmful.' } }] });
const tool = (name: string, input: Record<string, unknown>, usage?: { input?: number; output?: number }) => ({ tools: [{ name, input }], ...(usage ? { usage } : {}) });
async function send(input: SendInput) {
  if (input.kind !== 'resume') model.push(verdict());
  const r = await sendInput({ db: t.pool, store, screener, env }, { projectId, creatorId, input });
  await gw.settled();
  return r;
}

/** What the creator should hold now, computed from what the gateways priced and what the tools took. */
function expectedBalance(): number {
  const priced = [...logs, ...childLogs].filter((l) => l.event === 'call.closed' || l.event === 'call.closed_floor').map((l) => l.costUsdMicros!);
  const calls = priced.reduce((s, c) => s + expectedMicroCredits(c, COVERS), 0);
  const voice = el.requests.reduce((s, r) => s + expectedMicroCredits([...String(r.body.text)].length * PER_CHAR, COVERS), 0);
  return purchased - calls - voice - renderCharges * expectedMicroCredits(RENDER_USD, COVERS);
}
async function checkMoney(): Promise<void> {
  await gw.settled();
  expect(await balance(t.pool, creatorId)).toBe(expectedBalance());
  const unnamed = (await t.pool.query(
    `select kind, project_id from credit_entries where creator_id = $1 and kind not in ('purchase', 'plan_grant') and project_id is distinct from $2`, [creatorId, projectId],
  )).rows;
  expect(unnamed).toEqual([]);   // every charge names the project
}
const state = () => projectState(t.pool, { projectId, creatorId });
/** One claim of the parent worker; on an unexpected outcome, says why (the turn's internal reason, a step that threw). */
async function runOnce(outcome: string) {
  const r = await worker.runOnce();
  if ((r as { outcome?: string }).outcome !== outcome) {
    const why = (await t.pool.query(`select outcome, internal_reason from project_turns where project_id = $1 order by started_at desc limit 1`, [projectId])).rows[0];
    throw new Error(`expected ${outcome}, got ${JSON.stringify(r)}: ${JSON.stringify(why)}; steps that threw: ${model.errors.map((e) => String((e as Error)?.message ?? e)).join(' | ')}`);
  }
  expect(model.errors).toEqual([]);
  return r;
}
const versions = async () => (await t.pool.query(`select version, manifest from project_code_versions where project_id = $1 order by version`, [projectId])).rows;

describe('a video project end to end: lib/projects + lib/runner + lib/gateway + lib/credits + lib/screening + lib/voice', () => {
  it('A. idea in, question out', async () => {
    expect(await send({ kind: 'idea', text: 'A cat who surfs at dawn', wants: 'video' })).toMatchObject({ ok: true, status: 'queued' });
    model.push(
      (req) => {
        expect(allText(req)).toContain("The creator's idea:\nA cat who surfs at dawn");
        expect(allText(req)).toContain('The creator wants back: the full video.');
        return tool('write_file', { path: 'film/film.js', content: '// v1: a cat, a board, the dawn' });
      },
      tool('ask_creator', { question: 'Should the sea be calm or wild?' }),
    );
    await runOnce('question');
    const s = await state();
    expect(s.lastOutcome).toEqual({ kind: 'question', text: 'Should the sea be calm or wild?' });
    sessionId = (await t.pool.query(`select session_id from projects where id = $1`, [projectId])).rows[0].session_id;
    expect(sessionId).toMatch(/^[0-9a-f-]{36}$/);
    expect((await versions()).map((v) => v.version)).toEqual([1]);
    await checkMoney();
  });

  it('B. answer in, plan out, in the same conversation', async () => {
    expect(await send({ kind: 'answer', text: 'Wild, with big waves.', wants: 'intermediate' })).toMatchObject({ ok: true });
    model.push((req) => {
      const text = allText(req);
      expect(text).toContain('A cat who surfs at dawn');           // the earlier turn, from the stored record
      expect(JSON.stringify(req.body.messages)).toContain('Should the sea be calm or wild?'); // its ask_creator call
      expect(text).toContain("The creator's answer:\nWild, with big waves.");
      return tool('show_plan', { title: 'Dawn surf', markdown: '1. hook: the wave\n2. the ride\n3. the sun' });
    });
    await runOnce('intermediate');
    expect((await state()).lastOutcome).toMatchObject({ kind: 'intermediate', title: 'Dawn surf' });
    expect((await t.pool.query(`select session_id from projects where id = $1`, [projectId])).rows[0].session_id).toBe(sessionId);
    await checkMoney();
  });

  it('C. notes in, video out: code versions stored, the voice with them, the one video stored', async () => {
    expect(await send({ kind: 'notes', text: 'Go ahead and make it.', wants: 'video' })).toMatchObject({ ok: true });
    const beats = [{ shot: 'wave', word: 0 }];
    model.push(
      tool('write_file', { path: 'film/film.js', content: '// v2: the plan, in code' }),
      tool('make_voice', { text: 'A cat. A board. The dawn wave.' }),
      (req) => { expect(lastToolResults(req)[0].text).toContain('Voice made: voice/narration.wav'); return tool('render_draft', { beats }); },
      (req) => { expect(lastToolResults(req)[0].text).toContain('Draft rendered: renders/draft.mp4'); return tool('render_final', { beats }); },
      tool('deliver_video', { summary: 'A cat surfs a wild dawn wave.' }),
    );
    await runOnce('video');
    const s = await state();
    expect(s.lastOutcome).toEqual({ kind: 'video', summary: 'A cat surfs a wild dawn wave.' });
    expect(s.latestVideo).not.toBeNull();
    // the voice was made by the real tool, on the ElevenLabs stand-in
    expect(el.requests.map((r) => r.body.text)).toEqual(['A cat. A board. The dawn wave.']);
    // code versions: the write, then the voice; the latest holds the film and the voice the tool made
    const v = await versions();
    expect(v.map((x) => x.version)).toEqual([1, 2, 3]);
    expect(v[2].manifest.map((f: { role: string; path: string }) => `${f.role}:${f.path}`).sort()).toEqual(['code:film.js', 'voice:narration.wav', 'voice:narration.words.json']);
    // one video stored, and it is the render tool's
    const videos = (await t.pool.query(`select storage_key from project_files where project_id = $1 and kind = 'video' and deleted_at is null`, [projectId])).rows;
    expect(videos).toHaveLength(1);
    expect((await store.get(videos[0].storage_key)).subarray(4, 8).toString('latin1')).toBe('ftyp');
    expect(await store.list(`projects/${projectId}/video`)).toEqual([videos[0].storage_key]);
    expect(renderCharges).toBe(2);
    await checkMoney();
  });

  it('D. out of credits mid-turn: paused; a purchase and a resume finish it in the same conversation', async () => {
    expect(await send({ kind: 'notes', text: 'Make the sun brighter.', wants: 'video' })).toMatchObject({ ok: true });
    // one long reply (100,000 output tokens: 100 credits at these prices) takes the balance below zero; the next
    // request is refused at the gateway. (A huge input instead makes the SDK compact the conversation on resume.)
    model.push(tool('write_file', { path: 'film/film.js', content: '// v4: a brighter sun' }, { output: 100_000 }));
    const requestsBefore = model.requests.length;
    await runOnce('out_of_credits');
    expect(model.requests.length - requestsBefore).toBe(1);          // the refused request never reached the model
    let s = await state();
    expect(s.status).toBe('paused_no_credits');
    expect(await balance(t.pool, creatorId)).toBeLessThan(0);
    await checkMoney();

    const bought = 500 * CREDIT;
    await purchaseCredits(t.pool, { creatorId, microCredits: bought, hasPaidPlan: true, verified: true, idempotencyKey: `buy-${randomUUID()}` });
    purchased += bought;
    expect(await send({ kind: 'resume' })).toMatchObject({ ok: true, status: 'queued' });
    model.push(
      (req) => {
        const text = allText(req);
        expect(text).toContain('Make the sun brighter.');
        expect(text).toContain('Wrote film/film.js');
        expect(text).toContain('Credits were added');
        return tool('read_file', { path: 'film/film.js' });
      },
      (req) => { expect(lastToolResults(req)[0].text).toContain('// v4: a brighter sun'); return tool('render_final', { beats: [{ shot: 'wave', word: 0 }] }); },
      tool('deliver_video', { summary: 'Brighter.' }),
    );
    await runOnce('video');
    s = await state();
    expect(s.lastOutcome).toEqual({ kind: 'video', summary: 'Brighter.' });
    expect((await t.pool.query(`select session_id from projects where id = $1`, [projectId])).rows[0].session_id).toBe(sessionId);
    const turns = (await t.pool.query(`select outcome, session_id_in, session_id_out from project_turns where project_id = $1 order by started_at desc limit 2`, [projectId])).rows;
    expect(turns).toEqual([{ outcome: 'video', session_id_in: sessionId, session_id_out: sessionId }, { outcome: 'out_of_credits', session_id_in: sessionId, session_id_out: sessionId }]);
    await checkMoney();
  });

  it('E. a worker process killed mid-turn; another worker carries on from its last save, in the same conversation', async () => {
    expect(await send({ kind: 'notes', text: 'Slower, please.', wants: 'intermediate' })).toMatchObject({ ok: true });
    let child: ChildProcess | null = null;
    let killed = false;
    model.push(
      tool('write_file', { path: 'film/film.js', content: '// v6: slower, saved before the kill' }),
      () => {
        // the child saved the write and has this request open: kill it, its SDK process with it
        process.kill(-child!.pid!, 'SIGKILL');
        killed = true;
        return { kind: 'hang', ms: 20_000 };
      },
    );
    const cfg = {
      dbUrl: t.url, storeRoot: store.root, workRoot: path.join(root, 'work-child'), scratchDir: path.join(root, 'scratch-child'), workerId: 'doomed',
      upstreamUrl: up.url, env, settings, renderUsdMicros: RENDER_USD,
    };
    child = spawn(process.execPath, ['--import', 'tsx', path.join(ROOT, 'tests', 'helpers', 'projects-agent-child.ts'), JSON.stringify(cfg)], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
    let out = '';
    let err = '';
    child.stdout!.on('data', (d) => {
      out += d;
      let i: number;
      while ((i = out.indexOf('\n')) >= 0) {
        const line = out.slice(0, i);
        out = out.slice(i + 1);
        if (line.startsWith('LOG ')) childLogs.push(JSON.parse(line.slice(4)));
      }
    });
    child.stderr!.on('data', (d) => (err += d));
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`the child was not killed in time: ${err.slice(-1500)}`)), 90_000);
      child!.on('exit', () => { clearTimeout(timer); killed ? resolve() : reject(new Error(`the child exited by itself: ${err.slice(-1500)}`)); });
    });

    // the dead worker's open call: recorded before it was forwarded, never settled, for the team
    const open = (await unsettledModelCalls(t.pool)).filter((c) => c.projectId === projectId);
    expect(open).toHaveLength(1);
    await waitForLeaseToLapse(t.pool, projectId);
    model.push(
      (req) => {
        expect(allText(req)).toContain('A cat who surfs at dawn');
        expect(allText(req)).toContain('Slower, please.');
        return tool('read_file', { path: 'film/film.js' });
      },
      (req) => { expect(lastToolResults(req)[0].text).toContain('// v6: slower, saved before the kill'); return tool('show_plan', { title: 'Slower', markdown: 'half speed on the ride' }); },
    );
    const r = await runOnce('intermediate');
    expect(r).toMatchObject({ ran: true, projectId });
    expect((r as { crashed: string[] }).crashed).toHaveLength(1);
    const turns = (await t.pool.query(`select worker, outcome, session_id_in from project_turns where project_id = $1 order by started_at desc limit 2`, [projectId])).rows;
    expect(turns).toEqual([{ worker: 'parent', outcome: 'intermediate', session_id_in: sessionId }, { worker: 'doomed', outcome: 'crashed', session_id_in: sessionId }]);
    expect(childLogs.filter((l) => l.event === 'call.closed').length).toBeGreaterThanOrEqual(1);
    await checkMoney();
  });

  it('the money, in the end: every entry names the project; what the gateways priced and the tools took is what was taken', async () => {
    await checkMoney();
    const kinds = (await t.pool.query(`select kind, count(*)::int as n from credit_entries where creator_id = $1 group by kind order by kind`, [creatorId])).rows;
    expect(kinds.map((k) => k.kind)).toEqual(['model', 'purchase', 'renderer', 'screening', 'voice']);
    expect(kinds.find((k) => k.kind === 'screening').n).toBe(5);   // one screening call per input sent (a resume is not screened)
  });
});
