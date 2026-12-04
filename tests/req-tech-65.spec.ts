// REQ-TECH-65: every log line the workers, the scheduler and the control plane write is one JSON
// object carrying the time, a level, the component, a message, and the job, stage and attempt it
// concerns where there is one. No log line contains a credential, a creator's idea text, or a
// provider's full reply.
//
// RTM: every line logged during a job is valid JSON with the listed fields and the job's id; planted
// secrets and the idea text appear in no line.
//
// The job is run through lib/jobs by a small worker loop written here the way a worker would log
// (the real worker, lib/pipeline, is another task and takes this logger as a parameter), with the
// scheduler and alert delivery logging through the same logger. The worker tries every accidental
// route: the idea, a provider's reply and credentials passed as fields, inside an Error, in an
// identifier-shaped field, and as the control plane's own environment values. The route of a message
// built from run-time text is closed at compile time (the @ts-expect-error below is checked by
// `npm run typecheck`, which fails if that call ever compiles).
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomUUID } from 'node:crypto';
import { createLedgerTestDb, makeCreator, usd, type LedgerTestDb } from './helpers/ledger-db';
import { jobsTestConfig } from './helpers/jobs-db';
import { opsTestConfig, startHookServer, type HookServer } from './helpers/ops-db';
import { createJob, claimNextStage, finishStage, failAttempt } from '../lib/jobs';
import { createLogger, createEventLog, createScheduler, opsTasks, MESSAGE_MAX, type Log } from '../lib/ops';

let t: LedgerTestDb;
let hook: HookServer;
beforeAll(async () => {
  t = await createLedgerTestDb('tech65', { poolSize: 8 });
  hook = await startHookServer();
});
afterAll(async () => {
  await hook?.close();
  await t?.drop();
});

const IDEA = 'a cat who sings opera on the moon while juggling pineapples';
const ENV_SECRET = 'planted-env-value-7f3a9c1e5b';
const PLANTED = [
  ENV_SECRET,
  'sk-ant-api03-PLANTEDPLANTEDPLANTEDPLANTED',
  'hunter2-planted',
  'eyJhbGciOiJI.eyJzdWIiOiJ1.c2lnbmF0dXJl',
  'AKIAPLANTED123456789',
  'sb_secret_PLANTEDPLANTEDPLANTED',
];
const REPLY = JSON.stringify({ id: 'msg_1', content: [{ type: 'text', text: `Here is your script about ${IDEA}...` }], usage: { input_tokens: 12 } });
const ENV = { PROVIDER_API_KEY: ENV_SECRET, DATABASE_URL: 'postgres://svc:hunter2-planted@db.internal:5432/vf' };

/** A worker step, logging the way careless code would. */
async function careless(log: Log, jobId: string, stage: string, attempt: number) {
  const err = Object.assign(new Error(`provider 500 for "${IDEA}": ${REPLY} using ${ENV.DATABASE_URL}`), { code: 'ECONNRESET' });
  log('warn', 'provider call failed', {
    jobId, stage, attempt, error: err,
    // Not allowed names: dropped.
    ...({ idea: IDEA, reply: REPLY, apiKey: PLANTED[1], prompt: `Write about ${IDEA}` } as object),
  });
  log('info', 'provider call done', {
    jobId, stage, attempt, costMicros: 1234, durationMs: 50,
    // Allowed names, wrong shapes: dropped.
    kind: IDEA, outcome: REPLY, code: `refused: ${IDEA}`, task: 'x'.repeat(65), count: -1, httpStatus: 42,
  });
  // Identifier-shaped credentials in allowed fields: redacted.
  log('debug', 'worker identity', { jobId, stage, attempt, workerId: ENV_SECRET, code: PLANTED[5], kind: PLANTED[4] });
  log('debug', 'token seen', { jobId, stage, attempt, code: PLANTED[3] });
}

