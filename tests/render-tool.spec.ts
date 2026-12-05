// The render tool alone (lib/render), without Docker: REQ-PROD-61, 62 (renderer blocks), REQ-PROD-71 (checks as
// reports, technical refusals), REQ-TECH-39 (the draft against the final, as a report), look_at_frames.
//
//   1. the block clock on a fake clock with a fake render process: a block charged before each block's time begins,
//      the exact number of blocks for a given running time, a refusal mid-way stopping the render at once, nothing
//      started without block 1;
//   2. the render tool with the fake process and lib/credits on Postgres: renderer entries naming the project, the
//      balance to the millionth, the file in renders/ with its sha256 and length, nothing in renders/ after a refusal,
//      requests refused before anything is charged (paths, links, beats);
//   3. the checks on prepared files: what refuses (does not play, wrong size or length, no sound, frames that depend
//      on order) and what is only reported (bands, a still stretch, clipped sound, a subject out of frame, no hook
//      text, out of sync, an undeclared cut, the draft against the final);
//   4. the frame viewer: sizes, times, the limit; the settings.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { balance, purchaseCredits } from '../lib/credits';
import {
  runInBlocks, RenderTool, FfmpegFrameViewer, LOOK_FRAME, readRenderConfig, RenderConfigError, technicalFaults, videoReports, syncReports,
  draftAgainstFinal, workerConfig, expected, type BlockCharge, type Rendered, type RenderJob, type DriverResult,
} from '../lib/render';
import type { ProbeResult } from '../lib/pipeline/probe';
import type { RenderRequest } from '../lib/runner';
import { createLedgerTestDb, ENV as CREDITS_ENV, expectedMicroCredits, newCreator, type LedgerTestDb } from './helpers/credits-db';
import { FakeClock, fakeProcess, makeVideo, settle, type FakeProcessLog } from './helpers/render-fixtures';

const B = 10;                  // RENDER_BLOCK_SECONDS: a test value
const PER_SECOND = 300;        // RENDER_USD_MICROS_PER_SECOND: a test value
const ENV: Record<string, string> = {
  ...CREDITS_ENV, RENDER_BLOCK_SECONDS: String(B), RENDER_USD_MICROS_PER_SECOND: String(PER_SECOND), LOOK_MAX_FRAMES: '3',
  MIN_VIDEO_SECONDS: '1', MAX_VIDEO_SECONDS: '90', DRAFT_SCALE: '0.5', DRAFT_FPS: '15',
};
const COVERS = Number(CREDITS_ENV.CREDIT_COVERS_USD_MICROS);
const BLOCK_MICRO_CREDITS = expectedMicroCredits(B * PER_SECOND, COVERS);

