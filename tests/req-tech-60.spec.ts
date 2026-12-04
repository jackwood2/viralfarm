// REQ-TECH-60: with stand-ins for the model and the voice (no provider is called), one job runs end to end on one
// machine: screened, timeline proposed and approved, scene code written, voice made, a draft rendered in the job's
// hardened container, checked, the final rendered; and the ledger, the cost log and the job record agree with what
// happened at every stage. Then variations, each its own job.
//
// Also the library-level acceptance of REQ-PROD-05 (a video made from agent-written animation code and a voice),
// REQ-PROD-46 (a voice matching the approved script, scene code for every beat, hook text), REQ-PROD-47 (one 9:16
// file, the voice in sync with the beats) and REQ-PROD-55 (the check stage catches and fixes, or stops).
//
// Only the first test renders the final at full size (1080 x 1920); the variations render it at a quarter of that
// (FINAL_SCALE 0.25), to keep the file's run time down. Skipped, and said so, without Docker and the worker image.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { creditsFromMicros, getSpendVsCap, setCap } from '../lib/ledger';
import { readJob } from '../lib/jobs';
import {
  submitIdea, proposedTimeline, approveEditedTimeline, runJob, runNextStage, memoryLog, StandInVoice, jsonFile, scriptText,
  type WorkerDeps, type StepReport, type CheckRecord,
} from '../lib/pipeline';
import { makeCreator } from './helpers/ledger-db';
import {
  pipelineSkipReason, removePipelineContainers, pipelineContainers, countingHost, pipelineTestConfig, agentTestConfig, jobsTestConfig,
  pipelineDb, tempStore, StandInAgent, defaultScripts, filmWrites, rendersLogged, probeFile, ROUND, TIMELINE,
} from './helpers/pipeline';

const skip = pipelineSkipReason();
if (skip) console.log(`REQ-TECH-60 ${skip}`);

const IDEA = 'What if you could outrun a car? A private idea text that must never reach a log line.';
const CHARGED = ['timeline', 'scene_code', 'voice', 'render', 'check'];

