// Verifier, web-and-fixes pass (2026-12-05, docs/verification/web-and-fixes-2026-12-05.md, fork C): lib/projects'
// stop, current step, remake and link counting of 7c6ab58, attacked.
//
// Postgres (the shared test server, a database of its own), LocalDirProjectStore, the ScriptedRunner stand-in or a
// hand-written runner for lib/runner, a stand-in render tool that charges as the real one does (lib/credits'
// chargeUpfront, kind renderer). No provider, no Docker.
//
// "FAULT (severity) ..." fails now and shows a row's words or the owner's rules broken; "RISK ..." passes and records
// what a reader would not expect.
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { balance, chargeUpfront } from '../lib/credits';
import {
  createProject, currentStep, LocalLinkSigner, openLocalLink, projectState, ProjectWorker, remakeableVersions,
  requestRemake, requestStop, videoLink,
  type RenderArgs, type Runner, type RunTurnInput, type RunTurnResult, type TurnHooks, type VersionRenderer,
} from '../lib/projects';
import { creatorWithCredits, fakeMp4, PROJECT_ENV, projectWorld, standInFrames, type ProjectWorld } from './helpers/projects-fakes';

let w: ProjectWorld;
beforeAll(async () => { w = await projectWorld('v7c_stop'); }, 60_000);
afterAll(async () => { await w?.drop(); });

const until = async (f: () => Promise<boolean> | boolean, ms = 10_000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await f()) return; await new Promise((r) => setTimeout(r, 25)); }
  throw new Error('timed out');
};
function workerWith(o: { runner?: Runner; renderer?: VersionRenderer } = {}): ProjectWorker {
  const workerId = `w-${randomUUID().slice(0, 8)}`;
  return new ProjectWorker({
    pool: w.t.pool, store: w.store, runner: o.runner ?? w.runner, sessions: w.sessions, workRoot: path.join(w.root, `work-${workerId}`), workerId,
    frames: standInFrames, env: PROJECT_ENV, renderer: o.renderer ?? null, stopPollMs: 50,
  });
}
const ARGS = (n: number): RenderArgs => ({ film: 'film/film.js', audio: 'voice/narration.mp3', words: 'voice/narration.words.json', beats: [{ shot: `shot-${n}`, word: 0 }] });

/** The render tool stand-in: charges up front as the real one does, renders "the film it finds". */
class StandInRenderTool implements VersionRenderer {
  calls: { film: string; turnId: string }[] = [];
  async render(r: Parameters<VersionRenderer['render']>[0]) {
    const film = fs.readFileSync(path.join(r.workspaceDir, r.film), 'utf8');
    this.calls.push({ film, turnId: r.turnId });
    const paid = await chargeUpfront(w.t.pool, { creatorId: r.creatorId, projectId: r.projectId, kind: 'renderer', providerCostUsdMicros: 2000, idempotencyKey: `render:${r.turnId}` }, { env: PROJECT_ENV });
    if (!paid.ok) return { ok: false as const, refused: 'credits' as const };
    const mp4 = fakeMp4(`remade from: ${film} ${r.turnId}`, 256);
    fs.mkdirSync(path.join(r.workspaceDir, 'renders'), { recursive: true });
    fs.writeFileSync(path.join(r.workspaceDir, 'renders', 'final.mp4'), mp4);
    return { ok: true as const, mp4Path: 'renders/final.mp4', sha256: createHash('sha256').update(mp4).digest('hex'), bytes: mp4.length };
  }
}

/** A runner whose turn records one assistant entry calling `tool`, then waits for its signal and ends as the real runner does on abort. */
function toolThenWait(tool: string): Runner & { started: boolean } {
  const r = {
    started: false,
    async runTurn(input: RunTurnInput, _h: TurnHooks): Promise<RunTurnResult> {
      const sessionId = input.sessionId ?? randomUUID();
      await w.sessions.append(input.projectId, sessionId, [{
        type: 'assistant', uuid: randomUUID(),
        message: { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: tool, input: {} }] },
      }]);
      r.started = true;
      await new Promise<void>((res) => { if (input.signal.aborted) res(); else input.signal.addEventListener('abort', () => res(), { once: true }); });
      return { sessionId, outcome: { kind: 'failed', reason: 'aborted', ours: true }, savePoints: 0 };
    },
  };
  return r;
}

