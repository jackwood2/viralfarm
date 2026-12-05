// lib/projects: three things the web app used to shim (docs/handover/projects-web-wiring.md).
//
// - STOP (REQ-PROD-74 "the creator can ... stop the work"): requestStop. The work stops promptly; what was charged stays
//   charged; the files are saved as at any stop; the project waits for the creator; nothing is raised to the team.
// - THE STEP (REQ-PROD-74 "what step it is on (not its private reasoning)"): currentStep, a fixed label from the name of
//   the last tool the agent used in the running turn; never its text, thinking, a tool's input or a path.
// - REMAKE (REQ-PROD-69 "an earlier version can be made again from its code, at the price of a render"; REQ-PROD-75):
//   requestRemake. A worker renders that version's saved code with the render tool, charged as a render, and makes it
//   the latest video; the agent is not asked.
//
// The agent is the ScriptedRunner stand-in (or a hand-written runner); the render tool a stand-in that charges as the
// real one does (lib/credits' chargeUpfront, kind renderer) and writes a video made from the film it finds.
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { balance, chargeUpfront } from '../lib/credits';
import {
  conversation, createProject, currentStep, projectState, ProjectsError, remakeableVersions, requestRemake, requestStop,
  STEP_LABELS, STEP_REMAKING, STEP_STOPPING, STEP_WAITING, STOPPED_MESSAGE,
  type RenderArgs, type Runner, type RunTurnInput, type RunTurnResult, type TurnHooks, type VersionRenderer,
} from '../lib/projects';
import { ProjectWorker } from '../lib/projects';
import { plainForCreator } from '../web/server/plain';
import { addCredits, creatorWithCredits, fakeMp4, PROJECT_ENV, projectWorld, standInFrames, type ProjectWorld } from './helpers/projects-fakes';

let w: ProjectWorld;
beforeAll(async () => { w = await projectWorld('stopstep'); }, 60_000);
afterAll(async () => { await w?.drop(); });

const entries = async (projectId: string) =>
  (await w.t.pool.query(`select kind, micro_credits from credit_entries where project_id = $1 order by id`, [projectId])).rows.map((r) => `${r.kind}:${r.micro_credits}`);
const alerts = async (projectId: string) =>
  (await w.t.pool.query(`select kind from alerts where detail->>'projectId' = $1 order by id`, [projectId])).rows.map((r) => r.kind);
const until = async (f: () => Promise<boolean> | boolean, ms = 10_000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await f()) return; await new Promise((r) => setTimeout(r, 25)); }
  throw new Error('timed out');
};
/** A worker on the world's store and database, with a runner, a render tool and a stop poll of its own. */
function workerWith(o: { runner?: Runner; renderer?: VersionRenderer; stopPollMs?: number; store?: ProjectWorld['store'] } = {}): ProjectWorker {
  const workerId = `w-${randomUUID().slice(0, 8)}`;
  return new ProjectWorker({
    pool: w.t.pool, store: o.store ?? w.store, runner: o.runner ?? w.runner, sessions: w.sessions, workRoot: path.join(w.root, `work-${workerId}`), workerId,
    frames: standInFrames, env: PROJECT_ENV, renderer: o.renderer ?? null, stopPollMs: o.stopPollMs ?? 50,
  });
}

const SECRET_BITS = ['PRIVATE-THINKING', 'PRIVATE-TEXT', 'PRIVATE-NARRATION', 'film/secret.js'];

/** A runner whose turn writes a film file, records a tool call with private parts, spends, and waits to be stopped. */
function waitingRunner(o: { onAbort?: 'failed' | 'question'; tool?: string } = {}): Runner & { started: boolean } {
  const r = {
    started: false,
    async runTurn(input: RunTurnInput, hooks: TurnHooks): Promise<RunTurnResult> {
      const sessionId = input.sessionId ?? randomUUID();
      fs.mkdirSync(path.join(input.workspaceDir, 'film'), { recursive: true });
      fs.writeFileSync(path.join(input.workspaceDir, 'film', 'film.js'), `// written before the stop ${input.turnId}`);
      await w.sessions.append(input.projectId, sessionId, [{
        type: 'assistant', uuid: randomUUID(),
        message: { role: 'assistant', content: [
          { type: 'thinking', thinking: 'PRIVATE-THINKING about money' },
          { type: 'text', text: 'PRIVATE-TEXT' },
          { type: 'tool_use', id: 't1', name: `mcp__viralfarm__${o.tool ?? 'make_voice'}`, input: { text: 'PRIVATE-NARRATION', path: 'film/secret.js' } },
        ] },
      }]);
      await w.t.pool.query(`select 1`);
      const { charge } = await import('../lib/credits');
      await charge(w.t.pool, { creatorId: input.creatorId, projectId: input.projectId, kind: 'model', providerCostUsdMicros: 1000, idempotencyKey: `m-${input.turnId}` }, { env: PROJECT_ENV });
      r.started = true;
      await new Promise<void>((resolve) => { if (input.signal.aborted) resolve(); else input.signal.addEventListener('abort', () => resolve(), { once: true }); });
      void hooks;
      if (o.onAbort === 'question') return { sessionId, outcome: { kind: 'question', text: 'Finished anyway: which colour?' }, savePoints: 0 };
      return { sessionId, outcome: { kind: 'failed', reason: 'aborted', ours: true }, savePoints: 0 };
    },
  };
  return r;
}

