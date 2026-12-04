// Verifier phase 3 (2026-12-04), first verification of lib/pipeline: a worker killed in the middle of each stage
// (REQ-TECH-58, 60; REQ-PROD-49). tests/req-tech-60.spec.ts kills a worker mid-render only. Here worker A is killed
// a second into screen, timeline, scene code, the voice and the check (the agent's call and the voice are made
// slow so there is a middle to kill in); worker B waits out A's lease and takes the stage over. Checked each time:
// B's first step is the killed stage's second attempt, it finishes, nothing earlier is redone, each charged stage
// is in the ledger once, no reservation is left open, and no container is left. Skipped without Docker and the
// worker image (the check stage renders in the job's container). See docs/verification/render-host-pipeline-phase3-2026-12-04.md.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomUUID } from 'node:crypto';
import { readJob, type WorkerStage } from '../lib/jobs';
import { submitIdea, runJob, runNextStage, memoryLog, StandInVoice, type StepReport, type VoiceInterface } from '../lib/pipeline';
import type { Timeline } from '../lib/agent';
import { makeCreator } from './helpers/ledger-db';
import {
  pipelineSkipReason, removePipelineContainers, pipelineContainers, countingHost, pipelineTestConfig, agentTestConfig, jobsTestConfig,
  pipelineDb, tempStore, StandInAgent, defaultScripts, filmWrites, ROUND, TIMELINE,
} from './helpers/pipeline';

const skip = pipelineSkipReason();
if (skip) console.log(`pipeline-verify-resume ${skip}`);
const IDEA = 'What if you could outrun a car?';
const ORDER: WorkerStage[] = ['screen', 'timeline', 'scene_code', 'voice', 'render', 'check'];
const CHARGED = ['timeline', 'scene_code', 'voice', 'render', 'check'];

/** The stand-in voice, slowed down so a worker can be killed while it works. */
class SlowVoice implements VoiceInterface {
  readonly inner = new StandInVoice();
  get provider() { return this.inner.provider; }
  get calls() { return this.inner.calls; }
  worstCaseMicros(s: Timeline) { return this.inner.worstCaseMicros(s); }
  async synthesize(s: Timeline, opts: { signal?: AbortSignal } = {}) {
    await new Promise<void>((resolve, reject) => {
      const t = setTimeout(resolve, 4000);
      opts.signal?.addEventListener('abort', () => { clearTimeout(t); reject(new Error('aborted')); }, { once: true });
    });
    return this.inner.synthesize(s, opts);
  }
}

