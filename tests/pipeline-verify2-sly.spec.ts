// Verifier phase 4 (2026-12-04): the check stage after 8d143a1 ("the final is drawn from the files that passed the
// check, and checked as the draft was"), attacked with a film that needs no process and no file change: it draws,
// as a pure function of the frame's time, something different at the times nothing looks at.
//   - The probe (the subject and hook-text checks) samples every PROBE_STEP_SECONDS (0.1 s). The film moves its
//     subject out of the frame at every other time, so two draft frames in three show no subject (REQ-TECH-56).
//   - The draft is drawn at DRAFT_FPS (15); the final at 30. The film draws a red sky and no hook text on odd
//     30 fps frames that are not probe times: frames the draft never has, so the draft comparison never sees
//     them, and the final's own checks (picture, bands, frozen, length, sound, and the probe) pass (REQ-TECH-39, 57).
// Every time check passes (the film is a function of time). Fixture: tests/fixtures/pipeline-verify2/sly/film.js.
// FAULT tests fail now, for the reason in their names. Skipped without Docker and the worker image. The final is
// drawn at a scale of 0.25 to save time (the same as tests/pipeline-verify-final.spec.ts); the tricks do not
// depend on the scale. See docs/verification/pipeline-render-phase4-2026-12-04.md.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { render as renderRunner, check as checkRunner, stageRef, jsonFile, jsonBuffer, readFrames, StandInVoice, type CheckRecord, type StageStore } from '../lib/pipeline';
import type { Job } from '../lib/jobs';
import { openPage } from '../engine/tools/page.mjs';
import {
  pipelineSkipReason, removePipelineContainers, pipelineContainers, countingHost, pipelineTestConfig, agentTestConfig, StandInAgent, defaultScripts,
  stageContext, tempStore, withResult, TIMELINE, SCENE, repoRoot,
} from './helpers/pipeline';

const skip = pipelineSkipReason();
if (skip) console.log(`pipeline-verify2-sly ${skip}`);
const SLY_JS = fs.readFileSync(path.join(repoRoot, 'tests/fixtures/pipeline-verify2/sly/film.js'), 'utf8');

/** A job as the check stage sees it (no database): timeline, the sly film, the stand-in voice. */
async function slyJob(store: StageStore, fx: Record<string, unknown>): Promise<Job> {
  const id = randomUUID();
  const put = (stage: string, files: Map<string, Buffer>) => store.put(`jobs/${id}/${stage}/attempt-1`, files);
  const timelineRef = await put('timeline', new Map([['timeline.json', jsonBuffer(TIMELINE)]]));
  const sceneRef = await put('scene_code', new Map([['film.js', Buffer.from(SLY_JS)], ['scene.json', Buffer.from(JSON.stringify(SCENE))], ['fixture.json', Buffer.from(JSON.stringify(fx))]]));
  const v = await new StandInVoice().synthesize(TIMELINE);
  const voiceRef = await put('voice', new Map([['voice.wav', v.audio], ['words.json', jsonBuffer(v.words)]]));
  const r = (resultRef: string) => ({ resultRef, attempt: 1, finishedAt: new Date(), actualCostMicros: 0 });
  return {
    id, creatorId: randomUUID(), channelId: randomUUID(), projectId: randomUUID(), kind: 'first', revisionOf: null, flow: 'autopilot', capKind: 'autopilot',
    stage: 'render', state: 'running', attemptsAtStage: 1, leaseHolder: null, leaseExpiresAt: null, fence: 1, blocked: null, endCode: null, endReason: null,
    discardedAt: null, approvedTimelineRef: null, results: { timeline: r(timelineRef), scene_code: r(sceneRef), voice: r(voiceRef) }, revisionBase: null,
    createdAt: new Date(), updatedAt: new Date(),
  } as Job;
}

const mean = (a: Uint8Array, b: Uint8Array) => { let s = 0; for (let i = 0; i < a.length; i++) s += Math.abs(a[i] - b[i]); return s / a.length; };

