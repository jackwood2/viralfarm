// A worker in its own process, for the tests that kill one (tests/req-tech-75.spec.ts, req-prod-64.spec.ts).
// Run with tsx; its one argument is a JSON object (below). It claims one project and runs one turn whose
// script writes the film, charges a model call, saves, charges another, writes more, prints READY, and then
// waits for ever: the test kills the process with SIGKILL, so nothing after READY is ever written.
import pg from 'pg';
import { LocalDirProjectStore, PostgresSessionRecordStore, ProjectWorker } from '../../lib/projects';
import { ScriptedRunner, standInFrames } from './projects-fakes';

interface ChildConfig {
  dbUrl: string;
  storeRoot: string;
  workRoot: string;
  workerId: string;
  env: Record<string, string>;
  costBeforeSave: number;
  costAfterSave: number;
}

const cfg = JSON.parse(process.argv[2]) as ChildConfig;
const pool = new pg.Pool({ connectionString: cfg.dbUrl, max: 4 });
const sessions = new PostgresSessionRecordStore(pool);
const runner = new ScriptedRunner(pool, sessions, cfg.env).then(async (c) => {
  c.write('film/film.js', 'saved before the crash');
  await c.record({ type: 'assistant', text: 'I wrote scene one' });
  await c.modelCall(cfg.costBeforeSave);
  await c.save('scene one');
  await c.modelCall(cfg.costAfterSave);
  c.write('film/film.js', 'written after the save, lost with the worker');
  process.stdout.write('READY\n');
  await new Promise(() => {});
  return { kind: 'question', text: 'never reached' };
});
const worker = new ProjectWorker({
  pool, store: new LocalDirProjectStore(cfg.storeRoot), runner, sessions,
  workRoot: cfg.workRoot, workerId: cfg.workerId, frames: standInFrames, env: cfg.env,
});
void worker.runOnce();
