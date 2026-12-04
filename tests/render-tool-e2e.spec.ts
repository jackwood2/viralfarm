// The render tool end to end (lib/render; REQ-PROD-61, 62, 71; REQ-TECH-33, 39): lib/projects' real worker loop drives
// lib/runner's real Agent SDK runner, through the real lib/gateway and lib/credits on Postgres, with lib/voice's real
// tool on the ElevenLabs stand-in, and lib/render's real renderer and frame viewer in place of lib/runner's stand-ins.
// The model is the scripted upstream (tests/helpers/runner-upstream.ts); it "writes" the engine's sample film
// (engine/films/sample/film.js) into film/, makes the voice, asks for a draft, looks at frames, asks for the final and
// delivers it.
//
//   sandbox    (needs Docker and viralfarm-worker:test) every render in a job container, SwiftShader, no network.
//     A. a whole turn: a real MP4 stored as the project's latest video; the reports reached the agent; the balance
//        fell by what the gateway priced, the voice, and the renderer blocks, to the millionth of a credit.
//     B. a balance that covers only some blocks: the draft stops mid-render, the project pauses for credits; after a
//        purchase a resume renders it.
//   local-gpu  (TEST-ONLY; skipped unless this machine has an NVIDIA card and the system Chrome) the same turn as A,
//              rendered on this machine with no sandbox: a hardware renderer, every result marked unsandboxed.
//
// Software rendering is slow (a 7-second draft took about 9 minutes on 2 cores on the development machine:
// docs/research/render-tool-2026-12-04.md): the job containers here get RENDER_TEST_CPUS cores (8 by default).
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { CreditsCharger, balance, purchaseCredits } from '../lib/credits';
import { createGateway, type Gateway, type GatewayLogEntry } from '../lib/gateway';
import { createProject, projectState, sendInput, LocalDirProjectStore, PostgresSessionRecordStore, ProjectWorker, type SendInput } from '../lib/projects';
import { createSdkRunner, type RenderResult, type Renderer } from '../lib/runner';
import { createRenderTools, type RenderInfo } from '../lib/render';
import { GatewayScreener, ScreeningCharger } from '../lib/screening';
import { ElevenLabsVoice } from '../lib/voice';
import { startUpstream, type Upstream } from './helpers/gateway';
import { scriptModel, lastToolResults, type ScriptedModel } from './helpers/runner-upstream';
import { createLedgerTestDb, type LedgerTestDb } from './helpers/ledger-db';
import { expectedMicroCredits } from './helpers/credits-db';
import { creatorWithCredits, standInFrames, tempDir, PROJECT_ENV, CREDIT } from './helpers/projects-fakes';
import { startElevenLabs, type ElevenLabsStandIn } from './helpers/voice-elevenlabs';
import { dockerSkipReason, gpuPresent, removeRenderContainers, sampleText, sampleVoiceAnswer, SAMPLE_BEATS, SAMPLE_FILM, RENDER_TEST_PREFIX, TEST_IMAGE } from './helpers/render-fixtures';

const MODEL = 'claude-haiku-5-5';
const COVERS = Number(PROJECT_ENV.CREDIT_COVERS_USD_MICROS);
const PER_CHAR = 10;              // the voice's price per character, millionths of a dollar: a test value
const BLOCK_SECONDS = 30;         // RENDER_BLOCK_SECONDS: a test value
const USD_PER_SECOND = 2_000;     // RENDER_USD_MICROS_PER_SECOND: a test value (a block is 120 credits here)
const BLOCK_MICRO = expectedMicroCredits(BLOCK_SECONDS * USD_PER_SECOND, COVERS);
const HOUR = 3_600_000;

const dockerWhy = dockerSkipReason();
const gpu = gpuPresent();

