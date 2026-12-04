// REQ-TECH-75: a worker that dies loses no saved work and no record of money. Files are saved each time the
// agent stops and at each save during its work; every charge is on the balance when it is made. Work under
// way is taken up by another worker from the last save: the conversation is resumed from its record, and if
// the record cannot be resumed a new conversation is started from the saved files and told what was being
// done.
// RTM: a worker killed mid-work: another worker goes on from the last save in the same conversation, nothing
// saved is lost and every charge made is on the balance; with the record made unreadable, a new conversation
// starts from the saved files.
//
// The killed worker is a real process (tests/helpers/projects-child-worker.ts) killed with SIGKILL after it
// saved and charged. The agent is the ScriptedRunner stand-in; its model calls are charged through
// lib/credits as the gateway's Charger would.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { balance } from '../lib/credits';
import { createProject, projectState, type SessionRecordStore } from '../lib/projects';
import {
  projectWorld, creatorWithCredits, fakeMp4, projectEnv, runAndKillWorker, waitForLeaseToLapse, ScriptedRunner, PROJECT_ENV, CREDIT,
  type ProjectWorld,
} from './helpers/projects-fakes';
import { expectedMicroCredits } from './helpers/credits-db';

let w: ProjectWorld;
beforeAll(async () => (w = await projectWorld('tech75')));
afterAll(async () => w?.drop());

const SHORT_LEASE = projectEnv({ PROJECT_LEASE_MS: '1500' });
const COVERS = Number(PROJECT_ENV.CREDIT_COVERS_USD_MICROS);

