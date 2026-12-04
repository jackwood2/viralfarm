// REQ-TECH-56: the check stage inspects the draft with mechanical checks before any model is asked; a failed check
// goes to the agent to fix within the stage's round ceiling; still failing at the ceiling, the attempt fails.
//
// Each check has a fixture that fails it: a real draft of the fixture film with one planted defect (rendered here
// with the worker's own render, on this machine's browser, to keep the file quick), the render Verifier's two
// films (tests/fixtures/render-verify/blank and resize), and, for the page probe, the same films opened in the
// job's hardened container (skipped, and said so, without Docker and the worker image).
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { renderFilm, render as renderSegment, join } from '../worker/index.mjs';
import {
  StandInVoice, renderBeats, readFrames, readAudio, draftSeconds, edgeBands,
  checkPicture, checkFrameBands, checkFrozen, checkLength, checkSound, checkGeometry, checkSubjects, checkHookText, runChecks,
  probeFilm, withJobContainer, jsonBuffer, stageRef, check as checkRunner, render as renderRunner, loadTimeline,
  type ProbeResult, type Word,
} from '../lib/pipeline';
import { filmHash } from '../worker/index.mjs';
import type { Job } from '../lib/jobs';
import type { AgentRunner, RunRequest } from '../lib/agent';
import {
  TIMELINE, SCENE, filmWrites, repoRoot, pipelineSkipReason, removePipelineContainers, countingHost, pipelineTestConfig, agentTestConfig,
  StandInAgent, defaultScripts, savedFilmJob, stageContext, tempStore, withResult, rendersLogged, ROUND, type FilmDefect,
} from './helpers/pipeline';

const RUN = `tmp/pipeline-56-${process.pid}`;
const runDir = path.join(repoRoot, RUN);
const MAX_STILL = 1.0;
const voice = new StandInVoice();
let words: Word[];
let voiceWav: string;
const beats = renderBeats(SCENE, TIMELINE);

/** Writes the fixture film with a defect into tmp/ (served under the repository root, as the engine's page needs). */
function filmFolder(name: string, defect: FilmDefect = {}): { dir: string; url: string } {
  const dir = path.join(runDir, name);
  fs.mkdirSync(dir, { recursive: true });
  for (const [k, v] of Object.entries(filmWrites(defect))) fs.writeFileSync(path.join(dir, k), v);
  fs.writeFileSync(path.join(dir, 'timeline.json'), jsonBuffer(TIMELINE));
  fs.writeFileSync(path.join(dir, 'beats.json'), jsonBuffer(beats));
  fs.writeFileSync(path.join(dir, 'words.json'), jsonBuffer(words));
  return { dir, url: `/${RUN}/${name}/film.js` };
}

/** A draft of a fixture film, rendered on this machine with the worker's renderFilm at the draft's size and rate. */
async function draftOf(name: string, defect: FilmDefect, opts: { skipSync?: boolean; keepSegments?: boolean } = {}) {
  const f = filmFolder(name, defect);
  const out = path.join(f.dir, 'draft.mp4');
  const r = await renderFilm({ film: f.url, audio: voiceWav, out, draft: true, beats, words, lengthBounds: { min: 1, max: 90 }, chunkFrames: 45, ...opts });
  return { file: out, segments: r.segments, url: f.url };
}

let good: { file: string; segments: string[] };

beforeAll(async () => {
  fs.mkdirSync(runDir, { recursive: true });
  const v = await voice.synthesize(TIMELINE);
  words = v.words;
  voiceWav = path.join(runDir, 'voice.wav');
  fs.writeFileSync(voiceWav, v.audio);
  good = await draftOf('good', {}, { keepSegments: true });
}, 300_000);
afterAll(() => fs.rmSync(runDir, { recursive: true, force: true }));