const renderEnv = (mode: 'sandbox' | 'local-gpu'): Record<string, string> => ({
  RENDER_BLOCK_SECONDS: String(BLOCK_SECONDS), RENDER_USD_MICROS_PER_SECOND: String(USD_PER_SECOND), LOOK_MAX_FRAMES: '4',
  // the sample film is 7 s long: the product's length bounds (15 to 90 s) would refuse it
  MIN_VIDEO_SECONDS: '1', MAX_VIDEO_SECONDS: '90',
  ...(mode === 'local-gpu' ? { RENDER_MODE: 'local-gpu-test-only' } : {}),
  WORKER_IMAGE: TEST_IMAGE, JOB_CONTAINER_PREFIX: RENDER_TEST_PREFIX,
  JOB_RENDER_CPUS: process.env.RENDER_TEST_CPUS || '8', JOB_RENDER_MEMORY_MB: '8192', RENDER_CONCURRENCY: process.env.RENDER_TEST_CONCURRENCY || '4',
});

interface World {
  t: LedgerTestDb; up: Upstream; el: ElevenLabsStandIn; gw: Gateway; model: ScriptedModel; store: LocalDirProjectStore;
  worker: ProjectWorker; screener: GatewayScreener; env: Record<string, string>; root: string;
  logs: GatewayLogEntry[]; infos: (RenderInfo & { projectId: string })[]; results: RenderResult[];
}

async function makeWorld(mode: 'sandbox' | 'local-gpu', label: string): Promise<World> {
  const t = await createLedgerTestDb(label, { poolSize: 12 });
  const up = await startUpstream();
  const model = scriptModel(up, MODEL);
  const el = await startElevenLabs();
  const root = tempDir(label);
  const env: Record<string, string> = {
    ...PROJECT_ENV, ...renderEnv(mode),
    CODE_MAX_FILE_BYTES: '65536', CODE_MAX_TOTAL_BYTES: '200000', VOICE_MAX_FILE_BYTES: '2000000', VIDEO_MAX_BYTES: '200000000',
    VOICE_MODEL: 'e2e-model', VOICE_ID: 'e2e-voice', VOICE_USD_MICROS_PER_CHARACTER: String(PER_CHAR), VOICE_RETRIES: '1', VOICE_MAX_CHARACTERS: '500',
    ELEVENLABS_API_KEY: 'e2e-key', ELEVENLABS_BASE_URL: el.url, SCREEN_MODEL: MODEL,
  };
  const logs: GatewayLogEntry[] = [];
  const gw = createGateway({ upstreamBaseUrl: up.url, providerApiKey: 'sk-ant-e2e-test-key', charger: new ScreeningCharger(t.pool, new CreditsCharger(t.pool, { env }), { env }), log: (e) => logs.push(e) });
  const gatewayUrl = (await gw.listen(0, '127.0.0.1')).url;
  const store = new LocalDirProjectStore(path.join(root, 'store'));
  const sessions = new PostgresSessionRecordStore(t.pool);
  const infos: World['infos'] = [];
  const results: RenderResult[] = [];
  let current = '';
  const tools = createRenderTools({ db: t.pool, env, onRendered: (i) => infos.push({ ...i, projectId: current }) });
  // the real renderer, watched: what it hands lib/runner is kept for the test to compare with what was stored
  const renderer: Renderer = { render: async (r) => { current = r.projectId; const res = await tools.renderer.render(r); results.push(res); return res; } };
  fs.mkdirSync(path.join(root, 'scratch'));
  const runner = createSdkRunner({
    gateway: gw, sessions,
    tools: { renderer, viewer: tools.viewer, voice: new ElevenLabsVoice({ db: t.pool, env, backoffMs: () => 0 }), balanceOf: (c) => balance(t.pool, c) },
    settings: { AGENT_MODEL: MODEL, LOW_CREDITS_THRESHOLD: '0', AGENT_MAX_TURNS: '20' },
    scratchDir: path.join(root, 'scratch'), baseEnv: { PATH: process.env.PATH, LANG: 'C.UTF-8' },
  });
  const worker = new ProjectWorker({ pool: t.pool, store, runner, sessions, workRoot: path.join(root, 'work'), workerId: label, frames: standInFrames, env });
  const screener = new GatewayScreener({ gateway: gw, gatewayUrl, env });
  return { t, up, el, gw, model, store, worker, screener, env, root, logs, infos, results };
}

