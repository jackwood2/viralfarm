// REQ-TECH-76: the conversation's record is kept in ViralFarm's storage, not only on the worker's disk, so
// that a project paused for days, or moved to another worker, can go on. A failure to write it there is
// raised to the team; it does not stop the agent.
// RTM: a project paused on one worker is resumed on another with an empty disk from the stored record; a
// failed write of the record raises an alert and the agent goes on.
//
// The record is PostgresSessionRecordStore (lib/projects/sessions.ts), the contract's SessionRecordStore.
// Each "worker" here has its own runner instance (no memory shared) and its own empty work folder; what the
// second knows of the conversation comes only from the stored record. That the real SDK resumes from such a
// record is lib/runner's to prove; the probe (docs/research/agent-sdk-gateway-probe-2026-12-04.md, section 5)
// showed a resume after a refusal on one machine.
import fs from 'node:fs';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createProject, projectState, PostgresSessionRecordStore } from '../lib/projects';
import { projectWorld, creatorWithCredits, addCredits, ScriptedRunner, type ProjectWorld } from './helpers/projects-fakes';

let w: ProjectWorld;
beforeAll(async () => (w = await projectWorld('tech76')));
afterAll(async () => w?.drop());

describe('REQ-TECH-76 the conversation record is in our storage', () => {
  it('a project paused on worker A goes on on worker B, with an empty disk, from the stored record', async () => {
    const { creatorId } = await creatorWithCredits(w.t.pool, 1);
    const { projectId } = await createProject(w.t.pool, { creatorId });

    const runnerA = new ScriptedRunner(w.t.pool, new PostgresSessionRecordStore(w.t.pool));
    const workerA = w.worker({ runner: runnerA, workerId: 'A' });
    runnerA.then(async (c) => {
      await c.record({ type: 'assistant', text: 'the secret word is tangerine' });
      c.write('film/film.js', 'scene one');
      await c.modelCall(2_000);
      return { kind: 'out_of_credits' };
    });
    await w.send(projectId, creatorId, { kind: 'idea', text: 'remember a word', wants: 'video' });
    await workerA.runOnce();
    expect((await projectState(w.t.pool, { projectId, creatorId })).status).toBe('paused_no_credits');
    const workA = `${w.root}/work-A`;
    expect(fs.readdirSync(workA).flatMap((p) => fs.readdirSync(`${workA}/${p}`))).toEqual([]); // nothing left on A's disk

    await addCredits(w.t.pool, creatorId, 50);
    await w.send(projectId, creatorId, { kind: 'resume' });

    const runnerB = new ScriptedRunner(w.t.pool, new PostgresSessionRecordStore(w.t.pool));
    const workerB = w.worker({ runner: runnerB, workerId: 'B' });
    let recalled = '';
    runnerB.then((c) => {
      recalled = (c.history as { text?: string }[]).find((e) => e.text?.includes('secret word'))?.text ?? '';
      return { kind: 'question', text: 'carry on?' };
    });
    expect(await workerB.runOnce()).toMatchObject({ outcome: 'question' });
    expect(recalled).toBe('the secret word is tangerine');
    const seenB = runnerB.seen[0];
    const sessionA = (await w.t.pool.query(`select session_id_out from project_turns where project_id = $1 and worker = 'A'`, [projectId])).rows[0].session_id_out;
    expect(sessionA).toBeTruthy();
    expect(seenB.input.sessionId).toBe(sessionA);
    expect(seenB.input.input).toEqual({ kind: 'resume' });
    expect(seenB.files['film/film.js']).toBe('scene one');
  });

  it('entries written twice (an SDK retry) are kept once; load gives them in order; an unknown session loads as null', async () => {
    const { creatorId } = await creatorWithCredits(w.t.pool, 1);
    const { projectId } = await createProject(w.t.pool, { creatorId });
    const store = new PostgresSessionRecordStore(w.t.pool);
    await store.append(projectId, 's1', [{ uuid: 'a', n: 1 }, { uuid: 'b', n: 2 }]);
    await store.append(projectId, 's1', [{ uuid: 'b', n: 2 }, { uuid: 'c', n: 3 }, { n: 4 }]);
    expect(await store.load(projectId, 's1')).toEqual([{ uuid: 'a', n: 1 }, { uuid: 'b', n: 2 }, { uuid: 'c', n: 3 }, { n: 4 }]);
    expect(await store.load(projectId, 's2')).toBeNull();
  });

  it('a failed write of the record raises an alert, marks the record incomplete, and the agent goes on', async () => {
    const { creatorId } = await creatorWithCredits(w.t.pool, 10);
    const { projectId } = await createProject(w.t.pool, { creatorId });
    // The record's table refuses this project's writes, as an outage would.
    await w.t.pool.query(`
      create function pg_temp_fail() returns trigger language plpgsql as $$ begin raise exception 'storage unavailable'; end $$;
      create trigger fail_${projectId.replace(/-/g, '')} before insert on project_session_entries for each row
        when (new.project_id = '${projectId}') execute function pg_temp_fail();`);
    const alertsBefore = (await w.t.pool.query(`select count(*)::int as n from alerts where kind = 'session_record_write_failed'`)).rows[0].n;
    const failuresBefore = w.runner.recordFailures;
    w.runner.then(async (c) => {
      await c.record({ type: 'assistant', text: 'working' });
      c.write('film/film.js', 'made anyway');
      return { kind: 'question', text: 'still here' };
    });
    await w.send(projectId, creatorId, { kind: 'idea', text: 'x', wants: 'video' });
    expect(await w.worker().runOnce()).toMatchObject({ outcome: 'question' });
    expect(w.runner.recordFailures - failuresBefore).toBe(3);

    const alerts = (await w.t.pool.query(`select detail from alerts where kind = 'session_record_write_failed' order by id`)).rows.slice(alertsBefore);
    expect(alerts).toHaveLength(3);
    expect(alerts[0].detail).toMatchObject({ projectId, entriesLost: 1 });
    const s = (await w.t.pool.query(`select incomplete, write_failures from project_sessions where project_id = $1`, [projectId])).rows[0];
    expect(s).toEqual({ incomplete: true, write_failures: 3 });
    const st = await projectState(w.t.pool, { projectId, creatorId });
    expect(st.lastOutcome).toEqual({ kind: 'question', text: 'still here' });
    expect(st.latestCodeVersion).toBe(1);
    await w.t.pool.query(`drop trigger fail_${projectId.replace(/-/g, '')} on project_session_entries; drop function pg_temp_fail();`);
  });
});
