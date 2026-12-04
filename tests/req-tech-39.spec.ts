// REQ-TECH-39: a draft render uses the same command at DRAFT_SCALE and DRAFT_FPS; the final render at full
// size happens once, after the check passes.
// RTM: a draft render of the sample film has the draft size and frame rate and the same length in seconds
// as the final.
// The draft is drawn at the smaller size (the engine's scale option), not drawn full and shrunk, so it costs
// less drawing; here also: at the draft scale a frame still depends only on its time, and the picture keeps
// the full-size composition. The second half of the row (the check stage, then one final render) belongs to the
// job pipeline and REQ-PROD-55 and is not tested here.
import { describe, it, expect, afterAll } from 'vitest';
import { renderFilm, render, filmInfo, filmFrames, config, blocks, change, draftMatchFrames, localChange, draftDifference } from '../worker/index.mjs';
import { openPage, still, diffPngs } from '../engine/tools/page.mjs';
import { spawnSync } from 'node:child_process';
import { SAMPLE, SAMPLE_BEATS, sampleWords, tempDir, makeTone, probeJson, fixtureFilm, repoRoot, dockerRunning } from './helpers/worker-media';
import { TEST_IMAGE } from './helpers/host-docker';

const tmp = tempDir('tech39');
afterAll(() => tmp.remove());
const at = (p: any, t: number) => p.page.evaluate((t: number) => (window as any).renderAt({ t }), t);