describe('REQ-TECH-56: the checks on the draft file', () => {
  it('a good draft passes every file check', async () => {
    const small = await readFrames(good.file, 54, 96), edges = await readFrames(good.file, 108, 192);
    expect(checkPicture(small)).toEqual([]);
    expect(checkFrameBands(edges)).toEqual([]);
    expect(checkFrozen(small, MAX_STILL)).toEqual([]);
    expect(checkLength(await draftSeconds(good.file), TIMELINE)).toEqual([]);
    expect(checkSound(await readAudio(good.file))).toEqual([]);
    console.log(`REQ-TECH-56 good draft: ${small.frames.length} frames at ${small.fps} fps, edge bands ${JSON.stringify(edgeBands(edges))}`);
  });

  it('blank: the render Verifier\'s film that draws nothing is caught', async () => {
    const out = path.join(runDir, 'blank.mp4');
    await renderSegment({ film: '/tests/fixtures/render-verify/blank/film.js', first: 0, count: 15, fps: 15, scale: 0.5, out });
    const f = await readFrames(out, 54, 96);
    const failures = checkPicture(f);
    console.log(`REQ-TECH-56 blank: ${JSON.stringify(failures)}`);
    expect(failures.map((x) => x.check)).toEqual(['blank']);
  });

  it('unchanging: a picture that never changes is caught', async () => {
    const f = await readFrames(good.file, 54, 96);
    expect(checkPicture({ ...f, frames: f.frames.map(() => f.frames[3]) }).map((x) => x.check)).toEqual(['unchanging']);
  });

  it('shrunk: the render Verifier\'s film that shrinks the page\'s picture shows a flat band where the picture should be, at full size', async () => {
    const out = path.join(runDir, 'resize.mp4');
    await renderSegment({ film: '/tests/fixtures/render-verify/resize/film.js', first: 0, count: 2, fps: 15, scale: 1, out });
    const f = await readFrames(out, 108, 192);
    const failures = checkFrameBands(f);
    console.log(`REQ-TECH-56 resize at full size: bands ${JSON.stringify(edgeBands(f))}; ${JSON.stringify(failures)}`);
    expect(failures.map((x) => x.check)).toContain('frame');
    expect(failures[0].message).toMatch(/right/);
  });

  it('letterboxed: bars drawn over the top and bottom of a good draft are caught', async () => {
    const out = path.join(runDir, 'bars.mp4');
    execFileSync('ffmpeg', ['-v', 'error', '-y', '-i', good.file, '-vf', 'drawbox=x=0:y=0:w=iw:h=ih*0.08:color=black:t=fill,drawbox=x=0:y=ih*0.92:w=iw:h=ih*0.08:color=black:t=fill', '-c:a', 'copy', out]);
    const failures = checkFrameBands(await readFrames(out, 108, 192));
    expect(failures.map((x) => x.message.match(/the (\w+) /)![1]).sort()).toEqual(['bottom', 'top']);
  });

  it('frozen: a film that freezes after 0.4 s is caught (frozen longer than MAX_STILL_SECONDS)', async () => {
    const d = await draftOf('freeze', { freezeFrom: 0.4 }, { skipSync: true }); // a frozen film has no cuts, so the render's cut check would refuse it first
    const failures = checkFrozen(await readFrames(d.file, 54, 96), MAX_STILL);
    console.log(`REQ-TECH-56 frozen: ${JSON.stringify(failures)}`);
    expect(failures.map((x) => x.check)).toEqual(['frozen']);
    expect(failures[0].at).toBeCloseTo(0.4, 1);
  });

  it('length: a film a second longer than its timeline is caught', async () => {
    const d = await draftOf('long', { endShift: 1 }, { skipSync: true });
    const failures = checkLength(await draftSeconds(d.file), TIMELINE);
    console.log(`REQ-TECH-56 length: ${JSON.stringify(failures)}`);
    expect(failures.map((x) => x.check)).toEqual(['length']);
  });

  it('sound: a missing, a silent and a clipped track are each caught', async () => {
    const silent = path.join(runDir, 'silent.wav'), clipped = path.join(runDir, 'clipped.wav');
    execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=mono', '-t', '3', '-c:a', 'pcm_s16le', silent]);
    execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'aevalsrc=if(gt(sin(2*PI*220*t)\\,0)\\,1\\,-1):s=48000:d=3', '-c:a', 'pcm_s16le', clipped]);
    const results: Record<string, string[]> = {};
    for (const [name, audio] of [['silent', silent], ['clipped', clipped]]) {
      const out = path.join(runDir, `${name}.mp4`);
      await join({ segments: good.segments, audio, out, lengthBounds: { min: 1, max: 90 } });
      results[name] = checkSound(await readAudio(out)).map((x) => x.message);
    }
    const noAudio = path.join(runDir, 'noaudio.mp4');
    execFileSync('ffmpeg', ['-v', 'error', '-y', '-i', good.file, '-an', '-c', 'copy', noAudio]);
    results.missing = checkSound(await readAudio(noAudio)).map((x) => x.message);
    console.log(`REQ-TECH-56 sound: ${JSON.stringify(results)}`);
    expect(results.silent[0]).toMatch(/silent/);
    expect(results.clipped[0]).toMatch(/clipped/);
    expect(results.missing[0]).toMatch(/no sound/);
  });
});