describe.skipIf(!!skip)('REQ-TECH-60: one job end to end with stand-ins', () => {
  let t: Awaited<ReturnType<typeof pipelineDb>>;
  const store = tempStore('t60');
  const timings: string[] = [];

  beforeAll(async () => {
    t = await pipelineDb('tech60');
  });
  afterAll(async () => {
    removePipelineContainers();
    store.remove();
    await t?.drop();
    console.log(`REQ-TECH-60 timings:\n  ${timings.join('\n  ')}`);
  });

  /** A worker's dependencies, with fresh stand-ins and a log kept in memory. */
  function deps(over: Partial<WorkerDeps> & { finalScale?: number; checkRounds?: number; scripts?: ReturnType<typeof defaultScripts> } = {}) {
    const log = memoryLog();
    const d = {
      db: t.pool, store, host: countingHost(), agent: new StandInAgent(over.scripts ?? defaultScripts()), voice: new StandInVoice(), workerId: `w-${randomUUID().slice(0, 8)}`, log,
      pipelineConfig: pipelineTestConfig({ finalScale: over.finalScale ?? 0.25 }), agentConfig: agentTestConfig(over.checkRounds), jobsConfig: jobsTestConfig(), ledgerConfig: t.ledgerConfig,
      ...over,
    };
    return d as typeof d & { log: ReturnType<typeof memoryLog>; host: ReturnType<typeof countingHost>; agent: StandInAgent; voice: StandInVoice };
  }

  /** A creator of its own (so each test's caps and spend are its own), with one channel. */
  async function creator(caps: { manual?: number; autopilot?: number } = {}) {
    const c = await makeCreator(t.pool, { manualCap: caps.manual ?? 10_000, autopilotCap: caps.autopilot ?? 10_000, activePlan: true });
    return { creatorId: c.creatorId, channelId: c.channelIds[0] };
  }

  async function ledgerOf(jobId: string) {
    const entries = (await t.pool.query(`select stage, kind, credits::int as credits, provider_cost_micros::int as micros from ledger_entries where job_id = $1 order by id`, [jobId])).rows;
    const costs = (await t.pool.query(`select stage, attempt, provider, cost_micros::int as micros, borne_by from cost_log where job_id = $1 order by id`, [jobId])).rows;
    const open = (await t.pool.query(`select count(*)::int as n from reservations where job_id = $1 and state = 'open'`, [jobId])).rows[0].n;
    return { entries, costs, open };
  }

  const finished = (steps: StepReport[], stage: string) => steps.filter((s) => s.stage === stage && s.outcome === 'finished');
  const time = (label: string, steps: StepReport[]) => timings.push(`${label}: ${steps.map((s) => `${s.stage}#${s.attempt} ${s.outcome} ${(s.ms / 1000).toFixed(1)} s`).join(', ')}`);

  it('manual flow: screened, timeline proposed, approved (edited), scene code, voice, draft in the container, checked, final at full size; ledger, cost log and job agree', async () => {
    const c = await creator();
    const d = deps({ finalScale: 1 });
    const t0 = Date.now();
    const job = await submitIdea(t.pool, store, { channelId: c.channelId, projectId: randomUUID(), flow: 'manual', idea: IDEA });

    // 1. screen and timeline, then the job waits for the creator: nothing paid for generation yet (REQ-PROD-19)
    const first = await runJob(d, job.id);
    expect(first.map((s) => `${s.stage}:${s.outcome}`)).toEqual(['screen:finished', 'timeline:finished']);
    let j = (await readJob(t.pool, job.id))!;
    expect(j.state).toBe('waiting_approval');
    expect(d.host.starts).toHaveLength(0);
    expect(d.voice.calls).toHaveLength(0);

    // 2. the creator edits one beat and approves
    const proposed = await proposedTimeline(t.pool, store, job.id);
    expect(proposed).toEqual(TIMELINE);
    const edited = proposed.map((b) => (b.type === 'body' ? { ...b, text: 'faster than a train' } : b));
    const ok = await approveEditedTimeline(t.pool, store, { jobId: job.id, creatorId: c.creatorId, timeline: edited, bounds: d.pipelineConfig.timelineBounds });
    expect(ok.ok).toBe(true);

    // 3. the rest of the job
    const second = await runJob(d, job.id);
    const steps = [...first, ...second];
    time('manual, full-size final', steps);
    timings.push(`manual job end to end: ${((Date.now() - t0) / 1000).toFixed(1)} s`);
    expect(second.map((s) => `${s.stage}:${s.outcome}`)).toEqual(['scene_code:finished', 'voice:finished', 'render:finished', 'check:finished']);

    // the job record: done, every stage's result saved where a fresh worker could load it
    j = (await readJob(t.pool, job.id))!;
    expect(j.state).toBe('done');
    expect(j.stage).toBeNull();
    for (const stage of ['screen', ...CHARGED]) {
      const r = j.results[stage as keyof typeof j.results]!;
      expect(r, stage).toBeTruthy();
      expect(await store.has(r.resultRef)).toBe(true);
      expect(r.actualCostMicros).toBe(finished(steps, stage)[0].cost!.costMicros);
    }

    // the final file (REQ-TECH-31, REQ-PROD-47): one 9:16 MP4, H.264 1080 x 1920 at 30 fps, AAC, as long as the timeline
    const checkFiles = await store.get(j.results.check!.resultRef);
    const finalFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'vf-60-')), 'final.mp4');
    fs.writeFileSync(finalFile, checkFiles.get('final.mp4')!);
    const p = probeFile(finalFile);
    const v = p.streams.find((s: any) => s.codec_type === 'video'), a = p.streams.find((s: any) => s.codec_type === 'audio');
    expect([v.codec_name, v.width, v.height, v.pix_fmt, v.r_frame_rate]).toEqual(['h264', 1080, 1920, 'yuv420p', '30/1']);
    expect(a.codec_name).toBe('aac');
    expect(Number(p.format.duration)).toBeCloseTo(3, 1);
    const finalRecord = jsonFile<any>(checkFiles, 'final.json', 'check');
    expect(finalRecord.frames).toBe(90);
    expect(finalRecord.sync.ok).toBe(true);                                       // REQ-PROD-47: every beat within SYNC_TOLERANCE_MS
    console.log(`REQ-TECH-60 sync offsets (ms): ${finalRecord.sync.beats.map((b: any) => b.offsetMs).join(', ')}; final ${fs.statSync(finalFile).size} bytes`);

    // REQ-PROD-46: the voice matches the APPROVED script, scene code covers every beat, the hook text passed the check
    const words = jsonFile<{ w: string }[]>(await store.get(j.results.voice!.resultRef), 'words.json', 'voice');
    expect(words.map((w) => w.w).join(' ')).toBe(scriptText(edited));
    const scene = jsonFile<{ beats: unknown[] }>(await store.get(j.results.scene_code!.resultRef), 'scene.json', 'scene');
    expect(scene.beats).toHaveLength(edited.length);
    const rec = jsonFile<CheckRecord>(checkFiles, 'check.json', 'check');
    expect(rec.rounds).toEqual([{ round: 0, ok: true, failures: [] }]);
    expect(rec.finalFilm).toBe(rec.passingDraftFilm);                             // REQ-TECH-57: same film files, same renderer
    expect(rec.passingProbeFilm).toBe(rec.passingDraftFilm);
    expect(rec.finalChecks).toEqual([]);                                          // REQ-TECH-56: the final checked as the draft was
    expect(rec.finalRenderer).toBe(rec.passingDraftRenderer);
    expect(rec.finalRenderer).toMatch(/SwiftShader/);                             // drawn in the hardened container's browser
    expect(rendersLogged(d.log, 'final')).toBe(1);

    // the ledger: exactly one spend per charged stage, for the stand-ins' reported costs; screening only in the cost log
    const L = await ledgerOf(job.id);
    expect(L.entries.map((e) => e.stage)).toEqual(CHARGED);
    for (const e of L.entries) {
      const reported = finished(steps, e.stage)[0].cost!;
      expect(e.kind).toBe('spend');
      expect(e.micros).toBe(reported.costMicros);
      expect(e.credits).toBe(creditsFromMicros(reported.costMicros, t.ledgerConfig));
    }
    const screen = L.costs.filter((x) => x.stage === 'screen');
    expect(screen).toEqual([{ stage: 'screen', attempt: 1, provider: finished(steps, 'screen')[0].cost!.provider, micros: finished(steps, 'screen')[0].cost!.costMicros, borne_by: 'viralfarm' }]);
    expect(L.costs.filter((x) => x.stage !== 'screen').map((x) => [x.stage, x.borne_by])).toEqual(CHARGED.map((s) => [s, 'cap']));
    expect(L.open).toBe(0);
    const spent = L.entries.reduce((s, e) => s + e.credits, 0);
    const caps = await getSpendVsCap(t.pool, { channelId: c.channelId });
    expect(caps.manual).toMatchObject({ capCredits: 10_000, spentCredits: spent, reservedCredits: 0, remainingCredits: 10_000 - spent });
    expect(caps.autopilot.spentCredits).toBe(0);

    // the job's containers: one for the render, one for the check (its draft passed at once: no agent container), both
    // started for the render's limits and both gone; paid calls made outside them
    expect(d.host.starts.map((s) => [s.jobId, s.stage])).toEqual([[job.id, 'render'], [job.id, 'render']]);
    expect(pipelineContainers()).toEqual([]);
    expect(d.agent.calls.map((x) => x.stage)).toEqual(['screen', 'timeline', 'scene_code']);
    expect(d.voice.calls).toHaveLength(1);

    // REQ-TECH-65's shape: every log event names its component, none carries the idea's text
    expect(d.log.events.every((e) => e.component && e.message)).toBe(true);
    expect(JSON.stringify(d.log.events)).not.toContain('private idea text');
    console.log(`REQ-TECH-60 ledger: ${JSON.stringify(L.entries)}; remaining ${caps.manual.remainingCredits} of 10000`);
  }, 1_200_000);

  it('autopilot flow: no approval wait; charged to the autopilot cap only', async () => {
    const c = await creator();
    const d = deps();
    const job = await submitIdea(t.pool, store, { channelId: c.channelId, projectId: randomUUID(), flow: 'autopilot', idea: IDEA });
    const steps = await runJob(d, job.id);
    time('autopilot', steps);
    expect(steps.map((s) => `${s.stage}:${s.outcome}`)).toEqual(['screen', ...CHARGED].map((s) => `${s}:finished`));
    expect((await readJob(t.pool, job.id))!.state).toBe('done');
    const L = await ledgerOf(job.id);
    const caps = await getSpendVsCap(t.pool, { channelId: c.channelId });
    expect(caps.autopilot.spentCredits).toBe(L.entries.reduce((s, e) => s + e.credits, 0));
    expect(caps.manual.spentCredits).toBe(0);
    expect(L.open).toBe(0);
  }, 900_000);

  it('refused at screening: nothing charged, the reason stored, the idea never reaches the timeline', async () => {
    const c = await creator();
    const reason = 'This idea asks for content the service does not make.';
    const d = deps({ scripts: defaultScripts({ screen: { rounds: [{ usage: { inputTokens: 300, outputTokens: 40 } }], outcome: { kind: 'refusal', reason } } }) });
    const job = await submitIdea(t.pool, store, { channelId: c.channelId, projectId: randomUUID(), flow: 'manual', idea: IDEA });
    const steps = await runJob(d, job.id);
    expect(steps.map((s) => `${s.stage}:${s.outcome}`)).toEqual(['screen:refused']);
    const j = (await readJob(t.pool, job.id))!;
    expect([j.state, j.endCode, j.endReason]).toEqual(['refused', 'refused', reason]);
    expect(d.agent.count('timeline')).toBe(0);
    expect(d.host.starts).toHaveLength(0);
    const L = await ledgerOf(job.id);
    expect(L.entries).toEqual([]);
    expect(L.costs.map((x) => [x.stage, x.borne_by])).toEqual([['screen', 'viralfarm']]);
    expect((await getSpendVsCap(t.pool, { channelId: c.channelId })).manual.spentCredits).toBe(0);
  }, 300_000);

  it('a worker killed mid-render: a second worker resumes at the render; earlier stages are neither redone nor charged again', async () => {
    const c = await creator();
    const jobsConfig = jobsTestConfig({ leaseSeconds: 4 });
    const kill = new AbortController();
    const a = deps({ jobsConfig });
    // worker A dies as soon as its render container is up
    const logA = a.log;
    a.log = Object.assign((e: any) => { logA(e); if (e.message === 'container started' && e.stage === 'render') setTimeout(() => kill.abort(), 1500); }, { events: logA.events }) as any;
    const job = await submitIdea(t.pool, store, { channelId: c.channelId, projectId: randomUUID(), flow: 'autopilot', idea: IDEA });
    const stepsA = await runJob(a, job.id, { kill: kill.signal });
    expect(stepsA.map((s) => `${s.stage}:${s.outcome}`)).toEqual(['screen:finished', 'timeline:finished', 'scene_code:finished', 'voice:finished', 'render:killed']);
    expect(pipelineContainers()).toEqual([]);

    // worker B: nothing to claim while A's lease lives; then it takes over at the render
    const b = deps({ jobsConfig, agent: a.agent, voice: a.voice });
    let stepsB: StepReport[] = [];
    const deadline = Date.now() + 30_000;
    while (!stepsB.length && Date.now() < deadline) {
      const s = await runNextStage(b, { onlyJobId: job.id });
      if (s) stepsB = [s, ...(await runJob(b, job.id))];
      else await new Promise((r) => setTimeout(r, 500));
    }
    time('killed and resumed (worker B)', stepsB);
    expect(stepsB.map((s) => `${s.stage}#${s.attempt}:${s.outcome}`)).toEqual(['render#2:finished', 'check#1:finished']);
    expect(a.agent.calls.map((x) => x.stage)).toEqual(['screen', 'timeline', 'scene_code']);     // nothing redone
    expect(a.voice.calls).toHaveLength(1);
    const attempts = (await t.pool.query(`select stage, attempt_no, outcome, worker from job_attempts where job_id = $1 and stage = 'render' order by attempt_no`, [job.id])).rows;
    expect(attempts.map((x) => [x.attempt_no, x.outcome, x.worker])).toEqual([[1, 'lease_expired', a.workerId], [2, 'finished', b.workerId]]);
    const L = await ledgerOf(job.id);
    expect(L.entries.map((e) => e.stage)).toEqual(CHARGED);                                      // each charged once
    expect(L.open).toBe(0);
    expect((await readJob(t.pool, job.id))!.state).toBe('done');
  }, 900_000);

  it('a draft that fails the check is fixed by the stand-in agent within the ceiling', async () => {
    const c = await creator();
    const d = deps({ scripts: defaultScripts({ scene_code: { rounds: [{ usage: ROUND, writes: filmWrites({ hook: false }) }], outcome: { kind: 'result', output: 'film' } } }) });
    const job = await submitIdea(t.pool, store, { channelId: c.channelId, projectId: randomUUID(), flow: 'autopilot', idea: IDEA });
    const steps = await runJob(d, job.id);
    time('fixed in the check', steps);
    expect(steps.map((s) => `${s.stage}:${s.outcome}`)).toEqual(['screen', ...CHARGED].map((s) => `${s}:finished`));
    expect(d.agent.count('check')).toBe(1);
    const j = (await readJob(t.pool, job.id))!;
    const rec = jsonFile<CheckRecord>(await store.get(j.results.check!.resultRef), 'check.json', 'check');
    expect(rec.rounds.map((r) => [r.ok, r.failures.map((f) => f.check)])).toEqual([[false, ['hook_text']], [true, []]]);
    expect(rendersLogged(d.log, 'final')).toBe(1);
    const L = await ledgerOf(job.id);
    expect(L.entries.find((e) => e.stage === 'check')!.micros).toBe(finished(steps, 'check')[0].cost!.costMicros);  // the fix's tokens are in the check's charge
  }, 900_000);

  it('a draft never fixed: each check attempt fails at the ceiling; after three the job is failed, contributes zero, and no final was rendered', async () => {
    const c = await creator();
    const broken = { rounds: [{ usage: ROUND, writes: filmWrites({ hook: false }) }], outcome: { kind: 'result' as const, output: 'film' } };
    const d = deps({ checkRounds: 1, scripts: defaultScripts({ scene_code: broken, check: broken }) });
    const job = await submitIdea(t.pool, store, { channelId: c.channelId, projectId: randomUUID(), flow: 'autopilot', idea: IDEA });
    const steps = await runJob(d, job.id);
    time('never fixed', steps);
    expect(steps.map((s) => `${s.stage}#${s.attempt}:${s.outcome}`)).toEqual([
      'screen#1:finished', 'timeline#1:finished', 'scene_code#1:finished', 'voice#1:finished', 'render#1:finished', 'check#1:failed', 'check#2:failed', 'check#3:failed',
    ]);
    const j = (await readJob(t.pool, job.id))!;
    expect([j.state, j.endCode]).toEqual(['failed', 'attempts_exhausted']);
    expect(j.results.check).toBeUndefined();
    expect(rendersLogged(d.log, 'final')).toBe(0);                                              // REQ-TECH-57
    expect(d.agent.count('check')).toBe(3);                                                     // one fix round per attempt, the ceiling
    const L = await ledgerOf(job.id);
    expect(L.entries.reduce((s, e) => s + e.credits, 0)).toBe(0);                               // spends offset by releases
    expect(L.open).toBe(0);
    const caps = await getSpendVsCap(t.pool, { channelId: c.channelId });
    expect([caps.autopilot.spentCredits, caps.autopilot.reservedCredits]).toEqual([0, 0]);
    expect(L.costs.filter((x) => x.stage === 'check').map((x) => x.borne_by)).toEqual(['viralfarm', 'viralfarm', 'viralfarm']);
    const alerts = (await t.pool.query(`select kind from alerts where job_id = $1`, [job.id])).rows.map((r) => r.kind);
    expect(alerts).toContain('job_failed');
  }, 1_200_000);

  it('a cap too small for the next stage: the job waits for budget, holding nothing, then runs once the cap is raised', async () => {
    // scene code's worst case (placeholder ceilings, 400,000 tokens at the dearest rate) is 400 credits; the cap is 100
    const c = await creator({ autopilot: 100 });
    const d = deps();
    const job = await submitIdea(t.pool, store, { channelId: c.channelId, projectId: randomUUID(), flow: 'autopilot', idea: IDEA });
    const first = await runJob(d, job.id);
    expect(first.map((s) => `${s.stage}:${s.outcome}`)).toEqual(['screen:finished', 'timeline:finished']);
    let j = (await readJob(t.pool, job.id))!;
    expect([j.state, j.stage, j.leaseHolder, j.attemptsAtStage]).toEqual(['queued', 'scene_code', null, 0]);
    expect(j.blocked!.shortfallCredits).toBeGreaterThan(0);
    expect(d.agent.count('scene_code')).toBe(0);
    expect(await runNextStage(d, { onlyJobId: job.id })).toBeNull();                         // still waiting: nothing starts

    const raised = await setCap(t.pool, { channelId: c.channelId, kind: 'autopilot', credits: 2_000 }, t.ledgerConfig);
    expect(raised.ok).toBe(true);
    const rest = await runJob(d, job.id);
    time('waited for budget, then ran', rest);
    expect(rest.map((s) => `${s.stage}:${s.outcome}`)).toEqual(['scene_code:finished', 'voice:finished', 'render:finished', 'check:finished']);
    j = (await readJob(t.pool, job.id))!;
    expect(j.state).toBe('done');
    const L = await ledgerOf(job.id);
    expect(L.entries.map((e) => e.stage)).toEqual(CHARGED);
    expect(L.open).toBe(0);
  }, 900_000);
});