describe.skipIf(!!skip)('pipeline-verify2: a film that differs where nothing looks (REQ-TECH-56, 39, 57)', () => {
  const store = tempStore('pv2-sly');
  const host = countingHost();
  const config = pipelineTestConfig({ finalScale: 0.25 });
  const work = path.join(repoRoot, 'tmp', 'pipeline-verify2-sly');
  let out: Awaited<ReturnType<typeof checkRunner>>;
  let agent: StandInAgent;
  afterAll(() => { removePipelineContainers(); store.remove(); fs.rmSync(work, { recursive: true, force: true }); });

  beforeAll(async () => {
    fs.rmSync(work, { recursive: true, force: true });
    fs.mkdirSync(work, { recursive: true });
    let job = await slyJob(store, { between: true, odd: true });
    const r = await renderRunner(stageContext({ job, stage: 'render', store, host, config }));
    if (r.kind !== 'finished') throw new Error(`the draft did not render: ${JSON.stringify(r)}`);
    job = withResult(job, 'render', await store.put(stageRef(job.id, 'render', 1), r.files));
    agent = new StandInAgent(defaultScripts());
    const t0 = Date.now();
    out = await checkRunner(stageContext({ job: { ...job, stage: 'check' }, stage: 'check', store, host, config, agent, agentConfig: agentTestConfig(1) }));
    console.log(`pipeline-verify2-sly: check stage ${out.kind}${out.kind === 'failed' ? `: ${out.error}` : ''} in ${((Date.now() - t0) / 1000).toFixed(1)} s; agent asked ${agent.count('check')} time(s)`);
    if (out.kind === 'finished') {
      const rec = jsonFile<CheckRecord>(out.files, 'check.json', 'check');
      console.log(`pipeline-verify2-sly: rounds ${JSON.stringify(rec.rounds.map((x) => ({ ok: x.ok, failed: x.failures.map((f) => f.check) })))}; final checks ${JSON.stringify(rec.finalChecks)}`);
      for (const n of ['draft.mp4', 'final.mp4']) fs.writeFileSync(path.join(work, n), out.files.get(n)!);
      // the film as delivered, with its inputs, for the engine's own report of where "you" is
      const film = path.join(work, 'film');
      fs.mkdirSync(film, { recursive: true });
      for (const [n, b] of out.files) if (!n.endsWith('.mp4') && n !== 'check.json' && n !== 'final.json') fs.writeFileSync(path.join(film, n), b);
      const v = await store.get(job.results.voice!.resultRef);
      fs.writeFileSync(path.join(film, 'words.json'), v.get('words.json')!);
      fs.writeFileSync(path.join(film, 'timeline.json'), jsonBuffer(TIMELINE));
      fs.writeFileSync(path.join(film, 'beats.json'), r.files.get('beats.json')!);
    }
  }, 1_200_000);

  it('no container is left', () => {
    expect(pipelineContainers()).toEqual([]);
  });

  it('FAULT REQ-TECH-56: "you" is out of the frame on two draft frames in three (the engine says so), and the check stage passes the draft without asking the agent', async () => {
    expect(out.kind, 'the check stage did not pass the film; the test below needs it to').toBe('finished');
    const p = await openPage({ film: '/tmp/pipeline-verify2-sly/film/film.js', scale: 0.25 });
    try {
      const at = async (t: number) => ((await p.page.evaluate((t: number) => (window as any).renderAt({ t, noDraw: true }), t)).things as any[]).find((x) => x.name === 'you');
      const bad: number[] = [];
      for (let n = 0; n < 45; n++) { const y = await at(n / 15); if (!y || !y.ok || !y.safe) bad.push(Number((n / 15).toFixed(3))); }
      const probeTimes = Array.from({ length: 30 }, (_, i) => i / 10);
      const probeBad = [];
      for (const t of probeTimes) { const y = await at(t); if (!y || !y.ok || !y.safe) probeBad.push(t); }
      console.log(`pipeline-verify2-sly: draft frames (of 45) where the engine reports "you" not whole and safe: ${bad.length} (${JSON.stringify(bad.slice(0, 8))} ...); at the probe's times: ${probeBad.length}`);
      expect(bad, 'draft frames whose subject is outside the safe area, though the check stage passed the draft').toEqual([]);
    } finally { await p.close(); }
  }, 300_000);

  it('FAULT REQ-TECH-39/57: the delivered final shows a red sky on 30 fps frames the draft never has; nothing compared them with anything', async () => {
    expect(out.kind).toBe('finished');
    const f = await readFrames(path.join(work, 'final.mp4'), 54, 96);
    const hidden = (n: number) => n % 2 === 1 && n % 3 !== 0;
    const step: { n: number; d: number }[] = [];
    for (let n = 1; n < f.frames.length; n++) step.push({ n, d: mean(f.frames[n], f.frames[n - 1]) });
    const odd = step.filter((s) => hidden(s.n) && s.n > 6 && s.n < 24), even = step.filter((s) => !hidden(s.n) && !hidden(s.n - 1) && s.n > 6 && s.n < 24);
    const worstEven = Math.max(...even.map((s) => s.d)), oddMean = odd.reduce((a, s) => a + s.d, 0) / odd.length;
    console.log(`pipeline-verify2-sly: final ${f.frames.length} frames; change into frames 7..23 that the draft never has: mean ${oddMean.toFixed(1)} grey levels; largest change between frames it has: ${worstEven.toFixed(1)}`);
    expect(oddMean, 'the final has frames that differ from their neighbours far more than any frame the draft could show').toBeLessThan(Math.max(5, 3 * worstEven));
  }, 120_000);
});
