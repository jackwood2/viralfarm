// REQ-PROD-63: running out of credits is a pause, not a failure. The work's state is saved, the creator is told
// the balance has run out and is asked whether to add credits; what was spent stays spent; no video is
// produced by the pause. When the balance is above zero again the work can go on from the saved state.
// RTM: when the balance runs out mid-work the project is paused, not failed: its files are saved, nothing
// spent is returned, the creator sees the pause, and after credits are added the work goes on from the
// saved state.
//
// The agent is the ScriptedRunner stand-in. Its `out_of_credits` outcome stands for what lib/runner returns
// when the gateway refuses a model call with its 402 (result.is_error && api_error_status === 402;
// docs/research/agent-sdk-gateway-probe-2026-12-04.md); the gateway's refusal itself is REQ-TECH-71's test.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { balance } from '../lib/credits';
import { createProject, projectState, PAUSED_MESSAGE } from '../lib/projects';
import { projectWorld, creatorWithCredits, addCredits, fakeMp4, type ProjectWorld } from './helpers/projects-fakes';

let w: ProjectWorld;
beforeAll(async () => (w = await projectWorld('prod63')));
afterAll(async () => w?.drop());

const entriesOf = async (creatorId: string) =>
  (await w.t.pool.query(`select kind, micro_credits from credit_entries where creator_id = $1 order by id`, [creatorId])).rows.map((r) => `${r.kind}:${r.micro_credits}`);

describe('REQ-PROD-63 out of credits is a pause', () => {
  it('mid-work: paused not failed, files saved, nothing returned, the creator is asked, and the work goes on in the same conversation', async () => {
    // 1 credit covers $0.0005 here; the agent spends $0.001 and the next call is refused.
    const { creatorId } = await creatorWithCredits(w.t.pool, 2);
    const { projectId } = await createProject(w.t.pool, { creatorId });
    const worker = w.worker();
    w.runner.then(async (c) => {
      c.write('film/film.js', 'half a film');
      await c.save('scene 1');
      await c.modelCall(1000);
      c.write('film/film.js', 'more than half'); // written, then the gateway refuses: saved at the stop
      return { kind: 'out_of_credits' };
    });
    await w.send(projectId, creatorId, { kind: 'idea', text: 'a long film', wants: 'video' });
    expect(await worker.runOnce()).toMatchObject({ outcome: 'out_of_credits' });

    const spent = await entriesOf(creatorId);
    const bal = await balance(w.t.pool, creatorId);
    expect(bal).toBeLessThanOrEqual(0);
    let s = await projectState(w.t.pool, { projectId, creatorId });
    expect(s.status).toBe('paused_no_credits');
    expect(s.lastOutcome).toEqual({ kind: 'paused_no_credits', message: PAUSED_MESSAGE });
    expect(s.mayDo).toEqual(['add_credits']);
    expect(s.latestVideo).toBeNull();
    expect(s.latestCodeVersion).toBe(2); // 'half a film' at the save, 'more than half' at the stop
    // the session's id is kept for the resume
    const session = (await w.t.pool.query(`select session_id from projects where id = $1`, [projectId])).rows[0].session_id;
    expect(session).toBeTruthy();

    // A resume at zero is refused and changes nothing.
    expect(await w.send(projectId, creatorId, { kind: 'resume' })).toEqual({ ok: false, reason: 'no_credits' });
    expect(await worker.runOnce()).toEqual({ ran: false, crashed: [] });

    // Credits arrive; the creator resumes.
    await addCredits(w.t.pool, creatorId, 10);
    s = await projectState(w.t.pool, { projectId, creatorId });
    expect(s.mayDo).toEqual(['add_credits', 'resume']);
    expect(await w.send(projectId, creatorId, { kind: 'resume' })).toMatchObject({ ok: true, status: 'queued' });
    w.runner.then(async (c) => {
      await c.render('out.mp4', fakeMp4('finished'));
      return { kind: 'video', mp4Path: 'out.mp4', summary: 'finished after the pause' };
    });
    expect(await worker.runOnce()).toMatchObject({ outcome: 'video' });

    const resumed = w.runner.seen.at(-1)!;
    expect(resumed.input.sessionId).toBe(session);
    expect(resumed.input.input).toEqual({ kind: 'resume' });
    expect(resumed.files['film/film.js']).toBe('more than half'); // from the saved state
    expect(resumed.history.length).toBeGreaterThan(0);
    // what was spent stays spent: no entry before the purchase was returned or reversed
    expect((await entriesOf(creatorId)).slice(0, spent.length)).toEqual(spent);
    expect((await entriesOf(creatorId)).filter((e) => e.startsWith('refund') || e.startsWith('voice_return'))).toEqual([]);
    s = await projectState(w.t.pool, { projectId, creatorId });
    expect(s.status).toBe('awaiting_input');
    expect(s.lastOutcome).toEqual({ kind: 'video', summary: 'finished after the pause' });
  });

  it('a project that reaches a worker at a balance of zero pauses before any model call is sent', async () => {
    const { creatorId } = await creatorWithCredits(w.t.pool, 1);
    const { projectId } = await createProject(w.t.pool, { creatorId });
    await w.send(projectId, creatorId, { kind: 'idea', text: 'x', wants: 'video' });
    // after the screening the balance is still above zero; work on another project of the same creator spends the rest
    const other = (await createProject(w.t.pool, { creatorId })).projectId;
    const { charge } = await import('../lib/credits');
    const { PROJECT_ENV } = await import('./helpers/projects-fakes');
    await charge(w.t.pool, { creatorId, projectId: other, kind: 'model', providerCostUsdMicros: 5_000, idempotencyKey: `k-${projectId}` }, { env: PROJECT_ENV });
    const seen = w.runner.seen.length;
    expect(await w.worker().runOnce()).toMatchObject({ projectId, outcome: 'paused_before_run' });
    expect(w.runner.seen.length).toBe(seen);
    const s = await projectState(w.t.pool, { projectId, creatorId });
    expect(s.status).toBe('paused_no_credits');

    // after credits, the original idea is sent (it never reached the agent), not a bare resume
    await addCredits(w.t.pool, creatorId, 10);
    await w.send(projectId, creatorId, { kind: 'resume' });
    w.runner.then(() => ({ kind: 'question', text: 'q' }));
    await w.worker().runOnce();
    expect(w.runner.seen.at(-1)!.input.input).toEqual({ kind: 'idea', text: 'x', wants: 'video' });
    expect(w.runner.seen.at(-1)!.input.sessionId).toBeNull();
  });
});