describe('REQ-TECH-75 a worker that dies loses no saved work and no record of money', () => {
  it('a killed worker: another goes on from the last save, in the same conversation, with every charge on the balance', async () => {
    const { creatorId } = await creatorWithCredits(w.t.pool, 100);
    const { projectId } = await createProject(w.t.pool, { creatorId });
    await w.send(projectId, creatorId, { kind: 'idea', text: 'a heist film', wants: 'video' });
    const afterScreening = await balance(w.t.pool, creatorId);

    await runAndKillWorker(w, { workerId: 'doomed', env: SHORT_LEASE, costBeforeSave: 3_000, costAfterSave: 2_000 });

    // every charge the dead worker's agent made is on the balance
    expect(await balance(w.t.pool, creatorId)).toBe(afterScreening - expectedMicroCredits(3_000, COVERS) - expectedMicroCredits(2_000, COVERS));
    const savedSession = (await w.t.pool.query(`select session_id from project_session_entries where project_id = $1 order by seq desc limit 1`, [projectId])).rows[0].session_id;

    await waitForLeaseToLapse(w.t.pool, projectId);
    const runner = new ScriptedRunner(w.t.pool, w.sessions);
    runner.then(async (c) => {
      c.write('film/film.js', 'finished by the second worker');
      await c.render('out.mp4', fakeMp4('done'));
      return { kind: 'video', mp4Path: 'out.mp4', summary: 'done' };
    });
    const r = await w.worker({ runner, workerId: 'rescuer' }).runOnce();
    expect(r).toMatchObject({ ran: true, projectId, outcome: 'video' });
    expect((r as { crashed: string[] }).crashed).toHaveLength(1);

    const seen = runner.seen[0];
    expect(seen.files['film/film.js']).toBe('saved before the crash'); // the last save, not what was lost after it
    expect(seen.input.sessionId).toBe(savedSession); // the same conversation
    expect(seen.input.input).toEqual({ kind: 'resume' }); // the idea had reached it: carry on, do not resend
    expect((seen.history as { text?: string }[]).some((e) => e.text === 'I wrote scene one')).toBe(true);
    expect(seen.input.recap).toBeNull(); // the conversation itself goes on: nothing to recap

    const turns = (await w.t.pool.query(`select worker, outcome from project_turns where project_id = $1 order by started_at`, [projectId])).rows;
    expect(turns).toEqual([{ worker: 'doomed', outcome: 'crashed' }, { worker: 'rescuer', outcome: 'video' }]);
    const s = await projectState(w.t.pool, { projectId, creatorId });
    expect(s.lastOutcome).toEqual({ kind: 'video', summary: 'done' });
    expect(s.latestCodeVersion).toBe(2);
  });

  it('with the record unreadable, a new conversation starts from the saved files and is told what was being done', async () => {
    const { creatorId } = await creatorWithCredits(w.t.pool, 100);
    const { projectId } = await createProject(w.t.pool, { creatorId });
    await w.send(projectId, creatorId, { kind: 'idea', text: 'a heist film with a twist', wants: 'video' });
    await runAndKillWorker(w, { workerId: 'doomed2', env: SHORT_LEASE, costBeforeSave: 1_000, costAfterSave: 1_000 });
    await waitForLeaseToLapse(w.t.pool, projectId);

    const unreadable: SessionRecordStore = {
      append: (p, s, e) => w.sessions.append(p, s, e),
      load: async () => { throw new Error('record corrupt'); },
    };
    const alertsBefore = (await w.t.pool.query(`select count(*)::int as n from alerts where kind = 'session_record_unresumable'`)).rows[0].n;
    const runner = new ScriptedRunner(w.t.pool, unreadable);
    runner.then(() => ({ kind: 'question', text: 'which twist?' }));
    const r = await w.worker({ runner, sessions: unreadable, workerId: 'rescuer2' }).runOnce();
    expect(r).toMatchObject({ outcome: 'question' });

    const seen = runner.seen[0];
    expect(seen.input.sessionId).toBeNull(); // a new conversation
    expect(seen.files['film/film.js']).toBe('saved before the crash'); // from the saved files
    // the creator's input as they sent it; the recap travels on its own, never folded into their text
    expect(seen.input.input).toEqual({ kind: 'idea', text: 'a heist film with a twist', wants: 'video' });
    expect(seen.input.recap).toContain('What happened before');
    expect(seen.input.recap).toContain('film/');
    expect((await w.t.pool.query(`select count(*)::int as n from alerts where kind = 'session_record_unresumable'`)).rows[0].n).toBe(alertsBefore + 1);
    const t = (await w.t.pool.query(`select fresh_after_loss, session_id_in from project_turns where project_id = $1 and worker = 'rescuer2'`, [projectId])).rows[0];
    expect(t).toEqual({ fresh_after_loss: true, session_id_in: null });
  });

  it('a conversation the runner cannot resume: the same turn goes on at once in a new one, with the recap', async () => {
    const { creatorId } = await creatorWithCredits(w.t.pool, 100);
    const { projectId } = await createProject(w.t.pool, { creatorId });
    w.runner.then(async (c) => { c.write('film/film.js', 'first'); await c.save('s'); return { kind: 'question', text: 'which city?' }; });
    await w.send(projectId, creatorId, { kind: 'idea', text: 'a chase', wants: 'video' });
    await w.worker().runOnce();
    const session = (await w.t.pool.query(`select session_id from projects where id = $1`, [projectId])).rows[0].session_id;
    expect(session).toBeTruthy();

    const alertsBefore = (await w.t.pool.query(`select count(*)::int as n from alerts where kind = 'session_record_unresumable'`)).rows[0].n;
    const start = w.runner.seen.length;
    w.runner.then(
      () => ({ kind: 'resume_failed', reason: 'session_not_found: the record could not be loaded' }),
      () => ({ kind: 'intermediate', title: 'Plan', markdown: 'a chase in Paris' }),
    );
    await w.send(projectId, creatorId, { kind: 'answer', text: 'Paris', wants: 'intermediate' });
    expect(await w.worker().runOnce()).toMatchObject({ outcome: 'intermediate' });

    const [tried, fresh] = w.runner.seen.slice(start);
    expect(tried.input.sessionId).toBe(session);
    expect(tried.input.recap).toBeNull();
    expect(fresh.input.sessionId).toBeNull();
    expect(fresh.input.turnId).toBe(tried.input.turnId); // the same turn
    expect(fresh.input.input).toEqual({ kind: 'answer', text: 'Paris', wants: 'intermediate' });
    expect(fresh.input.recap).toContain('which city?'); // what the creator was shown before
    expect(fresh.files['film/film.js']).toBe('first');
    expect((await w.t.pool.query(`select count(*)::int as n from alerts where kind = 'session_record_unresumable'`)).rows[0].n).toBe(alertsBefore + 1);
    const t = (await w.t.pool.query(`select fresh_after_loss, session_id_in, session_id_out, outcome from project_turns where project_id = $1 order by started_at desc limit 1`, [projectId])).rows[0];
    expect(t).toMatchObject({ fresh_after_loss: true, session_id_in: session, outcome: 'intermediate' });
    expect(t.session_id_out).not.toBe(session);
    expect((await w.t.pool.query(`select session_id from projects where id = $1`, [projectId])).rows[0].session_id).toBe(t.session_id_out);
  });

  it('a worker that lost its lease (alive, but cut off) writes nothing: no save, no video, no outcome', async () => {
    const { creatorId } = await creatorWithCredits(w.t.pool, 100);
    const { projectId } = await createProject(w.t.pool, { creatorId });
    await w.send(projectId, creatorId, { kind: 'idea', text: 'x', wants: 'video' });

    const slowRunner = new ScriptedRunner(w.t.pool, w.sessions);
    let saveError: unknown = null;
    let release!: () => void;
    const takenOver = new Promise<void>((r) => (release = r));
    slowRunner.then(async (c) => {
      c.write('film/film.js', 'from the cut-off worker');
      await takenOver;
      await new Promise<void>((r) => (c.input.signal.aborted ? r() : c.input.signal.addEventListener('abort', () => r())));
      await c.save('too late').catch((e) => (saveError = e));
      c.write('late.mp4', fakeMp4('late'));
      return { kind: 'video', mp4Path: 'late.mp4', summary: 'late' };
    });
    const cutOff = w.worker({ runner: slowRunner, workerId: 'cut-off', env: projectEnv({ PROJECT_LEASE_MS: '600' }) });
    const running = cutOff.runOnce();
    await new Promise((r) => setTimeout(r, 100));
    // its renewals stop landing (a network partition, say): the lease lapses and another worker takes over
    await w.t.pool.query(`update projects set lease_expires_at = now() - interval '1 second' where id = $1`, [projectId]);
    const runner = new ScriptedRunner(w.t.pool, w.sessions);
    runner.then(() => ({ kind: 'question', text: 'from the new worker' }));
    const taken = w.worker({ runner, workerId: 'new' }).runOnce();
    release();
    expect(await running).toMatchObject({ outcome: 'lease_lost' });
    expect(await taken).toMatchObject({ outcome: 'question' });
    expect(saveError).toMatchObject({ code: 'lease_lost' });

    const s = await projectState(w.t.pool, { projectId, creatorId });
    expect(s.latestVideo).toBeNull();
    expect(s.lastOutcome).toEqual({ kind: 'question', text: 'from the new worker' });
    expect(s.latestCodeVersion).toBeNull(); // the cut-off worker's file never became a version
    expect(await w.store.list(`projects/${projectId}/video`)).toEqual([]);
    const turns = (await w.t.pool.query(`select worker, outcome from project_turns where project_id = $1 order by started_at`, [projectId])).rows;
    expect(turns).toEqual([{ worker: 'cut-off', outcome: 'crashed' }, { worker: 'new', outcome: 'question' }]);
  });

  it('the database allows one open turn per project, whoever writes', async () => {
    const { creatorId } = await creatorWithCredits(w.t.pool, 1);
    const { projectId } = await createProject(w.t.pool, { creatorId });
    const input = (await w.t.pool.query(
      `insert into project_inputs (project_id, creator_id, kind, wants, payload, screening) values ($1, $2, 'idea', 'video', '{}'::jsonb, 'allowed') returning id`,
      [projectId, creatorId],
    )).rows[0].id;
    const open = () => w.t.pool.query(
      `insert into project_turns (project_id, creator_id, input_id, fence, worker, runner_input_kind, credit_mark, session_mark) values ($1, $2, $3, 1, 'x', 'idea', 0, 0)`,
      [projectId, creatorId, input],
    );
    await open();
    await expect(open()).rejects.toMatchObject({ code: '23505' });
    expect(CREDIT).toBe(1_000_000);
  });
});