async function closeWorld(w: World | undefined) {
  if (!w) return;
  await w.gw.close();
  await w.up.close();
  await w.el.close();
  await w.t.drop();
  fs.rmSync(w.root, { recursive: true, force: true });
}

const verdict = () => ({ tools: [{ name: 'verdict', raw: true, input: { verdict: 'allowed', reason: 'Nothing harmful.' } }] });
const tool = (name: string, input: Record<string, unknown>) => ({ tools: [{ name, input }] });

async function send(w: World, p: { projectId: string; creatorId: string }, input: SendInput) {
  if (input.kind !== 'resume') w.model.push(verdict());
  const r = await sendInput({ db: w.t.pool, store: w.store, screener: w.screener, env: w.env }, { ...p, input });
  await w.gw.settled();
  return r;
}
async function runOnce(w: World, projectId: string, outcome: string) {
  const r = await w.worker.runOnce();
  if ((r as { outcome?: string }).outcome !== outcome) {
    const why = (await w.t.pool.query(`select outcome, internal_reason from project_turns where project_id = $1 order by started_at desc limit 1`, [projectId])).rows[0];
    throw new Error(`expected ${outcome}, got ${JSON.stringify(r)}: ${JSON.stringify(why)}; steps that threw: ${w.model.errors.map((e) => String((e as Error)?.message ?? e)).join(' | ')}`);
  }
  expect(w.model.errors).toEqual([]);
  return r;
}

/**
 * The money, to the millionth: what was bought, less every call the gateway priced (each converted on its own), the
 * voice (the stand-in's requests from `voiceFrom`), and the renderer blocks the render tool reported; and the ledger's renderer entries are those blocks.
 */
async function checkMoney(w: World, creatorId: string, projectIds: string[], purchased: number, voiceFrom = 0) {
  await w.gw.settled();
  const calls = w.logs.filter((l) => (l.event === 'call.closed' || l.event === 'call.closed_floor') && l.creatorId === creatorId).reduce((s, l) => s + expectedMicroCredits(l.costUsdMicros!, COVERS), 0);
  const voice = w.el.requests.slice(voiceFrom).reduce((s, r) => s + expectedMicroCredits([...String(r.body.text)].length * PER_CHAR, COVERS), 0);
  const mine = w.infos.filter((i) => projectIds.includes(i.projectId));
  const blocks = mine.reduce((s, i) => s + i.blocks, 0);
  expect(await balance(w.t.pool, creatorId)).toBe(purchased - calls - voice - blocks * BLOCK_MICRO);
  const entries = (await w.t.pool.query(`select micro_credits::bigint as mc, project_id from credit_entries where creator_id = $1 and kind = 'renderer'`, [creatorId])).rows;
  expect(entries).toHaveLength(blocks);
  for (const e of entries) { expect(Number(e.mc)).toBe(-BLOCK_MICRO); expect(projectIds).toContain(e.project_id); }
  // a block is charged for each started block of running time: blocks = ceil(running time / block), never fewer
  for (const i of mine) {
    if (i.outcome === 'credits') { expect(i.runningMs).toBeGreaterThanOrEqual((i.blocks - 0.001) * BLOCK_SECONDS * 1000); continue; }
    expect(i.blocks).toBe(Math.max(1, Math.ceil(i.runningMs / (BLOCK_SECONDS * 1000))));
  }
  const unnamed = (await w.t.pool.query(`select kind from credit_entries where creator_id = $1 and kind not in ('purchase', 'plan_grant') and not (project_id = any($2::uuid[]))`, [creatorId, projectIds])).rows;
  expect(unnamed).toEqual([]);
}

function probeVideo(file: string) {
  const out = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_type,width,height,r_frame_rate:format=duration', '-of', 'json', file]).toString());
  const v = out.streams.find((s: { codec_type: string }) => s.codec_type === 'video');
  return { width: v.width, height: v.height, fps: v.r_frame_rate, seconds: Number(out.format.duration), audio: out.streams.some((s: { codec_type: string }) => s.codec_type === 'audio') };
}