describe('requestStop (REQ-PROD-74)', () => {
  it('a running turn stops within about a second; charges stay; the files are saved; the project waits for the creator; nothing is raised', async () => {
    const { creatorId } = await creatorWithCredits(w.t.pool, 50);
    const { projectId } = await createProject(w.t.pool, { creatorId });
    expect(await w.send(projectId, creatorId, { kind: 'idea', text: 'a long one', wants: 'video' })).toMatchObject({ ok: true });
    const runner = waitingRunner();
    // the worker polls every 50 ms here (STOP_POLL_MS, 1000 by default)
    const run = workerWith({ runner }).runOnce();
    await until(() => runner.started);
    expect((await projectState(w.t.pool, { projectId, creatorId })).status).toBe('running');
    const before = await balance(w.t.pool, creatorId);
    const spentBefore = await entries(projectId);

    const t0 = Date.now();
    expect(await requestStop(w.t.pool, { projectId, creatorId })).toEqual({ ok: true, stopping: 'running' });
    expect(await currentStep(w.t.pool, { projectId, creatorId })).toBe(STEP_STOPPING);
    expect(await run).toMatchObject({ ran: true, projectId, outcome: 'stopped' });
    expect(Date.now() - t0).toBeLessThan(2000);

    const s = await projectState(w.t.pool, { projectId, creatorId });
    expect(s.status).toBe('awaiting_input');
    expect(s.lastOutcome).toEqual({ kind: 'stopped', message: STOPPED_MESSAGE });
    expect(s.mayDo).toEqual(expect.arrayContaining(['send_idea', 'send_answer', 'send_notes']));
    // charged stays charged: no entry was added or returned by the stop
    expect(await entries(projectId)).toEqual(spentBefore);
    expect(await balance(w.t.pool, creatorId)).toBe(before);
    // saved as at any stop: the film file written before the stop is the latest version
    expect(s.latestCodeVersion).toBe(1);
    const v = (await w.t.pool.query(`select manifest from project_code_versions where project_id = $1 and version = 1`, [projectId])).rows[0].manifest;
    expect(v.map((f: { path: string }) => f.path)).toEqual(['film.js']);
    // the turn: stopped, not a fault; nothing raised
    const turn = (await w.t.pool.query(`select outcome, ours, outcome_detail, internal_reason from project_turns where project_id = $1`, [projectId])).rows;
    expect(turn).toEqual([{ outcome: 'stopped', ours: null, outcome_detail: { message: STOPPED_MESSAGE }, internal_reason: null }]);
    expect(await alerts(projectId)).toEqual([]);
    // the conversation says so
    const last = (await conversation(w.t.pool, { projectId, creatorId })).at(-1)!;
    expect(last).toMatchObject({ from: 'agent', outcome: 'stopped', text: STOPPED_MESSAGE });
    expect(await currentStep(w.t.pool, { projectId, creatorId })).toBeNull();

    // the creator carries on in the same conversation
    const session = (await w.t.pool.query(`select session_id from projects where id = $1`, [projectId])).rows[0].session_id;
    expect(session).toBeTruthy();
    expect(await w.send(projectId, creatorId, { kind: 'notes', text: 'carry on', wants: 'video' })).toMatchObject({ ok: true });
    w.runner.then(async (c) => ({ kind: 'question', text: `seen ${c.input.sessionId === session}` }));
    expect(await w.worker().runOnce()).toMatchObject({ outcome: 'question' });
    expect((await projectState(w.t.pool, { projectId, creatorId })).lastOutcome).toEqual({ kind: 'question', text: 'seen true' });
  }, 60_000);

  it('a stop that arrives after the work ended by itself keeps what the agent showed', async () => {
    const { creatorId } = await creatorWithCredits(w.t.pool, 50);
    const { projectId } = await createProject(w.t.pool, { creatorId });
    await w.send(projectId, creatorId, { kind: 'idea', text: 'x', wants: 'video' });
    const runner = waitingRunner({ onAbort: 'question' });
    const run = workerWith({ runner }).runOnce();
    await until(() => runner.started);
    await requestStop(w.t.pool, { projectId, creatorId });
    expect(await run).toMatchObject({ outcome: 'question' });
    expect((await projectState(w.t.pool, { projectId, creatorId })).lastOutcome).toEqual({ kind: 'question', text: 'Finished anyway: which colour?' });
  }, 30_000);

  it('a queued project is taken off the queue at once: nothing runs; nothing to stop otherwise; another creator cannot stop it', async () => {
    const { creatorId } = await creatorWithCredits(w.t.pool, 50);
    const other = await creatorWithCredits(w.t.pool, 5);
    const { projectId } = await createProject(w.t.pool, { creatorId });
    expect(await requestStop(w.t.pool, { projectId, creatorId })).toEqual({ ok: false, reason: 'nothing_to_stop' });
    await w.send(projectId, creatorId, { kind: 'idea', text: 'wait', wants: 'video' });
    expect(await currentStep(w.t.pool, { projectId, creatorId })).toBe(STEP_WAITING);
    const e = await requestStop(w.t.pool, { projectId, creatorId: other.creatorId }).catch((x) => x);
    expect(e).toBeInstanceOf(ProjectsError);
    expect(e.code).toBe('not_found');
    expect(await requestStop(w.t.pool, { projectId, creatorId })).toEqual({ ok: true, stopping: 'queued' });
    expect((await projectState(w.t.pool, { projectId, creatorId })).status).toBe('awaiting_input');
    const before = w.runner.seen.length;
    // nothing of this project runs (another test's project may; none is queued here)
    const r = await w.worker().runOnce();
    expect(r.ran && 'projectId' in r ? r.projectId : null).not.toBe(projectId);
    expect(w.runner.seen.length).toBe(before);
    expect(await entries(projectId)).toEqual(['screening:' + (await entries(projectId))[0].split(':')[1]]);
    // the creator may send again
    expect(await w.send(projectId, creatorId, { kind: 'idea', text: 'now go', wants: 'video' })).toMatchObject({ ok: true });
    w.runner.then(async () => ({ kind: 'question', text: 'ok' }));
    expect(await w.worker().runOnce()).toMatchObject({ projectId, outcome: 'question' });
  }, 30_000);

  it('a stop asked of a turn whose worker then died: the next claim closes it as crashed and does not carry on', async () => {
    const { creatorId } = await creatorWithCredits(w.t.pool, 50);
    const { projectId } = await createProject(w.t.pool, { creatorId });
    await w.send(projectId, creatorId, { kind: 'idea', text: 'dies', wants: 'video' });
    const input = (await w.t.pool.query(`select work_input_id from projects where id = $1`, [projectId])).rows[0].work_input_id;
    const turnId = randomUUID();
    // a worker that claimed it and died (its lease ran out), as the database would show it
    const c = await w.t.pool.connect();
    try {
      await c.query('begin');
      await c.query(`update projects set status = 'running', fence = 1, lease_token = gen_random_uuid(), lease_holder = 'dead-worker', lease_expires_at = now() + interval '1 hour' where id = $1`, [projectId]);
      await c.query(`insert into project_turns (id, project_id, creator_id, input_id, fence, worker, runner_input_kind, credit_mark, session_mark) values ($1, $2, $3, $4, 1, 'dead-worker', 'idea', 0, 0)`, [turnId, projectId, creatorId, input]);
      await c.query('commit');
    } finally {
      c.release();
    }
    expect(await requestStop(w.t.pool, { projectId, creatorId })).toEqual({ ok: true, stopping: 'running' });
    await w.t.pool.query(`update projects set lease_expires_at = now() - interval '1 second' where id = $1`, [projectId]);
    const before = w.runner.seen.length;
    expect(await w.worker().runOnce()).toEqual({ ran: true, projectId, turnId, outcome: 'stopped', crashed: [turnId] });
    expect(w.runner.seen.length).toBe(before);
    expect((await projectState(w.t.pool, { projectId, creatorId })).status).toBe('awaiting_input');
    expect((await w.t.pool.query(`select outcome from project_turns where id = $1`, [turnId])).rows[0].outcome).toBe('crashed');
  }, 30_000);
});

