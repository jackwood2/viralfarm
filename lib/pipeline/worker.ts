// The worker (REQ-TECH-58): claims a job's next stage with lib/jobs, runs that stage's runner, renews the lease
// on a timer while it works, saves the stage's files where a fresh worker can load them (storage.ts), and reports
// the finish, the failure or the refusal with the provider cost and the claim's token. It runs nothing it has not
// claimed, and it abandons a stage (destroying the stage's container, which kills its work) as soon as a renewal
// or a report says the claim is no longer its own.
//
// Paid calls are made here, on the control plane's side (DECISIONS-PENDING 39): the agent runner and the voice
// are called by this process; the job's container gets only files and commands, and no credential.
import fs from 'node:fs';
import {
  loadAgentConfig, type AgentConfig, type AgentRunner, type GuideSource,
} from '../agent';
import type { WorkerHost } from '../host';
import {
  claimNextStage, failAttempt, finishStage, loadJobsConfig, renewLease, reportRefusal,
  type Claim, type Job, type JobsConfig, type WorkerStage,
} from '../jobs';
import { loadLedgerConfig, type Db, type LedgerConfig } from '../ledger';
import { loadPipelineConfig, type PipelineConfig } from './config';
import { combineCosts, stageWorstCaseMicros, type StageCost } from './costs';
import { errorText, jsonLog, type Log } from './log';
import { attemptTmp, loadTimeline, RUNNERS, type StageOutcome, type StageRunner } from './stages';
import { stageRef, type StageStore } from './storage';
import type { VoiceInterface } from './voice';

/** The engine's short guide, relative to the repository root (REQ-TECH-14). */
export const ENGINE_GUIDE: GuideSource = { kind: 'path', path: 'engine/GUIDE.md' };

export interface WorkerDeps {
  /** A pool: the worker opens no transaction of its own while a stage runs. */
  db: Db;
  store: StageStore;
  host: WorkerHost;
  agent: AgentRunner;
  voice: VoiceInterface;
  /** This worker's name, kept on every attempt it claims (server-side only). */
  workerId: string;
  log?: Log;
  agentConfig?: AgentConfig;
  pipelineConfig?: PipelineConfig;
  jobsConfig?: JobsConfig;
  ledgerConfig?: LedgerConfig;
  guide?: GuideSource;
  /** Replaces a stage's runner (tests). */
  runners?: Partial<Record<WorkerStage, StageRunner>>;
}

export type StepOutcome =
  /** The stage finished and the job moved on. */
  | 'finished'
  /** The attempt failed (the job is queued again, or failed after the third). */
  | 'failed'
  /** The model refused; the job is refused. */
  | 'refused'
  /** The claim was lost (a renewal or a report said so): the work was stopped and the result, if any, refused. */
  | 'abandoned'
  /** The worker was killed (opts.kill): it stopped without reporting anything, as a dead process would. */
  | 'killed';

export interface StepReport {
  jobId: string;
  stage: WorkerStage;
  attempt: number;
  outcome: StepOutcome;
  /** What the attempt reported as its provider cost (absent if it reported none). */
  cost?: StageCost;
  /** Where the result was saved (finished only). */
  resultRef?: string;
  /** The failure, for the logs and the attempt (never shown to a creator). */
  error?: string;
  /** The job after the report, when the report was accepted. */
  job?: Job;
  ms: number;
}

/** What a stage's worst case is, for the claim's reservation (REQ-PROD-44). */
function worstCase(deps: Required<Pick<WorkerDeps, 'store' | 'voice'>> & { agentConfig: AgentConfig; pipelineConfig: PipelineConfig }) {
  return async (job: Job, stage: WorkerStage): Promise<number> => {
    const script = stage === 'voice' ? await loadTimeline(deps.store, job, deps.pipelineConfig.timelineBounds) : undefined;
    return stageWorstCaseMicros(stage, { agent: deps.agentConfig, pipeline: deps.pipelineConfig, voice: deps.voice, script });
  };
}

/**
 * Claims and runs one stage. Returns null if nothing is claimable (nothing is started: no container, no agent,
 * no voice). `onlyJobId` limits the claim to one job. `kill` simulates the worker's process dying: when it fires,
 * the renewals stop, the stage's work is stopped (its container destroyed, so the test leaves nothing behind) and
 * nothing is reported; the lease then runs out and another worker can claim the stage.
 */
