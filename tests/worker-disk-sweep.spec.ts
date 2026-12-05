// Chaos finding 4: a crashed turn left its workspace and the Agent SDK's scratch folder on the worker's disk for ever.
// tools/worker/sweep-disk.ts removes, at the worker's start and on a schedule, what no live turn holds; never a live one.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createProject, LocalDirProjectStore, PostgresSessionRecordStore, ProjectWorker, sendInput } from '../lib/projects';
import { sweepWorkerDisk, diskSweepEveryMs } from '../tools/worker/sweep-disk';
import { createLedgerTestDb, type LedgerTestDb } from './helpers/ledger-db';
import { creatorWithCredits, PROJECT_ENV, ScriptedRunner, StandInScreener, standInFrames, tempDir } from './helpers/projects-fakes';

let t: LedgerTestDb;
let root: string;
beforeAll(async () => { t = await createLedgerTestDb('vf_disk_sweep', { poolSize: 10 }); root = tempDir('vf-disk-sweep'); }, 60_000);
afterAll(async () => { await t?.drop(); fs.rmSync(root, { recursive: true, force: true }); });

async function openTurn(workerId: string, dataDir: string): Promise<{ projectId: string; turnId: string; dir: string }> {
  const env = { ...PROJECT_ENV, PROJECT_LEASE_MS: '60000' };
  const store = new LocalDirProjectStore(path.join(root, 'store'));
  const sessions = new PostgresSessionRecordStore(t.pool);
  const { creatorId } = await creatorWithCredits(t.pool, 5);
  const { projectId } = await createProject(t.pool, { creatorId });
  await sendInput({ db: t.pool, store, screener: new StandInScreener(t.pool), env }, { projectId, creatorId, input: { kind: 'idea', text: 'x', wants: 'video' } });
  const w = new ProjectWorker({ pool: t.pool, store, runner: new ScriptedRunner(t.pool, sessions, env), sessions, workRoot: path.join(dataDir, 'work'), workerId, frames: standInFrames, env });
  const c = await (w as unknown as { claim: () => Promise<{ claim: { projectId: string; turnId: string } }> }).claim();
  const dir = path.join(dataDir, 'work', c.claim.projectId, c.claim.turnId);
  fs.mkdirSync(path.join(dir, 'workspace'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'workspace', 'film.js'), '// left');
  return { projectId: c.claim.projectId, turnId: c.claim.turnId, dir };
}

describe('the worker\'s disk: what crashed turns left is removed, never what a live turn holds', () => {
  it('removes the workspace of a dead worker\'s turn and of an ended turn, and scratch no program uses; keeps a live turn\'s and a scratch folder in use', async () => {
    const dataDir = path.join(root, 'data');
    const dead = await openTurn(`worker-${os.hostname()}-999999`, dataDir);   // a pid that is not running
    const live = await openTurn(`worker-${os.hostname()}-${process.pid}`, dataDir); // this process: live, lease live
    const ended = await openTurn(`worker-${os.hostname()}-${process.pid}`, dataDir);
    await t.pool.query(`update project_turns set ended_at = now(), outcome = 'question', cost_usd_micros = 0, micro_credits = 0 where id = $1`, [ended.turnId]);
    const scratch = path.join(dataDir, 'scratch');
    fs.mkdirSync(path.join(scratch, 'viralfarm-turn-left'), { recursive: true });
    fs.mkdirSync(path.join(scratch, 'viralfarm-turn-used'), { recursive: true });
    fs.mkdirSync(path.join(scratch, 'screen-left'), { recursive: true });
    const p = spawn('sleep', ['30'], { env: { PATH: process.env.PATH, HOME: path.join(scratch, 'viralfarm-turn-used') }, stdio: 'ignore' });
    try {
      await new Promise((r) => setTimeout(r, 200));
      const r = await sweepWorkerDisk({ pool: t.pool, dataDir, minAgeMs: 0 });
      expect(fs.existsSync(dead.dir)).toBe(false);
      expect(fs.existsSync(ended.dir)).toBe(false);
      expect(fs.existsSync(live.dir)).toBe(true);
      expect(fs.existsSync(path.join(scratch, 'viralfarm-turn-left'))).toBe(false);
      expect(fs.existsSync(path.join(scratch, 'screen-left'))).toBe(false);
      expect(fs.existsSync(path.join(scratch, 'viralfarm-turn-used'))).toBe(true);
      expect(r.removed.length).toBe(4);
      // on the schedule (minAgeMs 60 s) a scratch folder just made is kept even with no program in it yet
      fs.mkdirSync(path.join(scratch, 'viralfarm-turn-new'));
      await sweepWorkerDisk({ pool: t.pool, dataDir });
      expect(fs.existsSync(path.join(scratch, 'viralfarm-turn-new'))).toBe(true);
      expect(fs.existsSync(live.dir)).toBe(true);
    } finally {
      p.kill('SIGKILL');
    }
  });

  it('a live turn of another worker whose lease runs out is removed (it was taken up elsewhere)', async () => {
    const dataDir = path.join(root, 'data2');
    const other = await openTurn('worker-elsewhere-123', dataDir);
    expect((await sweepWorkerDisk({ pool: t.pool, dataDir, minAgeMs: 0 })).removed).toEqual([]);
    await t.pool.query(`update projects set lease_expires_at = now() - interval '1 second' where id = $1`, [other.projectId]);
    await sweepWorkerDisk({ pool: t.pool, dataDir, minAgeMs: 0 });
    expect(fs.existsSync(other.dir)).toBe(false);
  });

  it('WORKER_DISK_SWEEP_SECONDS', () => {
    expect(diskSweepEveryMs({})).toBe(60_000);
    expect(diskSweepEveryMs({ WORKER_DISK_SWEEP_SECONDS: '10' })).toBe(10_000);
    expect(() => diskSweepEveryMs({ WORKER_DISK_SWEEP_SECONDS: '1' })).toThrow();
  });
});