describe('currentStep (REQ-PROD-74)', () => {
  it('a fixed label from the last tool\'s name; never the agent\'s text, thinking, a tool\'s input or a path', async () => {
    // A name that is a property of every object (`__proto__`, `constructor`, `toString`) is an unknown tool too: the label
    // is always a string from the fixed set (tests/projects-verify7-stop-step-remake.spec.ts, its FAULT on currentStep).
    const inherited = ['__proto__', 'constructor', 'hasOwnProperty', 'mcp__viralfarm__toString', 'valueOf'].map((t) => [t, 'Working on it']);
    for (const [tool, label] of [...Object.entries(STEP_LABELS), ['some_new_tool', 'Working on it'], ...inherited] as [string, string][]) {
      const { creatorId } = await creatorWithCredits(w.t.pool, 50);
      const { projectId } = await createProject(w.t.pool, { creatorId });
      await w.send(projectId, creatorId, { kind: 'idea', text: 'step', wants: 'video' });
      const runner = waitingRunner({ tool });
      const run = workerWith({ runner }).runOnce();
      await until(() => runner.started);
      const step = await currentStep(w.t.pool, { projectId, creatorId });
      expect(step).toBe(label);
      for (const bit of SECRET_BITS) expect(step).not.toContain(bit);
      const other = await creatorWithCredits(w.t.pool, 1);
      await expect(currentStep(w.t.pool, { projectId, creatorId: other.creatorId })).rejects.toMatchObject({ code: 'not_found' });
      await requestStop(w.t.pool, { projectId, creatorId });
      await run;
    }
  }, 120_000);
});