describe('currentStep (REQ-PROD-74: "what step it is on (not its private reasoning)")', () => {
  it('FAULT (low): a tool name that is a property of every object (`__proto__`, `constructor`, `hasOwnProperty`) makes currentStep return an object or a function, not one of the fixed labels (STEP_LABELS is a plain object); the page shows `{v.step}`, so an object there breaks the creator\'s page while it is the last tool', async () => {
    const got = new Map<string, string>();
    for (const tool of ['__proto__', 'constructor', 'hasOwnProperty', 'mcp__viralfarm__toString']) {
      const { creatorId } = await creatorWithCredits(w.t.pool, 50);
      const { projectId } = await createProject(w.t.pool, { creatorId });
      await w.send(projectId, creatorId, { kind: 'idea', text: 'step', wants: 'video' });
      const runner = toolThenWait(tool);
      const run = workerWith({ runner }).runOnce();
      await until(() => runner.started);
      const step = await currentStep(w.t.pool, { projectId, creatorId });
      got.set(tool, typeof step);
      await requestStop(w.t.pool, { projectId, creatorId });
      await run;
    }
    console.log('typeof currentStep by tool name:', JSON.stringify([...got]));
    for (const [tool, type] of got) expect(type, `tool name ${tool}`).toBe('string');
  }, 60_000);
});

/** Turn 1: version 1 delivered as a video. Turn 2: film two written, its FINAL rendered (charged) and kept, then a question. */
async function deliveredThenKeptFinal() {
  const { creatorId } = await creatorWithCredits(w.t.pool, 100);
  const { projectId } = await createProject(w.t.pool, { creatorId });
  await w.send(projectId, creatorId, { kind: 'idea', text: 'one', wants: 'video' });
  w.runner.then(async (c) => {
    c.write('film/film.js', 'film one');
    await c.voice('voice/narration.mp3', Buffer.from('ID3 voice'));
    await c.voice('voice/narration.words.json', '[{"w":"a","s":0,"e":1}]', 'voice_words');
    await c.render('renders/final.mp4', fakeMp4(`one ${projectId}`), ARGS(1));
    return { kind: 'video', mp4Path: 'renders/final.mp4', summary: 'one' };
  });
  expect(await workerWith().runOnce()).toMatchObject({ projectId, outcome: 'video' });
  await w.send(projectId, creatorId, { kind: 'notes', text: 'two', wants: 'video' });
  w.runner.then(async (c) => {
    c.write('film/film.js', 'film two'); await c.save('write');
    // the render tool charges the final (as the real one does), then reports it
    await chargeUpfront(w.t.pool, { creatorId, projectId, kind: 'renderer', providerCostUsdMicros: 2000, idempotencyKey: `final2:${projectId}` }, { env: PROJECT_ENV });
    await c.render('renders/final.mp4', fakeMp4(`two ${projectId}`), ARGS(2)); await c.save('render_final');
    return { kind: 'question', text: 'Deliver it?' };
  });
  expect(await workerWith().runOnce()).toMatchObject({ projectId, outcome: 'question' });
  return { creatorId, projectId };
}

describe('requestRemake (REQ-PROD-69 "at the price of a render"; "the customer never pays twice for one thing")', () => {
  it('FAULT (low): remaking a version whose final is already rendered, paid and kept (undelivered) renders and charges it again instead of delivering the kept final', async () => {
    const { creatorId, projectId } = await deliveredThenKeptFinal();
    const kept = (await w.t.pool.query(`select code_version, render_request is not null as r from project_files where project_id = $1 and kind = 'final_render' and deleted_at is null`, [projectId])).rows;
    expect(kept).toEqual([{ code_version: 2, r: true }]);
    expect(await remakeableVersions(w.t.pool, { projectId, creatorId })).toEqual([2, 1]);
    const tool = new StandInRenderTool();
    const before = await balance(w.t.pool, creatorId);
    expect(await requestRemake({ db: w.t.pool }, { projectId, creatorId, version: 2 })).toMatchObject({ ok: true });
    expect(await workerWith({ renderer: tool }).runOnce()).toMatchObject({ outcome: 'video' });
    const after = await balance(w.t.pool, creatorId);
    console.log('remake of a kept, paid final:', JSON.stringify({ renders: tool.calls.length, charged: before - after, keptFinalStill: (await w.t.pool.query(`select count(*)::int n from project_files where project_id = $1 and kind = 'final_render' and deleted_at is null`, [projectId])).rows[0].n }));
    expect(tool.calls.length, 'the paid, kept final of version 2 was rendered (and charged) again').toBe(0);
    expect(after).toBe(before);
  }, 60_000);

  it('RISK two remakes at once: one is queued, the other refused (not_allowed); a remake while a turn runs is refused', async () => {
    const { creatorId, projectId } = await deliveredThenKeptFinal();
    const rs = await Promise.allSettled([
      requestRemake({ db: w.t.pool }, { projectId, creatorId, version: 2 }),
      requestRemake({ db: w.t.pool }, { projectId, creatorId, version: 2 }),
    ]);
    expect(rs.filter((r) => r.status === 'fulfilled' && (r.value as { ok: boolean }).ok)).toHaveLength(1);
    expect(rs.filter((r) => r.status === 'rejected' && (r.reason as { code?: string }).code === 'not_allowed')).toHaveLength(1);
    expect(await workerWith({ renderer: new StandInRenderTool() }).runOnce()).toMatchObject({ outcome: 'video' });
    await w.send(projectId, creatorId, { kind: 'notes', text: 'more', wants: 'video' });
    const runner = toolThenWait('write_file');
    const run = workerWith({ runner }).runOnce();
    await until(() => runner.started);
    await expect(requestRemake({ db: w.t.pool }, { projectId, creatorId, version: 2 })).rejects.toMatchObject({ code: 'not_allowed' });
    await requestStop(w.t.pool, { projectId, creatorId });
    await run;
  }, 60_000);
});