/** The scripted turn: the sample film written, the voice made, a draft, a look, a final, delivered. */
function scriptWholeTurn(w: World, filmSource: string, seen: { draft?: string; final?: string; images?: number }) {
  w.el.plans.push({ kind: 'raw', status: 200, body: sampleVoiceAnswer() });
  w.model.push(
    tool('write_file', { path: 'film/film.js', content: filmSource }),
    tool('make_voice', { text: sampleText() }),
    (req) => { expect(lastToolResults(req)[0].text).toContain('Voice made: voice/narration.wav'); return tool('render_draft', { beats: SAMPLE_BEATS }); },
    (req) => { seen.draft = lastToolResults(req)[0].text; return tool('look_at_frames', { video: 'draft', seconds: [0.5, 3.5, 6.5] }); },
    (req) => { seen.images = lastToolResults(req)[0].images; return tool('render_final', { beats: SAMPLE_BEATS }); },
    (req) => { seen.final = lastToolResults(req)[0].text; return tool('deliver_video', { summary: 'You jump, clear the building, and land on a car.' }); },
  );
}

async function storedVideo(w: World, projectId: string): Promise<Buffer> {
  const rows = (await w.t.pool.query(`select storage_key from project_files where project_id = $1 and kind = 'video' and deleted_at is null`, [projectId])).rows;
  expect(rows).toHaveLength(1);
  return w.store.get(rows[0].storage_key);
}

const filmSource = fs.readFileSync(SAMPLE_FILM, 'utf8');

