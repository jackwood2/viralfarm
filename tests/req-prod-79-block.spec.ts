// REQ-PROD-79 as amended (decision 121): a person on the team can BLOCK an account, stating a reason: a blocked creator
// can sign in and see their projects and balance but cannot start or continue work or buy anything, work in progress is
// stopped, nothing is taken from their balance, and unblocking restores everything; both actions are recorded.
//
// This file: lib/projects' blockCreator / unblockCreator, the database's guard, the worker's claim (the back end). The
// team's page and the web routes (the block form, buying refused, the creator's note): tests/req-prod-79.spec.ts.
// The agent is a stand-in runner; a throwaway Postgres; test values only.
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { balance, charge } from '../lib/credits';
import {
  BLOCKED_MESSAGE, blockCreator, blockState, createProject, ProjectWorker, requestRemake, unblockCreator,
  type Runner, type RunTurnInput, type RunTurnResult,
} from '../lib/projects';
import { creatorWithCredits, PROJECT_ENV, projectWorld, standInFrames, type ProjectWorld } from './helpers/projects-fakes';

let w: ProjectWorld;
let owner: pg.Client;
beforeAll(async () => {
  w = await projectWorld('p79block');
  owner = new pg.Client({ connectionString: w.t.url });
  await owner.connect();
}, 60_000);
afterAll(async () => { await owner?.end(); await w?.drop(); });

const TEAM = { userId: randomUUID(), email: 'team@example.com' };
const until = async (f: () => Promise<boolean> | boolean, ms = 15_000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await f()) return; await new Promise((r) => setTimeout(r, 25)); }
  throw new Error('timed out');
};
const statusOf = async (id: string) => (await w.t.pool.query(`select status from projects where id = $1`, [id])).rows[0].status as string;

/** A runner whose turn charges once, then waits until it is stopped. */
function waitingRunner(): Runner & { started: number } {
  const r = {
    started: 0,
    async runTurn(input: RunTurnInput): Promise<RunTurnResult> {
      const sessionId = input.sessionId ?? randomUUID();
      fs.mkdirSync(path.join(input.workspaceDir, 'film'), { recursive: true });
      await charge(w.t.pool, { creatorId: input.creatorId, projectId: input.projectId, kind: 'model', providerCostUsdMicros: 1000, idempotencyKey: `m-${input.turnId}` }, { env: PROJECT_ENV });
      r.started++;
      await new Promise<void>((resolve) => { if (input.signal.aborted) resolve(); else input.signal.addEventListener('abort', () => resolve(), { once: true }); });
      return { sessionId, outcome: { kind: 'failed', reason: 'aborted', ours: true }, savePoints: 0 };
    },
  };
  return r;
}

function workerWith(runner: Runner): ProjectWorker {
  const workerId = `w-${randomUUID().slice(0, 8)}`;
  return new ProjectWorker({
    pool: w.t.pool, store: w.store, runner, sessions: w.sessions, workRoot: path.join(w.root, `work-${workerId}`), workerId,
    frames: standInFrames, env: PROJECT_ENV, renderer: null, stopPollMs: 50,
  });
}