export async function runNextStage(deps: WorkerDeps, opts: { onlyJobId?: string; kill?: AbortSignal } = {}): Promise<StepReport | null> {
  const log = deps.log ?? jsonLog;
  const agentConfig = deps.agentConfig ?? loadAgentConfig();
  const pipelineConfig = deps.pipelineConfig ?? loadPipelineConfig();
  const jobsConfig = deps.jobsConfig ?? loadJobsConfig();
  const ledgerConfig = deps.ledgerConfig ?? loadLedgerConfig();

  const claim = await claimNextStage(
    deps.db,
    { workerId: deps.workerId, onlyJobId: opts.onlyJobId, worstCaseMicros: worstCase({ store: deps.store, voice: deps.voice, agentConfig, pipelineConfig }) },
    jobsConfig,
    ledgerConfig,
  );
  if (!claim) return null;
  const ids = { job: claim.jobId, stage: claim.stage, attempt: claim.attempt };
  log({ level: 'info', component: 'pipeline.worker', ...ids, message: 'stage claimed', worker: deps.workerId, fence: claim.fence });

  const t0 = Date.now();
  const lost = new AbortController();
  const holder = { jobId: claim.jobId, fence: claim.fence, token: claim.token };
  let leaseExpiresAt = claim.leaseExpiresAt.getTime();
  let killed = false;

  // the lease, renewed at a third of its length; a refusal (or failing to renew before it runs out) loses the claim
  const every = Math.max(200, Math.floor((jobsConfig.leaseSeconds * 1000) / 3));
  let renewing = false;
  const timer = setInterval(async () => {
    if (renewing || lost.signal.aborted) return;
    renewing = true;
    try {
      const r = await renewLease(deps.db, holder, jobsConfig);
      if (r.ok) leaseExpiresAt = r.leaseExpiresAt.getTime();
      else {
        log({ level: 'warn', component: 'pipeline.worker', ...ids, message: 'lease renewal refused: the claim is no longer ours' });
        lost.abort('the lease renewal was refused');
      }
    } catch (e) {
      log({ level: 'warn', component: 'pipeline.worker', ...ids, message: 'lease renewal failed', error: errorText(e) });
      if (Date.now() >= leaseExpiresAt) lost.abort('the lease ran out before it could be renewed');
    } finally {
      renewing = false;
    }
  }, every);
  const onKill = () => {
    killed = true;
    clearInterval(timer);
    lost.abort('the worker was killed');
  };
  if (opts.kill) {
    if (opts.kill.aborted) onKill();
    else opts.kill.addEventListener('abort', onKill, { once: true });
  }

  const tmp = attemptTmp(claim.jobId, claim.stage, claim.attempt);
  const costs: StageCost[] = [];
  const runner = deps.runners?.[claim.stage] ?? RUNNERS[claim.stage];
  let outcome: StageOutcome | { kind: 'abandoned' };
  try {
    const work = runner({
      job: claim.job, stage: claim.stage, attempt: claim.attempt, store: deps.store, host: deps.host, agent: deps.agent, agentConfig,
      voice: deps.voice, config: pipelineConfig, guide: deps.guide ?? ENGINE_GUIDE, log, signal: lost.signal, costs, tmp,
    }).catch((e): StageOutcome => ({ kind: 'failed', error: errorText(e), cost: combineCosts(costs, `${claim.stage}:partial`) }));
    const stopped = new Promise<{ kind: 'abandoned' }>((resolve) => {
      if (lost.signal.aborted) resolve({ kind: 'abandoned' });
      else lost.signal.addEventListener('abort', () => resolve({ kind: 'abandoned' }), { once: true });
    });
    outcome = await Promise.race([work, stopped]);
    if (outcome.kind === 'abandoned') await work.catch(() => undefined); // its container is being destroyed: wait for it to stop
  } finally {
    clearInterval(timer);
    opts.kill?.removeEventListener('abort', onKill);
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  const done = (o: StepOutcome, extra: Partial<StepReport> = {}): StepReport => {
    const r: StepReport = { jobId: claim.jobId, stage: claim.stage, attempt: claim.attempt, outcome: o, ms: Date.now() - t0, ...extra };
    log({ level: o === 'finished' ? 'info' : 'warn', component: 'pipeline.worker', ...ids, message: `stage ${o}`, ms: r.ms, costMicros: r.cost?.costMicros, error: r.error });
    return r;
  };

  if (killed) return done('killed');
  if (outcome.kind === 'abandoned') {
    // REQ-TECH-47, 24: the late report is refused, and its provider cost is logged as ViralFarm's
    const cost = combineCosts(costs, `${claim.stage}:abandoned`);
    await failAttempt(deps.db, { ...holder, stage: claim.stage, error: 'abandoned: the claim was lost', cost }, jobsConfig).catch((e) =>
      log({ level: 'error', component: 'pipeline.worker', ...ids, message: 'late report failed', error: errorText(e) }));
    return done('abandoned', { cost, error: String(lost.signal.reason ?? '') });
  }

  if (outcome.kind === 'finished') {
    const resultRef = await deps.store.put(stageRef(claim.jobId, claim.stage, claim.attempt), outcome.files);
    const r = await finishStage(deps.db, { ...holder, stage: claim.stage, resultRef, cost: outcome.cost }, ledgerConfig);
    if (!r.ok) return done('abandoned', { cost: outcome.cost, resultRef, error: `the finish was refused: ${r.reason}` });
    return done('finished', { cost: outcome.cost, resultRef, job: r.job });
  }
  if (outcome.kind === 'refused') {
    const r = await reportRefusal(deps.db, { ...holder, stage: claim.stage, reason: outcome.reason, cost: outcome.cost });
    if (!r.ok) return done('abandoned', { cost: outcome.cost, error: `the refusal was refused: ${r.reason}` });
    return done('refused', { cost: outcome.cost, job: r.job });
  }
  const r = await failAttempt(deps.db, { ...holder, stage: claim.stage, error: outcome.error, cost: outcome.cost }, jobsConfig);
  if (!r.ok) return done('abandoned', { cost: outcome.cost, error: `the failure report was refused: ${r.reason}` });
  return done('failed', { cost: outcome.cost, error: outcome.error, job: r.job });
}

/**
 * Runs one job's stages one after another until none is claimable (the job ended, waits for approval, waits for
 * budget, or is held by another worker). Returns every step.
 */
export async function runJob(deps: WorkerDeps, jobId: string, opts: { maxSteps?: number; kill?: AbortSignal } = {}): Promise<StepReport[]> {
  const steps: StepReport[] = [];
  for (let i = 0; i < (opts.maxSteps ?? 50); i++) {
    const s = await runNextStage(deps, { onlyJobId: jobId, kill: opts.kill });
    if (!s) break;
    steps.push(s);
    if (s.outcome === 'killed') break;
  }
  return steps;
}