describe.skipIf(!!dockerWhy)(`the render tool in the sandbox (job containers, ${TEST_IMAGE})${dockerWhy ? ` - skipped: ${dockerWhy}` : ''}`, () => {
  let w: World;
  let creatorId = '';
  let purchased = 0;
  beforeAll(async () => {
    removeRenderContainers();
    w = await makeWorld('sandbox', 'rendere2e');
    ({ creatorId } = await creatorWithCredits(w.t.pool, 50_000));
    purchased = 50_000 * CREDIT;
  });
  afterAll(async () => {
    await closeWorld(w);
    const left = removeRenderContainers();
    expect(left).toEqual([]);   // every job container was destroyed by the tool itself
  });

  it('A. the sample film: draft, look, final, delivered; a real MP4 stored; reports reached the agent; the money to the millionth', async () => {
    const { projectId } = await createProject(w.t.pool, { creatorId });
    expect(await send(w, { projectId, creatorId }, { kind: 'idea', text: 'You jump over a building and land on a car', wants: 'video' })).toMatchObject({ ok: true });
    const seen: { draft?: string; final?: string; images?: number } = {};
    scriptWholeTurn(w, filmSource, seen);
    await runOnce(w, projectId, 'video');
    const timings = w.infos.filter((i) => i.projectId === projectId);
    console.log(`[render-e2e] sandbox: ${timings.map((i) => `${i.kind} ${(i.runningMs / 1000).toFixed(1)} s (${i.blocks} blocks, ${i.frames} frames)`).join(', ')}`);

    // what the agent was told
    expect(seen.draft).toMatch(/^Draft rendered: renders\/draft\.mp4, 7(\.0+)? s/);
    expect(seen.draft).toMatch(/Reports/);
    expect(seen.images).toBe(3);
    expect(seen.final).toMatch(/^Final rendered: renders\/final\.mp4/);
    const [draft, final] = w.results;
    expect(draft).toMatchObject({ ok: true, mp4Path: 'renders/draft.mp4' });
    expect(final).toMatchObject({ ok: true, mp4Path: 'renders/final.mp4' });
    if (!draft.ok || !final.ok) throw new Error('unreachable');
    // every report the tool returned is in the text the agent read
    for (const r of draft.reports) expect(seen.draft).toContain(`- ${r.check}`);
    for (const r of final.reports) expect(seen.final).toContain(`- ${r.check}`);
    expect(draft.reports.map((r) => r.check)).not.toContain('unsandboxed');

    // the stored video is the final, byte for byte: a real 1080 x 1920 MP4 of 7 s with sound
    const bytes = await storedVideo(w, projectId);
    expect(createHash('sha256').update(bytes).digest('hex')).toBe(final.sha256);
    expect(bytes.length).toBe(final.bytes);
    const f = path.join(w.root, 'stored.mp4');
    fs.writeFileSync(f, bytes);
    const p = probeVideo(f);
    expect(p).toMatchObject({ width: 1080, height: 1920, fps: '30/1', audio: true });
    expect(p.seconds).toBeCloseTo(7, 1);
    expect((await projectState(w.t.pool, { projectId, creatorId })).lastOutcome).toMatchObject({ kind: 'video' });

    // rendered in the job container's software renderer
    const mine = w.infos.filter((i) => i.projectId === projectId);
    expect(mine.map((i) => [i.kind, i.outcome, i.mode, i.unsandboxed])).toEqual([['draft', 'video', 'sandbox', false], ['final', 'video', 'sandbox', false]]);
    for (const i of mine) expect(i.renderer).toMatch(/SwiftShader/);
    await checkMoney(w, creatorId, [projectId], purchased);
  }, 3 * HOUR);

  it('B. a balance that covers two blocks: the draft stops when the third would begin; paused; a purchase and a resume render it', async () => {
    // 60 credits for what comes before the render (the screening, the model calls, the voice: checked below to cost
    // less), and 2.5 blocks (a block is 120 credits here): the balance at the render covers 2 blocks and not 3
    const { creatorId: c2 } = await creatorWithCredits(w.t.pool, 0);
    const voiceFrom = w.el.requests.length;
    const { projectId } = await createProject(w.t.pool, { creatorId: c2 });
    await purchaseCredits(w.t.pool, { creatorId: c2, microCredits: 60 * CREDIT, hasPaidPlan: true, verified: true, idempotencyKey: `buy-b-0-${projectId}` });
    let bought = 60 * CREDIT;
    expect(await send(w, { projectId, creatorId: c2 }, { kind: 'idea', text: 'You jump over a building', wants: 'video' })).toMatchObject({ ok: true });
    w.el.plans.push({ kind: 'raw', status: 200, body: sampleVoiceAnswer() });
    let refusal = '';
    let rendersAfterRefusal: string[] = ['(not looked)'];
    w.model.push(
      tool('write_file', { path: 'film/film.js', content: filmSource }),
      tool('make_voice', { text: sampleText() }),
      tool('render_draft', { beats: SAMPLE_BEATS }),
      (req) => {
        refusal = lastToolResults(req)[0].text;
        const dir = path.join(w.root, 'work', projectId);
        rendersAfterRefusal = fs.readdirSync(dir).flatMap((turn) => { const r = path.join(dir, turn, 'renders'); return fs.existsSync(r) ? fs.readdirSync(r) : []; });
        return { text: 'I am out of credits; I will stop here.' };
      },
    );
    const before = w.infos.length;
    await purchaseCredits(w.t.pool, { creatorId: c2, microCredits: 2 * BLOCK_MICRO + BLOCK_MICRO / 2, hasPaidPlan: true, verified: true, idempotencyKey: `buy-b-1-${projectId}` });
    bought += 2 * BLOCK_MICRO + BLOCK_MICRO / 2;
    await runOnce(w, projectId, 'out_of_credits');

    const rendered = (await w.t.pool.query(`select coalesce(sum(micro_credits), 0)::bigint as s from credit_entries where creator_id = $1 and kind = 'renderer'`, [c2])).rows[0].s;
    expect(bought - (await balance(w.t.pool, c2)) + Number(rendered)).toBeLessThan(60 * CREDIT);   // the premise above
    expect(refusal).toMatch(/^Not rendered: .*does not cover block 3/);
    expect(refusal).toMatch(/2 block\(s\) of 30 s were paid/);
    expect(rendersAfterRefusal).toEqual([]);                 // nothing partial was left in renders/
    const stopped = w.infos.slice(before);
    expect(stopped.map((i) => [i.outcome, i.blocks])).toEqual([['credits', 2]]);
    expect(stopped[0].runningMs).toBeGreaterThanOrEqual(2 * BLOCK_SECONDS * 1000);
    expect(stopped[0].runningMs).toBeLessThan(2 * BLOCK_SECONDS * 1000 + 15_000);   // stopped at once, not at the end
    expect((await projectState(w.t.pool, { projectId, creatorId: c2 })).status).toBe('paused_no_credits');
    expect(removeRenderContainers()).toEqual([]);           // the stopped render's container is gone
    await checkMoney(w, c2, [projectId], bought, voiceFrom);

    await purchaseCredits(w.t.pool, { creatorId: c2, microCredits: 20 * BLOCK_MICRO, hasPaidPlan: true, verified: true, idempotencyKey: `buy-b-2-${projectId}` });
    bought += 20 * BLOCK_MICRO;
    expect(await send(w, { projectId, creatorId: c2 }, { kind: 'resume' })).toMatchObject({ ok: true, status: 'queued' });
    let again = '';
    w.model.push(
      tool('render_draft', { beats: SAMPLE_BEATS }),
      (req) => { again = lastToolResults(req)[0].text; return tool('show_plan', { title: 'Draft ready', markdown: 'The draft is rendered.' }); },
    );
    await runOnce(w, projectId, 'intermediate');
    expect(again).toMatch(/^Draft rendered: renders\/draft\.mp4/);
    expect(w.infos.slice(before).map((i) => i.outcome)).toEqual(['credits', 'video']);
    await checkMoney(w, c2, [projectId], bought, voiceFrom);
  }, 3 * HOUR);
});