let dir: string;
const media: Record<string, string> = {};
beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-render-tool-'));
  for (const k of ['good', 'bands', 'still', 'silent', 'no_audio', 'small', 'clipped', 'garbage'] as const) media[k] = makeVideo(path.join(dir, `${k}.mp4`), k);
  media.short = makeVideo(path.join(dir, 'short.mp4'), 'good', { seconds: 2 });
  // a "final" of the same picture: the good draft at full size and 30 frames a second; and one of another picture
  const upscale = (from: string, to: string) => { execFileSync('ffmpeg', ['-v', 'error', '-y', '-i', from, '-vf', 'scale=1080:1920:flags=bicubic,fps=30', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', to]); return to; };
  media.final = upscale(media.good, path.join(dir, 'final.mp4'));
  media.finalOther = upscale(media.bands, path.join(dir, 'final-other.mp4'));
});
afterAll(() => { if (dir) fs.rmSync(dir, { recursive: true, force: true }); });

// ---------------------------------------------------------------------------------------------------
// 1. The block clock
// ---------------------------------------------------------------------------------------------------

describe('the block clock: a block charged before its time begins (REQ-PROD-61), work stops at a refusal (REQ-PROD-62)', () => {
  type Ev = { what: string; at: number };
  function world(runMs: number, refuseFrom = Infinity) {
    const clock = new FakeClock();
    const events: Ev[] = [];
    const log: FakeProcessLog[] = [];
    const proc = fakeProcess(clock, runMs, () => ({ ok: 'rendered' }) as unknown as Rendered, log);
    const run = runInBlocks<Rendered>({
      blockMs: B * 1000, clock,
      charge: async (n): Promise<BlockCharge> => { events.push({ what: `charge ${n}`, at: clock.now() }); return n >= refuseFrom ? { ok: false, message: 'no credits' } : { ok: true, microCredits: 7 }; },
      start: () => { events.push({ what: 'start', at: clock.now() }); return proc({} as RenderJob); },
    });
    return { clock, events, log, run };
  }

  for (const [seconds, blocks] of [[0.3, 1], [9.95, 1], [10.05, 2], [25, 3], [41, 5]] as const) {
    it(`a render that runs ${seconds} s with blocks of ${B} s is charged exactly ${blocks} block(s), each before its time begins`, async () => {
      const w = world(seconds * 1000);
      await settle();
      await w.clock.advance(seconds * 1000 + 3 * B * 1000);
      const out = await w.run;
      expect(out).toMatchObject({ kind: 'done', blocks, costMicroCredits: 7 * blocks });
      const start = w.events.find((e) => e.what === 'start')!;
      // block 1 before the render starts; block n at start + (n - 1) x B, while the render runs, never after it ends
      expect(w.events.map((e) => e.what)).toEqual(['charge 1', 'start', ...Array.from({ length: blocks - 1 }, (_, i) => `charge ${i + 2}`)]);
      w.events.filter((e) => e.what.startsWith('charge ') && e.what !== 'charge 1').forEach((e, i) => expect(e.at - start.at).toBe((i + 1) * B * 1000));
      expect(w.log[0].endedAt! - w.log[0].started).toBeCloseTo(seconds * 1000, -2);
      expect(out.runningMs).toBeGreaterThanOrEqual(seconds * 1000 - 50);
      expect(out.runningMs).toBeLessThanOrEqual(blocks * B * 1000);
    });
  }

  it('a charge refused mid-way stops the render at once: the paid blocks stay paid, no result', async () => {
    const w = world(60_000, 3);
    await settle();
    await w.clock.advance(70_000);
    const out = await w.run;
    expect(out).toMatchObject({ kind: 'credits', blocks: 2, costMicroCredits: 14, message: 'no credits' });
    expect(w.log[0].stoppedAt! - w.log[0].started).toBe(2 * B * 1000);   // stopped when block 3 should have begun
    expect(w.log[0].endedAt).toBeNull();
    expect(w.events.map((e) => e.what)).toEqual(['charge 1', 'start', 'charge 2', 'charge 3']);
  });

  it('block 1 refused: nothing starts, nothing is charged', async () => {
    const w = world(5_000, 1);
    const out = await w.run;
    expect(out).toMatchObject({ kind: 'credits', blocks: 0, costMicroCredits: 0 });
    expect(w.log).toHaveLength(0);
    expect(w.events.map((e) => e.what)).toEqual(['charge 1']);
  });

  it('a charge that throws (the database down) stops the render: no running time is left unpaid', async () => {
    const clock = new FakeClock();
    const log: FakeProcessLog[] = [];
    const run = runInBlocks<Rendered>({ blockMs: 1000, clock, charge: async (n) => { if (n === 2) throw new Error('db down'); return { ok: true, microCredits: 1 }; }, start: () => fakeProcess(clock, 5000, () => ({}) as Rendered, log)({} as RenderJob) });
    await settle();
    await clock.advance(3000);
    const out = await run;
    expect(out).toMatchObject({ kind: 'failed', blocks: 1, aborted: false });
    expect(log[0].stoppedAt! - log[0].started).toBe(1000);
  });

  it('an aborted turn stops the render', async () => {
    const clock = new FakeClock();
    const ac = new AbortController();
    const log: FakeProcessLog[] = [];
    const run = runInBlocks<Rendered>({ blockMs: 1000, clock, signal: ac.signal, charge: async () => ({ ok: true, microCredits: 1 }), start: () => fakeProcess(clock, 5000, () => ({}) as Rendered, log)({} as RenderJob) });
    await settle();
    await clock.advance(1500);
    ac.abort();
    const out = await run;
    expect(out).toMatchObject({ kind: 'failed', aborted: true, blocks: 2 });
    expect(log[0].stoppedAt).not.toBeNull();
  });
});

// ---------------------------------------------------------------------------------------------------
// 2. The render tool, with a fake render process, on Postgres
// ---------------------------------------------------------------------------------------------------

const RECORD = { film: '/x/film/film.js', filmHash: 'h'.repeat(64), frames: 45, fps: 15, width: 540, height: 960, seconds: 3, renderer: 'fake', browser: 'fake', mode: 'swiftshader', image: 'fake', sha256: '' };
const okDriver = (over: Partial<Extract<DriverResult, { ok: true }>> = {}): DriverResult => ({
  ok: true,
  sync: { ok: true, fps: 15, toleranceMs: 100, beats: [], failures: [], cuts: [] },
  record: RECORD,
  draftChecks: [],
  ...over,
});

/** A probe of a 3-second film: one thing, "you", fine everywhere unless told; the hook text on screen in beat 1. */
function fakeProbe(o: { end?: number; fps?: number; youFrac?: (t: number) => number; hook?: boolean } = {}): ProbeResult {
  const end = o.end ?? 3, fps = o.fps ?? 15;
  const samples = [];
  for (let i = 0; i / fps < end - 1e-9; i++) {
    const t = i / fps, frac = o.youFrac?.(t) ?? 1;
    samples.push({
      t, shot: t < 1 ? 'hook' : t < 2 ? 'rise' : 'land', drawn: t < 1, geometry: [],
      things: [{ name: 'you', frac, box: [300, 500, 700, 1000] as [number, number, number, number], size: 500, min: 240, safe: true, big: true, ok: frac >= 0.9 }],
      letters: t < 1 && (o.hook ?? true) ? [{ kind: 'hook', text: 'YOU JUMP', box: [0, 0, 10, 10] }] : [],
    });
  }
  return { film: '/x/film/film.js', end, scale: 0.5, frame: { width: 540, height: 960 }, renderer: 'fake', filmHash: null, samples };
}
const WORDS = [{ w: 'You', s: 0.05, e: 0.3 }, { w: 'jump.', s: 0.35, e: 0.8 }, { w: 'Up.', s: 1.0, e: 1.4 }, { w: 'Land.', s: 2.0, e: 2.5 }];
const BEATS = [{ shot: 'hook', word: 0 }, { shot: 'rise', word: 2 }, { shot: 'land', word: 3 }];

describe('the render tool (fake render process; lib/credits on Postgres)', () => {
  let t: LedgerTestDb;
  beforeAll(async () => { t = await createLedgerTestDb('rendertool'); });
  afterAll(async () => { await t?.drop(); });

  async function creator(credits: number) {
    const { creatorId } = await newCreator(t.pool);
    if (credits > 0) await purchaseCredits(t.pool, { creatorId, microCredits: credits, hasPaidPlan: true, verified: true, idempotencyKey: `buy-${randomUUID()}` });
    return creatorId;
  }
  function workspace(): string {
    const ws = fs.mkdtempSync(path.join(dir, 'ws-'));
    fs.mkdirSync(path.join(ws, 'film')); fs.mkdirSync(path.join(ws, 'voice'));
    fs.writeFileSync(path.join(ws, 'film', 'film.js'), 'export async function build(E) { return {}; }\n');
    fs.writeFileSync(path.join(ws, 'film', 'words.json'), '[{"w":"estimate","s":0,"e":1}]');
    fs.writeFileSync(path.join(ws, 'voice', 'narration.wav'), Buffer.from('RIFF'));
    fs.writeFileSync(path.join(ws, 'voice', 'narration.words.json'), JSON.stringify(WORDS));
    return ws;
  }
  const request = (ws: string, creatorId: string, over: Partial<RenderRequest> = {}): RenderRequest => ({
    kind: 'draft', projectId: randomUUID(), creatorId, turnId: 'turn-1', workspaceDir: ws, film: 'film/film.js', audio: 'voice/narration.wav', words: 'voice/narration.words.json', beats: BEATS, signal: new AbortController().signal, ...over,
  });
  /** The tool with a fake process that runs `runMs` (fake clock) and hands back `video` with `driver` and `probe`. */
  function tool(o: { runMs: number; video?: string; driver?: DriverResult; probe?: ProbeResult; env?: Record<string, string>; unsandboxed?: boolean }) {
    const clock = new FakeClock();
    const jobs: RenderJob[] = [];
    const proc = fakeProcess(clock, o.runMs, (job) => {
      jobs.push(job);
      const f = path.join(job.outDir, 'out.mp4');
      fs.copyFileSync(o.video ?? media.good, f);
      return { driver: o.driver ?? okDriver(), file: f, sha256: createHash('sha256').update(fs.readFileSync(f)).digest('hex'), probe: o.probe ?? fakeProbe(), unsandboxed: !!o.unsandboxed };
    });
    const r = new RenderTool({ db: t.pool, env: { ...ENV, ...(o.env ?? {}) }, clock, startProcess: (job) => proc(job) });
    /** Renders, moving the fake clock until it ends. */
    const render = async (req: RenderRequest) => {
      const p = r.render(req);
      let done = false;
      void p.finally(() => { done = true; });
      while (!done) { await clock.advance(1000, 250); await new Promise((res) => setTimeout(res, 2)); }
      return p;
    };
    return { render, jobs, clock };
  }
  const entries = async (creatorId: string) => (await t.pool.query(`select kind, project_id, micro_credits::bigint as mc, provider_cost_usd_micros::bigint as usd from credit_entries where creator_id = $1 and kind = 'renderer' order by id`, [creatorId])).rows;

  it('charges one block per started block of running time, naming the project; the video lands in renders/ whole, with its sha256 and length', async () => {
    const creatorId = await creator(1000 * 1_000_000);
    const ws = workspace();
    const req = request(ws, creatorId);
    const { render, jobs } = tool({ runMs: 25_000 });
    const before = await balance(t.pool, creatorId);
    const r = await render(req);
    expect(r).toMatchObject({ ok: true, mp4Path: 'renders/draft.mp4', costMicroCredits: 3 * BLOCK_MICRO_CREDITS });
    const rows = await entries(creatorId);
    expect(rows).toHaveLength(3);
    for (const e of rows) expect(e).toMatchObject({ project_id: req.projectId, mc: String(-BLOCK_MICRO_CREDITS), usd: String(B * PER_SECOND) });
    expect(await balance(t.pool, creatorId)).toBe(before - 3 * BLOCK_MICRO_CREDITS);
    if (!r.ok) throw new Error('unreachable');
    const bytes = fs.readFileSync(path.join(ws, 'renders', 'draft.mp4'));
    expect(r.sha256).toBe(createHash('sha256').update(bytes).digest('hex'));
    expect(r.bytes).toBe(bytes.length);
    expect(bytes.equals(fs.readFileSync(media.good))).toBe(true);
    expect(fs.readdirSync(path.join(ws, 'renders')).sort()).toEqual(['draft.json', 'draft.mp4']);
    expect(r.seconds).toBeCloseTo(3, 3);
    // the film's words.json is the voice's, not the agent's estimate; the box gets the whole film/ folder
    expect(JSON.parse(jobs[0].filmFiles.get('words.json')!.toString())).toEqual(WORDS);
    expect([...jobs[0].filmFiles.keys()].sort()).toEqual(['film.js', 'words.json']);
    expect(jobs[0]).toMatchObject({ scale: 0.5, fps: 15, entry: 'film.js', hookEnd: 1.0 });
  });

  it('a balance that covers two blocks: the render stops when the third would begin; nothing is kept; the two blocks stay paid', async () => {
    const creatorId = await creator(2 * BLOCK_MICRO_CREDITS + BLOCK_MICRO_CREDITS / 2);
    const ws = workspace();
    const { render } = tool({ runMs: 60_000 });
    const r = await render(request(ws, creatorId));
    expect(r).toMatchObject({ ok: false, refused: 'credits', costMicroCredits: 2 * BLOCK_MICRO_CREDITS });
    if (r.ok) throw new Error('unreachable');
    expect((r as { message: string }).message).toMatch(/does not cover block 3/);
    expect((r as { message: string }).message).toMatch(/2 block\(s\) of 10 s were paid/);
    expect(await entries(creatorId)).toHaveLength(2);
    expect(await balance(t.pool, creatorId)).toBe(BLOCK_MICRO_CREDITS / 2);
    expect(fs.existsSync(path.join(ws, 'renders'))).toBe(false);
  });

  it('no credits for block 1: nothing is started or charged', async () => {
    const creatorId = await creator(BLOCK_MICRO_CREDITS - 1);
    const { render, jobs } = tool({ runMs: 5_000 });
    const r = await render(request(workspace(), creatorId));
    expect(r).toMatchObject({ ok: false, refused: 'credits', costMicroCredits: 0 });
    expect(jobs).toHaveLength(0);
    expect(await entries(creatorId)).toHaveLength(0);
  });

  it('requests that cannot be rendered are refused before anything is charged: paths, links, beats', async () => {
    const creatorId = await creator(1000 * 1_000_000);
    const { render } = tool({ runMs: 1000 });
    const ws = workspace();
    fs.writeFileSync(path.join(ws, 'voice', 'other.js'), '');
    const cases: [Partial<RenderRequest>, RegExp][] = [
      [{ film: 'voice/other.js' }, /not under film\//],
      [{ film: '../film/film.js' }, /\.\./],
      [{ film: '/etc/passwd' }, /absolute/],
      [{ film: 'film/missing.js' }, /does not exist/],
      [{ audio: 'film/film.js' }, /not under voice\//],
      [{ beats: [{ shot: 'hook', word: 9 }] }, /index of its first word, 0 to 3/],
      [{ beats: [{ shot: 'hook', word: 2 }, { shot: 'rise', word: 1 }] }, /in the order they are spoken/],
      [{ beats: [] }, /beats are/],
    ];
    for (const [over, why] of cases) {
      const r = await render(request(ws, creatorId, over));
      expect(r, JSON.stringify(over)).toMatchObject({ ok: false, refused: 'error', costMicroCredits: 0 });
      expect((r as { message: string }).message).toMatch(why);
    }
    fs.symlinkSync(path.join(ws, 'voice'), path.join(ws, 'film', 'linked'));
    const r = await render(request(ws, creatorId));
    expect(r).toMatchObject({ ok: false, refused: 'error', costMicroCredits: 0 });
    expect((r as { message: string }).message).toMatch(/film\/linked is a link/);
    expect(await entries(creatorId)).toHaveLength(0);
  });

  it('reports are not refusals: bands and a subject out of frame come back with the video', async () => {
    const creatorId = await creator(1000 * 1_000_000);
    const ws = workspace();
    const { render } = tool({ runMs: 3000, video: media.bands, probe: fakeProbe({ youFrac: (t) => (t >= 1.2 && t < 1.6 ? 0.4 : 1) }) });
    const r = await render(request(ws, creatorId));
    expect(r.ok).toBe(true);
    if (!r.ok) throw new Error('unreachable');
    const checks = r.reports.map((x) => x.check);
    expect(checks).toContain('bands');
    expect(checks).toContain('subject_out_of_frame');
    const subj = r.reports.find((x) => x.check === 'subject_out_of_frame')!;
    expect(subj.message).toMatch(/"you", which at t = 1\.2 s only 40 % of it is inside the frame/);
    expect(subj.from).toBeCloseTo(1.2, 2);
    expect(fs.existsSync(path.join(ws, 'renders', 'draft.mp4'))).toBe(true);
  });

  it('technical faults refuse, and nothing is put in renders/: no sound, a wrong size, frames that depend on order', async () => {
    const creatorId = await creator(1000 * 1_000_000);
    for (const [o, check] of [
      [{ video: media.silent }, 'no_sound'],
      [{ video: media.small }, 'wrong_size'],
      [{ video: media.short }, 'wrong_length'],
      [{ video: media.garbage }, 'does_not_play'],
      [{ driver: { ok: false, code: 'time-dependence', message: 'frame 30 drawn by a fresh browser differs from the run' } as DriverResult }, 'frames_depend_on_order'],
      [{ driver: { ok: false, code: 'length', message: 'the film is 3.000 s long; it must be between 15 and 90 s' } as DriverResult }, 'wrong_length'],
    ] as const) {
      const ws = workspace();
      const { render } = tool({ runMs: 2000, ...o });
      const r = await render(request(ws, creatorId));
      expect(r, check).toMatchObject({ ok: false, refused: 'technical', costMicroCredits: BLOCK_MICRO_CREDITS });
      expect((r as { faults: { check: string }[] }).faults.map((f) => f.check)).toContain(check);
      expect(fs.existsSync(path.join(ws, 'renders', 'draft.mp4')), check).toBe(false);
    }
  });

  it("the film's own errors are refused as errors the agent can read, with the blocks it used charged", async () => {
    const creatorId = await creator(1000 * 1_000_000);
    const { render } = tool({ runMs: 2000, driver: { ok: false, code: 'page-error', message: '[engine] build(E) threw: TypeError: x is undefined' } });
    const r = await render(request(workspace(), creatorId));
    expect(r).toMatchObject({ ok: false, refused: 'error', costMicroCredits: BLOCK_MICRO_CREDITS });
    expect((r as { message: string }).message).toMatch(/\[page-error\].*x is undefined/);
  });

  it('a final is compared with the draft of the same film files (a report), and marked when it was made unsandboxed', async () => {
    const creatorId = await creator(1000 * 1_000_000);
    const ws = workspace();
    // the draft in the final's mode: a final whose draft was drawn in another mode is refused (fix round 6, F5)
    const d = tool({ runMs: 1000, unsandboxed: true, env: { RENDER_MODE: 'local-gpu-test-only' } });
    expect((await d.render(request(ws, creatorId))).ok).toBe(true);
    const finalOf = (video: string, hash = 'h'.repeat(64)) => tool({ runMs: 1000, video, unsandboxed: true, env: { RENDER_MODE: 'local-gpu-test-only' }, probe: fakeProbe({ fps: 30 }), driver: okDriver({ record: { ...RECORD, filmHash: hash } }) });
    const same = await finalOf(media.final).render(request(ws, creatorId, { kind: 'final' }));
    expect(same.ok).toBe(true);
    if (!same.ok) throw new Error('unreachable');
    expect(same.reports.map((x) => x.check)).toEqual(['unsandboxed']);
    const other = await finalOf(media.finalOther).render(request(ws, creatorId, { kind: 'final' }));
    if (!other.ok) throw new Error('unreachable');
    expect(other.reports.map((x) => x.check)).toEqual(['unsandboxed', 'bands', 'bands', 'draft_differs_from_final']);
    // a draft of other film files is not compared
    const changed = await finalOf(media.finalOther, 'g'.repeat(64)).render(request(ws, creatorId, { kind: 'final' }));
    if (!changed.ok) throw new Error('unreachable');
    expect(changed.reports.map((x) => x.check)).not.toContain('draft_differs_from_final');
  });
});

// ---------------------------------------------------------------------------------------------------
// 3. The checks, on prepared files
// ---------------------------------------------------------------------------------------------------

describe('checks: technical faults refuse; what a creator might mean is reported with where and how much (REQ-PROD-71)', () => {
  const want = (o: Partial<Parameters<typeof expected>[0]> = {}) => expected({ scale: 0.5, fps: 15, filmEnd: 3, minSeconds: 1, maxSeconds: 90, ...o });

  it('technical faults', async () => {
    expect((await technicalFaults(media.good, want())).faults).toEqual([]);
    expect((await technicalFaults(media.clipped, want())).faults).toEqual([]);   // clipping is a report
    const f = async (file: string, w = want()) => (await technicalFaults(file, w)).faults.map((x) => x.check);
    expect(await f(media.garbage)).toEqual(['does_not_play']);
    expect(await f(media.small)).toEqual(['wrong_size']);
    expect(await f(media.silent)).toEqual(['no_sound']);
    expect(await f(media.no_audio)).toEqual(['no_sound']);
    expect(await f(media.short)).toEqual(['wrong_length']);
    expect(await f(media.good, want({ minSeconds: 5 }))).toEqual(['wrong_length']);
    expect(await f(media.good, want({ fps: 30, filmEnd: 1.5 }))).toEqual(['wrong_length']);
  });

  const driver = okDriver() as Extract<DriverResult, { ok: true }>;
  const reportsOf = async (file: string, o: { probe?: ProbeResult; driver?: Extract<DriverResult, { ok: true }> } = {}) => {
    const tf = await technicalFaults(file, want());
    return videoReports({ file, facts: tf.facts!, audio: tf.audio, probe: o.probe ?? fakeProbe(), driver: o.driver ?? driver, beats: BEATS, words: WORDS, maxStillSeconds: 1, kind: 'draft', scale: 0.5, worker: workerConfig(ENV) });
  };

  it('reports: nothing on a good video; bands; a still stretch with where; clipped sound', async () => {
    expect(await reportsOf(media.good)).toEqual([]);
    const bands = await reportsOf(media.bands);
    expect(bands.map((r) => r.check)).toEqual(['bands', 'bands']);
    expect(bands[0].message).toMatch(/top 1[23] % of the frame/);
    const still = await reportsOf(media.still);
    expect(still.map((r) => r.check)).toEqual(['still']);
    expect(still[0].from).toBeCloseTo(1, 0);
    expect(still[0].to).toBeCloseTo(3, 0);
    expect((await reportsOf(media.clipped)).map((r) => r.check)).toEqual(['clipped_sound']);
  });

  it('reports from the probe and the sync measurement: a subject out of frame, no hook text, out of sync, cuts', async () => {
    const r = await reportsOf(media.good, { probe: fakeProbe({ hook: false, youFrac: (t) => (t > 2.2 ? 0 : 1) }) });
    expect(r.map((x) => x.check).sort()).toEqual(['missing_hook_text', 'subject_out_of_frame']);
    expect(r.find((x) => x.check === 'subject_out_of_frame')!.message).toMatch(/beat 3 \("land"\).*only 0 %/);
    const s = syncReports({
      ok: false, fps: 15, toleranceMs: 100,
      beats: [], failures: [{ shot: 'rise', word: 2, text: 'Up.', narrationStart: 1.0, frameTime: 1.4, offsetMs: 400, ok: false }],
      cuts: [
        { shot: 'rise', kind: 'cut', frame: 15, before: 3, at: 2, after: 3, ok: false },
        { shot: 'land', kind: 'continuous', frame: 30, before: 1, at: 60, after: 1, ok: false, why: 'a hard cut at frame 31 (2.067 s): change 60 against 1 before and 1 after' },
      ],
    });
    expect(s.map((x) => x.check)).toEqual(['out_of_sync', 'declared_cut_missing', 'undeclared_cut']);
    expect(s[0]).toMatchObject({ from: 1, to: 1.4 });
    expect(s[0].message).toMatch(/400 ms after its first word "Up\."/);
    expect(s[2].message).toMatch(/a cut no shot declares/);
  });

  it('the draft against the final (REQ-TECH-39): the same picture passes; another picture is reported', async () => {
    const w = workerConfig(ENV);
    expect(await draftAgainstFinal({ file: media.good, fps: 15, scale: 0.5 }, media.final, 30, w)).toEqual([]);
    const r = await draftAgainstFinal({ file: media.good, fps: 15, scale: 0.5 }, media.finalOther, 30, w);
    expect(r.map((x) => x.check)).toEqual(['draft_differs_from_final']);
    expect(r[0].message).toMatch(/of the draft's 45 frames differ/);
  });
});

// ---------------------------------------------------------------------------------------------------
// 4. The viewer and the settings
// ---------------------------------------------------------------------------------------------------

describe('look_at_frames and the settings', () => {
  it('frames are JPEGs of 360 x 640 at the asked times; a time past the end is the last frame; more than LOOK_MAX_FRAMES is refused', async () => {
    const v = new FfmpegFrameViewer({ env: ENV });
    expect(v.maxFrames).toBe(3);
    const r = await v.frames({ videoPath: media.final, seconds: [0, 1.5, 99], signal: new AbortController().signal });
    expect(r.costMicroCredits).toBe(0);
    expect(r.frames.map((f) => f.seconds)).toEqual([0, 1.5, 2.967]);
    for (const f of r.frames) {
      expect(f.mimeType).toBe('image/jpeg');
      const p = path.join(dir, `look-${randomUUID()}.jpg`);
      fs.writeFileSync(p, f.data);
      expect(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=width,height', '-of', 'csv=p=0', p]).toString().trim()).toBe(`${LOOK_FRAME.width},${LOOK_FRAME.height}`);
    }
    // testsrc2 shows a moving picture: two times give two different frames
    expect(r.frames[0].data.equals(r.frames[1].data)).toBe(false);
    await expect(v.frames({ videoPath: media.final, seconds: [0, 1, 2, 2.5], signal: new AbortController().signal })).rejects.toThrow(/at most 3 frames/);
  });

  it('settings: no default for a product value; local-gpu only by its exact name, never in production', () => {
    expect(readRenderConfig(ENV)).toMatchObject({ mode: 'sandbox', blockSeconds: B, usdMicrosPerSecond: PER_SECOND, blockUsdMicros: B * PER_SECOND, lookMaxFrames: 3 });
    for (const k of ['RENDER_BLOCK_SECONDS', 'RENDER_USD_MICROS_PER_SECOND', 'LOOK_MAX_FRAMES']) {
      expect(() => readRenderConfig({ ...ENV, [k]: undefined })).toThrow(new RegExp(`${k} is not set`));
    }
    expect(() => readRenderConfig({ ...ENV, RENDER_BLOCK_SECONDS: '0.5' })).toThrow(RenderConfigError);
    expect(readRenderConfig({ ...ENV, RENDER_MODE: 'sandbox' }).mode).toBe('sandbox');
    expect(readRenderConfig({ ...ENV, RENDER_MODE: 'local-gpu-test-only' }).mode).toBe('local-gpu');
    for (const m of ['local', 'local-gpu', 'gpu', 'LOCAL-GPU-TEST-ONLY']) expect(() => readRenderConfig({ ...ENV, RENDER_MODE: m })).toThrow(/RENDER_MODE must be/);
    expect(() => readRenderConfig({ ...ENV, RENDER_MODE: 'local-gpu-test-only', NODE_ENV: 'production' })).toThrow(/refused when NODE_ENV is production/);
  });

  it('the unsandboxed mode warns loudly when the tool is made', async () => {
    const warnings: string[] = [];
    const on = (w: Error) => warnings.push(w.message);
    process.on('warning', on);
    try {
      const logs: string[] = [];
      new RenderTool({ db: {} as never, env: { ...ENV, RENDER_MODE: 'local-gpu-test-only' }, log: (e) => logs.push(e.event) });
      await settle();
      expect(logs).toEqual(['render.unsandboxed']);
      expect(warnings.some((w) => /OUTSIDE ANY SANDBOX/.test(w))).toBe(true);
    } finally { process.off('warning', on); }
  });
});
