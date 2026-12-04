// REQ-TECH-57: within a job, the full-size render happens once, after the draft has passed the check stage; a job
// whose draft never passes produces no full-size render. The draft and the final are drawn from the same film
// files, with the same renderer.
//
// The render and check stages' runners are called directly on a job saved in a local store (no database), with the
// stand-in agent, rendering in the job's hardened container. The final here is drawn at a quarter of full size
// (FINAL_SCALE 0.25) to keep the file quick: what is tested is how many final renders are made and when, which the
// scale does not change; tests/req-tech-60.spec.ts makes the one full-size final. Skipped without Docker.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { render as renderRunner, check as checkRunner, stageRef, jsonFile, type CheckRecord } from '../lib/pipeline';
import { render as workerRender } from '../worker/index.mjs';
import { unhashedPath } from '../worker/page.mjs';
import {
  pipelineSkipReason, removePipelineContainers, countingHost, pipelineTestConfig, agentTestConfig, StandInAgent, defaultScripts, savedFilmJob,
  stageContext, tempStore, withResult, rendersLogged, filmWrites, ROUND, repoRoot,
} from './helpers/pipeline';

const skip = pipelineSkipReason();
if (skip) console.log(`REQ-TECH-57 ${skip}`);

describe.skipIf(!!skip)('REQ-TECH-57: one full-size render, only after the draft passed', () => {
  const store = tempStore('t57');
  const host = countingHost();
  const config = pipelineTestConfig({ finalScale: 0.25 });
  let job: Awaited<ReturnType<typeof savedFilmJob>>;
  // per-stage time limits, distinct from each other and from the general one, read back from each container
  const RENDER_SECONDS = 3_000, CHECK_SECONDS = 2_400;
  const saved = { r: process.env.JOB_RENDER_MAX_SECONDS, c: process.env.JOB_CHECK_MAX_SECONDS };
  afterAll(() => {
    removePipelineContainers(); store.remove();
    for (const [k, v] of [['JOB_RENDER_MAX_SECONDS', saved.r], ['JOB_CHECK_MAX_SECONDS', saved.c]] as const) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  });

  beforeAll(async () => {
    process.env.JOB_RENDER_MAX_SECONDS = String(RENDER_SECONDS);
    process.env.JOB_CHECK_MAX_SECONDS = String(CHECK_SECONDS);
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
    // the final was drawn in the passing round's container, not the one the agent worked in
    const started = ctx.log.events.filter((e) => e.message === 'container started').map((e) => e.kind);
    expect(started).toEqual(['render', 'check', 'render']);
    expect(rendersLogged(ctx.log, 'final')).toBe(1);
    const files = out.kind === 'finished' ? out.files : new Map();
    const rec = jsonFile<CheckRecord>(files, 'check.json', 'check');
    // the same film files: three hashes, each taken by the worker in the container that used the files
    expect(rec.passingDraftFilm).toMatch(/^[0-9a-f]{64}$/);
    expect(rec.finalFilm).toBe(rec.passingDraftFilm);
    expect(rec.passingProbeFilm).toBe(rec.passingDraftFilm);
    expect(jsonFile<{ filmHash: string }>(files, 'final.json', 'check').filmHash).toBe(rec.finalFilm);
    expect(rec.finalChecks).toEqual([]);
    expect(rec.finalRenderer).toBe(rec.passingDraftRenderer);
    // the final's own record names the same film as the draft's
    expect(jsonFile<{ film: string }>(files, 'final.json', 'check').film).toBe('/job/film.js');
    // and the film files saved with the final are the fixed ones (the hook restored), not the scene stage's
    expect(JSON.parse(files.get('fixture.json')!.toString())).toEqual({});
  }, 900_000);

  it('each container is started for its stage, so the per-stage limits apply (JOB_RENDER_* for the containers that render, JOB_CHECK_* for the agent\'s)', () => {
    // set before any container started (beforeAll below the describe's top); read back from each container
    const kinds = host.starts.map((s) => s.stage);
    console.log(`REQ-TECH-57 container stages: ${JSON.stringify(kinds)}; time limits ${JSON.stringify(host.limits.map((l) => l.maxSeconds))}`);
    expect(kinds.length).toBeGreaterThan(0);
    expect(kinds.every((k) => k === 'render' || k === 'check')).toBe(true);
    expect(kinds).toContain('check');
    host.starts.forEach((s, i) => expect(host.limits[i].maxSeconds).toBe(s.stage === 'render' ? RENDER_SECONDS : CHECK_SECONDS));
  });

  it('a draft that never passes: the attempt fails at the round ceiling and no final render is made', async () => {
    const broken = { rounds: [{ usage: ROUND, writes: filmWrites({ hook: false }) }], outcome: { kind: 'result' as const, output: 'tried' } };
    const ctx = stageContext({ job, stage: 'check', store, host, config, agent: new StandInAgent(defaultScripts({ check: broken })), agentConfig: agentTestConfig(1) });
    const out = await checkRunner(ctx);
    expect(out.kind).toBe('failed');
    expect(rendersLogged(ctx.log, 'final')).toBe(0);
    expect(ctx.log.events.some((e) => e.message === 'render started' && e.kind === 'final')).toBe(false);
  }, 900_000);
});

