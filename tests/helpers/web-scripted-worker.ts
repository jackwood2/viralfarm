// For the web tests that need a turn the dry model cannot give (one that stays running, one that fails on our side):
// the child worker is stopped and, in the test's process, the SAME parts of tools/worker/run-worker.ts are run with a
// scripted runner: its screening service (allowing everything) on the port the app calls, lib/projects' ProjectWorker,
// its StoppableRunner and its LISTEN for stop requests. close() puts the dry child worker back.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type http from 'node:http';
import type pg from 'pg';
import { FfmpegMedia, LocalDirProjectStore, PostgresSessionRecordStore, ProjectWorker, type Runner } from '../../lib/projects';
import { listenForStops, screeningServer, servicePool, StoppableRunner } from '../../tools/worker/run-worker';
import { SETTINGS, type WebApp } from './web-app';

export interface ScriptedWorker {
  pool: pg.Pool;
  sessions: PostgresSessionRecordStore;
  close(): Promise<void>;
}

export async function scriptedWorker(h: WebApp, makeRunner: (sessions: PostgresSessionRecordStore) => Runner): Promise<ScriptedWorker> {
  await h.stopWorker();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-web-scripted-'));
  const server: http.Server = screeningServer({ screen: async () => ({ allowed: true }) }, h.env.SCREENING_SECRET, dir);
  await new Promise<void>((r) => server.listen(Number(new URL(h.env.SCREENING_URL).port), '127.0.0.1', () => r()));
  const pool = servicePool(h.appDbUrl, 8);
  const sessions = new PostgresSessionRecordStore(pool);
  const runner = new StoppableRunner(makeRunner(sessions));
  const ac = new AbortController();
  const listening = listenForStops(h.appDbUrl, runner, ac.signal);
  const worker = new ProjectWorker({
    pool, store: new LocalDirProjectStore(h.storeDir), runner, sessions, workRoot: path.join(dir, 'work'), workerId: 'web-test-scripted',
    frames: new FfmpegMedia(), env: SETTINGS,
  });
  const loop = worker.loop({ signal: ac.signal, idleMs: 150 });
  await new Promise((r) => setTimeout(r, 300)); // the LISTEN is in place
  return {
    pool, sessions,
    async close() {
      ac.abort();
      await Promise.race([Promise.all([loop, listening]), new Promise((r) => setTimeout(r, 5000))]);
      await new Promise<void>((r) => server.close(() => r()));
      await pool.end();
      fs.rmSync(dir, { recursive: true, force: true });
      await h.startWorker();
    },
  };
}
