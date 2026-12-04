// The stage runners (REQ-PROD-49): one function per stage a worker runs. Each gets the claimed job, loads what
// earlier stages saved, does its work (the model through the agent runner interface, the voice through the
// voice interface, rendering and checking in the job's container) and ends with what to report: the stage
// finished (with the files to save and its cost), failed, or was refused. The worker (worker.ts) saves the files
// and reports to lib/jobs; a runner never writes to the database.
//
//   screen      the agent reads the idea; a refusal ends the job (REQ-PROD-53). ViralFarm's cost.
//   timeline    the agent proposes the timeline, validated by lib/agent (REQ-TECH-54); invalid output fails the attempt
//   scene_code  the agent writes the film (film.js, scene.json and any files it needs) against the engine
//   voice       the voice interface voices the timeline: voice.wav and words.json (REQ-TECH-59)
//   render      a draft, in the job's container, with the worker's own render command (REQ-TECH-39)
//   check       the mechanical checks on the draft; failures go to the agent to fix within the stage's round
//               ceiling, the draft is rendered again after each fix; only when every check passes is the one
//               full-size render made (REQ-TECH-56, 57), and its file checked again
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  containerTools, localFolderTools, mirroredTools, pricingForStage, totalTokens, validateTimeline, validateTimelineText,
  type AgentConfig, type AgentRunner, type AgentStage, type AgentTools, type CallRecord, type Ceilings, type GuideSource, type RunEnd,
  type StageInputs, type Timeline, type UsageReport,
} from '../agent';
import type { FileSet, WorkerHost } from '../host';
import { readFolder } from '../host';
import type { Job, WorkerStage } from '../jobs';
import {
  checkFrameBands, checkGeometry, checkLength, checkPicture, checkSound, draftSeconds, readAudio, readFrames, runChecks,
  type CheckFailure, type CheckReport,
} from './checks';
import type { PipelineConfig } from './config';
import { copyIn, renderInContainer, throwIfAborted, withJobContainer, filmUrl } from './container';
import { agentCallsCost, agentCost, combineCosts, computeCost, type StageCost } from './costs';
import { errorText, type Log } from './log';
import { probeFilm } from './probe';
import { beatSpans, renderBeats, validateScene, type RenderBeat, type SceneDeclaration } from './scene';
import { inputRef, jsonBuffer, jsonFile, type StageStore } from './storage';
import type { VoiceInterface, Word } from './voice';

export type StageOutcome =
  | { kind: 'finished'; files: FileSet; cost: StageCost }
  | { kind: 'failed'; error: string; cost?: StageCost }
  | { kind: 'refused'; reason: string; cost?: StageCost };

export interface StageContext {
  job: Job;
  stage: WorkerStage;
  attempt: number;
  store: StageStore;
  host: WorkerHost;
  agent: AgentRunner;
  agentConfig: AgentConfig;
  voice: VoiceInterface;
  config: PipelineConfig;
  guide: GuideSource;
  log: Log;
  /** Fires when the worker no longer holds the claim: stop at once. */
  signal: AbortSignal;
  /** Every provider cost this attempt has run up so far (read by the worker if the attempt is abandoned). */
  costs: StageCost[];
  /** A temporary folder of this attempt's own, removed by the worker afterwards. */
  tmp: string;
}

export type StageRunner = (ctx: StageContext) => Promise<StageOutcome>;

const NO_COST: StageCost = { provider: 'none', unit: 'none', unitsUsed: 0, costMicros: 0 };
const ids = (ctx: StageContext) => ({ job: ctx.job.id, stage: ctx.stage, attempt: ctx.attempt });

// ---------------------------------------------------------------------------------------------
// Loading what earlier stages saved
// ---------------------------------------------------------------------------------------------

async function stageFiles(ctx: StageContext, stage: WorkerStage): Promise<FileSet> {
  const ref = ctx.job.results[stage]?.resultRef ?? ctx.job.revisionBase?.results[stage]?.resultRef;
  if (!ref) throw new Error(`the ${stage} stage has no saved result`);
  return ctx.store.get(ref);
}

/** The timeline the video is made from: the approved one (manual), else the timeline stage's (autopilot), else a revision's base. */
export async function loadTimeline(store: StageStore, job: Job, bounds: PipelineConfig['timelineBounds']): Promise<Timeline> {
  const ref = job.approvedTimelineRef ?? job.results.timeline?.resultRef ?? job.revisionBase?.timelineRef;
  if (!ref) throw new Error('the job has no timeline yet');
  const t = validateTimeline(jsonFile(await store.get(ref), 'timeline.json', ref), bounds);
  if (!t.valid) throw new Error(`the saved timeline is not valid: ${t.reasons.join(' ')}`);
  return t.timeline;
}