describe('REQ-PROD-79: blocking an account', () => {
  it('stops work in progress (queued taken off, running stopped), takes nothing, refuses new work everywhere; unblocking restores', async () => {
    const { creatorId } = await creatorWithCredits(w.t.pool, 1000);
    const { projectId: running } = await createProject(w.t.pool, { creatorId, title: 'running' });
    const { projectId: queued } = await createProject(w.t.pool, { creatorId, title: 'queued' });
    const runner = waitingRunner();
    const worker = workerWith(runner);
    expect((await w.send(running, creatorId, { kind: 'idea', text: 'a cat', wants: 'video' })).ok).toBe(true);
    const turn = worker.runOnce();
    await until(() => runner.started === 1);
    expect((await w.send(queued, creatorId, { kind: 'idea', text: 'a dog', wants: 'video' })).ok).toBe(true);
    expect(await statusOf(queued)).toBe('queued');
    const before = await balance(w.t.pool, creatorId, { env: PROJECT_ENV });
    const entriesBefore = Number((await w.t.pool.query(`select count(*) from credit_entries where creator_id = $1`, [creatorId])).rows[0].count);

    const r = await blockCreator(w.t.pool, { creatorId, reason: 'payment dispute under review', by: TEAM });
    expect(r).toEqual({ already: false, unqueued: [queued], stopping: [running] });
    expect(await statusOf(queued)).toBe('awaiting_input');
    await turn; // the running turn sees its stop request and ends
    expect(await statusOf(running)).toBe('awaiting_input');
    const t = (await w.t.pool.query(`select outcome from project_turns where project_id = $1 order by started_at desc limit 1`, [running])).rows[0];
    expect(t.outcome).toBe('stopped');
    // Nothing taken by the block itself: no entry written, the balance as it was.
    expect(Number((await w.t.pool.query(`select count(*) from credit_entries where creator_id = $1`, [creatorId])).rows[0].count)).toBe(entriesBefore);
    expect(await balance(w.t.pool, creatorId, { env: PROJECT_ENV })).toBe(before);
    expect((await blockState(w.t.pool, creatorId))).toMatchObject({ blocked: true, last: { action: 'block', reason: 'payment dispute under review', by: 'team@example.com' } });
    expect((await blockCreator(w.t.pool, { creatorId, reason: 'again', by: TEAM })).already).toBe(true);

    // Refused: a send (before any screening: no screening charge), a resume, a re-make.
    const screenedBefore = Number((await w.t.pool.query(`select count(*) from credit_entries where creator_id = $1 and kind = 'screening'`, [creatorId])).rows[0].count);
    await expect(w.send(queued, creatorId, { kind: 'idea', text: 'again', wants: 'video' })).rejects.toMatchObject({ code: 'not_allowed', message: BLOCKED_MESSAGE });
    await expect(w.send(running, creatorId, { kind: 'resume' })).rejects.toMatchObject({ code: 'not_allowed' });
    await expect(requestRemake({ db: w.t.pool }, { projectId: running, creatorId, version: 1 })).rejects.toMatchObject({ code: 'not_allowed' });
    expect(Number((await w.t.pool.query(`select count(*) from credit_entries where creator_id = $1 and kind = 'screening'`, [creatorId])).rows[0].count)).toBe(screenedBefore);

    // The database refuses, whoever writes, to queue or claim a blocked creator's project.
    const inputId = (await w.t.pool.query(`select id from project_inputs where project_id = $1 limit 1`, [queued])).rows[0].id;
    await expect(w.t.pool.query(`update projects set status = 'queued', queued_at = now(), work_input_id = $2 where id = $1`, [queued, inputId])).rejects.toMatchObject({ code: '42501' });

    // A queued project of the blocked creator (written around the guard) is never claimed; another creator's is.
    await owner.query('begin');
    await owner.query(`set local session_replication_role = replica`);
    await owner.query(`update projects set status = 'queued', queued_at = now() - interval '1 hour', work_input_id = $2 where id = $1`, [queued, inputId]);
    await owner.query('commit');
    const other = await creatorWithCredits(w.t.pool, 1000);
    const { projectId: otherProject } = await createProject(w.t.pool, { creatorId: other.creatorId, title: 'other' });
    expect((await w.send(otherProject, other.creatorId, { kind: 'idea', text: 'a fish', wants: 'video' })).ok).toBe(true);
    const second = waitingRunner();
    const worker2 = workerWith(second);
    const ran = worker2.runOnce();
    await until(() => second.started === 1);
    expect(await statusOf(otherProject)).toBe('running');
    expect(await statusOf(queued)).toBe('queued'); // skipped, not claimed
    await w.t.pool.query(`insert into project_stop_requests (project_id, turn_id, creator_id) select project_id, id, creator_id from project_turns where project_id = $1 and ended_at is null`, [otherProject]);
    await ran;

    // Unblocking: both actions recorded; the creator may send again, and the queued work is claimed once more.
    expect(await unblockCreator(w.t.pool, { creatorId, reason: 'dispute settled', by: TEAM })).toBe(true);
    expect(await unblockCreator(w.t.pool, { creatorId, reason: 'twice', by: TEAM })).toBe(false);
    const log = await w.t.pool.query(`select action, reason, actor_user_id, actor_email from creator_blocks where creator_id = $1 order by id`, [creatorId]);
    expect(log.rows).toEqual([
      { action: 'block', reason: 'payment dispute under review', actor_user_id: TEAM.userId, actor_email: TEAM.email },
      { action: 'unblock', reason: 'dispute settled', actor_user_id: TEAM.userId, actor_email: TEAM.email },
    ]);
    const third = waitingRunner();
    const worker3 = workerWith(third);
    const ran3 = worker3.runOnce();
    await until(() => third.started === 1);
    expect(await statusOf(queued)).toBe('running');
    await w.t.pool.query(`insert into project_stop_requests (project_id, turn_id, creator_id) select project_id, id, creator_id from project_turns where project_id = $1 and ended_at is null`, [queued]);
    await ran3;
    expect((await w.send(running, creatorId, { kind: 'answer', text: 'yes', wants: 'video' })).ok).toBe(true);
    // The append-only record: no change, no deletion.
    await expect(w.t.pool.query(`delete from creator_blocks where creator_id = $1`, [creatorId])).rejects.toMatchObject({ code: '42501' });
  }, 90_000);

  it('the block and the reason are required and checked; an unknown creator is not found', async () => {
    const { creatorId } = await creatorWithCredits(w.t.pool, 10);
    await expect(blockCreator(w.t.pool, { creatorId, reason: ' x ', by: TEAM })).rejects.toMatchObject({ code: 'invalid' });
    await expect(blockCreator(w.t.pool, { creatorId: randomUUID(), reason: 'no such account', by: TEAM })).rejects.toMatchObject({ code: 'not_found' });
  });
});
