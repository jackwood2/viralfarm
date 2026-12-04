// REQ-TECH-58: a worker runs a job's stages: it claims a stage, runs its work in the job's container with paid
// calls made on the control plane's side, renews its lease while it works, and reports the finish, failure or
// refusal with the provider costs. It never runs a stage it has not claimed, and it stops work on a stage as soon
// as a lease renewal says the claim is no longer its own. Skipped without Docker and the worker image.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomUUID } from 'node:crypto';
import { expireLeases, readJob } from '../lib/jobs';
import { submitIdea, runJob, runNextStage, memoryLog, StandInVoice, jsonLog, type WorkerDeps, type LogEvent } from '../lib/pipeline';
import { makeCreator } from './helpers/ledger-db';
import {
  pipelineSkipReason, removePipelineContainers, pipelineContainers, countingHost, pipelineTestConfig, agentTestConfig, jobsTestConfig,
  pipelineDb, tempStore, StandInAgent, defaultScripts,
} from './helpers/pipeline';

const skip = pipelineSkipReason();
if (skip) console.log(`REQ-TECH-58 ${skip}`);

describe('REQ-TECH-58 / 65: the worker\'s own log lines go through lib/ops\'s redacting logger', () => {
  it('a failure\'s text, a key and the idea never reach a line; ids, the stage, durations, costs and codes do', () => {
    const key = 'sk-ant-api03-' + 'Z'.repeat(40), idea = 'a hamster that doubles every hour';
    const lines: string[] = [];
    const write = process.stdout.write.bind(process.stdout);
    (process.stdout as unknown as { write: unknown }).write = (chunk: unknown) => { lines.push(String(chunk)); return true; };
    const job = randomUUID();
    try {
      jsonLog({ level: 'warn', component: 'pipeline.worker', job, stage: 'check', attempt: 2, message: 'stage failed', ms: 1234.4, costMicros: 5000,
        error: `the draft render failed: [draft-mismatch] provider replied 401 {"key":"${key}","idea":"${idea}"}`, idea, reply: `{"key":"${key}"}`, failed: 'hook_text,subject' });
      jsonLog({ level: 'info', component: 'pipeline.check', job, stage: 'check', attempt: 1, message: `stage ${key}` });
    } finally {
      (process.stdout as unknown as { write: unknown }).write = write;
    }
    expect(lines).toHaveLength(2);
    const [a, b] = lines.map((l) => JSON.parse(l));
    for (const l of lines) { expect(l).not.toContain(key); expect(l).not.toContain(idea); expect(l).not.toContain('provider replied'); }
    expect(a).toMatchObject({ level: 'warn', component: 'pipeline.worker', message: 'stage failed', jobId: job, stage: 'check', attempt: 2, durationMs: 1234, costMicros: 5000, code: 'hook_text:subject', errorName: 'Error' });
    expect(b.message).not.toContain(key);
  });
});