describe('requestStop (REQ-PROD-74), races', () => {
  it('RISK a stop seen after the agent had rendered its final: the real runner reports any aborted turn as failed (decideTurnOutcome puts the abort first), so the turn is recorded `stopped` and shows no video; the paid final stays kept and the next turn gets it back without paying again', async () => {
    const { creatorId } = await creatorWithCredits(w.t.pool, 100);
    const { projectId } = await createProject(w.t.pool, { creatorId });
    await w.send(projectId, creatorId, { kind: 'idea', text: 'stop late', wants: 'video' });
    let started = false;
    const runner: Runner = {
      async runTurn(input, hooks) {
        const sessionId = randomUUID();
        fs.mkdirSync(path.join(input.workspaceDir, 'film'), { recursive: true });
        fs.writeFileSync(path.join(input.workspaceDir, 'film', 'film.js'), 'film late');
        await hooks.onSavePoint('write');
        const mp4 = fakeMp4(`late ${projectId}`);
        fs.mkdirSync(path.join(input.workspaceDir, 'renders'), { recursive: true });
        fs.writeFileSync(path.join(input.workspaceDir, 'renders', 'final.mp4'), mp4);
        await hooks.onToolOutput({ kind: 'video', path: 'renders/final.mp4', sha256: createHash('sha256').update(mp4).digest('hex'), bytes: mp4.length, render: ARGS(9) });
        await hooks.onSavePoint('render_final');
        started = true;
        await new Promise<void>((res) => { if (input.signal.aborted) res(); else input.signal.addEventListener('abort', () => res(), { once: true }); });
        return { sessionId, outcome: { kind: 'failed', reason: 'aborted', ours: true }, savePoints: 2 };
      },
    };
    const run = workerWith({ runner }).runOnce();
    await until(() => started);
    expect(await requestStop(w.t.pool, { projectId, creatorId })).toEqual({ ok: true, stopping: 'running' });
    expect(await run).toMatchObject({ outcome: 'stopped' });
    expect((await projectState(w.t.pool, { projectId, creatorId })).latestVideo).toBeNull();
    const kept = (await w.t.pool.query(`select count(*)::int n from project_files where project_id = $1 and kind = 'final_render' and deleted_at is null`, [projectId])).rows[0].n;
    expect(kept).toBe(1);
    await w.send(projectId, creatorId, { kind: 'notes', text: 'deliver it', wants: 'video' });
    let restored: unknown = 'unset';
    w.runner.then(async (c) => { restored = c.input.restoredFinal; return { kind: 'question', text: 'ok' }; });
    expect(await workerWith().runOnce()).toMatchObject({ outcome: 'question' });
    expect(restored).toBeTruthy();
  }, 60_000);

  it('RISK a project paused for credits cannot be stopped (nothing_to_stop): it goes on by itself once credits arrive (REQ-PROD-63), whatever the creator wanted', async () => {
    const { creatorId } = await creatorWithCredits(w.t.pool, 50);
    const { projectId } = await createProject(w.t.pool, { creatorId });
    await w.send(projectId, creatorId, { kind: 'idea', text: 'pause', wants: 'video' });
    w.runner.then(async () => ({ kind: 'out_of_credits' }));
    expect(await workerWith().runOnce()).toMatchObject({ outcome: 'out_of_credits' });
    expect((await projectState(w.t.pool, { projectId, creatorId })).status).toBe('paused_no_credits');
    expect(await requestStop(w.t.pool, { projectId, creatorId })).toEqual({ ok: false, reason: 'nothing_to_stop' });
  }, 30_000);
});

