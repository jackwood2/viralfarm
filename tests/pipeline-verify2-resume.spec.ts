// Verifier phase 4 (2026-12-04): a worker killed inside each step of the new multi-container check stage
// (8d143a1: a fresh container per round, the agent's own container, the final in the passing round's container,
// the final's probe), resumed by another worker (REQ-TECH-58, 60; REQ-PROD-49). The job's film has no hook text,
// so its check needs one fix round: round 0 (fresh container: the probe) fails, the agent fixes the film in its
// own container, round 1 (fresh container: the draft again, the probe) passes, the final is rendered there and
// probed. Worker A is killed in one of those steps; worker B waits out A's lease and runs the check again as
// attempt 2. Checked each time: B finishes it; nothing earlier is redone; each charged stage is spent once in the
// ledger; no reservation is left open; no container is left after A or after B.
// Skipped without Docker and the worker image. See docs/verification/pipeline-render-phase4-2026-12-04.md.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomUUID } from 'node:crypto';
import { readJob } from '../lib/jobs';
import { submitIdea, runJob, runNextStage, memoryLog, type StepReport } from '../lib/pipeline';
import { makeCreator } from './helpers/ledger-db';
import {
  pipelineSkipReason, removePipelineContainers, pipelineContainers, countingHost, pipelineTestConfig, agentTestConfig, jobsTestConfig,
  pipelineDb, tempStore, StandInAgent, defaultScripts, filmWrites, ROUND,
} from './helpers/pipeline';

const skip = pipelineSkipReason();
if (skip) console.log(`pipeline-verify2-resume ${skip}`);
const IDEA = 'What if you could outrun a car?';
const CHARGED = ['timeline', 'scene_code', 'voice', 'render', 'check'];

type Victim = 'round 0 probe' | 'agent fix' | 'round 1 draft' | 'final render' | 'final probe';
/** When to kill worker A: on which log event of the check stage, and how long after it. */
const WHEN: Record<Victim, { on: (e: any) => boolean; ms: number }> = {
  'round 0 probe': { on: (e) => e.message === 'container started' && e.stage === 'check' && e.kind === 'render', ms: 1500 },
  'agent fix': { on: (e) => e.message === 'container started' && e.stage === 'check' && e.kind === 'check', ms: 1000 },
  'round 1 draft': { on: (e) => e.message === 'render started' && e.stage === 'check' && e.kind === 'draft', ms: 3000 },
  'final render': { on: (e) => e.message === 'render started' && e.stage === 'check' && e.kind === 'final', ms: 3000 },
  'final probe': { on: (e) => e.message === 'render finished' && e.stage === 'check' && e.kind === 'final', ms: 800 },
};