/** Copies a file set into a local folder. */
function writeAll(dir: string, files: FileSet): void {
  for (const [name, data] of files) {
    const full = path.join(dir, name);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, data);
  }
}

const pick = (files: FileSet, names: string[]): FileSet => new Map([...files].filter(([n]) => names.includes(n)));
const without = (files: FileSet, names: string[]): FileSet => new Map([...files].filter(([n]) => !names.includes(n)));
/** sha256 of a set of files, by name and content: tells whether two renders drew from the same film files. */
export function filesHash(files: FileSet): string {
  const h = crypto.createHash('sha256');
  for (const [n, b] of [...files].sort(([a], [b]) => (a < b ? -1 : 1))) h.update(n).update('\0').update(b).update('\0');
  return h.digest('hex');
}

// ---------------------------------------------------------------------------------------------
// The agent
// ---------------------------------------------------------------------------------------------

/**
 * Runs the agent for a stage. The worker's abort signal goes to the runner (a lost claim stops it), and so does a
 * beforePaidCall that refuses any call once the claim is lost; the model and its tiers, the stage's typed inputs,
 * and the tools it acts through (in the job's container when the stage has one, else the local work folder, where
 * commands are refused). The cost is priced per call at the tier each call was billed at (lib/agent).
 */
async function runAgent(
  ctx: StageContext, stage: AgentStage, workDir: string, ceilings: Ceilings = ctx.agentConfig.ceilings[stage],
  extra: { inputs?: StageInputs; tools?: AgentTools } = {},
): Promise<{ end: RunEnd; cost: StageCost }> {
  let last: UsageReport = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, rounds: 0 };
  const calls: CallRecord[] = [];
  const slot = ctx.costs.length;
  ctx.costs.push(NO_COST);
  const end = await ctx.agent.run({
    stage, workDir, guide: ctx.guide, ceilings,
    pricing: pricingForStage(stage, ctx.agentConfig, ceilings),
    inputs: extra.inputs,
    tools: extra.tools ?? localFolderTools(workDir, { signal: ctx.signal }),
    signal: ctx.signal,
    beforePaidCall: () => (ctx.signal.aborted ? { ok: false, reason: 'the worker no longer holds the claim' } : { ok: true }),
    onUsage: (u) => { last = u; if (!calls.length) ctx.costs[slot] = agentCost(u, ctx.agentConfig); },
    onCall: (c) => { calls.push(c); ctx.costs[slot] = agentCallsCost(calls, ctx.agentConfig); },
  });
  last = end.usage;
  // a runner that reports its calls is priced per call; one written before calls existed, from its usage
  const cost = end.calls ? agentCallsCost(end.calls, ctx.agentConfig) : agentCost(last, ctx.agentConfig);
  ctx.costs[slot] = cost;
  ctx.log({ level: 'info', component: 'pipeline.agent', ...ids(ctx), message: 'agent run ended', outcome: end.outcome.kind, rounds: last.rounds, tokens: totalTokens(last), costMicros: cost.costMicros });
  return { end, cost };
}

/** A run that did not end in a result, as the stage's outcome. */
function notResult(end: RunEnd, cost: StageCost): StageOutcome | null {
  const o = end.outcome;
  if (o.kind === 'refusal') return { kind: 'refused', reason: o.reason, cost };
  if (o.kind === 'failure') return { kind: 'failed', error: `the agent failed: ${o.message}`, cost };
  if (o.kind === 'ceiling_reached') return { kind: 'failed', error: `the agent reached its ${o.ceiling} ceiling`, cost };
  return null;
}

function agentDir(ctx: StageContext, name: string): string {
  const d = path.join(ctx.tmp, name);
  fs.mkdirSync(d, { recursive: true });
  return d;
}

// ---------------------------------------------------------------------------------------------
// The runners
// ---------------------------------------------------------------------------------------------

export const screen: StageRunner = async (ctx) => {
  const dir = agentDir(ctx, 'screen');
  const idea = pick(await ctx.store.get(inputRef(ctx.job.id)), ['idea.txt']);
  writeAll(dir, idea);
  const { end, cost } = await runAgent(ctx, 'screen', dir, undefined, { inputs: { stage: 'screen', idea: idea.get('idea.txt')?.toString('utf8') ?? '' } });
  return notResult(end, cost) ?? { kind: 'finished', files: new Map([['screen.json', jsonBuffer({ passed: true })]]), cost };
};