describe('counting what is sent (REQ-TECH-90 "What is stored and sent is counted per creator"; REQ-TECH-80)', () => {
  it('RISK what is counted is one full fetch per link handed out: a bearer link fetched again and again while it lives (up to 900 s, by anyone) adds nothing to the count', async () => {
    const { creatorId } = await creatorWithCredits(w.t.pool, 50);
    const { projectId } = await createProject(w.t.pool, { creatorId });
    await w.send(projectId, creatorId, { kind: 'idea', text: 'count', wants: 'video' });
    w.runner.then(async (c) => {
      c.write('film/film.js', 'film');
      await c.render('renders/final.mp4', fakeMp4(`count ${projectId}`, 4096), ARGS(1));
      return { kind: 'video', mp4Path: 'renders/final.mp4', summary: 'v' };
    });
    expect(await workerWith().runOnce()).toMatchObject({ outcome: 'video' });
    const secret = 's'.repeat(40);
    const signer = new LocalLinkSigner({ store: w.store, secret, base: '/api/media/file' });
    const link = await videoLink({ db: w.t.pool, links: signer, env: { ...PROJECT_ENV, MEDIA_LINK_SECONDS: '900' } }, { projectId, creatorId });
    const token = new URL(link.url, 'http://x').searchParams.get('t');
    for (let i = 0; i < 50; i++) expect(openLocalLink(secret, token)).toMatchObject({ ok: true });
    const rows = (await w.t.pool.query(`select count(*)::int n, sum(bytes)::int b from project_media_links where project_id = $1`, [projectId])).rows[0];
    expect(rows).toEqual({ n: 1, b: link.bytes });
  }, 30_000);
});

describe('currentStep under a long turn (REQ-PROD-74 "updated without reloading the page": every open page asks every 3 s)', () => {
  it('RISK (low) currentStep reads every entry of the running turn\'s record to find the last tool (the filter is on a field inside each entry): a turn whose record holds about 60 MB of tool results (frames looked at, files read) costs the database that much per poll per open page', async () => {
    const { creatorId } = await creatorWithCredits(w.t.pool, 50);
    const { projectId } = await createProject(w.t.pool, { creatorId });
    await w.send(projectId, creatorId, { kind: 'idea', text: 'long', wants: 'video' });
    let started = false;
    const runner: Runner = {
      async runTurn(input) {
        const sessionId = randomUUID();
        for (let i = 0; i < 300; i++) {
          await w.sessions.append(input.projectId, sessionId, [
            { type: 'assistant', uuid: randomUUID(), message: { role: 'assistant', content: [{ type: 'tool_use', id: `t${i}`, name: 'mcp__viralfarm__look_at_frames', input: {} }] } },
            { type: 'user', uuid: randomUUID(), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: `t${i}`, content: [{ type: 'image', source: { type: 'base64', data: randomBytes(150_000).toString('base64') } }] }] } },
          ]);
        }
        started = true;
        await new Promise<void>((res) => { if (input.signal.aborted) res(); else input.signal.addEventListener('abort', () => res(), { once: true }); });
        return { sessionId, outcome: { kind: 'failed', reason: 'aborted', ours: true }, savePoints: 0 };
      },
    };
    const run = workerWith({ runner }).runOnce();
    await until(() => started, 120_000);
    const size = (await w.t.pool.query(`select pg_size_pretty(sum(pg_column_size(entry))) as s, count(*)::int as n from project_session_entries where project_id = $1`, [projectId])).rows[0];
    const t0 = Date.now();
    for (let i = 0; i < 5; i++) expect(await currentStep(w.t.pool, { projectId, creatorId })).toBe('Checking frames of the render');
    const ms = (Date.now() - t0) / 5;
    const plan = (await w.t.pool.query(`explain (analyze, buffers, format json) select entry from public.project_session_entries where project_id = $1 and seq > 0 and entry->>'type' = 'assistant' order by seq desc limit 20`, [projectId])).rows[0]['QUERY PLAN'][0];
    console.log('currentStep on a long turn:', JSON.stringify({ entries: size.n, stored: size.s, msPerPoll: Math.round(ms), sharedBlocksRead: plan.Plan['Shared Read Blocks'] ?? null, sharedHit: plan.Plan['Shared Hit Blocks'] ?? null }));
    await requestStop(w.t.pool, { projectId, creatorId });
    await run;
  }, 240_000);
});