describe.skipIf(!!skip)('pipeline-verify2: a worker killed inside each step of the check stage, resumed by another (REQ-TECH-58, 60, 57)', () => {
  let t: Awaited<ReturnType<typeof pipelineDb>>;
  const store = tempStore('pv2-resume');
  beforeAll(async () => { t = await pipelineDb('pv2resume'); });
  afterAll(async () => { removePipelineContainers(); store.remove(); await t?.drop(); });

  // the scene-code agent writes a film without hook text; the check agent's call takes 4 s and writes the fixed film
  const scripts = defaultScripts({
    scene_code: { rounds: [{ usage: ROUND, writes: filmWrites({ hook: false }) }], outcome: { kind: 'result', output: 'film written' } },
    check: { rounds: [{ calls: [{ ...ROUND, delayMs: 4000 }], writes: filmWrites() }], outcome: { kind: 'result', output: 'fixed' } },
  });

  for (const victim of Object.keys(WHEN) as Victim[]) {
    it(`killed during the check stage's ${victim}: the next worker runs the check again as attempt 2 and finishes; nothing is charged twice; no container is left`, async () => {
      const c = await makeCreator(t.pool, { manualCap: 10_000, autopilotCap: 10_000, activePlan: true });
      const jobsConfig = jobsTestConfig({ leaseSeconds: 4 });
      const agent = new StandInAgent(scripts);
      const kill = new AbortController();
      const log = memoryLog();
      let armed = false;
      const logA = Object.assign((e: any) => {
        log(e);
        if (!armed && WHEN[victim].on(e)) { armed = true; setTimeout(() => kill.abort(), WHEN[victim].ms); }
      }, { events: log.events });
      const base = { db: t.pool, store, agent, pipelineConfig: pipelineTestConfig({ finalScale: 0.25 }), agentConfig: agentTestConfig(2), jobsConfig, ledgerConfig: t.ledgerConfig };
      const { StandInVoice } = await import('../lib/pipeline');
      const a = { ...base, voice: new StandInVoice(), host: countingHost(), workerId: `a-${randomUUID().slice(0, 6)}`, log: logA as any };
      const job = await submitIdea(t.pool, store, { channelId: c.channelIds[0], projectId: randomUUID(), flow: 'autopilot', idea: IDEA });
      const stepsA = await runJob(a, job.id, { kill: kill.signal });
      const seen = log.events.filter((e) => e.stage === 'check').map((e) => `${e.message}${e.kind ? `:${e.kind}` : ''}`);
      console.log(`pipeline-verify2-resume ${victim}: A ${stepsA.map((s) => `${s.stage}#${s.attempt} ${s.outcome}`).join(', ')}; A's check events ${JSON.stringify(seen)}`);
      expect(armed, `the kill point (${victim}) was never reached`).toBe(true);
      expect(stepsA.map((s) => `${s.stage}:${s.outcome}`).slice(-1)).toEqual(['check:killed']);
      expect(pipelineContainers(), 'containers left after worker A was killed').toEqual([]);
      const agentBefore = agent.calls.length;

      const b = { ...base, voice: new StandInVoice(), host: countingHost(), workerId: `b-${randomUUID().slice(0, 6)}`, log: memoryLog() };
      let stepB: StepReport | null = null;
      const deadline = Date.now() + 30_000;
      while (!stepB && Date.now() < deadline) {
        stepB = await runNextStage(b, { onlyJobId: job.id });
        if (!stepB) await new Promise((r) => setTimeout(r, 500));
      }
      console.log(`pipeline-verify2-resume ${victim}: B ${stepB ? `${stepB.stage}#${stepB.attempt} ${stepB.outcome} ${(stepB.ms / 1000).toFixed(1)} s${stepB.error ? ` (${stepB.error.slice(0, 200)})` : ''}` : 'nothing'}`);
      expect(stepB && `${stepB.stage}#${stepB.attempt}:${stepB.outcome}`).toBe('check#2:finished');
      expect(agent.calls.slice(agentBefore).every((x) => x.stage === 'check')).toBe(true);
      const attempts = (await t.pool.query(`select attempt_no, outcome, worker from job_attempts where job_id = $1 and stage = 'check' order by attempt_no`, [job.id])).rows;
      expect(attempts.map((x: any) => [x.attempt_no, x.outcome, x.worker])).toEqual([[1, 'lease_expired', a.workerId], [2, 'finished', b.workerId]]);
      const entries = (await t.pool.query(`select stage, kind from ledger_entries where job_id = $1 order by id`, [job.id])).rows;
      const open = (await t.pool.query(`select count(*)::int as n from reservations where job_id = $1 and state = 'open'`, [job.id])).rows[0].n;
      const costs = (await t.pool.query(`select stage, attempt, borne_by from cost_log where job_id = $1 order by id`, [job.id])).rows;
      console.log(`pipeline-verify2-resume ${victim}: ledger ${JSON.stringify(entries.map((e: any) => `${e.stage}:${e.kind}`))}; cost log ${JSON.stringify(costs.map((x: any) => `${x.stage}#${x.attempt}:${x.borne_by}`))}; open reservations ${open}`);
      expect(entries.map((e: any) => `${e.stage}:${e.kind}`)).toEqual(CHARGED.map((s) => `${s}:spend`));
      expect(open).toBe(0);
      const job2 = (await readJob(t.pool, job.id))!;
      expect(job2.results.check?.attempt).toBe(2);
      expect(pipelineContainers(), 'containers left after worker B').toEqual([]);
    }, 1_200_000);
  }
});