// ---------------------------------------------------------------------------------------------------
// Remake
// ---------------------------------------------------------------------------------------------------

/** The render tool stand-in: charges a render up front as the real one does, renders "the film it finds". */
class StandInRenderTool implements VersionRenderer {
  calls: { args: RenderArgs; film: string; turnId: string }[] = [];
  refuseCredits = false;
  waitForAbort = false;
  started = false;
  constructor(readonly costUsdMicros = 2000) {}
  async render(r: Parameters<VersionRenderer['render']>[0]) {
    const film = fs.readFileSync(path.join(r.workspaceDir, r.film), 'utf8');
    this.calls.push({ args: { film: r.film, audio: r.audio, words: r.words, beats: r.beats }, film, turnId: r.turnId });
    this.started = true;
    if (this.waitForAbort) await new Promise<void>((res) => { if (r.signal.aborted) res(); else r.signal.addEventListener('abort', () => res(), { once: true }); });
    if (r.signal.aborted) return { ok: false as const, refused: 'error' as const, message: 'stopped' };
    if (this.refuseCredits) return { ok: false as const, refused: 'credits' as const, message: 'not enough credits' };
    const paid = await chargeUpfront(w.t.pool, { creatorId: r.creatorId, projectId: r.projectId, kind: 'renderer', providerCostUsdMicros: this.costUsdMicros, idempotencyKey: `render:${r.turnId}` }, { env: PROJECT_ENV });
    if (!paid.ok) return { ok: false as const, refused: 'credits' as const, message: 'not enough credits' };
    const mp4 = fakeMp4(`remade from: ${film}`, 256);
    fs.mkdirSync(path.join(r.workspaceDir, 'renders'), { recursive: true });
    fs.writeFileSync(path.join(r.workspaceDir, 'renders', 'final.mp4'), mp4);
    return { ok: true as const, mp4Path: 'renders/final.mp4', sha256: createHash('sha256').update(mp4).digest('hex'), bytes: mp4.length };
  }
}

const ARGS = (n: number): RenderArgs => ({ film: 'film/film.js', audio: 'voice/narration.mp3', words: 'voice/narration.words.json', beats: [{ shot: `shot-${n}`, word: 0 }, { shot: 'end', word: 2 }] });

/** A project with two delivered videos: version 1 (film "one") then version 2 (film "two"). */
async function twoVersions(credits = 100) {
  const { creatorId } = await creatorWithCredits(w.t.pool, credits);
  const { projectId } = await createProject(w.t.pool, { creatorId });
  for (const n of [1, 2]) {
    expect(await w.send(projectId, creatorId, { kind: n === 1 ? 'idea' : 'notes', text: `video ${n}`, wants: 'video' })).toMatchObject({ ok: true });
    w.runner.then(async (c) => {
      c.write('film/film.js', `film ${n === 1 ? 'one' : 'two'}`);
      await c.voice('voice/narration.mp3', Buffer.from(`ID3 voice ${n}`));
      await c.voice('voice/narration.words.json', '[{"w":"a","s":0,"e":1}]', 'voice_words');
      await c.render('renders/final.mp4', fakeMp4(`delivered ${n} ${projectId}`), ARGS(n));
      return { kind: 'video', mp4Path: 'renders/final.mp4', summary: `video ${n}` };
    });
    expect(await w.worker().runOnce()).toMatchObject({ projectId, outcome: 'video' });
  }
  return { creatorId, projectId };
}

/**
 * twoVersions, then a third turn: film "three" saved as version 3, its FINAL rendered (charged by the render tool, as the
 * real one does) and kept undelivered, and a question. Returns the kept final's row.
 */
