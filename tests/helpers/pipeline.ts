// Helpers for the pipeline's tests (lib/pipeline; tests/req-tech-56 … 60): the stand-in agent's scripts for every
// stage, the fixture film and its planted defects, a fixture timeline, the test database and config, a Docker
// host whose containers carry this file's prefix (and their clean-up), and a stage context for calling one runner
// directly. Nothing here calls a provider.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  ScriptedRunner, loadAgentConfig, type AgentConfig, type AgentRunner, type AgentStage, type RunEnd, type RunRequest, type Script, type Timeline,
} from '../../lib/agent';
import { DockerHost, type ContainerLimits, type JobContainer, type StartOptions, type WorkerHost } from '../../lib/host';
import type { Job, JobsConfig, WorkerStage } from '../../lib/jobs';
import { loadJobsConfig } from '../../lib/jobs';
import {
  loadPipelineConfig, LocalFolderStore, StandInVoice, jsonBuffer, memoryLog, attemptTmp, ENGINE_GUIDE,
  type PipelineConfig, type StageContext, type StageStore, type Log,
} from '../../lib/pipeline';
import { createLedgerTestDb, ledgerTestConfig, makeCreator } from './ledger-db';
import { TEST_IMAGE, hostSkipReason } from './host-docker';

export { TEST_IMAGE };
export const repoRoot = path.resolve(__dirname, '..', '..');

/** Every container the pipeline tests start is named with this prefix. */
export const PIPE_PREFIX = 'vf-test-pipeline-';

/** Null if Docker answers and the worker image is built; otherwise why the container tests are skipped. */
export function pipelineSkipReason(): string | null {
  const r = hostSkipReason();
  return r ? r.replace('the worker host tests', 'the pipeline tests that render in the job\'s container') : null;
}

/** Names of containers carrying the pipeline tests' prefix. */
export function pipelineContainers(): string[] {
  const r = spawnSync('docker', ['ps', '-a', '--filter', `name=^${PIPE_PREFIX}`, '--format', '{{.Names}}'], { encoding: 'utf8' });
  return (r.stdout || '').split('\n').map((s) => s.trim()).filter((s) => s.startsWith(PIPE_PREFIX));
}

/** Removes every container carrying the prefix, and only those. */
export function removePipelineContainers(): void {
  const names = pipelineContainers();
  if (names.length) spawnSync('docker', ['rm', '-f', '-v', ...names], { timeout: 120_000 });
}

/** A Docker host that counts its starts and records every container's name and the limits it was started with. */
export function countingHost(): WorkerHost & { starts: StartOptions[]; names: string[]; limits: ContainerLimits[] } {
  const inner = new DockerHost();
  const starts: StartOptions[] = [];
  const names: string[] = [];
  const limits: ContainerLimits[] = [];
  return {
    kind: inner.kind,
    starts,
    names,
    limits,
    async start(opts: StartOptions): Promise<JobContainer> {
      starts.push(opts);
      const c = await inner.start({ image: TEST_IMAGE, ...opts });
      names.push(c.name);
      limits.push(c.limits);
      return c;
    },
  };
}

/** The fixture timeline: three one-second beats, a three-second film. */
export const TIMELINE: Timeline = [
  { type: 'hook', text: 'What if you ran', seconds: 1 },
  { type: 'body', text: 'faster than a car', seconds: 1 },
  { type: 'cta', text: 'Follow for more', seconds: 1 },
];
export const TIMELINE_SECONDS = 3;
export const SCENE = { beats: [{ shot: 'hook', subjects: ['you'] }, { shot: 'chase', subjects: ['you'] }, { shot: 'ask', subjects: ['you'] }] };

/** A planted defect (tests/fixtures/pipeline/good/film.js explains each). */
export type FilmDefect = { hook?: false; subjectX?: number; awayBetween?: true; awayOdd?: true; endShift?: number; freezeFrom?: number; shrinkAt?: number };