// "The draft and the final are drawn from the same film files": the film hash that proves it must cover every file
// the film's page can load. filmHash leaves out the render's own outputs (videos, audio, records, temporary files,
// frame and part folders) and node_modules and .git; the render's page (worker/page.mjs) and the check stage's
// probe (lib/pipeline/probe.ts) refuse every such file (verification phase 4, P5). Local browser, no Docker.
describe('REQ-TECH-57: every file the film\'s page can load is in the film hash', () => {
  const dir = path.join(repoRoot, 'tmp', `tech57-unhashed-${process.pid}`);
  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('which URL paths are refused: the names filmHash leaves out, in the film\'s folder, in any case', () => {
    const film = '/job/film.js';
    for (const p of ['/job/look.tmp', '/job/LOOK.TMP', '/job/node_modules/look.js', '/job/.git/HEAD', '/job/out/draft.mp4', '/job/out/draft.mp4.json', '/job/a.parts/x.png', '/job/voice.wav', '/job/%6Eode_modules/x.js']) {
      expect(unhashedPath(p, film), p).toBe(true);
    }
    for (const p of ['/job/film.js', '/job/words.json', '/job/look.js', '/job/sub/look.js', '/engine/x.tmp', '/node_modules/three/build/three.module.js']) {
      expect(unhashedPath(p, film), p).toBe(false);
    }
  });

  it('a film that loads a file the hash leaves out is refused by the render, naming the file', async () => {
    for (const variant of ['tmp', 'module'] as const) {
      const d = path.join(dir, variant);
      fs.mkdirSync(path.join(d, 'node_modules'), { recursive: true });
      fs.writeFileSync(path.join(d, 'node_modules', 'look.js'), "export const SKY = '#2f7fd6';\n");
      fs.writeFileSync(path.join(d, 'look.tmp'), '#cfe9f7\n');
      fs.writeFileSync(path.join(d, 'film.js'), `// test fixture (REQ-TECH-57): loads ${variant === 'tmp' ? 'look.tmp' : 'node_modules/look.js'}
${variant === 'module' ? "import { SKY } from './node_modules/look.js';\n" : "const SKY = '#2f7fd6';\n"}export async function build(E) {
  const tint = ${variant === 'tmp' ? "(await (await fetch(new URL('./look.tmp', import.meta.url))).text()).trim()" : "'#cfe9f7'"};
  const scene = new E.THREE.Scene();
  scene.add(E.skyDome([[-1, tint], [1, SKY]]));
  const cam = E.camera(40);
  function pose(t) { E.look(cam, E.V(0, 1.5 + 0.1 * t, 8), E.V(0, 1.5, 0), 40); return { scene, camera: cam, mb: 1 }; }
  return { end: 1, shots: [[0, 'one']], pose };
}
`);
      const film = `/tmp/tech57-unhashed-${process.pid}/${variant}/film.js`;
      const e: any = await workerRender({ film, first: 0, count: 2, scale: 0.25, out: path.join(dir, `${variant}.mp4`) }).catch((x: any) => x);
      expect(e).toBeInstanceOf(Error);
      expect(e.code).toBe('outside-request');
      expect(e.message).toMatch(variant === 'tmp' ? /look\.tmp, a file the film's hash leaves out/ : /node_modules\/look\.js, a file the film's hash leaves out/);
    }
  }, 120_000);
});