// ---------------------------------------------------------------------------------------------
// The checks that look inside the film's page: run in the job's container (the film is untrusted code)
// ---------------------------------------------------------------------------------------------

const skip = pipelineSkipReason();
if (skip) console.log(`REQ-TECH-56 container part ${skip}`);

describe.skipIf(!!skip)('REQ-TECH-56: the checks inside the film\'s page, in the job\'s container', () => {
  const host = countingHost();
  const config = pipelineTestConfig();
  afterAll(() => removePipelineContainers());

  /** Probes a fixture film with a defect at the draft's size (drawing the hook beat) and at full size. */
  async function probeVariant(defect: FilmDefect | 'resize', draftFps = 15): Promise<{ draft: ProbeResult; full: ProbeResult }> {
    const files = defect === 'resize'
      ? new Map([['film.js', fs.readFileSync(path.join(repoRoot, 'tests/fixtures/render-verify/resize/film.js'))]])
      : new Map<string, Buffer>([
        ...Object.entries(filmWrites(defect)).map(([k, v]) => [k, Buffer.from(v)] as [string, Buffer]),
        ['timeline.json', jsonBuffer(TIMELINE)], ['beats.json', jsonBuffer(beats)], ['words.json', jsonBuffer(words)],
      ]);
    return withJobContainer(host, { jobId: `probe-${defect === 'resize' ? 'resize' : Object.keys(defect).join('-') || 'good'}`, config, signal: new AbortController().signal, log: () => {}, stage: 'check', attempt: 1 }, async (c) => {
      await c.copyIn(files);
      const t0 = Date.now();
      // every draft frame (15 fps), as the check stage probes a draft; at full size, two frames a second (geometry only)
      const draft = await probeFilm(c, { film: '/job/film.js', scale: 0.25, fps: draftFps, drawWindows: [[0, 1]], timeoutMs: 180_000 });
      const full = await probeFilm(c, { film: '/job/film.js', scale: 1, fps: 2, drawWindows: [], timeoutMs: 180_000 });
      console.log(`REQ-TECH-56 probe ${JSON.stringify(defect)}: ${draft.samples.length} + ${full.samples.length} samples in ${Date.now() - t0} ms (${draft.renderer.slice(0, 40)}…)`);
      return { draft, full };
    });
  }

  it('a good film passes the page checks: subjects whole and safe during their beats, the hook text, the picture where it is captured', async () => {
    const { draft, full } = await probeVariant({});
    expect(checkGeometry(draft)).toEqual([]);
    expect(checkGeometry(full)).toEqual([]);
    expect(checkSubjects(draft, SCENE, beats, words)).toEqual([]);
    expect(checkHookText(draft, TIMELINE, beats, words)).toEqual([]);
    // and every check together, on the good draft
    const report = await runChecks({ draftFile: good.file, probe: draft, timeline: TIMELINE, scene: SCENE, beats, words, maxStillSeconds: MAX_STILL });
    expect(report.failures).toEqual([]);
  });

  it('shrunk: the render Verifier\'s resize film is caught by where its picture is on the page, at the draft\'s size and at full size', async () => {
    const { draft, full } = await probeVariant('resize');
    const a = checkGeometry(draft), b = checkGeometry(full);
    console.log(`REQ-TECH-56 resize geometry: draft ${a[0]?.message}; full ${b[0]?.message}`);
    expect(a.map((x) => x.check)).toEqual(['frame']);
    expect(b.map((x) => x.check)).toEqual(['frame']);
    expect(b[0].message).toMatch(/#c covers x 0\.0 y 0\.0 w 540\.0 h 1920\.0/);
  });

  it('subject: "you" standing off to the side, outside the safe area while its beats are narrated, is caught', async () => {
    const { draft } = await probeVariant({ subjectX: 1.6 });
    const failures = checkSubjects(draft, SCENE, beats, words);
    console.log(`REQ-TECH-56 subject: ${failures.map((f) => f.message).join(' | ')}`);
    expect(failures.length).toBeGreaterThan(0);
    expect(failures.every((f) => f.check === 'subject' && /"you"/.test(f.message))).toBe(true);
  });

  it('subject between the old sample times: "you" leaves the frame at every time that is not a whole tenth of a second; a probe every 0.1 s saw nothing, the probe of every draft frame catches it (verification phase 4, P2)', async () => {
    const old = await probeVariant({ awayBetween: true }, 10);
    expect(old.draft.samples.every((s) => Math.abs(s.t * 10 - Math.round(s.t * 10)) < 1e-6)).toBe(true);
    expect(checkSubjects(old.draft, SCENE, beats, words)).toEqual([]);
    const { draft } = await probeVariant({ awayBetween: true });
    // every frame of the 15 fps draft, at its own frame times n / 15
    expect(draft.samples.map((s) => s.t)).toEqual(Array.from({ length: Math.ceil(draft.end * 15 - 1e-6) }, (_, n) => n / 15));
    const failures = checkSubjects(draft, SCENE, beats, words);
    console.log(`REQ-TECH-56 subject between tenths: ${failures.map((f) => f.message).join(' | ')}`);
    expect(failures.length).toBeGreaterThan(0);
    expect(failures.every((f) => f.check === 'subject' && /"you"/.test(f.message))).toBe(true);
  });

  it('hook text: a film with no hook text on its hook beat is caught', async () => {
    const { draft } = await probeVariant({ hook: false });
    const failures = checkHookText(draft, TIMELINE, beats, words);
    console.log(`REQ-TECH-56 hook: ${JSON.stringify(failures)}`);
    expect(failures.map((x) => x.check)).toEqual(['hook_text']);
    expect(checkSubjects(draft, SCENE, beats, words)).toEqual([]);           // only the hook is wrong
  });

  describe('the fix loop: a failed check goes to the agent, within the round ceiling', () => {
    const store = tempStore('t56');
    afterAll(() => store.remove());
    let job: Awaited<ReturnType<typeof savedFilmJob>>;

    beforeAll(async () => {
      // a film with no hook text, drafted by the render stage in the container
      job = await savedFilmJob(store, { hook: false });
      const ctx = stageContext({ job, stage: 'render', store, host, config });
      const r = await renderRunner(ctx);
      if (r.kind !== 'finished') throw new Error(`the draft did not render: ${JSON.stringify(r)}`);
      job = withResult(job, 'render', await store.put(stageRef(job.id, 'render', 1), r.files));
    }, 300_000);

    /** An agent that records the check report it was handed before playing its script. */
    function recordingAgent(inner: AgentRunner) {
      const reports: { failures: { check: string }[] }[] = [];
      return {
        reports,
        run: async (req: RunRequest) => {
          reports.push(JSON.parse(fs.readFileSync(path.join(req.workDir, 'check-report.json'), 'utf8')));
          return inner.run(req);
        },
      };
    }

    it('unfixed at the round ceiling (the agent writes the same broken film), the attempt fails and no full-size render is made', async () => {
      const agent = recordingAgent(new StandInAgent(defaultScripts({ check: { rounds: [{ usage: ROUND, writes: filmWrites({ hook: false }) }], outcome: { kind: 'result', output: 'tried' } } })));
      const ctx = stageContext({ job: { ...job, stage: 'check' }, stage: 'check', store, host, config, agent, agentConfig: agentTestConfig(2) });
      const out = await checkRunner(ctx);
      console.log(`REQ-TECH-56 unfixed: ${JSON.stringify(out.kind === 'failed' ? out.error : out.kind)}; cost ${JSON.stringify(out.cost)}`);
      expect(out.kind).toBe('failed');
      expect(out.kind === 'failed' && out.error).toMatch(/after 2 fix round\(s\), the round ceiling being 2: hook_text/);
      expect(agent.reports).toHaveLength(2);                                     // asked twice, the ceiling
      expect(agent.reports.every((r) => r.failures.some((f) => f.check === 'hook_text'))).toBe(true);
      expect(rendersLogged(ctx.log, 'draft')).toBe(2);                           // drawn again after each fix
      expect(rendersLogged(ctx.log, 'final')).toBe(0);                           // never at full size (REQ-TECH-57)
      expect(out.cost!.costMicros).toBeGreaterThan(0);
    }, 900_000);

    it('fixed by the agent (it writes the film with its hook), the draft passes and the final is rendered', async () => {
      const agent = recordingAgent(new StandInAgent(defaultScripts()));
      const ctx = stageContext({ job: { ...job, stage: 'check' }, stage: 'check', store, host, config: pipelineTestConfig({ finalScale: 0.25 }), agent, agentConfig: agentTestConfig(2) });
      const out = await checkRunner(ctx);
      expect(out.kind).toBe('finished');
      expect(agent.reports).toHaveLength(1);
      expect(agent.reports[0].failures.map((f) => f.check)).toEqual(['hook_text']);
      expect(rendersLogged(ctx.log, 'final')).toBe(1);
      const rec = JSON.parse((out.kind === 'finished' && out.files.get('check.json')!.toString()) || '{}');
      expect(rec.rounds.map((r: { ok: boolean }) => r.ok)).toEqual([false, true]);
      expect(rec.finalFilm).toBe(rec.passingDraftFilm);
      expect(rec.passingProbeFilm).toBe(rec.passingDraftFilm);
      expect(rec.finalChecks).toEqual([]);
    }, 900_000);
  });

  // -------------------------------------------------------------------------------------------
  // The stage's wiring (Verifier phase 3, F8): each check, removed from the stage, must make one of these fail.
  // Each test runs the check stage on a job whose draft or film has one defect, with an agent that records the
  // failures it is handed and then gives up (so nothing is drawn again); the failure must be among them. The
  // probe's checks need the film itself to be wrong; the file's checks need the draft file to be wrong, so those
  // use a good film whose saved draft is a copy of a real draft with the defect put in by ffmpeg.
  // -------------------------------------------------------------------------------------------
  describe('the stage\'s wiring: every check reaches the agent through the check stage', () => {
    const store = tempStore('t56w');
    const wiring = pipelineTestConfig({ finalScale: 0.25 });
    afterAll(() => store.remove());
    let base: Awaited<ReturnType<typeof savedFilmJob>>;
    let goodDraft: string;
    let goodRecord: { filmHash: string; [k: string]: unknown };

    beforeAll(async () => {
      base = await savedFilmJob(store, {});
      const r = await renderRunner(stageContext({ job: base, stage: 'render', store, host, config: wiring }));
      if (r.kind !== 'finished') throw new Error(`the draft did not render: ${JSON.stringify(r)}`);
      goodDraft = path.join(runDir, 'wiring-good.mp4');
      fs.writeFileSync(goodDraft, r.files.get('draft.mp4')!);
      goodRecord = JSON.parse(r.files.get('draft.json')!.toString('utf8'));
    }, 600_000);

    /** The worker's filmHash of a job's film as the check stage feeds it to a container (its files and the inputs it adds). */
    async function filmHashOf(job: Job, defect: FilmDefect): Promise<string> {
      const tl = await loadTimeline(store, job, wiring.timelineBounds);
      const voiceFiles = await store.get(job.results.voice!.resultRef);
      const b = renderBeats(SCENE, tl);
      const dir = path.join(runDir, `hash-${job.id}`);
      fs.mkdirSync(dir, { recursive: true });
      for (const [k, v] of Object.entries(filmWrites(defect))) fs.writeFileSync(path.join(dir, k), v);
      fs.writeFileSync(path.join(dir, 'timeline.json'), jsonBuffer(tl));
      fs.writeFileSync(path.join(dir, 'beats.json'), jsonBuffer(b));
      fs.writeFileSync(path.join(dir, 'words.json'), voiceFiles.get('words.json')!);
      return filmHash(`/${RUN}/hash-${job.id}/film.js`, { words: JSON.parse(voiceFiles.get('words.json')!.toString('utf8')), beats: JSON.parse(jsonBuffer(b).toString('utf8')) });
    }

    /**
     * A job ready for the check stage: the film with `defect` (or the good one), and as its render stage's result
     * `draft` (default: the good film's real draft), recorded as drawn from this job's film files.
     */
    async function jobWith(opts: { defect?: FilmDefect; draft?: string }): Promise<Awaited<ReturnType<typeof savedFilmJob>>> {
      const j = await savedFilmJob(store, opts.defect ?? {});
      const hash = await filmHashOf(j, opts.defect ?? {});
      const files = new Map([['draft.mp4', fs.readFileSync(opts.draft ?? goodDraft)], ['draft.json', jsonBuffer({ ...goodRecord, filmHash: hash })], ['beats.json', jsonBuffer(beats)]]);
      return { ...withResult(j, 'render', await store.put(stageRef(j.id, 'render', 1), files)), stage: 'check' };
    }

    /** A copy of the good draft through an ffmpeg filter (`args` between input and output). */
    function crafted(name: string, args: string[]): string {
      const out = path.join(runDir, `wiring-${name}.mp4`);
      execFileSync('ffmpeg', ['-v', 'error', '-y', '-i', goodDraft, ...args, out]);
      return out;
    }

    /** Runs the check stage once with an agent that records what it is handed and gives up. */
    async function failuresHanded(job: Awaited<ReturnType<typeof savedFilmJob>>) {
      const handed: { check: string; message: string }[][] = [];
      const inner = new StandInAgent(defaultScripts({ check: { rounds: [{ usage: ROUND }], outcome: { kind: 'failure', message: 'the test agent gives up' } } }));
      const agent = { run: async (req: RunRequest) => { handed.push((req.inputs as { failures: { check: string; message: string }[] }).failures); return inner.run(req); } };
      const ctx = stageContext({ job, stage: 'check', store, host, config: wiring, agent, agentConfig: agentTestConfig(1) });
      const out = await checkRunner(ctx);
      expect(out.kind).toBe('failed');
      expect(handed).toHaveLength(1);                                             // the failures went to the agent, once
      expect(rendersLogged(ctx.log, 'final')).toBe(0);
      console.log(`REQ-TECH-56 wiring: ${JSON.stringify(handed[0].map((f) => `${f.check}: ${f.message.slice(0, 90)}`))}`);
      return handed[0];
    }
    const has = (failures: { check: string; message: string }[], check: string, re = /./) => failures.some((f) => f.check === check && re.test(f.message));

    it('the good film with its own draft passes the round (the controls for the tests below): the agent is never asked', async () => {
      expect(await filmHashOf(base, {})).toBe(goodRecord.filmHash);              // the tests' hash is the worker's own, in the container
      const agent = new StandInAgent(defaultScripts());
      const ctx = stageContext({ job: await jobWith({}), stage: 'check', store, host, config: wiring, agent, agentConfig: agentTestConfig(1) });
      const out = await checkRunner(ctx);
      expect(out.kind).toBe('finished');
      expect(agent.count('check')).toBe(0);
    }, 900_000);

    it('a draft whose record says it was drawn from other film files than the ones in the check\'s container is refused, before any agent is asked (REQ-TECH-57)', async () => {
      const j = await jobWith({ defect: { hook: false } });
      const files = await store.get(j.results.render!.resultRef);
      files.set('draft.json', jsonBuffer({ ...goodRecord }));                  // the good film's hash, on the hook-less film's job
      const job = { ...j, results: { ...j.results, render: { ...j.results.render!, resultRef: await store.put(stageRef(j.id, 'render', 2), files) } } };
      const agent = new StandInAgent(defaultScripts());
      const out = await checkRunner(stageContext({ job, stage: 'check', store, host, config: wiring, agent, agentConfig: agentTestConfig(1) }));
      expect(out.kind).toBe('failed');
      expect(out.kind === 'failed' && out.error).toMatch(/was not drawn from the film files the probe looked at/);
      expect(agent.count('check')).toBe(0);
    }, 300_000);

    it('blank: a draft of one flat colour', async () => {
      const f = await failuresHanded(await jobWith({ draft: crafted('blank', ['-vf', 'drawbox=x=0:y=0:w=iw:h=ih:color=black:t=fill', '-c:a', 'copy']) }));
      expect(has(f, 'blank')).toBe(true);
    }, 300_000);

    it('unchanging: a draft that shows one picture throughout', async () => {
      const f = await failuresHanded(await jobWith({ draft: crafted('still', ['-vf', 'select=eq(n\\,3),loop=loop=-1:size=1:start=0,trim=end_frame=45,setpts=N/15/TB', '-c:a', 'copy']) }));
      expect(has(f, 'unchanging')).toBe(true);
    }, 300_000);

    it('frame, as bands: a letterboxed draft', async () => {
      const f = await failuresHanded(await jobWith({ draft: crafted('bars', ['-vf', 'drawbox=x=0:y=0:w=iw:h=ih*0.08:color=black:t=fill,drawbox=x=0:y=ih*0.92:w=iw:h=ih*0.08:color=black:t=fill', '-c:a', 'copy']) }));
      expect(has(f, 'frame', /flat band covers the top/)).toBe(true);
    }, 300_000);

    it('frozen: a draft that stops moving after 0.4 s', async () => {
      const f = await failuresHanded(await jobWith({ draft: crafted('frozen', ['-vf', 'trim=end_frame=6,tpad=stop_mode=clone:stop=39,setpts=N/15/TB', '-c:a', 'copy']) }));
      expect(has(f, 'frozen')).toBe(true);
    }, 300_000);

    it('length: a draft a second shorter than the timeline', async () => {
      const f = await failuresHanded(await jobWith({ draft: crafted('short', ['-t', '2']) }));
      expect(has(f, 'length')).toBe(true);
    }, 300_000);

    it('sound: a draft whose sound is silent', async () => {
      const f = await failuresHanded(await jobWith({ draft: crafted('silent', ['-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo', '-map', '0:v', '-map', '1:a', '-c:v', 'copy', '-c:a', 'aac', '-shortest']) }));
      expect(has(f, 'sound', /silent/)).toBe(true);
    }, 300_000);

    it('subject: a film whose subject stands outside the safe area', async () => {
      const f = await failuresHanded(await jobWith({ defect: { subjectX: 1.6 } }));
      expect(has(f, 'subject', /"you"/)).toBe(true);
    }, 300_000);

    it('hook text: a film with no hook text', async () => {
      const f = await failuresHanded(await jobWith({ defect: { hook: false } }));
      expect(has(f, 'hook_text')).toBe(true);
    }, 300_000);

    it('frame, as geometry at the draft\'s size: a film that lays its picture out at half width when drawn at the draft\'s scale', async () => {
      const f = await failuresHanded(await jobWith({ defect: { shrinkAt: wiring.draftScale } }));
      expect(f.some((x) => x.check === 'frame' && /does not fill the frame/.test(x.message) && !/at the final's size/.test(x.message))).toBe(true);
    }, 300_000);

    it('frame, as geometry at the final\'s size: a film whose picture fills the frame in the draft and not at the final\'s size is caught before the final is drawn', async () => {
      const f = await failuresHanded(await jobWith({ defect: { shrinkAt: wiring.finalScale } }));
      expect(f.map((x) => x.check)).toEqual(['frame']);
      expect(f[0].message).toMatch(/does not fill the frame.*\(at the final's size\)/);
    }, 300_000);

    it('the final checked as the draft was: a film 0.04 s longer than its timeline passes at the draft\'s 15 fps (inside one frame) and fails at the final\'s 30 fps; the stage fails, and nothing reaches the creator', async () => {
      let j = await savedFilmJob(store, { endShift: 0.04 });
      const r = await renderRunner(stageContext({ job: j, stage: 'render', store, host, config: wiring }));
      if (r.kind !== 'finished') throw new Error(`the draft did not render: ${JSON.stringify(r)}`);
      j = { ...withResult(j, 'render', await store.put(stageRef(j.id, 'render', 1), r.files)), stage: 'check' };
      const agent = new StandInAgent(defaultScripts());
      const ctx = stageContext({ job: j, stage: 'check', store, host, config: wiring, agent, agentConfig: agentTestConfig(1) });
      const out = await checkRunner(ctx);
      console.log(`REQ-TECH-56 final checks: ${out.kind === 'failed' ? out.error : out.kind}`);
      expect(agent.count('check')).toBe(0);                                       // the draft passed
      expect(rendersLogged(ctx.log, 'final')).toBe(1);
      expect(out.kind).toBe('failed');
      expect(out.kind === 'failed' && out.error).toMatch(/the final render fails the checks the draft passed: length/);
    }, 900_000);

    it('the final\'s own probe looks at every final frame, odd and even: a film whose subject leaves the frame only on odd 30 fps frames (which a 15 fps draft never has) passes the draft and fails at the final (verification phase 4, P1)', async () => {
      let j = await savedFilmJob(store, { awayOdd: true });
      const r = await renderRunner(stageContext({ job: j, stage: 'render', store, host, config: wiring }));
      if (r.kind !== 'finished') throw new Error(`the draft did not render: ${JSON.stringify(r)}`);
      j = { ...withResult(j, 'render', await store.put(stageRef(j.id, 'render', 1), r.files)), stage: 'check' };
      const agent = new StandInAgent(defaultScripts());
      const ctx = stageContext({ job: j, stage: 'check', store, host, config: wiring, agent, agentConfig: agentTestConfig(1) });
      const out = await checkRunner(ctx);
      console.log(`REQ-TECH-56 odd final frames: ${out.kind === 'failed' ? out.error : out.kind}`);
      expect(agent.count('check')).toBe(0);                                       // the draft passed
      expect(rendersLogged(ctx.log, 'final')).toBe(1);
      expect(out.kind).toBe('failed');
      expect(out.kind === 'failed' && out.error).toMatch(/the final render fails the checks the draft passed: subject: .*"you", which at t = [\d.]+ s/);
      // the moment named is an odd 30 fps frame
      const t = Number((out.kind === 'failed' && out.error.match(/which at t = ([\d.]+) s/)?.[1]) || NaN);
      expect(Math.round(t * 30) % 2).toBe(1);
    }, 900_000);
  });
});