export const GOOD_FILM_JS = fs.readFileSync(path.join(repoRoot, 'tests/fixtures/pipeline/good/film.js'), 'utf8');

/** The files a scene-code agent writes for the fixture film, with an optional planted defect. */
export function filmWrites(defect: FilmDefect = {}): Record<string, string> {
  return { 'film.js': GOOD_FILM_JS, 'scene.json': JSON.stringify(SCENE), 'fixture.json': JSON.stringify(defect) };
}

/** Token use of one scripted round (small, inside every placeholder ceiling). */
export const ROUND = { inputTokens: 1200, outputTokens: 300 };

/** What each agent stage does, per call (the n-th call of that stage, from 0). */
export type StageScripts = Partial<Record<AgentStage, Script | ((n: number) => Script)>>;

/** The ordinary scripts: screening passes, the timeline is TIMELINE, the scene is the good film, a check fix writes the good film. */
export function defaultScripts(over: StageScripts = {}): StageScripts {
  return {
    screen: { rounds: [{ usage: { inputTokens: 400, outputTokens: 20 } }], outcome: { kind: 'result', output: 'ok' } },
    timeline: { rounds: [{ usage: ROUND }], outcome: { kind: 'result', output: JSON.stringify(TIMELINE) } },
    scene_code: { rounds: [{ usage: ROUND, writes: filmWrites() }], outcome: { kind: 'result', output: 'film written' } },
    check: { rounds: [{ usage: ROUND, writes: filmWrites() }], outcome: { kind: 'result', output: 'fixed' } },
    ...over,
  };
}

/**
 * The stand-in agent for every stage: one ScriptedRunner (lib/agent's stand-in) per call, playing that stage's
 * script. Records every call by stage.
 */
export class StandInAgent implements AgentRunner {
  readonly calls: { stage: AgentStage; usage: RunEnd['usage']; outcome: RunEnd['outcome']['kind'] }[] = [];
  constructor(private readonly scripts: StageScripts = defaultScripts()) {}
  count(stage: AgentStage): number {
    return this.calls.filter((c) => c.stage === stage).length;
  }
  async run(request: RunRequest): Promise<RunEnd> {
    const s = this.scripts[request.stage];
    if (!s) throw new Error(`no script for the ${request.stage} stage`);
    const script = typeof s === 'function' ? s(this.count(request.stage)) : s;
    const end = await new ScriptedRunner(script).run(request);
    this.calls.push({ stage: request.stage, usage: end.usage, outcome: end.outcome.kind });
    return end;
  }
}

/** The pipeline config for tests: the timeline's bounds fit a three-second film; other sizes as the test asks. */
export function pipelineTestConfig(over: Partial<PipelineConfig> = {}): PipelineConfig {
  return {
    ...loadPipelineConfig({}),
    timelineBounds: { minSeconds: 1, maxSeconds: 90 },
    containerPrefix: PIPE_PREFIX,
    workerImage: TEST_IMAGE,
    draftChunkFrames: 45,
    finalChunkFrames: 30,
    ...over,
  };
}

/** The agent's config: the placeholder ceilings and prices, with the check stage's rounds as the test asks. */
export function agentTestConfig(checkRounds?: number): AgentConfig {
  const c = loadAgentConfig({});
  if (checkRounds !== undefined) c.ceilings.check = { ...c.ceilings.check, maxRounds: checkRounds };
  return c;
}

export function jobsTestConfig(over: Partial<JobsConfig> = {}): JobsConfig {
  return { ...loadJobsConfig({}), leaseSeconds: 30, maxConcurrentJobs: 2, ...over };
}

/** A throwaway database (small pool), one creator with one channel and both caps set. */
export async function pipelineDb(label: string, caps: { manual?: number; autopilot?: number } = {}) {
  const t = await createLedgerTestDb(`pipe${label}`, { poolSize: 6 });
  const creator = await makeCreator(t.pool, { manualCap: caps.manual ?? 10_000, autopilotCap: caps.autopilot ?? 10_000, activePlan: true });
  return { ...t, creator, channelId: creator.channelIds[0], ledgerConfig: ledgerTestConfig() };
}