describe.skipIf(!!skip)('REQ-TECH-58: the worker', () => {
  let t: Awaited<ReturnType<typeof pipelineDb>>;
  const store = tempStore('t58');
  beforeAll(async () => { t = await pipelineDb('tech58'); });
  afterAll(async () => { removePipelineContainers(); store.remove(); await t?.drop(); });

  function deps(over: Partial<WorkerDeps> = {}) {
    const d = {
      db: t.pool, store, host: countingHost(), agent: new StandInAgent(defaultScripts()), voice: new StandInVoice(), workerId: `w-${randomUUID().slice(0, 8)}`,
      log: memoryLog(), pipelineConfig: pipelineTestConfig(), agentConfig: agentTestConfig(), jobsConfig: jobsTestConfig(), ledgerConfig: t.ledgerConfig, ...over,
    };
    return d as typeof d & { host: ReturnType<typeof countingHost>; agent: StandInAgent; voice: StandInVoice; log: ReturnType<typeof memoryLog> };
  }
  async function channel() {
    const c = await makeCreator(t.pool, { manualCap: 10_000, autopilotCap: 10_000, activePlan: true });
    return { creatorId: c.creatorId, channelId: c.channelIds[0] };
  }

  it('starts nothing without a claim: no job, or a job waiting for approval, starts no container, agent or voice', async () => {
    const d = deps();
    expect(await runNextStage(d, { onlyJobId: randomUUID() })).toBeNull();
    const c = await channel();
    const job = await submitIdea(t.pool, store, { channelId: c.channelId, projectId: randomUUID(), flow: 'manual', idea: 'an idea' });
    await runJob(d, job.id);                                                   // screen, timeline; then waiting for approval
    const before = { agent: d.agent.calls.length, voice: d.voice.calls.length, host: d.host.starts.length };
    expect((await readJob(t.pool, job.id))!.state).toBe('waiting_approval');
    expect(await runNextStage(d, { onlyJobId: job.id })).toBeNull();
    expect({ agent: d.agent.calls.length, voice: d.voice.calls.length, host: d.host.starts.length }).toEqual(before);
    expect(d.host.starts).toHaveLength(0);
    expect(d.log.events.filter((e) => e.message === 'stage claimed').map((e) => e.stage)).toEqual(['screen', 'timeline']);
  });

  it('runs each claimed stage and reports it: the render in the job\'s container (then destroyed), the cost and the result saved', async () => {
    const d = deps();
    const c = await channel();
    const job = await submitIdea(t.pool, store, { channelId: c.channelId, projectId: randomUUID(), flow: 'autopilot', idea: 'an idea' });
    const steps = await runJob(d, job.id, { maxSteps: 5 });
    expect(steps.map((s) => `${s.stage}:${s.outcome}`)).toEqual(['screen:finished', 'timeline:finished', 'scene_code:finished', 'voice:finished', 'render:finished']);
    const render = steps[4];
    console.log(`REQ-TECH-58 render step: ${(render.ms / 1000).toFixed(1)} s, cost ${JSON.stringify(render.cost)}`);
    // only the render ran in a container, one container for this job, gone afterwards
    expect(d.host.starts.map((s) => s.jobId)).toEqual([job.id]);
    expect(pipelineContainers()).toEqual([]);
    // every attempt was claimed by this worker, and each claim's stage is the stage that ran
    const attempts = (await t.pool.query(`select stage, attempt_no, outcome, worker from job_attempts where job_id = $1 order by claimed_at`, [job.id])).rows;
    expect(attempts.map((a) => [a.stage, a.outcome, a.worker])).toEqual(steps.map((s) => [s.stage, 'finished', d.workerId]));
    // the report: the result where the job record says, and the cost in the cost log as the cap's
    const j = (await readJob(t.pool, job.id))!;
    expect(j.stage).toBe('check');
    expect(j.results.render!.resultRef).toBe(render.resultRef);
    expect([...(await store.get(render.resultRef!)).keys()].sort()).toEqual(['beats.json', 'draft.json', 'draft.mp4']);
    const cost = (await t.pool.query(`select provider, cost_micros::int as micros, borne_by from cost_log where job_id = $1 and stage = 'render'`, [job.id])).rows;
    expect(cost).toEqual([{ provider: 'render-compute', micros: render.cost!.costMicros, borne_by: 'cap' }]);
    // the paid calls (agent, voice) were made by this process, not in the container: the container got no credential
    expect(d.host.starts[0].env).toBeUndefined();
    expect(d.agent.calls.map((x) => x.stage)).toEqual(['screen', 'timeline', 'scene_code']);
  }, 600_000);

  it('stops work as soon as a renewal says the claim is lost: the container is destroyed, the late cost logged as ViralFarm\'s', async () => {
    const jobsConfig = jobsTestConfig({ leaseSeconds: 3 });                    // renewed every second
    const c = await channel();
    const job = await submitIdea(t.pool, store, { channelId: c.channelId, projectId: randomUUID(), flow: 'autopilot', idea: 'an idea' });
    await runJob(deps({ jobsConfig }), job.id, { maxSteps: 4 });               // up to the render
    let tookAt = 0;
    const d = deps({ jobsConfig });
    const inner = d.log;
    // once the render's container is up, the lease is taken away from outside (as if it had run out)
    d.log = Object.assign((e: LogEvent) => {
      inner(e);
      if (e.message === 'container started' && e.stage === 'render') {
        setTimeout(async () => {
          await t.pool.query(`update jobs set lease_expires_at = now() - interval '1 second' where id = $1`, [job.id]);
          tookAt = Date.now();
        }, 2000);
      }
    }, { events: inner.events });
    const step = await runNextStage(d, { onlyJobId: job.id });
    const stoppedIn = Date.now() - tookAt;
    console.log(`REQ-TECH-58 claim lost: the worker stopped ${stoppedIn} ms after the lease was taken; outcome ${step!.outcome}, ${step!.error}`);
    expect(step!.stage).toBe('render');
    expect(step!.outcome).toBe('abandoned');
    expect(stoppedIn).toBeLessThan(10_000);                                    // within a renewal interval and a container kill
    expect(pipelineContainers()).toEqual([]);                                  // its work is gone with the container
    expect(d.log.events.some((e) => e.message === 'render finished')).toBe(false);
    expect(d.log.events.some((e) => e.message === 'lease renewal refused: the claim is no longer ours')).toBe(true);
    // its late report changed nothing about the job, and its cost was logged as ViralFarm's
    await expireLeases(t.pool, {}, jobsConfig);
    const j = (await readJob(t.pool, job.id))!;
    expect([j.state, j.stage, j.results.render]).toEqual(['queued', 'render', undefined]);
    const late = (await t.pool.query(`select attempt, borne_by, operation_key from cost_log where job_id = $1 and stage = 'render'`, [job.id])).rows;
    expect(late).toHaveLength(1);
    expect(late[0]).toMatchObject({ attempt: 1, borne_by: 'viralfarm' });
    expect(late[0].operation_key).toMatch(/:late$/);
    expect((await t.pool.query(`select count(*)::int as n from ledger_entries where job_id = $1 and stage = 'render'`, [job.id])).rows[0].n).toBe(0);
  }, 600_000);
});