describe('REQ-TECH-39 the draft render', () => {
  it('has the draft size and rate and the final\'s length in seconds', async () => {
    const { DRAFT_SCALE, DRAFT_FPS } = config();
    expect(DRAFT_SCALE).toBeLessThan(1);
    expect(DRAFT_FPS).toBeLessThan(30);
    const info = await filmInfo({ film: SAMPLE });
    const finalSeconds = filmFrames(info.end, 30) / 30;
    // the sample is 7 s, under the proposed MIN_VIDEO_SECONDS (15): a test value of 5 here
    const r = await renderFilm({ film: SAMPLE, draft: true, audio: makeTone(tmp.file('v.wav'), 6.6), out: tmp.file('draft.mp4'), beats: SAMPLE_BEATS, words: sampleWords(), concurrency: 2, lengthBounds: { min: 5, max: 90 } });
    const v = probeJson(r.file).streams.find((s: any) => s.codec_type === 'video');
    expect([v.width, v.height]).toEqual([Math.round(1080 * DRAFT_SCALE / 2) * 2, Math.round(1920 * DRAFT_SCALE / 2) * 2]);
    expect(v.r_frame_rate).toBe(`${DRAFT_FPS}/1`);
    expect(Math.abs(Number(v.duration) - finalSeconds)).toBeLessThanOrEqual(1 / DRAFT_FPS);
    expect(r.record.draft).toBe(true);
    // the same command: every segment is a render() segment with the draft's scale and rate
    expect(r.segmentRecords.length).toBeGreaterThan(1);
    for (const s of r.segmentRecords) expect(s).toMatchObject({ kind: 'segment', scale: DRAFT_SCALE, fps: DRAFT_FPS });
  });

  it('is drawn at the draft size: frames still depend only on their time, and the composition is the full-size one', async () => {
    const { DRAFT_SCALE } = config();
    const times = [0.6, 3.3, 6.4];
    const fresh: Buffer[] = [];
    for (const t of times) { const q = await openPage({ film: SAMPLE, scale: DRAFT_SCALE }); try { await at(q, t); fresh.push(await still(q.page)); } finally { await q.close(); } }
    const d = await openPage({ film: SAMPLE, scale: DRAFT_SCALE }), f = await openPage({ film: SAMPLE });
    try {
      expect([d.width, d.height]).toEqual([1080 * DRAFT_SCALE, 1920 * DRAFT_SCALE]);                 // the drawing; the page stays 1080 x 1920
      for (let t = 7; t >= 0; t -= 0.25) await at(d, t);
      for (let i = 0; i < times.length; i++) {
        const rd = await at(d, times[i]);
        const small = await still(d.page);
        expect((await diffPngs(d.page, fresh[i], small)).differing).toBe(0);           // time alone decides the frame
        const rf = await at(f, times[i]);
        const big = await still(f.page);
        // the same composition: lettering and named things in the same places (1080 x 1920 units), and the
        // same picture at the scale of 54 x 96 blocks
        expect(rd.letters.map((x: any) => x.box)).toEqual(rf.letters.map((x: any) => x.box));
        expect(rd.things.map((x: any) => x.box)).toEqual(rf.things.map((x: any) => x.box));
        const c = change(await blocks(d.page, small), await blocks(d.page, big));
        console.log(`draft vs full at t=${times[i]}: mean block difference ${c.toFixed(2)} of 255`);
        expect(c).toBeLessThan(4);
      }
    } finally { await d.close(); await f.close(); }
  });

  it('a film sees the same window at every drawing scale; only the canvases are smaller', async () => {
    const { DRAFT_SCALE } = config();
    const seen = async (scale: number) => {
      const p = await openPage({ film: SAMPLE, scale });
      try { return await p.page.evaluate(() => ({ w: innerWidth, h: innerHeight, dpr: devicePixelRatio, css: getComputedStyle(document.getElementById('c')!).width, buffer: (document.getElementById('c') as HTMLCanvasElement).width })); }
      finally { await p.close(); }
    };
    const a = await seen(1), b = await seen(DRAFT_SCALE);
    expect([b.w, b.h, b.dpr]).toEqual([a.w, a.h, a.dpr]);                     // the window: the same at every scale
    expect([a.w, a.h, a.dpr, a.buffer, b.buffer]).toEqual([1080, 1920, 1, 1080, 1080 * DRAFT_SCALE]);
    expect([a.css, b.css]).toEqual(['1080px', `${1080 * DRAFT_SCALE}px`]);    // the canvas laid out at the drawing size
  });

  it('a draft records its comparison with the full-size picture, and a film that draws differently at the draft size is refused', async () => {
    const ok = await render({ film: SAMPLE, first: 30, count: 15, scale: 0.5, fps: 30, out: tmp.file('dc.mp4') });
    expect(ok.draftCheck!.change).toBeLessThan(ok.draftCheck!.max);
    expect(ok.draftCheck!.local).toBeLessThan(ok.draftCheck!.localMax);
    // DRAFT_MATCH_FRAMES frames, the ones the recorded seed names
    expect(ok.draftCheck!.frames.map((x) => x.frame)).toEqual(draftMatchFrames(30, 15, config().DRAFT_MATCH_FRAMES, ok.timeCheckPlan.seed));
    console.log(`REQ-TECH-39 sample draft check: ${JSON.stringify(ok.draftCheck)}`);
    const e: any = await render({ film: fixtureFilm('reads-backing-size'), first: 0, count: 15, scale: 0.5, fps: 30, out: tmp.file('rb.mp4') }).catch((x: any) => x);
    expect(e.code).toBe('draft-mismatch');
    expect(e.message).toMatch(/is not the picture drawn at full size \(mean colour difference of 54 x 96 blocks, the largest channel's, [0-9.]+ of 255, more than 3/);
  });

  it('the compared frames: one in each of DRAFT_MATCH_FRAMES equal parts of the segment, so a difference covering any whole part is always seen', () => {
    for (const seed of ['00000000', '7f3a9c01', 'ffffffff', 'a1b2c3d4']) {
      const f = draftMatchFrames(0, 30, 4, seed);
      expect(f).toHaveLength(4);
      // parts 0-6, 7-14, 15-21, 22-29
      expect(f[0]).toBeGreaterThanOrEqual(0); expect(f[0]).toBeLessThanOrEqual(6);
      expect(f[1]).toBeGreaterThanOrEqual(7); expect(f[1]).toBeLessThanOrEqual(14);
      expect(f[2]).toBeGreaterThanOrEqual(15); expect(f[2]).toBeLessThanOrEqual(21);
      expect(f[3]).toBeGreaterThanOrEqual(22); expect(f[3]).toBeLessThanOrEqual(29);
    }
    expect(draftMatchFrames(10, 2, 4, '00000000')).toEqual([10, 11]);           // never more frames than the segment has
    expect(draftMatchFrames(0, 30, 4, 'abc')).toEqual(draftMatchFrames(0, 30, 4, 'abc'));
  });

  it('the local measure: a difference in a 3 x 3 block patch counts in full there, however small a share of the frame it is', () => {
    const a = new Array(54 * 96).fill(100), b = [...a];
    for (const [x, y] of [[10, 20], [11, 20], [10, 21], [11, 21]]) b[y * 54 + x] = 200;   // 40 x 40 px at full size
    expect(change(a, b)).toBeLessThan(0.1);                                     // the whole-frame mean barely moves
    const l = localChange(a, b);
    expect(l.value).toBeCloseTo(400 / 9, 5);
    expect([10, 11]).toContain(l.at[0]);
  });

  it('a small subject drawn in one place in the draft and elsewhere at full size is refused (the local measure), every time', async () => {
    const e: any = await render({ film: '/tests/fixtures/render-verify3/draft-moves-subject/film.js', first: 0, count: 15, fps: 15, scale: 0.5, out: tmp.file('mv.mp4') }).catch((x: any) => x);
    expect(e.code).toBe('draft-mismatch');
    expect(e.message).toMatch(/around block \(\d+, \d+\).*mean colour difference over 3 x 3 blocks, the largest channel's, [0-9.]+ of 255, more than 30/);
  });

  it('the comparison is in colour: a panel grey in the draft and orange at full size, at the same brightness, is refused (verification phase 4, P3)', async () => {
    const film = '/tests/fixtures/render-verify4/colour-only/film.js';
    const e: any = await render({ film, first: 0, count: 15, fps: 15, scale: 0.5, out: tmp.file('hue.mp4') }).catch((x: any) => x);
    expect(e).toBeInstanceOf(Error);
    expect(e.code).toBe('draft-mismatch');
    // brightness alone does not see it; the colour measure does
    const p = await openPage({ film, scale: 0.5 }), q = await openPage({ film, scale: 1 });
    try {
      await p.page.evaluate(() => (window as any).renderAt({ t: 0.2 })); await q.page.evaluate(() => (window as any).renderAt({ t: 0.2 }));
      const a = await still(p.page), b = await still(q.page);
      const A = await blocks(q.page, a), B = await blocks(q.page, b);
      const c = await draftDifference(q.page, a, b);
      console.log(`REQ-TECH-39 hue only: brightness mean ${change(A, B).toFixed(2)} local ${localChange(A, B).value.toFixed(2)}; colour mean ${c.change.toFixed(2)} local ${c.local.toFixed(2)}`);
      expect(change(A, B)).toBeLessThan(3);
      expect(localChange(A, B).value).toBeLessThan(30);
      expect(c.change).toBeGreaterThan(3);
    } finally { await p.close(); await q.close(); }
  });

  // Found 2026-12-04 on an x86 Linux machine: the sample's last shot drawn at 0.5 or 0.25 lost the road in software
  // (SwiftShader: the ground's two kilometre-wide triangles got depth too coarse for a road 2 cm above them; local
  // up to 160), and on an NVIDIA card its lit windows scattered differently at each size (the buildings' seed was
  // interpolated; local up to 195). So a real draft was refused as draft-mismatch. Every 15 fps frame of that shot,
  // at both sizes, must stay inside the draft check's own limits: in this machine's browser, and in the worker image.
  const LAST_SHOT = [75, 104];
  const measureScript = (base: string) => `
    const { openPage, still } = await import(${JSON.stringify(`${base}/engine/tools/page.mjs`)});
    const { draftDifference } = await import(${JSON.stringify(`${base}/worker/render.mjs`)});
    const full = await openPage({ film: ${JSON.stringify(SAMPLE)} }), out = { renderer: full.renderer, rows: [] };
    try {
      const small = []; for (const s of [0.5, 0.25]) small.push({ s, p: await full.fresh({ scale: s }) });
      for (let n = ${LAST_SHOT[0]}; n <= ${LAST_SHOT[1]}; n++) {
        await full.page.evaluate((t) => window.renderAt({ t }), n / 15); const a = await still(full.page);
        for (const { s, p } of small) { await p.page.evaluate((t) => window.renderAt({ t }), n / 15); const d = await draftDifference(full.page, await still(p.page), a); out.rows.push({ n, s, change: d.change, local: d.local }); }
      }
    } finally { await full.close(); }
    console.log(JSON.stringify(out));`;
  const holds = (label: string, out: { renderer: string; rows: { n: number; s: number; change: number; local: number }[] }) => {
    const { DRAFT_MATCH_MAX, DRAFT_MATCH_LOCAL_MAX } = config();
    for (const s of [0.5, 0.25]) {
      const rows = out.rows.filter((r) => r.s === s), grow = Math.max(1, 0.5 / s);
      const worst = (k: 'change' | 'local') => rows.reduce((w, r) => (r[k] > w[k] ? r : w), rows[0]);
      console.log(`REQ-TECH-39 last shot, ${label} (${out.renderer}), scale ${s}: worst mean ${worst('change').change.toFixed(2)} (frame ${worst('change').n}), worst local ${worst('local').local.toFixed(1)} (frame ${worst('local').n})`);
      expect(rows).toHaveLength(LAST_SHOT[1] - LAST_SHOT[0] + 1);
      expect(rows.filter((r) => r.change > DRAFT_MATCH_MAX * grow || r.local > DRAFT_MATCH_LOCAL_MAX * grow).map((r) => `${r.n}: ${r.change.toFixed(2)} / ${r.local.toFixed(1)}`)).toEqual([]);
    }
  };
  const runNode = (args: string[], input: string, env = process.env) => {
    const r = spawnSync(args[0], args.slice(1), { input, encoding: 'utf8', env, timeout: 900_000, maxBuffer: 1 << 24 });
    if (r.status !== 0) throw new Error(`${args[0]} exited ${r.status}: ${r.stderr.slice(-2000)}`);
    return JSON.parse(r.stdout.trim().split('\n').pop()!);
  };

  it('the sample\'s last shot, every 15 fps frame at 0.5 and 0.25, is the full-size picture within the draft check\'s limits (this machine\'s browser)', () => {
    holds('this machine', runNode([process.execPath, '--input-type=module', '-'], measureScript(repoRoot)));
  }, 900_000);

  it.skipIf(!dockerRunning() || spawnSync('docker', ['image', 'inspect', TEST_IMAGE]).status !== 0)('the same in the worker image (SwiftShader)', () => {
    const name = `vf-test-draft39-${process.pid}`;
    try {
      holds('worker image', runNode(['docker', 'run', '--rm', '-i', '--init', '--cpus=4', '--memory=7g', '--shm-size=2g', '--network', 'none', '--name', name, TEST_IMAGE, 'node', '--input-type=module', '-'], measureScript('/app')));
    } finally { spawnSync('docker', ['rm', '-f', name]); }
  }, 900_000);

  it('DRAFT_SCALE and DRAFT_FPS are read from the environment', () => {
    const old = { ...process.env };
    try {
      process.env.DRAFT_SCALE = '0.25';
      process.env.DRAFT_FPS = '10';
      expect(config()).toMatchObject({ DRAFT_SCALE: 0.25, DRAFT_FPS: 10 });
    } finally {
      process.env = old;
    }
  });
});
