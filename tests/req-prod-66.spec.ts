// REQ-PROD-66: a project has one agent conversation, carried across every turn; with each send the creator
// says what they want back, the full video or an intermediate result first.
// RTM: every turn of a project runs in the same conversation (the agent is given the earlier turns); asking
// for an intermediate result ends the turn without a video, asking for the full video ends it with one.
//
// Stand-in: the ScriptedRunner keeps its conversation in the record (PostgresSessionRecordStore) exactly as
// the SDK's session-store mirror would, and is given the earlier turns only through `sessionId`.
// `wants` reaches the runner in the contract's input (lib/projects/types.ts, CreatorInput.wants). The control plane does not itself force
// "intermediate means no video"; it tells the agent, which decides how to stop (the row: "the agent's method").
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createProject, projectState } from '../lib/projects';
import { projectWorld, creatorWithCredits, fakeMp4, type ProjectWorld, type TurnScript } from './helpers/projects-fakes';

let w: ProjectWorld;
beforeAll(async () => (w = await projectWorld('prod66')));
afterAll(async () => w?.drop());

/** An agent that does what it is asked: a plan when an intermediate result is wanted, a video when the video is. */
const obliging: TurnScript = async (c) => {
  if (c.input.input.kind !== 'resume' && c.input.input.wants === 'intermediate') return { kind: 'intermediate', title: 'Plan', markdown: `plan after ${c.history.length} entries` };
  c.write('film/film.js', `film after ${c.history.length} entries`);
  await c.render('renders/v.mp4', fakeMp4(`video ${c.history.length}`));
  return { kind: 'video', mp4Path: 'renders/v.mp4', summary: 'done' };
};

describe('REQ-PROD-66 one conversation per project', () => {
  it('every turn after the first runs in the first turn\'s session, and is given every earlier turn', async () => {
    const { creatorId } = await creatorWithCredits(w.t.pool, 100);
    const { projectId } = await createProject(w.t.pool, { creatorId });
    const worker = w.worker();
    w.runner.then(obliging, obliging, obliging, obliging);
    const sends = [
      { kind: 'idea', text: 'a dancing teapot', wants: 'intermediate' },
      { kind: 'notes', text: 'more steam', wants: 'intermediate' },
      { kind: 'notes', text: 'go', wants: 'video' },
      { kind: 'notes', text: 'slower', wants: 'video' },
    ] as const;
    const first = w.runner.seen.length;
    for (const s of sends) {
      await w.send(projectId, creatorId, s);
      await worker.runOnce();
    }
    const seen = w.runner.seen.slice(first);
    expect(seen[0].input.sessionId).toBeNull();
    const session = (await w.t.pool.query(`select session_id from projects where id = $1`, [projectId])).rows[0].session_id;
    expect(session).toBeTruthy();
    for (const s of seen.slice(1)) expect(s.input.sessionId).toBe(session);
    // each turn records two entries (what it was sent, what it showed); each later turn sees all earlier ones
    expect(seen.map((s) => s.history.length)).toEqual([0, 2, 4, 6]);
    expect((seen[3].history as { input?: { text?: string } }[]).filter((e) => e.input).map((e) => e.input!.text)).toEqual([
      'a dancing teapot', 'more steam', 'go',
    ]);
    const turns = (await w.t.pool.query(`select session_id_in, session_id_out from project_turns where project_id = $1 order by started_at`, [projectId])).rows;
    expect(turns.map((t) => t.session_id_out)).toEqual([session, session, session, session]);
  });

  it('asking for an intermediate result ends the turn without a video; asking for the video ends it with one', async () => {
    const { creatorId } = await creatorWithCredits(w.t.pool, 100);
    const { projectId } = await createProject(w.t.pool, { creatorId });
    const worker = w.worker();
    w.runner.then(obliging, obliging);
    const start = w.runner.seen.length;

    await w.send(projectId, creatorId, { kind: 'idea', text: 'x', wants: 'intermediate' });
    await worker.runOnce();
    let s = await projectState(w.t.pool, { projectId, creatorId });
    expect(s.lastOutcome?.kind).toBe('intermediate');
    expect(s.latestVideo).toBeNull();

    await w.send(projectId, creatorId, { kind: 'notes', text: 'now the video', wants: 'video' });
    await worker.runOnce();
    s = await projectState(w.t.pool, { projectId, creatorId });
    expect(s.lastOutcome?.kind).toBe('video');
    expect(s.latestVideo).not.toBeNull();

    expect(w.runner.seen.slice(start).map((x) => (x.input.input.kind === 'resume' ? null : x.input.input.wants))).toEqual(['intermediate', 'video']);
    const inputs = (await w.t.pool.query(`select wants from project_inputs where project_id = $1 order by created_at`, [projectId])).rows;
    expect(inputs.map((r) => r.wants)).toEqual(['intermediate', 'video']);
  });

  it('a send without saying what is wanted back is refused', async () => {
    const { creatorId } = await creatorWithCredits(w.t.pool, 10);
    const { projectId } = await createProject(w.t.pool, { creatorId });
    await expect(w.send(projectId, creatorId, { kind: 'idea', text: 'x' } as never)).rejects.toMatchObject({ code: 'invalid' });
  });
});