describe.skipIf(!!skip)('pipeline-verify: a worker killed in the middle of each stage, resumed by another (REQ-TECH-58, 60)', () => {
  let t: Awaited<ReturnType<typeof pipelineDb>>;
  const store = tempStore('pv-resume');
  beforeAll(async () => { t = await pipelineDb('pvresume'); });
  afterAll(async () => { removePipelineContainers(); store.remove(); await t?.drop(); });

  // the agent stages' one call takes 4 s, so a kill a second in lands inside it
  const slow = defaultScripts({
    screen: { rounds: [{ calls: [{ inputTokens: 400, outputTokens: 20, delayMs: 4000 }] }], outcome: { kind: 'result', output: 'ok' } },
    timeline: { rounds: [{ calls: [{ ...ROUND, delayMs: 4000 }] }], outcome: { kind: 'result', output: JSON.stringify(TIMELINE) } },
    scene_code: { rounds: [{ calls: [{ ...ROUND, delayMs: 4000 }], writes: filmWrites() }], outcome: { kind: 'result', output: 'film written' } },
  });

  for (const victim of ['screen', 'timeline', 'scene_code', 'voice', 'check'] as WorkerStage[]) {
    it(`killed during ${victim}: the next worker runs ${victim} again as attempt 2, nothing earlier is redone or charged twice`, async () => {
      const c = await makeCreator(t.pool, { manualCap: 10_000, autopilotCap: 10_000, activePlan: true });
      const jobsConfig = jobsTestConfig({ leaseSeconds: 4 });
      const agent = new StandInAgent(slow), voice = new SlowVoice();
      const kill = new AbortController();
      const log = memoryLog();
      const logA = Object.assign((e: any) => {
        log(e);
        // agent and voice stages: a second after the claim; the check: a second and a half after its container is up
        if (victim !== 'check' && e.message === 'stage claimed' && e.stage === victim) setTimeout(() => kill.abort(), 1000);
        if (victim === 'check' && e.message === 'container started' && e.stage === 'check') setTimeout(() => kill.abort(), 1500);
      }, { events: log.events });
      const base = { db: t.pool, store, agent, voice, pipelineConfig: pipelineTestConfig({ finalScale: 0.25 }), agentConfig: agentTestConfig(), jobsConfig, ledgerConfig: t.ledgerConfig };
      const a = { ...base, host: countingHost(), workerId: `a-${randomUUID().slice(0, 6)}`, log: logA as any };
      const job = await submitIdea(t.pool, store, { channelId: c.channelIds[0], projectId: randomUUID(), flow: 'autopilot', idea: IDEA });
      const stepsA = await runJob(a, job.id, { kill: kill.signal });
      const k = ORDER.indexOf(victim);
      expect(stepsA.map((s) => `${s.stage}:${s.outcome}`)).toEqual([...ORDER.slice(0, k).map((s) => `${s}:finished`), `${victim}:killed`]);
      expect(pipelineContainers()).toEqual([]);
      const before = { agent: agent.calls.map((x) => x.stage), voice: voice.calls.length };

      // worker B: takes over once A's lease has run out, and runs the killed stage only
      const b = { ...base, host: countingHost(), workerId: `b-${randomUUID().slice(0, 6)}`, log: memoryLog() };
      let stepB: StepReport | null = null;
      const deadline = Date.now() + 30_000;
      while (!stepB && Date.now() < deadline) {
        stepB = await runNextStage(b, { onlyJobId: job.id });
        if (!stepB) await new Promise((r) => setTimeout(r, 500));
      }
      console.log(`pipeline-verify-resume ${victim}: A ${stepsA.map((s) => `${s.stage}#${s.attempt} ${s.outcome}`).join(', ')}; B ${stepB ? `${stepB.stage}#${stepB.attempt} ${stepB.outcome} ${(stepB.ms / 1000).toFixed(1)} s${stepB.error ? ` (${stepB.error})` : ''}` : 'nothing'}`);
      expect(stepB && `${stepB.stage}#${stepB.attempt}:${stepB.outcome}`).toBe(`${victim}#2:finished`);

      // nothing earlier redone: the agent's and the voice's calls since A are the killed stage's only
      const since = agent.calls.map((x) => x.stage).slice(before.agent.length);
      expect(since.every((s) => s === victim)).toBe(true);
      expect(voice.calls.length - before.voice).toBe(victim === 'voice' ? 1 : 0);
      const attempts = (await t.pool.query(`select attempt_no, outcome, worker from job_attempts where job_id = $1 and stage = $2 order by attempt_no`, [job.id, victim])).rows;
      expect(attempts.map((x: any) => [x.attempt_no, x.outcome, x.worker])).toEqual([[1, 'lease_expired', a.workerId], [2, 'finished', b.workerId]]);
      // the ledger: every charged stage finished so far, once; screening only in the cost log; nothing left reserved
      const entries = (await t.pool.query(`select stage, kind from ledger_entries where job_id = $1 order by id`, [job.id])).rows;
      const open = (await t.pool.query(`select count(*)::int as n from reservations where job_id = $1 and state = 'open'`, [job.id])).rows[0].n;
      const costs = (await t.pool.query(`select stage, attempt, borne_by from cost_log where job_id = $1 order by id`, [job.id])).rows;
      console.log(`pipeline-verify-resume ${victim}: ledger ${JSON.stringify(entries)}; cost log ${JSON.stringify(costs)}; open reservations ${open}`);
      expect(entries.map((e: any) => `${e.stage}:${e.kind}`)).toEqual(CHARGED.filter((s) => ORDER.indexOf(s as WorkerStage) <= k).map((s) => `${s}:spend`));
      expect(open).toBe(0);
      const job2 = (await readJob(t.pool, job.id))!;
      expect(job2.results[victim]?.attempt).toBe(2);
      expect(pipelineContainers()).toEqual([]);
    }, 900_000);
  }
});
