// REQ-PROD-67: on a video the creator can mark frames: a time, good or not, optionally a region drawn on the
// picture, a note and a reference picture. The marks reach the agent as the creator made them, with the
// frames they refer to.
// RTM: marks with a time, a verdict, a region, a note and a reference picture reach the agent unchanged, with
// the frame at each marked time.
//
// The frames are taken out of the stored video by ffmpeg on this machine (FfmpegMedia), from a real video
// made by ffmpeg here: one second red, one green, one blue. The agent is the ScriptedRunner stand-in. The
// frames reach the runner as files in its workspace (frames/mark-<i>.png), listed in the contract's `marked`
// with the stored video they were taken from; each mark's reference picture travels as `referenceId` on the
// mark and is in `references`.
import fs from 'node:fs';
import path from 'node:path';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { addReference, createProject, projectState, FfmpegMedia, type FrameMark } from '../lib/projects';
import { projectWorld, creatorWithCredits, colourMp4, middlePixel, hasFfmpeg, solidPng, PROJECT_ENV, standInShrinker, type ProjectWorld } from './helpers/projects-fakes';

let w: ProjectWorld;
beforeAll(async () => (w = await projectWorld('prod67')));
afterAll(async () => w?.drop());

describe.skipIf(!hasFfmpeg)('REQ-PROD-67 marks on frames reach the agent with their frames', () => {
  it('each mark arrives unchanged, with the frame shown at its time and its reference picture', async () => {
    const { creatorId } = await creatorWithCredits(w.t.pool, 100);
    const { projectId } = await createProject(w.t.pool, { creatorId });
    const media = new FfmpegMedia();
    const worker = w.worker({ frames: media });
    const video = path.join(w.root, 'rgb.mp4');
    colourMp4(video, ['red', 'lime', 'blue']);

    w.runner.then(
      async (c) => { c.write('film/film.js', 'v1'); await c.render('renders/final.mp4', fs.readFileSync(video)); return { kind: 'video', mp4Path: 'renders/final.mp4', summary: 'rgb' }; },
    );
    await w.send(projectId, creatorId, { kind: 'idea', text: 'colours', wants: 'video' });
    expect(await worker.runOnce()).toMatchObject({ outcome: 'video' });

    const ref = await addReference({ db: w.t.pool, store: w.store, shrinker: standInShrinker, env: PROJECT_ENV }, { projectId, creatorId, bytes: solidPng(20, 10, [1, 2, 3]) });
    const marks: FrameMark[] = [
      { seconds: 0.5, verdict: 'good', note: 'love the red' },
      { seconds: 1.5, verdict: 'bad', note: 'too green here', region: { x: 0.25, y: 0.1, w: 0.5, h: 0.3 }, referenceId: ref.referenceId },
      { seconds: 2.5, verdict: 'bad', region: { x: 0, y: 0, w: 1, h: 1 } },
    ];
    const latest = (await projectState(w.t.pool, { projectId, creatorId })).latestVideo!;
    const sent = { kind: 'notes' as const, text: 'see my marks', wants: 'video' as const, frameMarks: marks };
    expect(await w.send(projectId, creatorId, structuredClone(sent))).toMatchObject({ ok: true });

    let framesSeen: { markIndex: number; seconds: number; colour: [number, number, number] }[] = [];
    let refSeen: Buffer | null = null;
    w.runner.seen.length = 0;
    // the agent looks at the frames and the picture while its turn runs
    w.runner.then((c) => {
      framesSeen = c.input.marked!.frames.map((f) => ({ markIndex: f.markIndex, seconds: f.seconds, colour: middlePixel(f.path) }));
      for (const f of c.input.marked!.frames) expect(path.dirname(f.path)).toBe(path.join(c.input.workspaceDir, 'frames'));
      refSeen = fs.readFileSync(c.input.references.find((r) => r.id === ref.referenceId)!.path);
      return { kind: 'question', text: 'like this?' };
    });
    expect(await worker.runOnce()).toMatchObject({ outcome: 'question' });

    const given = w.runner.seen[0].input.input;
    expect(given).toEqual({ kind: 'notes', text: 'see my marks', wants: 'video', frameMarks: marks });
    // the marks name the video they were made on: the stored latest video, and the code version it came from
    expect(w.runner.seen[0].input.marked).toMatchObject({ fileId: latest.fileId, codeVersion: 1 });
    expect(framesSeen.map((f) => [f.markIndex, f.seconds])).toEqual([[0, 0.5], [1, 1.5], [2, 2.5]]);
    const [red, green, blue] = framesSeen.map((f) => f.colour);
    expect(red[0]).toBeGreaterThan(200); expect(red[1]).toBeLessThan(60); expect(red[2]).toBeLessThan(60);
    expect(green[1]).toBeGreaterThan(200); expect(green[0]).toBeLessThan(60); expect(green[2]).toBeLessThan(60);
    expect(blue[2]).toBeGreaterThan(200); expect(blue[0]).toBeLessThan(60); expect(blue[1]).toBeLessThan(60);
    // the picture the control plane kept: decoded and encoded again on arrival (P3; here by the stand-in decoder)
    expect(refSeen!.equals(solidPng(20, 10))).toBe(true);
    // the marks are stored as made, for the team and the creator's own history
    const stored = (await w.t.pool.query(`select payload from project_inputs where project_id = $1 and kind = 'notes'`, [projectId])).rows[0].payload;
    expect(stored.frameMarks).toEqual(marks);
  });
});

describe('REQ-PROD-67 marks are checked when sent', () => {
  it('marks on a project with no video yet are refused', async () => {
    const { creatorId } = await creatorWithCredits(w.t.pool, 10);
    const { projectId } = await createProject(w.t.pool, { creatorId });
    await expect(w.send(projectId, creatorId, { kind: 'notes', text: 'x', wants: 'video', frameMarks: [{ seconds: 1, verdict: 'bad' }] })).rejects.toMatchObject({ code: 'not_allowed' });
  });

  it('a malformed mark is refused before anything is screened or charged', async () => {
    const { creatorId } = await creatorWithCredits(w.t.pool, 10);
    const { projectId } = await createProject(w.t.pool, { creatorId });
    const calls = w.screener.calls.length;
    for (const m of [
      { seconds: -1, verdict: 'bad' },
      { seconds: 1, verdict: 'meh' },
      { seconds: Number.NaN, verdict: 'good' },
      { seconds: 1, verdict: 'bad', region: { x: 0.8, y: 0, w: 0.5, h: 0.5 } },
      { seconds: 1, verdict: 'bad', referenceId: 'not-a-uuid' },
    ]) {
      await expect(w.send(projectId, creatorId, { kind: 'notes', text: 'x', wants: 'video', frameMarks: [m as FrameMark] })).rejects.toMatchObject({ code: 'invalid' });
    }
    expect(w.screener.calls.length).toBe(calls);
  });
});
