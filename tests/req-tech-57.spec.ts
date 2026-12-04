// REQ-TECH-57: within a job, the full-size render happens once, after the draft has passed the check stage; a job
// whose draft never passes produces no full-size render. The draft and the final are drawn from the same film
// files, with the same renderer.
//
// The render and check stages' runners are called directly on a job saved in a local store (no database), with the
// stand-in agent, rendering in the job's hardened container. The final here is drawn at a quarter of full size
// (FINAL_SCALE 0.25) to keep the file quick: what is tested is how many final renders are made and when, which the
// scale does not change; tests/req-tech-60.spec.ts makes the one full-size final. Skipped without Docker.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { render as renderRunner, check as checkRunner, stageRef, jsonFile, type CheckRecord } from '../lib/pipeline';
import {
  pipelineSkipReason, removePipelineContainers, countingHost, pipelineTestConfig, agentTestConfig, StandInAgent, defaultScripts, savedFilmJob,
  stageContext, tempStore, withResult, rendersLogged, filmWrites, ROUND,
} from './helpers/pipeline';

const skip = pipelineSkipReason();
if (skip) console.log(`REQ-TECH-57 ${skip}`);

describe.skipIf(!!skip)('REQ-TECH-57: one full-size render, only after the draft passed', () => {
  const store = tempStore('t57');
  const host = countingHost();
  const config = pipelineTestConfig({ finalScale: 0.25 });
  let job: Awaited<ReturnType<typeof savedFilmJob>>;
  afterAll(() => { removePipelineContainers(); store.remove(); });

  beforeAll(async () => {
    job = await savedFilmJob(store, { hook: false });                       // a draft that fails the hook-text check
    const r = await renderRunner(stageContext({ job, stage: 'render', store, host, config }));
    if (r.kind !== 'finished') throw new Error(`the draft did not render: ${JSON.stringify(r)}`);
    job = withResult(job, 'render', await store.put(stageRef(job.id, 'render', 1), r.files));
  }, 300_000);

  it('a draft that fails, is fixed and passes: exactly one final render, after the passing check, from the same film files and renderer', async () => {
    const ctx = stageContext({ job, stage: 'check', store, host, config, agent: new StandInAgent(defaultScripts()), agentConfig: agentTestConfig(3) });
    const out = await checkRunner(ctx);
    expect(out.kind).toBe('finished');
    const order = ctx.log.events
      .filter((e) => /draft (passed|failed) the checks|render finished/.test(e.message))
      .map((e) => (e.message === 'render finished' ? `render ${e.kind}` : e.message));
    console.log(`REQ-TECH-57 order: ${order.join(' -> ')}`);
    expect(order).toEqual(['draft failed the checks', 'render draft', 'draft passed the checks', 'render final']);
    expect(rendersLogged(ctx.log, 'final')).toBe(1);
    const files = out.kind === 'finished' ? out.files : new Map();
    const rec = jsonFile<CheckRecord>(files, 'check.json', 'check');
    expect(rec.finalFilm).toBe(rec.passingDraftFilm);
    expect(rec.finalRenderer).toBe(rec.passingDraftRenderer);
    // the final's own record names the same film as the draft's
    expect(jsonFile<{ film: string }>(files, 'final.json', 'check').film).toBe('/job/film.js');
    // and the film files saved with the final are the fixed ones (the hook restored), not the scene stage's
    expect(JSON.parse(files.get('fixture.json')!.toString())).toEqual({});
  });

  it('a draft that never passes: the attempt fails at the round ceiling and no final render is made', async () => {
    const broken = { rounds: [{ usage: ROUND, writes: filmWrites({ hook: false }) }], outcome: { kind: 'result' as const, output: 'tried' } };
    const ctx = stageContext({ job, stage: 'check', store, host, config, agent: new StandInAgent(defaultScripts({ check: broken })), agentConfig: agentTestConfig(1) });
    const out = await checkRunner(ctx);
    expect(out.kind).toBe('failed');
    expect(rendersLogged(ctx.log, 'final')).toBe(0);
    expect(ctx.log.events.some((e) => e.message === 'render started' && e.kind === 'final')).toBe(false);
  });
});
