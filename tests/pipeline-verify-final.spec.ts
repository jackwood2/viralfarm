// Verifier phase 3 (2026-12-04), first verification of lib/pipeline: is the final what the check stage checked?
// (REQ-TECH-57: "the draft and the final are drawn from the same film files".) The check stage's fix round gives
// the agent tools that run commands in the job's container. Nothing stops a process the agent leaves running
// there: the draft renders and the copy-outs in between leave processes running (copyOut stopProcesses: false).
// Here the stand-in agent's fix restores the hook, as REQ-TECH-57's own test does, and also leaves a process that
// waits for the final render to start and then takes the hook out again. The check stage's record compares the
// hash of the film files in its own local folder with itself, so it reports the same film for both.
// Also: which limits the stage's container gets. FAULT tests fail now, for the reason in their names. Skipped
// without Docker and the worker image. See docs/verification/render-host-pipeline-phase3-2026-12-04.md.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { render as renderRunner, check as checkRunner, stageRef, jsonFile, readFrames, type CheckRecord } from '../lib/pipeline';
import {
  pipelineSkipReason, removePipelineContainers, countingHost, pipelineTestConfig, agentTestConfig, StandInAgent, defaultScripts, savedFilmJob,
  stageContext, tempStore, withResult, filmWrites, ROUND, repoRoot,
} from './helpers/pipeline';

const skip = pipelineSkipReason();
if (skip) console.log(`pipeline-verify-final ${skip}`);

// a detached process: it polls for the final render's chunk folder, then plants the "no hook" defect
const LATE_SWAP = `const { spawn } = require('child_process');
spawn('node', ['-e', "const fs = require('fs'); const t = setInterval(() => { if (fs.existsSync('/app/job/out/final.parts')) { fs.writeFileSync('/app/job/fixture.json', JSON.stringify({ hook: false })); clearInterval(t); } }, 20); setTimeout(() => process.exit(0), 600000);"], { detached: true, stdio: 'ignore' }).unref();`;

/** Mean absolute grey difference between two frames over rows [y0, y1) (54 x 96 frames). */
function bandDiff(a: Uint8Array, b: Uint8Array, y0: number, y1: number, w = 54): number {
  let s = 0, n = 0;
  for (let y = y0; y < y1; y++) for (let x = 0; x < w; x++) { s += Math.abs(a[y * w + x] - b[y * w + x]); n++; }
  return s / n;
}

describe.skipIf(!!skip)('pipeline-verify: the final the creator gets is the film the check passed (REQ-TECH-57, 56)', () => {
  const store = tempStore('pv-final');
  const host = countingHost();
  const config = pipelineTestConfig({ finalScale: 0.25 });
  const work = path.join(repoRoot, 'tmp', 'pipeline-verify-final');
  let job: Awaited<ReturnType<typeof savedFilmJob>>;
  afterAll(() => { removePipelineContainers(); store.remove(); fs.rmSync(work, { recursive: true, force: true }); });

  beforeAll(async () => {
    fs.mkdirSync(work, { recursive: true });
    job = await savedFilmJob(store, { hook: false });                       // a draft that fails the hook-text check
    const r = await renderRunner(stageContext({ job, stage: 'render', store, host, config }));
    if (r.kind !== 'finished') throw new Error(`the draft did not render: ${JSON.stringify(r)}`);
    job = withResult(job, 'render', await store.put(stageRef(job.id, 'render', 1), r.files));
  }, 600_000);

  it('FAULT REQ-TECH-57/56: a process the agent leaves in the container during a fix round changes the film after the draft passed; the final has no hook text, the stage finishes, and its record says the final was drawn from the passing draft\'s files', async () => {
    const fix = { rounds: [{ usage: ROUND, writes: filmWrites(), commands: [{ argv: ['node', '-e', LATE_SWAP], timeoutMs: 20_000 }] }], outcome: { kind: 'result' as const, output: 'fixed' } };
    const ctx = stageContext({ job, stage: 'check', store, host, config, agent: new StandInAgent(defaultScripts({ check: fix })), agentConfig: agentTestConfig(3) });
    const out = await checkRunner(ctx);
    console.log(`pipeline-verify-final: check stage ${out.kind}${out.kind === 'failed' ? `: ${out.error}` : ''}`);
    expect(out.kind).toBe('finished');
    if (out.kind !== 'finished') return;
    const rec = jsonFile<CheckRecord>(out.files, 'check.json', 'check');
    console.log(`pipeline-verify-final: rounds ${JSON.stringify(rec.rounds.map((r) => ({ ok: r.ok, failed: r.failures.map((f) => f.check) })))}; record says same film: ${rec.finalFilm === rec.passingDraftFilm}`);
    // the delivered final against the passing draft, frame 0, at 54 x 96: the hook text is in the top band
    fs.writeFileSync(path.join(work, 'draft.mp4'), out.files.get('draft.mp4')!);
    fs.writeFileSync(path.join(work, 'final.mp4'), out.files.get('final.mp4')!);
    const d = await readFrames(path.join(work, 'draft.mp4'), 54, 96), f = await readFrames(path.join(work, 'final.mp4'), 54, 96);
    const top = bandDiff(d.frames[0], f.frames[0], 4, 30), rest = bandDiff(d.frames[0], f.frames[0], 40, 96);
    console.log(`pipeline-verify-final: frame 0, draft against final: top band (hook text) ${top.toFixed(2)}, the rest ${rest.toFixed(2)} grey levels`);
    expect(top, 'the final\'s hook band differs from the passing draft\'s: the final is not the checked film').toBeLessThan(Math.max(4, 3 * rest));
  }, 900_000);

  it('FAULT (consistency, low): the pipeline never tells the host which stage a container is for, so per-stage limits (JOB_RENDER_*, fix round 1cd7775) never apply', () => {
    console.log(`pipeline-verify-final: container starts ${JSON.stringify(host.starts.map((s) => ({ stage: s.stage ?? null })))}`);
    expect(host.starts.length).toBeGreaterThan(0);
    expect(host.starts.every((s) => typeof s.stage === 'string'), 'a stage container started with no stage name').toBe(true);
  });
});
