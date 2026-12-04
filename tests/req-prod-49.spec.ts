// REQ-PROD-49: a video is a job moving through saved stages: screen -> timeline -> [approval, manual
// only] -> scene code -> voice -> render -> check. Each stage saves its result. If a worker dies, the
// job is handed to a fresh worker and resumes from the last saved stage; finished stages are not
// redone (nor charged again). Library level: fake workers, real database connections.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createLedgerTestDb, makeCreator, type LedgerTestDb } from './helpers/ledger-db';
import { FakeClock, jobsTestConfig, newJob, workerStep, type WorkerLog, WORKER_STAGES } from './helpers/jobs-db';
import { readJob, approveTimeline, STAGES } from '../lib/jobs';

let t: LedgerTestDb;
beforeAll(async () => (t = await createLedgerTestDb('prod49')));
afterAll(async () => t?.drop());

const config = jobsTestConfig({ leaseSeconds: 60, maxConcurrentJobs: 2 });

describe('REQ-PROD-49 a job resumes after a worker dies', () => {
  it('the stages, in order', () => {
    expect(STAGES).toEqual(['screen', 'timeline', 'approval', 'scene_code', 'voice', 'render', 'check']);
  });

  for (const dieAt of ['timeline', 'voice', 'render', 'check'] as const) {
    it(`killing the worker at ${dieAt}: a fresh worker resumes there, finished stages are not redone or charged again`, async () => {
      const clock = new FakeClock();
      const C = await makeCreator(t.pool, { manualCap: 10_000 });
      const job = await newJob(t.pool, C.channelIds[0], clock, { flow: 'manual' });
      const log: WorkerLog = { ran: [] };

      // Worker 1 runs on its own connection and dies at `dieAt`: its connection goes, the lease is left to run out.
      const conn1 = await t.connect();
      let died = false;
      for (let i = 0; i < 10 && !died; i++) {
        const j = await readJob(t.pool, job.id);
        if (j!.state === 'waiting_approval') {
          await approveTimeline(t.pool, { jobId: job.id, approvedTimelineRef: 'approved.json', creatorId: C.creatorId });
          continue;
        }
        const { claim } = await workerStep(conn1, {
          workerId: 'worker-1', clock, config, onlyJobId: job.id, log, worstCaseCredits: 30,
          behaviour: (stage) => (stage === dieAt ? { do: 'die', connection: conn1 } : { do: 'finish', costCredits: 10 }),
        });
        if (claim?.stage === dieAt) died = true;
        clock.advance(5);
      }
      expect(died).toBe(true);
      const atDeath = await readJob(t.pool, job.id);
      expect(atDeath).toMatchObject({ state: 'running', stage: dieAt, leaseHolder: 'worker-1' });

      // Nothing happens until the lease runs out.
      expect((await workerStep(t.pool, { workerId: 'worker-2', clock, config, onlyJobId: job.id, behaviour: () => ({ do: 'finish' }) })).claim).toBeNull();
      clock.advance(61);

      // A fresh worker picks it up at the first unfinished stage and takes it to the end.
      for (let i = 0; i < 10; i++) {
        const j = await readJob(t.pool, job.id);
        if (j!.state === 'waiting_approval') {
          await approveTimeline(t.pool, { jobId: job.id, approvedTimelineRef: 'approved.json', creatorId: C.creatorId });
          continue;
        }
        const { claim } = await workerStep(t.pool, {
          workerId: 'worker-2', clock, config, onlyJobId: job.id, log, worstCaseCredits: 30,
          behaviour: () => ({ do: 'finish', costCredits: 10 }),
        });
        if (!claim) break;
      }

      const end = await readJob(t.pool, job.id);
      expect(end).toMatchObject({ state: 'done', stage: null });
      // Every stage's result is saved.
      for (const s of WORKER_STAGES) expect(end!.results[s], s).toBeDefined();
      expect(end!.results[dieAt]).toMatchObject({ attempt: 2 });

      // What ran: every stage once, except the one where worker 1 died, which ran twice (once each worker).
      const runs = (s: string) => log.ran.filter((r) => r.stage === s);
      for (const s of WORKER_STAGES) {
        expect(runs(s).length, s).toBe(s === dieAt ? 2 : 1);
      }
      const resumedAt = log.ran.find((r) => r.attempt === 2);
      expect(resumedAt?.stage).toBe(dieAt);
      const firstOfWorker2 = log.ran.findIndex((r) => r.stage === dieAt && r.attempt === 2);
      expect(log.ran.slice(firstOfWorker2).map((r) => r.stage)).toEqual(WORKER_STAGES.slice(WORKER_STAGES.indexOf(dieAt)));

      // Charged once per charged stage; screening never charged (REQ-PROD-53), its cost logged as ViralFarm's.
      const entries = await t.pool.query(`select stage, kind, credits::int from ledger_entries where job_id = $1 order by id`, [job.id]);
      expect(entries.rows).toEqual(
        ['timeline', 'scene_code', 'voice', 'render', 'check'].map((stage) => ({ stage, kind: 'spend', credits: 10 })),
      );
      const screenLog = await t.pool.query(`select borne_by from cost_log where job_id = $1 and stage = 'screen'`, [job.id]);
      expect(screenLog.rows).toEqual([{ borne_by: 'viralfarm' }]);
      const open = await t.pool.query(`select count(*)::int as n from reservations where job_id = $1 and state = 'open'`, [job.id]);
      expect(open.rows[0].n).toBe(0);
    });
  }
});
