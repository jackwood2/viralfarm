// Chaos finding 3 (model-hang-one-creator): each worker ran ONE turn at a time, so two stuck projects of one creator held
// both workers and every other creator's work waited. Now a worker runs up to WORKER_MAX_TURNS turns at once, and at
// most CREATOR_MAX_RUNNING_TURNS turns of one creator are in progress across every worker, so other creators' work is
// always taken (lib/projects/concurrency.ts, ProjectWorker.loop and its claim).
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createProject, LocalDirProjectStore, PostgresSessionRecordStore, ProjectWorker, sendInput } from '../lib/projects';
import { readWorkerRunSettings } from '../lib/projects/concurrency';
import { createLedgerTestDb, type LedgerTestDb } from './helpers/ledger-db';
import { creatorWithCredits, PROJECT_ENV, ScriptedRunner, StandInScreener, standInFrames, tempDir } from './helpers/projects-fakes';

let t: LedgerTestDb;
let root: string;
beforeAll(async () => { t = await createLedgerTestDb('vf_worker_conc', { poolSize: 30 }); root = tempDir('vf-worker-conc'); }, 60_000);
afterAll(async () => { await t?.drop(); if (root) fs.rmSync(root, { recursive: true, force: true }); });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('one creator\'s stuck work cannot hold every worker', () => {
  it('the settings: defaults (placeholders) and refusals', () => {
    expect(readWorkerRunSettings({})).toEqual({ maxTurns: 4, creatorMaxRunningTurns: 2, recordFlushMs: 20_000 });
    expect(readWorkerRunSettings({ WORKER_MAX_TURNS: '8', CREATOR_MAX_RUNNING_TURNS: '1' })).toMatchObject({ maxTurns: 8, creatorMaxRunningTurns: 1 });
    expect(() => readWorkerRunSettings({ WORKER_MAX_TURNS: '0' })).toThrow(/WORKER_MAX_TURNS/);
    expect(() => readWorkerRunSettings({ CREATOR_MAX_RUNNING_TURNS: 'two' })).toThrow(/CREATOR_MAX_RUNNING_TURNS/);
  });

  it('two workers; creator A\'s three projects hang; A holds at most 2 places across both workers; creators B and C get theirs done meanwhile', async () => {
    const env = { ...PROJECT_ENV, PROJECT_LEASE_MS: '20000', WORKER_MAX_TURNS: '2', CREATOR_MAX_RUNNING_TURNS: '2' };
    const store = new LocalDirProjectStore(path.join(root, 'store'));
    const sessions = new PostgresSessionRecordStore(t.pool);
    const screener = new StandInScreener(t.pool);
    const a = await creatorWithCredits(t.pool, 10);
    const b = await creatorWithCredits(t.pool, 10);
    const c = await creatorWithCredits(t.pool, 10);
    const make = async (creatorId: string, n: number) => {
      const ids: string[] = [];
      for (let i = 0; i < n; i++) {
        const { projectId } = await createProject(t.pool, { creatorId });
        expect(await sendInput({ db: t.pool, store, screener, env }, { projectId, creatorId, input: { kind: 'idea', text: `idea ${i}`, wants: 'video' } })).toMatchObject({ ok: true });
        ids.push(projectId);
      }
      return ids;
    };
    const aProjects = await make(a.creatorId, 3);
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const inProgressA = new Set<string>();
    let mostA = 0;
    const script = async (ctx: { input: { creatorId: string; projectId: string } }) => {
      if (ctx.input.creatorId === a.creatorId) {
        inProgressA.add(ctx.input.projectId);
        mostA = Math.max(mostA, inProgressA.size);
        await gate; // A's model hangs
        inProgressA.delete(ctx.input.projectId);
      }
      return { kind: 'question' as const, text: 'which?' };
    };
    const runners = [new ScriptedRunner(t.pool, sessions, env), new ScriptedRunner(t.pool, sessions, env)];
    for (const r of runners) r.then(...Array.from({ length: 12 }, () => script));
    const workers = runners.map((runner, i) => new ProjectWorker({ pool: t.pool, store, runner, sessions, workRoot: path.join(root, `w${i}`), workerId: `w${i}`, frames: standInFrames, env }));
    const stop = new AbortController();
    const loops = workers.map((w) => w.loop({ signal: stop.signal, idleMs: 50 }));
    await sleep(800);
    // B and C send after A's work is stuck
    const others = [...await make(b.creatorId, 1), ...await make(c.creatorId, 1)];
    const t0 = Date.now();
    const statusOf = async (ids: string[]) => (await t.pool.query(`select status from projects where id = any($1::uuid[])`, [ids])).rows.map((r) => r.status);
    while (Date.now() - t0 < 10_000 && (await statusOf(others)).some((s) => s !== 'awaiting_input')) await sleep(100);
    expect(await statusOf(others)).toEqual(['awaiting_input', 'awaiting_input']);
    expect(mostA).toBe(2);
    const aStatus = await statusOf(aProjects);
    expect(aStatus.filter((s) => s === 'running')).toHaveLength(2);
    expect(aStatus.filter((s) => s === 'queued')).toHaveLength(1);
    release();
    // A's third project is taken once a place of A's is free; then every project waits for its creator
    for (let i = 0; i < 100 && (await statusOf(aProjects)).some((x) => x !== 'awaiting_input'); i++) await sleep(100);
    expect(await statusOf(aProjects)).toEqual(['awaiting_input', 'awaiting_input', 'awaiting_input']);
    stop.abort();
    await Promise.all(loops);
    // the loop ends only once its turns have ended
    expect(workers.every((w) => w.turnsRunning === 0)).toBe(true);
  }, 60_000);

  it('a worker runs several turns at once (WORKER_MAX_TURNS), not one', async () => {
    const env = { ...PROJECT_ENV, PROJECT_LEASE_MS: '20000', WORKER_MAX_TURNS: '3', CREATOR_MAX_RUNNING_TURNS: '5' };
    const store = new LocalDirProjectStore(path.join(root, 'store2'));
    const sessions = new PostgresSessionRecordStore(t.pool);
    const screener = new StandInScreener(t.pool);
    const ids: string[] = [];
    for (let i = 0; i < 4; i++) {
      const { creatorId } = await creatorWithCredits(t.pool, 10);
      const { projectId } = await createProject(t.pool, { creatorId });
      await sendInput({ db: t.pool, store, screener, env }, { projectId, creatorId, input: { kind: 'idea', text: 'x', wants: 'video' } });
      ids.push(projectId);
    }
    let now = 0, most = 0;
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const runner = new ScriptedRunner(t.pool, sessions, env).then(...Array.from({ length: 4 }, () => async () => { now++; most = Math.max(most, now); await gate; now--; return { kind: 'question' as const, text: 'q' }; }));
    const w = new ProjectWorker({ pool: t.pool, store, runner, sessions, workRoot: path.join(root, 'w-many'), workerId: 'many', frames: standInFrames, env });
    const stop = new AbortController();
    const loop = w.loop({ signal: stop.signal, idleMs: 50 });
    await sleep(1000);
    expect(most).toBe(3);
    expect(w.turnsRunning).toBe(3);
    release();
    const done = async () => (await t.pool.query(`select count(*)::int as n from projects where id = any($1::uuid[]) and status = 'awaiting_input'`, [ids])).rows[0].n;
    for (let i = 0; i < 100 && (await done()) < 4; i++) await sleep(100);
    stop.abort();
    await loop;
    expect(await done()).toBe(4);
  }, 60_000);
});