export const timeline: StageRunner = async (ctx) => {
  const dir = agentDir(ctx, 'timeline');
  const idea = pick(await ctx.store.get(inputRef(ctx.job.id)), ['idea.txt']);
  writeAll(dir, idea);
  const { end, cost } = await runAgent(ctx, 'timeline', dir, undefined, { inputs: { stage: 'timeline', idea: idea.get('idea.txt')?.toString('utf8') ?? '' } });
  const other = notResult(end, cost);
  if (other) return other;
  const out = end.outcome.kind === 'result' ? end.outcome.output : '';
  const t = validateTimelineText(out, ctx.config.timelineBounds);
  if (!t.valid) return { kind: 'failed', error: `the agent's timeline is not valid: ${t.reasons.join(' ')}`, cost };
  return { kind: 'finished', files: new Map([['timeline.json', jsonBuffer(t.timeline)]]), cost };
};

/** The files the film is: everything the scene-code agent wrote (inputs it was given are not part of it). */
const INPUTS = ['timeline.json', 'beats.json', 'words.json', 'voice.wav', 'check-report.json'];

export const sceneCode: StageRunner = async (ctx) => {
  const tl = await loadTimeline(ctx.store, ctx.job, ctx.config.timelineBounds);
  const dir = agentDir(ctx, 'scene');
  fs.writeFileSync(path.join(dir, 'timeline.json'), jsonBuffer(tl));
  const { end, cost } = await runAgent(ctx, 'scene_code', dir, undefined, { inputs: { stage: 'scene_code', timeline: tl } });
  const other = notResult(end, cost);
  if (other) return other;
  const film = without(readFolder(dir), INPUTS);
  if (!film.has('film.js')) return { kind: 'failed', error: 'the agent wrote no film.js', cost };
  let scene: unknown;
  try { scene = jsonFile(film, 'scene.json', 'the film'); } catch (e) { return { kind: 'failed', error: errorText(e), cost }; }
  const v = validateScene(scene, tl);
  if (!v.ok) return { kind: 'failed', error: `scene.json: ${v.reasons.join('; ')}`, cost };
  return { kind: 'finished', files: film, cost };
};

export const voice: StageRunner = async (ctx) => {
  const tl = await loadTimeline(ctx.store, ctx.job, ctx.config.timelineBounds);
  const slot = ctx.costs.length;
  ctx.costs.push(NO_COST);
  const v = await ctx.voice.synthesize(tl, { signal: ctx.signal });
  ctx.costs[slot] = v.cost;
  if (v.audioName !== 'voice.wav') throw new Error(`the voice returned ${v.audioName}; the render reads voice.wav`);
  ctx.log({ level: 'info', component: 'pipeline.voice', ...ids(ctx), message: 'voice made', words: v.words.length, seconds: v.seconds, costMicros: v.cost.costMicros });
  return { kind: 'finished', files: new Map([['voice.wav', v.audio], ['words.json', jsonBuffer(v.words)]]), cost: v.cost };
};

/** Everything the render needs in the work folder, from the saved stages. */
async function filmInputs(ctx: StageContext, film: FileSet) {
  const tl = await loadTimeline(ctx.store, ctx.job, ctx.config.timelineBounds);
  const v = validateScene(jsonFile(film, 'scene.json', 'the film'), tl);
  if (!v.ok) throw new Error(`scene.json: ${v.reasons.join('; ')}`);
  const voiceFiles = await stageFiles(ctx, 'voice');
  const words = jsonFile<Word[]>(voiceFiles, 'words.json', 'the voice');
  const beats = renderBeats(v.scene, tl);
  const files: FileSet = new Map([...film, ['timeline.json', jsonBuffer(tl)], ['beats.json', jsonBuffer(beats)], ...pick(voiceFiles, ['voice.wav', 'words.json'])]);
  return { tl, scene: v.scene, words, beats, files };
}

export const render: StageRunner = async (ctx) => {
  const film = without(await stageFiles(ctx, 'scene_code'), INPUTS);
  const { files, beats } = await filmInputs(ctx, film);
  const slot = ctx.costs.length;
  ctx.costs.push(NO_COST);
  const t0 = Date.now();
  try {
    const draft = await withJobContainer(ctx.host, { jobId: ctx.job.id, config: ctx.config, signal: ctx.signal, log: ctx.log, stage: ctx.stage, attempt: ctx.attempt }, async (c) => {
      await copyIn(c, files, ctx.log, ids(ctx));
      return renderInContainer(c, { kind: 'draft', config: ctx.config, log: ctx.log, ctx: ids(ctx) });
    });
    const cost = computeCost(Date.now() - t0, ctx.config, ctx.config.draftRenderWorstCaseMicros);
    ctx.costs[slot] = cost;
    return { kind: 'finished', files: new Map([['draft.mp4', draft.video], ['draft.json', jsonBuffer(draft.record)], ['beats.json', jsonBuffer(beats)]]), cost };
  } catch (e) {
    ctx.costs[slot] = computeCost(Date.now() - t0, ctx.config, ctx.config.draftRenderWorstCaseMicros);
    throw e;
  }
};