async function threeVersionsWithKeptFinal() {
  const { creatorId, projectId } = await twoVersions();
  expect(await w.send(projectId, creatorId, { kind: 'notes', text: 'three', wants: 'video' })).toMatchObject({ ok: true });
  const finalBytes = fakeMp4(`final three ${projectId}`);
  w.runner.then(async (c) => {
    c.write('film/film.js', 'film three'); await c.save('write');
    await chargeUpfront(w.t.pool, { creatorId, projectId, kind: 'renderer', providerCostUsdMicros: 2000, idempotencyKey: `final3:${projectId}` }, { env: PROJECT_ENV });
    await c.render('renders/final.mp4', finalBytes, ARGS(3)); await c.save('render_final');
    return { kind: 'question', text: 'Deliver it?' };
  });
  expect(await w.worker().runOnce()).toMatchObject({ projectId, outcome: 'question' });
  const kept = (await w.t.pool.query(`select id, storage_key, sha256, code_version from project_files where project_id = $1 and kind = 'final_render' and deleted_at is null`, [projectId])).rows;
  expect(kept).toHaveLength(1);
  expect(kept[0].code_version).toBe(3);
  expect(kept[0].sha256).toBe(createHash('sha256').update(finalBytes).digest('hex'));
  return { creatorId, projectId, final: kept[0] as { id: string; storage_key: string; sha256: string; code_version: number }, finalBytes };
}
const liveFinals = async (projectId: string) =>
  (await w.t.pool.query(`select id from project_files where project_id = $1 and kind = 'final_render' and deleted_at is null`, [projectId])).rows.map((r) => r.id as string);

const liveVideos = async (projectId: string) =>
  (await w.t.pool.query(`select id, code_version, render_request, sha256 from project_files where project_id = $1 and kind = 'video' and deleted_at is null`, [projectId])).rows;

