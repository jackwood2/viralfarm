// A worker in its own process, for the tests that kill one (tests/req-tech-75.spec.ts, req-prod-64.spec.ts).
// Run with tsx; its one argument is a JSON object (below). It claims one project and runs one turn whose
// script writes the film, charges a model call, saves, charges another, writes more, prints READY, and then
// waits for ever: the test kills the process with SIGKILL, so nothing after READY is ever written.
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { chargeUpfront, returnCharge } from '../../lib/credits';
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
  /** After the save: a voice charge of this price (US$ millionths) that is then returned (a voice request that failed). */
  voiceReturnedAfterSave?: number;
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
  if (cfg.voiceReturnedAfterSave) {
    const { rows } = await pool.query(`select creator_id, id from projects where lease_holder = $1`, [cfg.workerId]);
    const v = await chargeUpfront(pool, { creatorId: rows[0].creator_id, projectId: rows[0].id, kind: 'voice', providerCostUsdMicros: cfg.voiceReturnedAfterSave, idempotencyKey: `voice:${randomUUID()}` }, { env: cfg.env });
    if (!v.ok) throw new Error('the voice charge was refused');
    await returnCharge(pool, { entryId: v.entry.id });
  }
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