describe('REQ-TECH-65: structured logs', () => {
  it('every line logged during a job is JSON with the listed fields and the job id; no planted secret, idea text or reply appears', async () => {
    const lines: string[] = [];
    const clock = { t: Date.UTC(2031, 5, 1, 12) };
    const worker = createLogger({ component: 'worker', write: (l) => lines.push(l), env: ENV, now: () => new Date((clock.t += 1000)) });
    const scheduler = createLogger({ component: 'scheduler', write: (l) => lines.push(l), env: ENV });
    const control = createLogger({ component: 'control_plane', write: (l) => lines.push(l), env: ENV });

    const { channelIds } = await makeCreator(t.pool, { autopilotCap: 10_000 });
    const job = await createJob(t.pool, { channelId: channelIds[0], projectId: randomUUID(), flow: 'autopilot', kind: 'first' });
    control.log('info', 'job created', { jobId: job.id, stage: 'screen' });
    const config = jobsTestConfig({ maxConcurrentJobs: 5 });
    let failedOnce = false;
    for (let i = 0; i < 10; i++) {
      const c = await claimNextStage(t.pool, { workerId: 'worker-a', onlyJobId: job.id, worstCaseMicros: () => usd(50) }, config);
      if (!c) break;
      worker.log('info', 'stage claimed', { jobId: c.jobId, stage: c.stage, attempt: c.attempt, workerId: c.workerId });
      await careless(worker.log, c.jobId, c.stage, c.attempt);
      if (c.stage === 'voice' && !failedOnce) {
        failedOnce = true;
        await failAttempt(t.pool, { jobId: c.jobId, fence: c.fence, token: c.token, stage: c.stage, error: `provider said ${REPLY}` }, config);
        worker.log('warn', 'stage failed; will be retried', { jobId: c.jobId, stage: c.stage, attempt: c.attempt });
        continue;
      }
      await finishStage(t.pool, { jobId: c.jobId, fence: c.fence, token: c.token, stage: c.stage, resultRef: `jobs/${c.jobId}/${c.stage}`, cost: { provider: 'p', unit: 'u', unitsUsed: 1, costMicros: usd(1) } });
      worker.log('info', 'stage finished', { jobId: c.jobId, stage: c.stage, attempt: c.attempt, credits: 1 });
    }
    control.log('info', 'job done', { jobId: job.id });
    // The scheduler and alert delivery log through the same kind of logger during the job's life.
    await createScheduler(t.pool, opsTasks(t.pool, { ops: opsTestConfig(), jobs: config, webhookUrl: hook.url, log: scheduler.log }), {
      signal: new AbortController().signal, log: scheduler.log, schedulerId: 'sched-65',
    }).tick();
    control.log('error', 'unexpected failure', { jobId: job.id, error: new Error(`boom ${PLANTED[2]} ${IDEA}`) });

    expect(lines.length).toBeGreaterThan(30);
    const parsed = lines.map((l) => {
      expect(l).not.toContain('\n');
      return JSON.parse(l) as Record<string, unknown>;
    });
    for (const p of parsed) {
      expect(typeof p.time).toBe('string');
      expect(new Date(p.time as string).toISOString()).toBe(p.time);
      expect(['debug', 'info', 'warn', 'error']).toContain(p.level);
      expect(['worker', 'scheduler', 'control_plane']).toContain(p.component);
      expect(typeof p.message).toBe('string');
      expect((p.message as string).length).toBeLessThanOrEqual(MESSAGE_MAX);
    }
    // Every worker and control-plane line is about this job and carries its id; worker lines carry stage and attempt.
    for (const p of parsed.filter((x) => x.component !== 'scheduler')) expect(p.jobId).toBe(job.id);
    for (const p of parsed.filter((x) => x.component === 'worker')) {
      expect(['screen', 'timeline', 'scene_code', 'voice', 'render', 'check']).toContain(p.stage);
      expect([1, 2, 3]).toContain(p.attempt);
    }
    expect(parsed.filter((p) => p.message === 'stage finished').map((p) => p.stage)).toEqual(['screen', 'timeline', 'scene_code', 'voice', 'render', 'check']);
    expect(parsed.find((p) => p.message === 'stage claimed' && p.stage === 'voice' && p.attempt === 2)).toBeDefined();
    expect(parsed.some((p) => p.component === 'scheduler' && p.message === 'task ran' && p.task === 'deliver_alerts')).toBe(true);

    // Nothing that must not be logged, anywhere.
    const all = lines.join('\n');
    for (const s of [...PLANTED, IDEA, 'pineapples', 'opera', REPLY.slice(0, 20), 'msg_1', hook.url, '127.0.0.1']) expect(all).not.toContain(s);

    // An error is its name and code only; what was dropped and redacted is counted, in the line and in the logger.
    const failed = parsed.find((p) => p.message === 'provider call failed')!;
    expect(failed).toMatchObject({ errorName: 'Error', errorCode: 'ECONNRESET', dropped: 4 });
    const done = parsed.find((p) => p.message === 'provider call done')!;
    expect(done).toMatchObject({ costMicros: 1234, durationMs: 50, dropped: 6 });
    expect(done.kind).toBeUndefined();
    const identity = parsed.find((p) => p.message === 'worker identity')!;
    expect(identity).toMatchObject({ workerId: '[redacted]', code: '[redacted]', kind: '[redacted]' });
    expect(parsed.find((p) => p.message === 'token seen')!.code).toBe('[redacted]');
    expect(worker.dropped).toBeGreaterThanOrEqual(70);
    expect(worker.redacted).toBeGreaterThanOrEqual(28);
  });

  it('the line holds exactly the listed fields in a fixed form', () => {
    const lines: string[] = [];
    const { log } = createLogger({ component: 'worker', write: (l) => lines.push(l), now: () => new Date('2031-01-02T03:04:05.000Z'), env: {} });
    const jobId = '0b6f5c3e-1d2a-4b3c-8d4e-5f6a7b8c9d0e';
    log('info', 'stage claimed', { jobId, stage: 'render', attempt: 2 });
    log('warn', 'no job here');
    expect(lines.map((l) => JSON.parse(l))).toEqual([
      { time: '2031-01-02T03:04:05.000Z', level: 'info', component: 'worker', message: 'stage claimed', jobId, stage: 'render', attempt: 2 },
      { time: '2031-01-02T03:04:05.000Z', level: 'warn', component: 'worker', message: 'no job here' },
    ]);
  });

  it('a message is a literal: run-time text cannot become one (checked by the type checker); at run time it is cut short and checked for credentials', () => {
    const lines: string[] = [];
    const { log, redacted } = createLogger({ component: 'control_plane', write: (l) => lines.push(l), env: { SOME_TOKEN: ENV_SECRET } });
    const fromUser: string = IDEA;
    // @ts-expect-error a message built from a variable does not compile
    if (false as boolean) log('info', fromUser);
    // @ts-expect-error nor a template with a variable in it
    if (false as boolean) log('info', `idea: ${fromUser}`);
    expect(redacted).toBe(0);
    // Past the type checker (a cast): still cut and checked.
    const loose = log as unknown as (l: string, m: string) => void;
    loose('info', `key ${ENV_SECRET}`);
    loose('info', 'x'.repeat(5000));
    expect(JSON.parse(lines[0]).message).toBe('[redacted]');
    expect(JSON.parse(lines[1]).message).toHaveLength(MESSAGE_MAX);
  });

  it('a component is an identifier', () => {
    expect(() => createLogger({ component: 'my worker' })).toThrow(/identifier/);
  });

  // For lib/pipeline (phase-3 Verifier's F2 is there): its log calls pass one event object, with free-text
  // fields such as `error: errorText(e)`. createEventLog takes that shape and writes through the same
  // rules: one JSON line, the listed fields, known names and shapes only, never an error's text.
  it('createEventLog: an event-shaped call (lib/pipeline\'s) is written by the same rules; error text never reaches the line', () => {
    const lines: string[] = [];
    const ev = createEventLog({ component: 'worker', write: (l) => lines.push(l), env: ENV, now: () => new Date('2031-01-01T00:00:00Z') });
    const jobId = randomUUID();
    const err = `Error: provider replied 401 {"error":"invalid x-api-key ${PLANTED[1]}","echo":"${IDEA}"}`;
    ev({ level: 'warn', component: 'pipeline.worker', job: jobId, stage: 'screen', attempt: 1, message: 'stage failed', ms: 12, costMicros: 5, error: err });
    ev({ level: 'info', component: 'pipeline.worker', job: jobId, stage: 'screen', attempt: 1, message: 'stage claimed', worker: 'worker-v3', fence: 4 });
    ev({ level: 'error', component: 'pipeline.worker', job: jobId, message: 'late report failed', error: Object.assign(new Error(REPLY), { code: 'ECONNRESET' }) });
    ev({ level: 'warn', component: 'pipeline.worker', job: jobId, message: `stage failed: ${IDEA} ${PLANTED[1]}` });
    expect(lines).toHaveLength(4);
    const parsed = lines.map((l) => JSON.parse(l));
    expect(parsed[0]).toEqual({
      time: '2031-01-01T00:00:00.000Z', level: 'warn', component: 'pipeline.worker', message: 'stage failed',
      jobId, stage: 'screen', attempt: 1, durationMs: 12, costMicros: 5, dropped: 1,
    });
    expect(parsed[1]).toEqual({
      time: '2031-01-01T00:00:00.000Z', level: 'info', component: 'pipeline.worker', message: 'stage claimed',
      jobId, stage: 'screen', attempt: 1, workerId: 'worker-v3', fence: 4,
    });
    expect(parsed[2]).toMatchObject({ errorName: 'Error', errorCode: 'ECONNRESET' });
    expect(parsed[3].message).toBe('[redacted]');
    for (const l of lines) {
      expect(l).not.toContain(IDEA);
      for (const p of PLANTED) expect(l).not.toContain(p);
      expect(l).not.toContain('msg_1');
    }
  });
});
