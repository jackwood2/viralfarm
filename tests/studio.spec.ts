// tools/studio (a local test tool, not a requirement's product code): the server started with --dry on a random port,
// with its own database and data folder, driven through its HTTP API as the page drives it. The model is the scripted
// stand-in (tools/studio/dry.ts on tests/helpers/runner-upstream.ts), the voice lib/runner's stand-in, the renderer
// lib/runner's stand-in made playable by ffmpeg; everything else is real (lib/credits on Postgres, lib/gateway,
// lib/screening, lib/projects with its worker loop, lib/runner's Agent SDK runner).
//
// Five SDK runs in all (about 1 GiB each), one at a time: plan, video, video with marks, out of credits, resume.
import fs from 'node:fs';
import path from 'node:path';
import pg from 'pg';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomUUID } from 'node:crypto';
import { balance, chargeUpfront, CreditsCharger } from '../lib/credits';
import { ensureCustomer, STUDIO_REAL_USER_ID, STUDIO_USER_ID, studioUserId } from '../tools/studio/db';
import { readConfig, rendererLabelFor } from '../tools/studio/config';
import { creditHeadroom, SpendBook, SpendGuardCharger, SpendLimit } from '../tools/studio/money';
import { solidPng } from './helpers/projects-fakes';
import {
  dropDb, FAKE_ANTHROPIC_KEY, FAKE_ELEVENLABS_KEY, runToExit, settle, startStudio, studioDataDir, studioDbUrl, studioEnv, type Studio,
} from './helpers/studio-server';

const CREDIT = 1_000_000;
const SDK = 240_000; // a test that runs one turn of the Agent SDK

let dbUrl = '';
let dataDir = '';
let s: Studio;
let pool: pg.Pool;
let customerId = '';
let projectId = '';
let refIds: string[] = [];
const outputs: string[] = [];
const replies: string[] = [];
const creditsEnv = { CREDIT_COVERS_USD_MICROS: '500', CREDITS_PER_USD: '1000' };

beforeAll(async () => {
  dbUrl = studioDbUrl('main');
  dataDir = studioDataDir('main');
  s = await startStudio(studioEnv({ dbUrl, dataDir }));
  pool = new pg.Pool({ connectionString: dbUrl, max: 4 });
  pool.on('error', () => {});
}, 120_000);

afterAll(async () => {
  if (s) { await s.stop(); outputs.push(s.output()); replies.push(...s.replies); }
  await pool?.end();
  if (dbUrl) await dropDb(dbUrl);
  if (dataDir) fs.rmSync(dataDir, { recursive: true, force: true });
}, 60_000);

const post = (p: string, json: unknown, headers?: Record<string, string>) => s.req('POST', p, { json, headers });
const get = (p: string, headers?: Record<string, string>) => s.req('GET', p, { headers });
const send = async (input: unknown) => {
  const r = await post(`/api/projects/${projectId}/send`, { input });
  expect(r.json, JSON.stringify(r.json)).toMatchObject({ ok: true, status: 'queued' });
  return r;
};

