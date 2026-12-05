// For the web tests that need a turn the dry model cannot give (one that stays running, one that fails on our side):
// the child worker is stopped and, in the test's process, the SAME parts of tools/worker/run-worker.ts are run with a
// scripted runner: its screening service (allowing everything) on the port the app calls, lib/db's servicePool and
// lib/projects' ProjectWorker (which sees a creator's stop request itself). close() puts the dry child worker back.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type http from 'node:http';
import type pg from 'pg';
import { FfmpegMedia, LocalDirProjectStore, PostgresSessionRecordStore, ProjectWorker, type Runner, type VersionRenderer } from '../../lib/projects';
import { servicePool } from '../../lib/db';
import { screeningServer } from '../../tools/worker/run-worker';
import { SETTINGS, type WebApp } from './web-app';

export interface ScriptedWorker {
  pool: pg.Pool;
  sessions: PostgresSessionRecordStore;
  close(): Promise<void>;
}

/** `renderer`: the render tool for remakes (REQ-PROD-69), as the real worker passes its own. */
export async function scriptedWorker(h: WebApp, makeRunner: (sessions: PostgresSessionRecordStore) => Runner, o: { renderer?: VersionRenderer } = {}): Promise<ScriptedWorker> {
  await h.stopWorker();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-web-scripted-'));
  const server: http.Server = screeningServer({ screen: async () => ({ allowed: true }) }, h.env.SCREENING_SECRET, dir);
  await new Promise<void>((r) => server.listen(Number(new URL(h.env.SCREENING_URL).port), '127.0.0.1', () => r()));
  const pool = servicePool(h.appDbUrl, { max: 8 });
  const sessions = new PostgresSessionRecordStore(pool);
  const runner = makeRunner(sessions);
  const ac = new AbortController();
  const worker = new ProjectWorker({
    pool, store: new LocalDirProjectStore(h.storeDir), runner, sessions, workRoot: path.join(dir, 'work'), workerId: 'web-test-scripted',
    frames: new FfmpegMedia(), env: SETTINGS, renderer: o.renderer ?? null,
  });
  const loop = worker.loop({ signal: ac.signal, idleMs: 150 });
  return {
    pool, sessions,
    async close() {
      ac.abort();
      await Promise.race([loop, new Promise((r) => setTimeout(r, 5000))]);
      await new Promise<void>((r) => server.close(() => r()));
      await pool.end();
      fs.rmSync(dir, { recursive: true, force: true });
      await h.startWorker();
    },
  };
}