/** A temporary local store. */
export function tempStore(label: string): LocalFolderStore & { remove(): void } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `vf-pipe-store-${label}-`));
  const s = new LocalFolderStore(dir) as LocalFolderStore & { remove(): void };
  s.remove = () => fs.rmSync(dir, { recursive: true, force: true });
  return s;
}

/**
 * A job as a stage runner sees it, without a database: its timeline, scene code and voice saved in `store`, and
 * (optionally) a render result. For calling one runner directly.
 */
export async function savedFilmJob(store: StageStore, defect: FilmDefect = {}, voice = new StandInVoice()): Promise<Job> {
  const id = randomUUID();
  const put = (stage: string, files: Map<string, Buffer>) => store.put(`jobs/${id}/${stage}/attempt-1`, files);
  const timelineRef = await put('timeline', new Map([['timeline.json', jsonBuffer(TIMELINE)]]));
  const scene = new Map(Object.entries(filmWrites(defect)).map(([k, v]) => [k, Buffer.from(v)]));
  const sceneRef = await put('scene_code', scene);
  const v = await voice.synthesize(TIMELINE);
  const voiceRef = await put('voice', new Map([['voice.wav', v.audio], ['words.json', jsonBuffer(v.words)]]));
  const r = (resultRef: string) => ({ resultRef, attempt: 1, finishedAt: new Date(), actualCostMicros: 0 });
  return {
    id, creatorId: randomUUID(), channelId: randomUUID(), projectId: randomUUID(), kind: 'first', revisionOf: null, flow: 'autopilot', capKind: 'autopilot',
    stage: 'render', state: 'running', attemptsAtStage: 1, leaseHolder: null, leaseExpiresAt: null, fence: 1, blocked: null, endCode: null, endReason: null,
    discardedAt: null, approvedTimelineRef: null, results: { timeline: r(timelineRef), scene_code: r(sceneRef), voice: r(voiceRef) }, revisionBase: null,
    createdAt: new Date(), updatedAt: new Date(),
  };
}

/** Records a finished stage's saved ref on a database-free job. */
export function withResult(job: Job, stage: WorkerStage, resultRef: string): Job {
  return { ...job, results: { ...job.results, [stage]: { resultRef, attempt: 1, finishedAt: new Date(), actualCostMicros: 0 } } };
}

/** A stage context for calling one runner directly. */
export function stageContext(opts: {
  job: Job; stage: WorkerStage; store: StageStore; host: WorkerHost; agent?: AgentRunner; agentConfig?: AgentConfig;
  config?: PipelineConfig; log?: Log; signal?: AbortSignal; attempt?: number;
}): StageContext & { log: ReturnType<typeof memoryLog> } {
  const log = (opts.log as ReturnType<typeof memoryLog>) ?? memoryLog();
  return {
    job: opts.job, stage: opts.stage, attempt: opts.attempt ?? 1, store: opts.store, host: opts.host, agent: opts.agent ?? new StandInAgent(),
    agentConfig: opts.agentConfig ?? agentTestConfig(), voice: new StandInVoice(), config: opts.config ?? pipelineTestConfig(), guide: ENGINE_GUIDE,
    log, signal: opts.signal ?? new AbortController().signal, costs: [], tmp: attemptTmp(opts.job.id, opts.stage, opts.attempt ?? 1),
  };
}

/** The renders a log recorded, by kind. */
export const rendersLogged = (log: { events: { message: string; kind?: unknown }[] }, kind: 'draft' | 'final') =>
  log.events.filter((e) => e.message === 'render finished' && e.kind === kind).length;

/** ffprobe of a file's streams and format. */
export function probeFile(file: string): any {
  const r = spawnSync('ffprobe', ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', file], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`ffprobe failed: ${r.stderr}`);
  return JSON.parse(r.stdout);
}