describe('tools/studio: a local page that drives a project by hand (--dry)', () => {
  it('refuses to start without STUDIO_SPEND_LIMIT_USD, naming every missing setting; a renderer that cannot be made is named', async () => {
    const dir = studioDataDir('nostart');
    const nowhere = 'postgres://x@127.0.0.1:1/never_made'; // never reached: each start below stops before the database
    try {
      const r = await runToExit(['--dry', '--port', '0'], studioEnv({ dbUrl: nowhere, dataDir: dir, over: { STUDIO_SPEND_LIMIT_USD: undefined, SCREEN_MODEL: undefined } }));
      expect(r.code).toBe(2);
      expect(r.output).toContain('STUDIO_SPEND_LIMIT_USD');
      expect(r.output).toContain('SCREEN_MODEL');
      outputs.push(r.output);
      // a real run (no --dry) also needs the voice settings
      const real = await runToExit(['--port', '0'], studioEnv({ dbUrl: nowhere, dataDir: dir, over: { VOICE_ID: undefined } }));
      expect(real.code).toBe(2);
      expect(real.output).toMatch(/VOICE_ID/);
      outputs.push(real.output);
      const unknown = await runToExit(['--dry', '--port', '0'], studioEnv({ dbUrl: nowhere, dataDir: dir, over: { STUDIO_RENDERER: 'gpu' } }));
      expect(unknown.code).toBe(2);
      expect(unknown.output).toContain('STUDIO_RENDERER must be standin, sandbox, sandbox-gpu or local-gpu-test-only');
      // lib/render is loaded only for a real renderer; its missing settings stop the start (nothing is rendered)
      const sandbox = await runToExit(['--dry', '--port', '0'], studioEnv({ dbUrl: nowhere, dataDir: dir, over: { STUDIO_RENDERER: 'sandbox' } }));
      expect(sandbox.code).toBe(2);
      expect(sandbox.output).toContain('refusing to start: STUDIO_RENDERER=sandbox');
      expect(sandbox.output).toContain('RENDER_BLOCK_SECONDS');
      outputs.push(unknown.output, sandbox.output);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('the page and the summary: one test customer with the start credits; the balance shown is lib/credits\'', async () => {
    const page = await get('/');
    expect(page.status).toBe(200);
    expect(page.body.toString()).toContain('LOCAL TEST TOOL');
    expect(page.headers['x-frame-options']).toBe('DENY');
    const r = await get('/api/summary');
    expect(r.status).toBe(200);
    customerId = r.json.customerId;
    expect(r.json.mode).toBe('dry');
    expect(r.json.balanceMicroCredits).toBe(40 * CREDIT);
    expect(r.json.balanceMicroCredits).toBe(await balance(pool, customerId, { env: creditsEnv }));
    // the limit ($1) buys 2,000 credits at $0.0005 each; 40 were given; nothing spent yet
    expect(r.json.addCredits.maxMicroCredits).toBe(1960 * CREDIT);
    expect(r.json.owner.spend).toMatchObject({ totalUsdMicros: 0, limitUsdMicros: 1_000_000, reached: false });
  });

  it('refuses a foreign Host, a cross-site Origin or fetch, and a change without the page\'s header', async () => {
    const before = (await get('/api/summary')).json.projects.length;
    expect((await s.req('GET', '/api/summary', { host: 'evil.example' })).status).toBe(403);
    expect((await s.req('GET', '/api/summary', { host: `evil.example:${s.port}` })).status).toBe(403);
    expect((await post('/api/projects', {}, { origin: 'http://evil.example' })).status).toBe(403);
    expect((await post('/api/projects', {}, { origin: 'http://localhost:3000' })).status).toBe(403);
    expect((await post('/api/projects', {}, { 'sec-fetch-site': 'cross-site' })).status).toBe(403);
    expect((await post('/api/projects', {}, { 'sec-fetch-site': 'same-site' })).status).toBe(403);
    expect((await get('/api/summary', { 'sec-fetch-site': 'cross-site' })).status).toBe(403);
    expect((await post('/api/credits', { credits: 1 }, { 'x-studio': '' })).status).toBe(403);
    expect((await s.req('PUT', '/api/projects', { json: {} })).status).toBe(403);
    // none of them changed anything
    expect((await get('/api/summary')).json.projects.length).toBe(before);
    expect(await balance(pool, customerId, { env: creditsEnv })).toBe(40 * CREDIT);
    // the page's own requests pass
    expect((await post('/api/projects', { title: 'Dawn surf' }, { origin: `http://127.0.0.1:${s.port}`, 'sec-fetch-site': 'same-origin' })).status).toBe(201);
    projectId = (await get('/api/summary')).json.projects[0].id;
  });

  it('an idea asking for a plan first: the plan comes back and shows in the conversation', async () => {
    await send({ kind: 'idea', text: 'A cat who surfs at dawn', wants: 'intermediate' });
    const v = await settle(s, projectId);
    expect(v.state.status).toBe('awaiting_input');
    expect(v.state.statusText).toBe('waiting for you');
    expect(v.state.lastOutcome).toMatchObject({ kind: 'intermediate', title: 'Dry-run plan' });
    expect(v.conversation.map((c: any) => `${c.from}:${c.kind ?? c.outcome}`)).toEqual(['you:idea', 'agent:intermediate']);
    expect(v.conversation[0]).toMatchObject({ text: 'A cat who surfs at dawn', wants: 'intermediate', screening: 'allowed' });
    expect(v.conversation[1].markdown).toContain('1. **Hook**');
  }, SDK);

  it('notes: a video comes back; it is fetched whole and by a range; code versions are listed', async () => {
    await send({ kind: 'notes', text: 'Go ahead and make it.', wants: 'video' });
    const v = await settle(s, projectId);
    expect(v.state.lastOutcome).toEqual({ kind: 'video', summary: 'Dry run: a stand-in video.' });
    const video = v.state.latestVideo;
    expect(video.url).toBe(`/api/projects/${projectId}/video/${video.fileId}`);
    const whole = await get(video.url);
    expect(whole.status).toBe(200);
    expect(whole.headers['content-type']).toBe('video/mp4');
    expect(whole.headers['accept-ranges']).toBe('bytes');
    expect(whole.body.length).toBe(video.bytes);
    expect(whole.body.subarray(4, 8).toString('latin1')).toBe('ftyp');
    const part = await get(video.url, { range: 'bytes=0-99' });
    expect(part.status).toBe(206);
    expect(part.headers['content-range']).toBe(`bytes 0-99/${video.bytes}`);
    expect(part.body.equals(whole.body.subarray(0, 100))).toBe(true);
    const tail = await get(video.url, { range: 'bytes=-10' });
    expect(tail.status).toBe(206);
    expect(tail.body.equals(whole.body.subarray(video.bytes - 10))).toBe(true);
    expect((await get(video.url, { range: `bytes=${video.bytes}-` })).status).toBe(416);
    // the code versions, read-only, with their time
    expect(v.versions.length).toBeGreaterThanOrEqual(1);
    expect(v.versions[0]).toMatchObject({ version: v.state.latestCodeVersion });
    expect(Date.parse(v.versions[0].createdAt)).toBeGreaterThan(0);
    expect(v.versions[0].files.map((f: any) => `${f.role}:${f.path}`)).toContain('code:film.js');
    // a video of another project, or an unknown id, is not served
    expect((await get(`/api/projects/${projectId}/video/00000000-0000-4000-8000-000000000000`)).status).toBe(404);
  }, SDK);

  it('uploads are capped in size and in number, and stored only through lib/projects', async () => {
    const url = `/api/projects/${projectId}/references`;
    const big = Buffer.alloc(20_001, 1);
    expect((await s.req('POST', url, { raw: big })).status).toBe(413);
    expect((await s.req('POST', url, { raw: Buffer.from('not a picture') })).status).toBe(400);
    // three pictures (REFERENCE_MAX_COUNT); the large one is reduced to REFERENCE_MAX_PIXELS (10,000) by lib/projects
    for (const png of [solidPng(8, 8), solidPng(200, 100, [10, 200, 10]), solidPng(4, 4)]) {
      const r = await s.req('POST', url, { raw: png });
      expect(r.status, r.body.toString()).toBe(201);
      refIds.push(r.json.referenceId);
    }
    const reduced = (await get(`/api/projects/${projectId}`)).json.state.references[1];
    expect(reduced.width * reduced.height).toBeLessThanOrEqual(10_000);
    const fourth = await s.req('POST', url, { raw: solidPng(8, 8) });
    expect(fourth.status).toBe(409);
    expect(fourth.json.error).toContain('REFERENCE_MAX_COUNT');
    const img = await get(`${url}/${refIds[0]}`);
    expect(img.status).toBe(200);
    expect(img.headers['content-type']).toBe('image/png');
    // what is stored is exactly lib/projects' record of it; nothing is left behind in the scratch folder
    const rows = (await pool.query(`select storage_key from project_files where project_id = $1 and kind = 'reference' and deleted_at is null order by storage_key`, [projectId])).rows.map((r) => r.storage_key);
    expect(rows).toHaveLength(3);
    const onDisk = fs.readdirSync(path.join(dataDir, 'store', 'projects', projectId, 'references')).map((f) => `projects/${projectId}/references/${f}`).sort();
    expect(onDisk).toEqual(rows);
    expect(fs.readdirSync(path.join(dataDir, 'scratch')).filter((f) => f.startsWith('vf-ref-') || f.startsWith('vf-screen-'))).toEqual([]);
  });

  it('marks on frames (a region as fractions of the picture, a note, a reference picture) are sent with the notes and stored as made', async () => {
    const frameMarks = [
      { seconds: 1.5, verdict: 'bad', note: 'the sky is too dark', region: { x: 0.1, y: 0.2, w: 0.3, h: 0.4 }, referenceId: refIds[0] },
      { seconds: 0.5, verdict: 'good' },
    ];
    // a region outside the picture is refused before anything is screened
    const bad = await post(`/api/projects/${projectId}/send`, { input: { kind: 'notes', text: 'x', wants: 'video', frameMarks: [{ seconds: 1, verdict: 'bad', region: { x: 0.8, y: 0, w: 0.5, h: 0.5 } }] } });
    expect(bad.status).toBe(400);
    await send({ kind: 'notes', text: 'Brighter sky, keep the start.', wants: 'video', frameMarks });
    const stored = (await pool.query(`select payload from project_inputs where project_id = $1 and kind = 'notes' order by created_at desc limit 1`, [projectId])).rows[0].payload;
    expect(stored.frameMarks).toEqual(frameMarks);
    const v = await settle(s, projectId);
    expect(v.state.lastOutcome.kind).toBe('video');
    const mine = v.conversation.filter((c: any) => c.from === 'you' && c.kind === 'notes').pop();
    expect(mine.marks).toEqual(frameMarks);
    expect(mine.marks[0].region).toEqual({ x: 0.1, y: 0.2, w: 0.3, h: 0.4 });
    // the earlier video is not kept: only the latest is served
    const earlier = v.conversation.filter((c: any) => c.from === 'agent' && c.outcome === 'video');
    expect(earlier.map((c: any) => c.video.live)).toEqual([false, true]);
  }, SDK);

  it('out of credits mid-way: paused, "spend more?"; credits added only up to the limit; resumed; finished', async () => {
    await send({ kind: 'notes', text: 'EXPENSIVE: make the waves bigger.', wants: 'video' });
    let v = await settle(s, projectId);
    expect(v.state.status).toBe('paused_no_credits');
    expect(v.state.statusText).toBe('paused: out of credits');
    expect(v.state.mayDo).toEqual(['add_credits']);
    expect(v.state.balanceMicroCredits).toBeLessThan(0);
    expect(v.state.balanceMicroCredits).toBe(await balance(pool, customerId, { env: creditsEnv }));
    expect(v.conversation.at(-1)).toMatchObject({ from: 'agent', outcome: 'out_of_credits' });
    // a resume at zero is refused
    const early = await post(`/api/projects/${projectId}/send`, { input: { kind: 'resume' } });
    expect(early.json).toEqual({ ok: false, reason: 'no_credits' });
    // the add-credits control is bounded by what the rest of the limit buys
    const sum = (await get('/api/summary')).json;
    const max = sum.addCredits.maxMicroCredits;
    const spent = sum.owner.spend.totalUsdMicros;
    expect(spent).toBeGreaterThan(50_000); // the 100,000-token reply: $0.05 at Haiku's output price
    expect(max).toBe(Math.floor(((1_000_000 - spent) * CREDIT) / 500));
    const tooMany = await post('/api/credits', { credits: Math.floor(max / CREDIT) + 1 });
    expect(tooMany.status).toBe(400);
    expect(tooMany.json.error).toContain('spend limit');
    const before = await balance(pool, customerId, { env: creditsEnv });
    const added = await post('/api/credits', { credits: 200 });
    expect(added.status).toBe(200);
    expect(added.json.balanceMicroCredits).toBe(before + 200 * CREDIT);
    expect(await balance(pool, customerId, { env: creditsEnv })).toBe(before + 200 * CREDIT);
    v = (await get(`/api/projects/${projectId}`)).json;
    expect(v.state.mayDo).toEqual(['add_credits', 'resume']);
    await send({ kind: 'resume' });
    v = await settle(s, projectId);
    expect(v.state.status).toBe('awaiting_input');
    expect(v.state.lastOutcome).toEqual({ kind: 'video', summary: 'Dry run: a stand-in video.' });
    const turns = (await pool.query(`select outcome, session_id_in from project_turns where project_id = $1 order by started_at desc limit 2`, [projectId])).rows;
    expect(turns.map((t) => t.outcome)).toEqual(['video', 'out_of_credits']);
    expect(turns[0].session_id_in).toBe(turns[1].session_id_in); // the same conversation went on
  }, SDK * 2);

  it('the balance on the page is lib/credits\'; the running total is what the gateway measured; no dollars in the customer\'s view', async () => {
    const sum = (await get('/api/summary')).json;
    expect(sum.balanceMicroCredits).toBe(await balance(pool, customerId, { env: creditsEnv }));
    const measured = (await pool.query(`select coalesce(sum(provider_cost_usd_micros), 0)::bigint as s, count(*)::int as n from credit_entries where creator_id = $1 and kind in ('model', 'screening')`, [customerId])).rows[0];
    expect(sum.owner.spend.modelUsdMicros).toBe(Number(measured.s));
    expect(sum.owner.spend.measuredCalls).toBe(measured.n);
    const file = JSON.parse(fs.readFileSync(path.join(dataDir, 'spend.json'), 'utf8'));
    expect(file.modelUsdMicros).toBe(Number(measured.s));
    const view = await get(`/api/projects/${projectId}`);
    expect(view.body.toString()).not.toMatch(/usd|dollar|cost/i);
    const team = (await get('/api/team')).json;
    expect(team.label).toContain('TEAM VIEW');
    const line = team.projects.find((p: any) => p.id === projectId).report;
    expect(line.byKind.model.providerCostUsdMicros).toBeGreaterThan(0);
    expect(line.byKind.screening.providerCostUsdMicros).toBeGreaterThan(0);
    expect(team.crashes).toEqual([]);
  });

  it('across a restart: the running total is kept; with the limit below it, the gateway refuses every request though credits remain', async () => {
    const before = (await get('/api/summary')).json;
    await s.stop();
    outputs.push(s.output());
    replies.push(...s.replies);
    s = await startStudio(studioEnv({ dbUrl, dataDir, over: { STUDIO_SPEND_LIMIT_USD: '0.01' } }));
    const after = (await get('/api/summary')).json;
    expect(after.customerId).toBe(before.customerId);
    expect(after.balanceMicroCredits).toBe(before.balanceMicroCredits); // nothing given again
    expect(after.owner.spend.totalUsdMicros).toBe(before.owner.spend.totalUsdMicros);
    expect(after.owner.spend.reached).toBe(true);
    expect(after.addCredits.maxMicroCredits).toBe(0);
    expect((await post('/api/credits', { credits: 1 })).status).toBe(400);
    expect(after.balanceMicroCredits).toBeGreaterThan(0);
    const p = (await post('/api/projects', { title: 'over the limit' })).json.projectId;
    const r = await post(`/api/projects/${p}/send`, { input: { kind: 'idea', text: 'anything', wants: 'video' } });
    expect(r.json).toEqual({ ok: false, reason: 'no_credits' }); // the screening request was refused at the gateway
    expect(s.output()).toContain('studio.spend_limit_refused');
    expect((await get('/api/summary')).json.owner.spend.totalUsdMicros).toBe(before.owner.spend.totalUsdMicros);
  }, 120_000);

  it('no reply and no line printed holds either key', async () => {
    await s.stop();
    outputs.push(s.output());
    replies.push(...s.replies);
    const all = [...outputs, ...replies].join('\n');
    expect(all.length).toBeGreaterThan(10_000);
    for (const key of [FAKE_ANTHROPIC_KEY, FAKE_ELEVENLABS_KEY]) {
      expect(all.includes(key)).toBe(false);
      expect(all.includes(key.slice(8, 30))).toBe(false);
    }
  });
});

// The running total's record is the database (S3, S4, M4 of docs/verification/projects-runner-render-2026-12-04.md): the
// spend file is a cache. Run against the studio's own database (left by the tests above), on a customer of its own;
// every figure below is a difference, since the database also holds the tests above.
describe('tools/studio: the spend limit counts what the database records', () => {
  const UNMEASURED = 2_000;
  let creator = '';
  let dir = '';
  beforeAll(async () => {
    dir = studioDataDir('limit');
    creator = (await ensureCustomer(pool, { userId: randomUUID(), initialMicroCredits: 50 * CREDIT, env: creditsEnv })).creatorId;
  });
  afterAll(() => { if (dir) fs.rmSync(dir, { recursive: true, force: true }); });

  it('a dry and a real session have their own customer (a real worker never claims a dry session\'s queued work)', () => {
    expect(studioUserId(true)).toBe(STUDIO_USER_ID);
    expect(studioUserId(false)).toBe(STUDIO_REAL_USER_ID);
    expect(STUDIO_USER_ID).not.toBe(STUDIO_REAL_USER_ID);
  });

  it('M4: a request abandoned with nothing measured counts STUDIO_UNMEASURED_CALL_USD, in the file and in the database', async () => {
    const book = new SpendBook(path.join(dir, 'm4.json'), 1_000_000);
    const limit = new SpendLimit(book, pool, UNMEASURED);
    const guard = new SpendGuardCharger(new CreditsCharger(pool, { env: creditsEnv }), book, UNMEASURED, () => {}, limit);
    const before = await limit.database();
    const callId = randomUUID();
    await guard.openCall({ callId, creatorId: creator, projectId: randomUUID(), runId: 'r-m4', model: 'claude-haiku-5-5' });
    await guard.abandonCall({ callId, reason: 'the reply was lost' });
    expect(book.total()).toBe(UNMEASURED);
    const after = await limit.database();
    expect(after.unmeasuredCalls - before.unmeasuredCalls).toBe(1);
    expect(after.totalUsdMicros - before.totalUsdMicros).toBe(UNMEASURED);
  });

  it('S4: a voice charge counts the moment it is taken (before the tool returns), so add-credits offers nothing for it', async () => {
    const book = new SpendBook(path.join(dir, 's4.json'), 1_000_000_000);
    const limit = new SpendLimit(book, pool, UNMEASURED);
    const spentBefore = await limit.total();
    const r = await chargeUpfront(pool, { creatorId: creator, projectId: randomUUID(), kind: 'voice', providerCostUsdMicros: 7_200, idempotencyKey: `voice:${randomUUID()}` }, { env: creditsEnv });
    expect(r.ok).toBe(true);
    expect(book.total()).toBe(0); // the tool has not returned: the file knows nothing yet
    expect((await limit.total()) - spentBefore).toBe(7_200);
    const headroom = (spent: number) => creditHeadroom({ limitUsdMicros: spentBefore + 100_000, spentUsdMicros: spent, balanceMicroCredits: 0, coversUsdMicros: 500 });
    expect(headroom(spentBefore) - headroom(await limit.total())).toBe(Math.floor((7_200 * CREDIT) / 500));
  });

  it('S3: with the spend file deleted (or edited down), the limit still counts what the database records, and refuses at it', async () => {
    const file = path.join(dir, 's3.json');
    fs.writeFileSync(file, JSON.stringify({ modelUsdMicros: 0, measuredCalls: 0, unmeasuredCalls: 0, unmeasuredUsdMicros: 0, toolsUsdMicros: 0 }));
    const db = (await new SpendLimit(new SpendBook(file, 1), pool, UNMEASURED).database()).totalUsdMicros;
    expect(db).toBeGreaterThan(0);
    fs.rmSync(file);
    const book = new SpendBook(file, db); // a fresh file: zero
    expect(book.total()).toBe(0);
    const limit = new SpendLimit(book, pool, UNMEASURED);
    expect(await limit.total()).toBe(db);
    expect(await limit.reached()).toBe(true);
    const shown = await limit.totals();
    expect(shown.source).toBe('database');
    expect(shown.totalUsdMicros).toBe(db);
    const logged: unknown[] = [];
    const guard = new SpendGuardCharger(new CreditsCharger(pool, { env: creditsEnv }), book, UNMEASURED, (e) => logged.push(e), limit);
    expect(await guard.canSpend(creator)).toBe(false);
    expect(logged).toEqual([{ event: 'studio.spend_limit_refused', creatorId: creator }]);
    // a file that says more than the database is believed (it only makes the limit stricter)
    const more = new SpendBook(path.join(dir, 's3b.json'), db * 10);
    more.addTools(db * 2);
    expect(await new SpendLimit(more, pool, UNMEASURED).total()).toBe(db * 2);
  });
});

describe('tools/studio: STUDIO_RENDERER sandbox-gpu (configuration only: no render, no Docker, no SDK run)', () => {
  const cfgOf = (over: Record<string, string | undefined>) =>
    readConfig(['--dry'], studioEnv({ dbUrl: 'postgres://x@127.0.0.1:1/never_made', dataDir: 'tmp/studio-cfg', over }));

  it('accepts sandbox-gpu and passes RENDER_MODE=sandbox-gpu with the GPU settings', () => {
    const c = cfgOf({ STUDIO_RENDERER: 'sandbox-gpu', RENDER_GPU_IMAGE: 'worker-gpu:test', RENDER_GPU_DEVICES: '0' });
    expect(c.renderer).toBe('sandbox-gpu');
    expect(c.env.RENDER_MODE).toBe('sandbox-gpu');
    expect(c.env.RENDER_GPU_IMAGE).toBe('worker-gpu:test');
    expect(c.env.RENDER_GPU_DEVICES).toBe('0');
  });

  it('names RENDER_GPU_IMAGE with the other missing settings when it is not set', () => {
    expect(() => cfgOf({ STUDIO_RENDERER: 'sandbox-gpu', SCREEN_MODEL: undefined })).toThrow(/not set.*SCREEN_MODEL.*RENDER_GPU_IMAGE|not set.*RENDER_GPU_IMAGE/);
    expect(() => cfgOf({ STUDIO_RENDERER: 'sandbox-gpu' })).toThrow(/RENDER_GPU_IMAGE/);
    expect(() => cfgOf({ STUDIO_RENDERER: 'sandbox' })).not.toThrow();
  });

  it('still refuses an unknown value, listing all four', () => {
    expect(() => cfgOf({ STUDIO_RENDERER: 'gpu' })).toThrow('STUDIO_RENDERER must be standin, sandbox, sandbox-gpu or local-gpu-test-only');
  });

  it('labels sandbox-gpu as a job container on the graphics card; only local-gpu-test-only is UNSANDBOXED', () => {
    expect(rendererLabelFor('sandbox-gpu')).toBe('sandbox-gpu (lib/render, in a job container on the graphics card)');
    expect(rendererLabelFor('sandbox')).toBe('sandbox (lib/render, in a job container)');
    expect(rendererLabelFor('local-gpu-test-only')).toContain('UNSANDBOXED');
    for (const r of ['standin', 'sandbox', 'sandbox-gpu'] as const) expect(rendererLabelFor(r)).not.toContain('UNSANDBOXED');
  });
});