describe('requestRemake (REQ-PROD-69, REQ-PROD-75)', () => {
  it('renders an earlier version\'s saved code with the render tool, charged as a render, and makes it the latest video; the agent is not asked', async () => {
    const { creatorId, projectId } = await twoVersions();
    expect(await remakeableVersions(w.t.pool, { projectId, creatorId })).toEqual([2, 1]);
    const [v2] = await liveVideos(projectId);
    expect(v2).toMatchObject({ code_version: 2, render_request: ARGS(2) });
    const session = (await w.t.pool.query(`select session_id from projects where id = $1`, [projectId])).rows[0].session_id;
    const seen = w.runner.seen.length;
    const versionsBefore = await w.t.pool.query(`select count(*)::int as n from project_code_versions where project_id = $1`, [projectId]);
    const tool = new StandInRenderTool();
    const bal = await balance(w.t.pool, creatorId);

    expect(await requestRemake({ db: w.t.pool }, { projectId, creatorId, version: 1 })).toMatchObject({ ok: true, status: 'queued' });
    expect(await currentStep(w.t.pool, { projectId, creatorId })).toBe(STEP_WAITING);
    // while it is queued, a message or a second remake is refused (one piece of work at a time)
    await expect(requestRemake({ db: w.t.pool }, { projectId, creatorId, version: 2 })).rejects.toMatchObject({ code: 'not_allowed' });
    const r = await workerWith({ renderer: tool }).runOnce();
    expect(r).toMatchObject({ ran: true, projectId, outcome: 'video' });

    // the render tool got version 1's files and exactly what version 1's video was rendered from
    expect(tool.calls).toHaveLength(1);
    expect(tool.calls[0].args).toEqual(ARGS(1));
    expect(tool.calls[0].film).toBe('film one');
    // charged as a render (the render tool's own upfront charge), and nothing else
    const turnId = tool.calls[0].turnId;
    const charged = (await w.t.pool.query(`select kind, micro_credits from credit_entries where project_id = $1 and idempotency_key = $2`, [projectId, `render:${turnId}`])).rows;
    expect(charged.map((x) => x.kind)).toEqual(['renderer']);
    expect(await balance(w.t.pool, creatorId)).toBe(bal + Number(charged[0].micro_credits));
    // the latest video: version 1, with its render request; the earlier one no longer kept; no new code version
    const live = await liveVideos(projectId);
    expect(live).toHaveLength(1);
    expect(live[0]).toMatchObject({ code_version: 1, render_request: ARGS(1) });
    expect(live[0].id).not.toBe(v2.id);
    const s = await projectState(w.t.pool, { projectId, creatorId });
    expect(s).toMatchObject({ status: 'awaiting_input', latestCodeVersion: 2, latestVideo: { codeVersion: 1 } });
    expect(s.lastOutcome).toEqual({ kind: 'video', summary: 'Version 1 was made again from its saved code.' });
    expect((await w.t.pool.query(`select count(*)::int as n from project_code_versions where project_id = $1`, [projectId])).rows[0].n).toBe(versionsBefore.rows[0].n);
    // the agent was not asked, and its conversation is the same one
    expect(w.runner.seen.length).toBe(seen);
    expect((await w.t.pool.query(`select session_id from projects where id = $1`, [projectId])).rows[0].session_id).toBe(session);
    expect((await w.t.pool.query(`select runner_input_kind, session_id_in from project_turns where id = $1`, [turnId])).rows[0]).toEqual({ runner_input_kind: 'remake', session_id_in: null });
    const lines = await conversation(w.t.pool, { projectId, creatorId });
    expect(lines.at(-2)).toMatchObject({ from: 'creator', kind: 'remake', version: 1, text: null });
    expect(lines.at(-1)).toMatchObject({ from: 'agent', outcome: 'video', summary: 'Version 1 was made again from its saved code.', video: { live: true } });
    expect(await alerts(projectId)).toEqual([]);

    // asking again for what the latest video already is, or for a version never rendered, is refused
    expect(await requestRemake({ db: w.t.pool }, { projectId, creatorId, version: 1 })).toEqual({ ok: false, reason: 'already_latest' });
    expect(await requestRemake({ db: w.t.pool }, { projectId, creatorId, version: 99 })).toEqual({ ok: false, reason: 'not_remakeable' });
    await expect(requestRemake({ db: w.t.pool }, { projectId, creatorId, version: 0 })).rejects.toMatchObject({ code: 'invalid' });
    const other = await creatorWithCredits(w.t.pool, 10);
    await expect(requestRemake({ db: w.t.pool }, { projectId, creatorId: other.creatorId, version: 2 })).rejects.toMatchObject({ code: 'not_found' });

    // and back to version 2; a message after it goes to the agent from the LATEST code (version 2), as before
    expect(await requestRemake({ db: w.t.pool }, { projectId, creatorId, version: 2 })).toMatchObject({ ok: true });
    expect(await workerWith({ renderer: tool }).runOnce()).toMatchObject({ outcome: 'video' });
    expect(tool.calls[1].film).toBe('film two');
    expect((await liveVideos(projectId))[0].code_version).toBe(2);
    await w.send(projectId, creatorId, { kind: 'notes', text: 'warmer', wants: 'video' });
    w.runner.then(async (c) => ({ kind: 'question', text: fs.readFileSync(path.join(c.input.workspaceDir, 'film', 'film.js'), 'utf8') }));
    expect(await workerWith().runOnce()).toMatchObject({ outcome: 'question' });
    expect((await projectState(w.t.pool, { projectId, creatorId })).lastOutcome).toEqual({ kind: 'question', text: 'film two' });
  }, 60_000);

  it('at zero balance nothing is queued; a render refused for credits pauses, and after credits the remake goes on', async () => {
    const { creatorId, projectId } = await twoVersions(4);
    const tool = new StandInRenderTool(10_000_000); // a render costing far more than the balance
    expect(await requestRemake({ db: w.t.pool }, { projectId, creatorId, version: 1 })).toMatchObject({ ok: true });
    expect(await workerWith({ renderer: tool }).runOnce()).toMatchObject({ outcome: 'out_of_credits' });
    expect((await projectState(w.t.pool, { projectId, creatorId })).status).toBe('paused_no_credits');
    expect((await liveVideos(projectId))[0].code_version).toBe(2); // nothing replaced
    await addCredits(w.t.pool, creatorId, 30_000);
    expect(await w.send(projectId, creatorId, { kind: 'resume' })).toMatchObject({ ok: true });
    expect(await workerWith({ renderer: new StandInRenderTool() }).runOnce()).toMatchObject({ outcome: 'video' });
    expect((await liveVideos(projectId))[0].code_version).toBe(1);

    // at zero, a remake is not queued
    const poor = await twoVersions(3);
    await w.t.pool.query(`select 1`);
    const { charge } = await import('../lib/credits');
    await charge(w.t.pool, { creatorId: poor.creatorId, projectId: poor.projectId, kind: 'model', providerCostUsdMicros: 10_000_000, idempotencyKey: `drain-${poor.projectId}` }, { env: PROJECT_ENV });
    expect(await requestRemake({ db: w.t.pool }, { projectId: poor.projectId, creatorId: poor.creatorId, version: 1 })).toEqual({ ok: false, reason: 'no_credits' });
  }, 60_000);

  it('a remake can be stopped like any work; no video changes', async () => {
    const { creatorId, projectId } = await twoVersions();
    const tool = new StandInRenderTool();
    tool.waitForAbort = true;
    await requestRemake({ db: w.t.pool }, { projectId, creatorId, version: 1 });
    const run = workerWith({ renderer: tool }).runOnce();
    await until(() => tool.started);
    expect(await currentStep(w.t.pool, { projectId, creatorId })).toBe(STEP_REMAKING);
    await requestStop(w.t.pool, { projectId, creatorId });
    expect(await run).toMatchObject({ outcome: 'stopped' });
    expect((await liveVideos(projectId))[0].code_version).toBe(2);
    expect((await projectState(w.t.pool, { projectId, creatorId })).status).toBe('awaiting_input');
  }, 60_000);

  it('a remake of an earlier version keeps the latest film\'s undelivered, paid final: its row, its object and its bytes; the next turn gets it back and delivers it without paying again', async () => {
    const { creatorId, projectId, final, finalBytes } = await threeVersionsWithKeptFinal();
    const tool = new StandInRenderTool();
    expect(await requestRemake({ db: w.t.pool }, { projectId, creatorId, version: 1 })).toMatchObject({ ok: true });
    expect(await workerWith({ renderer: tool }).runOnce()).toMatchObject({ outcome: 'video' });
    expect(tool.calls.map((x) => x.film)).toEqual(['film one']);
    expect((await liveVideos(projectId))[0].code_version).toBe(1);
    // the final of version 3 is still kept: the same row, its object in storage with its bytes
    expect(await liveFinals(projectId)).toEqual([final.id]);
    expect((await w.t.pool.query(`select purged_at from project_files where id = $1`, [final.id])).rows[0].purged_at).toBeNull();
    expect(Buffer.compare(await w.store.get(final.storage_key), finalBytes)).toBe(0);
    // the next agent turn starts from version 3 with that final restored, and delivers it: nothing rendered or charged
    const n0 = (await entries(projectId)).length;
    await w.send(projectId, creatorId, { kind: 'notes', text: 'deliver it', wants: 'video' });
    let restored: unknown = null;
    w.runner.then(async (c) => {
      restored = c.input.restoredFinal;
      return { kind: 'video', mp4Path: 'renders/final.mp4', summary: 'three' };
    });
    expect(await workerWith().runOnce()).toMatchObject({ outcome: 'video' });
    expect(restored).toBe('renders/final.mp4');
    const live = await liveVideos(projectId);
    expect(live).toMatchObject([{ code_version: 3, sha256: final.sha256 }]);
    // the screening of the message is the only charge since the remake
    expect((await entries(projectId)).slice(n0).map((e) => e.split(':')[0])).toEqual(['screening']);
  }, 60_000);

  it('a remake of the version whose final is kept and paid delivers that final: nothing rendered, nothing charged; the final is then delivered (no longer kept apart)', async () => {
    const { creatorId, projectId, final } = await threeVersionsWithKeptFinal();
    expect(await remakeableVersions(w.t.pool, { projectId, creatorId })).toEqual([3, 2, 1]);
    const tool = new StandInRenderTool();
    const before = await balance(w.t.pool, creatorId);
    const entriesBefore = (await entries(projectId)).length;
    expect(await requestRemake({ db: w.t.pool }, { projectId, creatorId, version: 3 })).toMatchObject({ ok: true });
    expect(await workerWith({ renderer: tool }).runOnce()).toMatchObject({ outcome: 'video' });
    expect(tool.calls).toEqual([]);
    expect(await balance(w.t.pool, creatorId)).toBe(before);
    expect((await entries(projectId)).length).toBe(entriesBefore);
    const live = await liveVideos(projectId);
    expect(live).toMatchObject([{ code_version: 3, sha256: final.sha256, render_request: ARGS(3) }]);
    expect(await liveFinals(projectId)).toEqual([]);
    const s = await projectState(w.t.pool, { projectId, creatorId });
    expect(s).toMatchObject({ status: 'awaiting_input', latestVideo: { codeVersion: 3 } });
    expect(s.lastOutcome).toEqual({ kind: 'video', summary: 'Version 3 is the latest video again. It was already rendered, so nothing was charged.' });
    expect(await alerts(projectId)).toEqual([]);
    // what the latest video already is cannot be asked for again
    expect(await requestRemake({ db: w.t.pool }, { projectId, creatorId, version: 3 })).toEqual({ ok: false, reason: 'already_latest' });
  }, 60_000);

  it('a paid final that is lost from storage is dropped and raised, and the version is rendered (and charged) again; a storage error that may pass renders and charges nothing', async () => {
    // lost: its object removed behind our back
    const lost = await threeVersionsWithKeptFinal();
    await w.store.delete(lost.final.storage_key);
    const tool = new StandInRenderTool();
    await requestRemake({ db: w.t.pool }, { projectId: lost.projectId, creatorId: lost.creatorId, version: 3 });
    expect(await workerWith({ renderer: tool }).runOnce()).toMatchObject({ outcome: 'video' });
    expect(tool.calls.map((x) => x.film)).toEqual(['film three']);
    expect(await liveFinals(lost.projectId)).toEqual([]);
    expect(await alerts(lost.projectId)).toEqual(['kept_final_lost']);
    expect((await liveVideos(lost.projectId))[0].code_version).toBe(3);

    // a storage error that is neither "missing" nor a wrong length: nothing rendered, nothing charged, the final kept
    const flaky = await threeVersionsWithKeptFinal();
    const store = new Proxy(w.store, {
      get(target, prop, receiver) {
        if (prop === 'getToFile') return async () => { throw new Error('503 Service Unavailable'); };
        const v = Reflect.get(target, prop, receiver);
        return typeof v === 'function' ? v.bind(target) : v;
      },
    });
    const tool2 = new StandInRenderTool();
    const before = await balance(w.t.pool, flaky.creatorId);
    await requestRemake({ db: w.t.pool }, { projectId: flaky.projectId, creatorId: flaky.creatorId, version: 3 });
    expect(await workerWith({ renderer: tool2, store }).runOnce()).toMatchObject({ outcome: 'failed' });
    expect(tool2.calls).toEqual([]);
    expect(await balance(w.t.pool, flaky.creatorId)).toBe(before);
    expect(await liveFinals(flaky.projectId)).toEqual([flaky.final.id]);
    expect((await liveVideos(flaky.projectId))[0].code_version).toBe(2);
    // once storage answers again, the creator's resume delivers the kept final, still without a charge
    expect(await w.send(flaky.projectId, flaky.creatorId, { kind: 'resume' })).toMatchObject({ ok: true });
    expect(await workerWith({ renderer: tool2 }).runOnce()).toMatchObject({ outcome: 'video' });
    expect(tool2.calls).toEqual([]);
    expect(await balance(w.t.pool, flaky.creatorId)).toBe(before);
    expect(await liveVideos(flaky.projectId)).toMatchObject([{ code_version: 3, sha256: flaky.final.sha256 }]);
  }, 90_000);

  it('a version whose video was rendered before render requests were recorded cannot be made again (refused before anything is charged)', async () => {
    const { creatorId } = await creatorWithCredits(w.t.pool, 50);
    const { projectId } = await createProject(w.t.pool, { creatorId });
    await w.send(projectId, creatorId, { kind: 'idea', text: 'old style', wants: 'video' });
    w.runner.then(async (c) => {
      c.write('film/film.js', 'old');
      await c.render('renders/final.mp4', fakeMp4(`old ${projectId}`)); // no render request reported
      return { kind: 'video', mp4Path: 'renders/final.mp4', summary: 'old' };
    });
    expect(await workerWith().runOnce()).toMatchObject({ outcome: 'video' });
    expect(await remakeableVersions(w.t.pool, { projectId, creatorId })).toEqual([]);
    expect(await requestRemake({ db: w.t.pool }, { projectId, creatorId, version: 1 })).toEqual({ ok: false, reason: 'not_remakeable' });
  }, 30_000);
});