describe.skipIf(!gpu)(`TEST-ONLY: the render tool in local-gpu mode (this machine, NO sandbox)${gpu ? '' : ' - skipped: no NVIDIA card or no system Chrome'}`, () => {
  let w: World;
  let creatorId = '';
  beforeAll(async () => {
    w = await makeWorld('local-gpu', 'rendergpu');
    ({ creatorId } = await creatorWithCredits(w.t.pool, 50_000));
  });
  afterAll(async () => { await closeWorld(w); });

  it('the sample film rendered on the graphics card: a real MP4 stored; every result marked unsandboxed; the money to the millionth', async () => {
    const { projectId } = await createProject(w.t.pool, { creatorId });
    expect(await send(w, { projectId, creatorId }, { kind: 'idea', text: 'You jump over a building and land on a car', wants: 'video' })).toMatchObject({ ok: true });
    const seen: { draft?: string; final?: string; images?: number } = {};
    scriptWholeTurn(w, filmSource, seen);
    await runOnce(w, projectId, 'video');
    const timings = w.infos.filter((i) => i.projectId === projectId);
    console.log(`[render-e2e] local-gpu: ${timings.map((i) => `${i.kind} ${(i.runningMs / 1000).toFixed(1)} s (${i.blocks} blocks, ${i.frames} frames)`).join(', ')}; renderer ${timings[0]?.renderer}`);
    expect(seen.draft).toMatch(/- unsandboxed: TEST-ONLY/);
    expect(seen.final).toMatch(/- unsandboxed: TEST-ONLY/);
    expect(seen.images).toBe(3);
    const final = w.results[1];
    if (!final.ok) throw new Error(`the final was refused: ${JSON.stringify(final)}`);
    const bytes = await storedVideo(w, projectId);
    expect(createHash('sha256').update(bytes).digest('hex')).toBe(final.sha256);
    const f = path.join(w.root, 'stored.mp4');
    fs.writeFileSync(f, bytes);
    expect(probeVideo(f)).toMatchObject({ width: 1080, height: 1920, fps: '30/1', audio: true });
    const mine = w.infos.filter((i) => i.projectId === projectId);
    expect(mine.map((i) => [i.kind, i.outcome, i.mode, i.unsandboxed])).toEqual([['draft', 'video', 'local-gpu', true], ['final', 'video', 'local-gpu', true]]);
    for (const i of mine) expect(i.renderer).not.toMatch(/SwiftShader|llvmpipe/i);   // the graphics card, not software
    await checkMoney(w, creatorId, [projectId], 50_000 * CREDIT);
  }, HOUR);
});
