// REQ-PROD-65: a video is made in a project, one loop repeated any number of times: the creator sends
// something, the agent works, the agent stops and shows something. The back end knows only this loop.
// RTM: one project goes through idea, a question and its answer, a plan, notes, a video, and marks on the
// video, each as the same send, work, show step, with no stage order enforced.
//
// The agent is lib/runner's job; here it is the ScriptedRunner stand-in (tests/helpers/projects-fakes.ts).
import fs from 'node:fs';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createProject, projectState, ProjectsError } from '../lib/projects';
import { projectWorld, creatorWithCredits, fakeMp4, type ProjectWorld } from './helpers/projects-fakes';

let w: ProjectWorld;
beforeAll(async () => (w = await projectWorld('prod65')));
afterAll(async () => w?.drop());

describe('REQ-PROD-65 a project is one loop: send, work, show', () => {
  it('goes through idea → question → answer → plan → notes → video → marks → video, each the same step', async () => {
    const { creatorId } = await creatorWithCredits(w.t.pool, 100);
    const { projectId } = await createProject(w.t.pool, { creatorId, title: 'cat parody' });
    const worker = w.worker();

    w.runner.then(
      async (c) => { await c.modelCall(300); return { kind: 'question', text: 'Day or night?' }; },
      async (c) => { await c.modelCall(300); c.write('film/film.js', 'plan only'); await c.save('plan'); return { kind: 'intermediate', title: 'Plan', markdown: '1. cat\n2. moon' }; },
      async (c) => { c.write('film/film.js', 'v1'); await c.save('scenes'); await c.render('renders/out.mp4', fakeMp4('one')); return { kind: 'video', mp4Path: 'renders/out.mp4', summary: 'first cut' }; },
      async (c) => { c.write('film/film.js', 'v2'); await c.render('renders/out.mp4', fakeMp4('two')); return { kind: 'video', mp4Path: 'renders/out.mp4', summary: 'second cut' }; },
    );

    const steps: { send: Parameters<ProjectWorld['send']>[2]; shows: string }[] = [
      { send: { kind: 'idea', text: 'a cat on the moon', wants: 'intermediate' }, shows: 'question' },
      { send: { kind: 'answer', text: 'night', wants: 'intermediate' }, shows: 'intermediate' },
      { send: { kind: 'notes', text: 'make it funnier', wants: 'video' }, shows: 'video' },
      { send: { kind: 'notes', text: 'fix these', wants: 'video', frameMarks: [{ seconds: 0.5, verdict: 'bad', note: 'too dark' }] }, shows: 'video' },
    ];
    for (const s of steps) {
      const before = await projectState(w.t.pool, { projectId, creatorId });
      expect(before.status).toBe('awaiting_input');
      const r = await w.send(projectId, creatorId, s.send);
      expect(r).toMatchObject({ ok: true, status: 'queued' });
      expect((await projectState(w.t.pool, { projectId, creatorId })).mayDo).toEqual(['wait']);
      const ran = await worker.runOnce();
      expect(ran).toMatchObject({ ran: true, projectId, outcome: s.shows });
      const after = await projectState(w.t.pool, { projectId, creatorId });
      expect(after.status).toBe('awaiting_input');
      expect(after.lastOutcome?.kind).toBe(s.shows);
    }

    const final = await projectState(w.t.pool, { projectId, creatorId });
    expect(final.lastOutcome).toEqual({ kind: 'video', summary: 'second cut' });
    expect(final.latestVideo).not.toBeNull();
    expect(fs.readFileSync(`${w.store.root}/${final.latestVideo!.storageKey}`).includes('two')).toBe(true);
    expect(final.mayDo).toEqual(expect.arrayContaining(['send_idea', 'send_answer', 'send_notes', 'mark_frames']));
    // what the runner was given, turn by turn: the creator's input as sent
    expect(w.runner.seen.map((s) => s.input.input.kind)).toEqual(['idea', 'answer', 'notes', 'notes']);
    const turns = await w.t.pool.query(`select outcome from project_turns where project_id = $1 order by started_at`, [projectId]);
    expect(turns.rows.map((r) => r.outcome)).toEqual(['question', 'intermediate', 'video', 'video']);
  });

  it('enforces no order of stages: a video straight from an idea, an answer with no question, notes before any plan', async () => {
    const { creatorId } = await creatorWithCredits(w.t.pool, 100);
    const { projectId } = await createProject(w.t.pool, { creatorId });
    const worker = w.worker();
    w.runner.then(
      async (c) => { c.write('film/film.js', 'x'); await c.render('out.mp4', fakeMp4('direct')); return { kind: 'video', mp4Path: 'out.mp4', summary: 'straight away' }; },
      () => ({ kind: 'intermediate', title: 't', markdown: 'm' }),
      () => ({ kind: 'question', text: 'q' }),
    );
    for (const send of [
      { kind: 'idea', text: 'go', wants: 'video' },
      { kind: 'answer', text: 'an answer nobody asked for', wants: 'intermediate' },
      { kind: 'notes', text: 'notes', wants: 'intermediate' },
    ] as const) {
      expect(await w.send(projectId, creatorId, send)).toMatchObject({ ok: true });
      expect((await worker.runOnce()).ran).toBe(true);
    }
    expect((await projectState(w.t.pool, { projectId, creatorId })).lastOutcome).toEqual({ kind: 'question', text: 'q' });
  });

  it('takes one send at a time: nothing more is accepted while the agent has work queued or running', async () => {
    const { creatorId } = await creatorWithCredits(w.t.pool, 100);
    const { projectId } = await createProject(w.t.pool, { creatorId });
    expect(await w.send(projectId, creatorId, { kind: 'idea', text: 'one', wants: 'video' })).toMatchObject({ ok: true });
    await expect(w.send(projectId, creatorId, { kind: 'notes', text: 'two', wants: 'video' })).rejects.toMatchObject({ code: 'not_allowed' });
    w.runner.then(() => ({ kind: 'question', text: 'ok?' }));
    await w.worker().runOnce();
    expect(await w.send(projectId, creatorId, { kind: 'answer', text: 'yes', wants: 'video' })).toMatchObject({ ok: true });
  });

  it('a project is its creator\'s alone', async () => {
    const a = await creatorWithCredits(w.t.pool, 10);
    const b = await creatorWithCredits(w.t.pool, 10);
    const { projectId } = await createProject(w.t.pool, { creatorId: a.creatorId });
    await expect(w.send(projectId, b.creatorId, { kind: 'idea', text: 'mine now', wants: 'video' })).rejects.toBeInstanceOf(ProjectsError);
    await expect(projectState(w.t.pool, { projectId, creatorId: b.creatorId })).rejects.toMatchObject({ code: 'not_found' });
  });
});