describe('what a creator is told when something cannot be done now (plain, grammatical; shown by the web app)', () => {
  it('a send, a remake or a resume refused while the agent works, and a resume with nothing to resume, say so in plain words', async () => {
    const { creatorId } = await creatorWithCredits(w.t.pool, 50);
    const { projectId } = await createProject(w.t.pool, { creatorId });
    const refusal = async (p: Promise<unknown>) => {
      try { await p; return 'allowed'; } catch (e) { return `${(e as ProjectsError).code}: ${(e as Error).message}`; }
    };
    expect(await refusal(w.send(projectId, creatorId, { kind: 'resume' })))
      .toBe('not_allowed: The work cannot be resumed now: it is not paused and did not fail.');
    await w.send(projectId, creatorId, { kind: 'idea', text: 'words', wants: 'video' });
    expect(await refusal(w.send(projectId, creatorId, { kind: 'answer', text: 'blue', wants: 'video' })))
      .toBe('not_allowed: An answer cannot be sent while the work is waiting to start.');
    const runner = waitingRunner();
    const run = workerWith({ runner }).runOnce();
    await until(() => runner.started);
    const told = [
      await refusal(w.send(projectId, creatorId, { kind: 'answer', text: 'blue', wants: 'video' })),
      await refusal(w.send(projectId, creatorId, { kind: 'idea', text: 'another', wants: 'video' })),
      await refusal(w.send(projectId, creatorId, { kind: 'notes', text: 'warmer', wants: 'video' })),
      await refusal(requestRemake({ db: w.t.pool }, { projectId, creatorId, version: 1 })),
    ];
    expect(told).toEqual([
      'not_allowed: An answer cannot be sent while the agent is working.',
      'not_allowed: A new idea cannot be sent while the agent is working.',
      'not_allowed: Notes cannot be sent while the agent is working.',
      'not_allowed: An earlier version cannot be made again while the agent is working.',
    ]);
    // each passes the web app's check for words it may show a creator as they are
    for (const t of told) expect(plainForCreator(t.replace(/^not_allowed: /, '')), t).toBe(true);
    await requestStop(w.t.pool, { projectId, creatorId });
    await run;
  }, 30_000);
});