/** What the check stage saves next to the final video. */
export interface CheckRecord {
  rounds: { round: number; ok: boolean; failures: CheckFailure[] }[];
  fixRounds: number;
  /** The film files (by hash) the passing draft and the final were drawn from (REQ-TECH-57: the same). */
  passingDraftFilm: string | null;
  finalFilm: string | null;
  passingDraftRenderer: string | null;
  finalRenderer: string | null;
  finalChecks: CheckFailure[];
}

export const check: StageRunner = async (ctx) => {
  let film = without(await stageFiles(ctx, 'scene_code'), INPUTS);
  const inputs = await filmInputs(ctx, film);
  const rendered = await stageFiles(ctx, 'render');
  let draft = rendered.get('draft.mp4');
  let draftRecord = jsonFile<{ renderer: string }>(rendered, 'draft.json', 'the render stage');
  if (!draft) throw new Error('the render stage saved no draft.mp4');
  const ceilings = ctx.agentConfig.ceilings.check;
  const record: CheckRecord = { rounds: [], fixRounds: 0, passingDraftFilm: null, finalFilm: null, passingDraftRenderer: null, finalRenderer: null, finalChecks: [] };
  // every agent call of every fix round, priced together and rounded once (lib/agent: callsCostMicros), so the
  // stage's agent cost stays inside its worst case; a runner that reports no calls is priced from its usage
  const agentCalls: CallRecord[] = [];
  const agentCosts: StageCost[] = [];
  let tokensUsed = 0;
  const local = agentDir(ctx, 'check');
  const draftFile = path.join(ctx.tmp, 'draft.mp4');
  const t0 = Date.now();
  // the container's time (probes, draft renders after fixes, the final) at the PLACEHOLDER rate, bounded by the
  // compute part of the stage's worst case (costs.ts, stageWorstCaseMicros)
  const computeBound = ceilings.maxRounds * ctx.config.draftRenderWorstCaseMicros + ctx.config.finalRenderWorstCaseMicros;
  const compute = () => computeCost(Date.now() - t0, ctx.config, computeBound);
  const computeSlot = ctx.costs.length;
  ctx.costs.push(NO_COST);
  const total = (): StageCost => {
    ctx.costs[computeSlot] = compute();
    const agent = agentCalls.length ? [agentCallsCost(agentCalls, ctx.agentConfig), ...agentCosts] : agentCosts;
    return combineCosts([...agent, ctx.costs[computeSlot]], 'check:agent+render-compute') ?? NO_COST;
  };

  try {
    const outcome = await withJobContainer(ctx.host, { jobId: ctx.job.id, config: ctx.config, signal: ctx.signal, log: ctx.log, stage: ctx.stage, attempt: ctx.attempt }, async (c): Promise<StageOutcome> => {
      await copyIn(c, inputs.files, ctx.log, ids(ctx));
      const hook = beatSpans(inputs.beats, inputs.words, Infinity)[inputs.tl.findIndex((b) => b.type === 'hook')];
      for (let round = 0; ; round++) {
        throwIfAborted(ctx.signal);
        // 1. the checks on the current draft
        fs.writeFileSync(draftFile, draft!);
        const probeArgs = { film: filmUrl(c), step: ctx.config.probeStepSeconds, timeoutMs: ctx.config.probeTimeoutMs };
        const probe = await probeFilm(c, { ...probeArgs, scale: ctx.config.draftScale, drawWindows: [[0, hook.to]] });
        const atFinal = ctx.config.finalScale === ctx.config.draftScale ? probe : await probeFilm(c, { ...probeArgs, scale: ctx.config.finalScale, drawWindows: [] });
        const report: CheckReport = await runChecks({ draftFile, probe, timeline: inputs.tl, scene: inputs.scene, beats: inputs.beats, words: inputs.words, maxStillSeconds: ctx.config.maxStillSeconds });
        const failures = [...report.failures, ...(atFinal === probe ? [] : checkGeometry(atFinal).map((f) => ({ ...f, message: `${f.message} (at the final's size)` })))];
        record.rounds.push({ round, ok: failures.length === 0, failures });
        ctx.log({ level: failures.length ? 'warn' : 'info', component: 'pipeline.check', ...ids(ctx), message: failures.length ? 'draft failed the checks' : 'draft passed the checks', round, failed: failures.map((f) => f.check).join(',') || undefined, measured: report.measured });
        if (!failures.length) break;

        // 2. a failure goes to the agent, within the stage's round ceiling (REQ-TECH-53, 56)
        if (record.fixRounds >= ceilings.maxRounds || tokensUsed >= ceilings.maxTokens) {
          return { kind: 'failed', error: `the draft still fails the checks after ${record.fixRounds} fix round(s), the round ceiling being ${ceilings.maxRounds}: ${failures.map((f) => f.check).join(', ')}`, cost: total() };
        }
        record.fixRounds += 1;
        fs.rmSync(local, { recursive: true, force: true });
        fs.mkdirSync(local, { recursive: true });
        writeAll(local, film);
        writeAll(local, pick(inputs.files, ['timeline.json', 'beats.json', 'words.json']));
        fs.writeFileSync(path.join(local, 'check-report.json'), jsonBuffer({ failures }));
        await copyIn(c, new Map([['check-report.json', jsonBuffer({ failures })]]), ctx.log, ids(ctx));
        // the agent's tools act in this stage's container; what it writes is also kept in `local`, read back below
        const tools = mirroredTools(localFolderTools(local, { signal: ctx.signal }), containerTools(c, { maxTimeoutMs: ctx.agentConfig.toolTimeoutMs ?? 120_000, signal: ctx.signal }));
        const { end, cost } = await runAgent(ctx, 'check', local, { maxRounds: 1, maxTokens: Math.max(1, ceilings.maxTokens - tokensUsed) }, {
          tools, inputs: { stage: 'check', timeline: inputs.tl, failures: failures.map((f) => ({ check: f.check, message: f.message })) },
        });
        if (end.calls) agentCalls.push(...end.calls);
        else agentCosts.push(cost);
        tokensUsed += totalTokens(end.usage);
        const other = notResult(end, cost);
        if (other) return other.kind === 'refused' ? { ...other, cost: total() } : { kind: 'failed', error: (other as { error: string }).error, cost: total() };

        // 3. the fixed film, drawn again as a draft
        const fixed = without(readFolder(local), INPUTS);
        const changed: FileSet = new Map([...fixed].filter(([n, b]) => !film.get(n)?.equals(b)));
        film = fixed;
        const v = validateScene(jsonFile(film, 'scene.json', 'the fixed film'), inputs.tl);
        if (!v.ok) return { kind: 'failed', error: `the fixed scene.json: ${v.reasons.join('; ')}`, cost: total() };
        inputs.scene = v.scene;
        if (changed.size) await copyIn(c, changed, ctx.log, ids(ctx));
        const again = await renderInContainer(c, { kind: 'draft', config: ctx.config, log: ctx.log, ctx: ids(ctx) });
        draft = again.video;
        draftRecord = again.record;
      }

      // 4. the one full-size render (REQ-TECH-57), from the same film files as the passing draft, then its file checked
      record.passingDraftFilm = filesHash(film);
      record.passingDraftRenderer = draftRecord.renderer;
      const final = await renderInContainer(c, { kind: 'final', config: ctx.config, log: ctx.log, ctx: ids(ctx) });
      record.finalFilm = filesHash(film);
      record.finalRenderer = final.record.renderer;
      const finalFile = path.join(ctx.tmp, 'final.mp4');
      fs.writeFileSync(finalFile, final.video);
      const small = await readFrames(finalFile, 54, 96);
      record.finalChecks = [...checkPicture(small), ...checkFrameBands(await readFrames(finalFile, 108, 192)), ...checkLength(await draftSeconds(finalFile), inputs.tl), ...checkSound(await readAudio(finalFile))];
      if (record.finalChecks.length) {
        return { kind: 'failed', error: `the final render fails the checks the draft passed: ${record.finalChecks.map((f) => f.message).join('; ')}`, cost: total() };
      }
      return {
        kind: 'finished',
        cost: total(),
        files: new Map([...film, ['draft.mp4', draft!], ['final.mp4', final.video], ['final.json', jsonBuffer(final.record)], ['check.json', jsonBuffer(record)]]),
      };
    });
    return outcome;
  } finally {
    ctx.costs[computeSlot] = compute();
  }
};

export const RUNNERS: Record<WorkerStage, StageRunner> = { screen, timeline, scene_code: sceneCode, voice, render, check };

/** A fresh temporary folder for one attempt. */
export function attemptTmp(jobId: string, stage: string, attempt: number): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), `vf-pipeline-${jobId.slice(0, 8)}-${stage}-${attempt}-`));
}

export type { RenderBeat, SceneDeclaration };
