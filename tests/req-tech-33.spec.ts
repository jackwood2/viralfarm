// REQ-TECH-33: a frame depends only on its time; a film for which this is not true fails the render.
// RTM: a frame drawn first by a fresh browser equals the same frame drawn mid-run; a deliberately
// history-dependent fixture film fails the render.
// A render draws again, each by a page in a new browser context (no storage, no history): every keyframe-grid
// frame inside its range (where any chunk could start), the frame just after its range (where the next chunk
// starts), sampled frames and frames picked at random from a seed drawn for this render; and draws every frame of
// the range once more at the range's own size, from the run's own address, in TIME_CHECK_STRIDE fresh pages (page r
// draws the frames r, r + stride, ... latest first), comparing each with the run's own frame (the order pass).
import { describe, it, expect, afterAll } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { render, checkedFrames, randomFrames, config } from '../worker/index.mjs';
import { openPage } from '../engine/tools/page.mjs';
import { SAMPLE, fixtureFilm, tempDir, repoRoot } from './helpers/worker-media';

const tmp = tempDir('tech33');
afterAll(() => tmp.remove());

describe('REQ-TECH-33 a frame depends only on its time', () => {
  it('which frames are checked: every keyframe-grid frame after the first, the next chunk\'s first frame, and samples', () => {
    expect(checkedFrames(60, 30, 1, 15, 210)).toEqual({ frames: [90, 89, 75], tail: 90 });
    expect(checkedFrames(0, 60, 2, 15, 60)).toEqual({ frames: [59, 45, 30, 29, 15], tail: null });
    expect(checkedFrames(45, 1, 1, 15, 46)).toEqual({ frames: [], tail: null });
  });

  it('the sample film\'s checked frames, drawn mid-run and by a fresh page, are identical', async () => {
    // frames 60 to 89 run into the fast move with motion blur (from 2.45 s), the heaviest part of the sample
    const rec = await render({ film: SAMPLE, first: 60, count: 30, scale: 0.25, out: tmp.file('s.mp4'), timeCheckFrames: 3 });
    const frames = rec.timeCheck.map((c: any) => c.frame);
    for (const n of [90, 89, 79, 75, 69]) expect(frames).toContain(n);
    // two more, at random between grid points, from the seed recorded for this render
    expect(rec.timeCheckPlan.seed).toMatch(/^[0-9a-f]{8}$/);
    const random = randomFrames(60, 30, 15, 2, rec.timeCheckPlan.seed);
    expect(random).toHaveLength(2);
    for (const n of random) { expect(frames).toContain(n); expect(n % 15).not.toBe(0); }
    for (const c of rec.timeCheck) expect(c.differing).toBe(0);
    // every frame drawn again at the segment's own size, in TIME_CHECK_STRIDE fresh pages, identical to the run's
    expect(rec.orderCheck).toEqual({ frames: 30, scale: 0.25, stride: config().TIME_CHECK_STRIDE, differing: 0 });
    expect(rec.tail!.frame).toBe(90);
    expect(rec.head.frame).toBe(60);
  });

  it('a history-dependent film fails the render, naming the frame and how many pixels differ', async () => {
    const out = tmp.file('h.mp4');
    const err = await render({ film: fixtureFilm('history-dependent'), first: 0, count: 8, scale: 0.25, out }).catch((e: any) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err.code).toBe('time-dependence');
    expect(err.message).toMatch(/frame \d+ .*differs .* in \d+ pixels/);
    expect(fs.existsSync(out)).toBe(false);
    expect(fs.existsSync(out + '.json')).toBe(false);
  });

  it('a film whose history shows only at a chunk boundary fails, in one piece (at the grid frame) and as the chunk before it (at its tail)', async () => {
    const film = fixtureFilm('history-at-boundary');
    const whole: any = await render({ film, first: 0, count: 60, scale: 0.25, out: tmp.file('b_whole.mp4') }).catch((e: any) => e);
    expect(whole.code).toBe('time-dependence');
    // the dependent frames are 30 to 36: the grid frame 30 always catches it, unless a random frame among them
    // (checked first, the checks running latest first) catches it before
    expect(whole.message).toMatch(/^frame 3[0-6] .* in \d+ pixels/);
    const before: any = await render({ film, first: 0, count: 30, scale: 0.25, out: tmp.file('b_a.mp4') }).catch((e: any) => e);
    expect(before.code).toBe('time-dependence');
    expect(before.message).toMatch(/^frame 30 .*the next chunk would start with a different picture/);
  });

  it('a film whose history shows only between grid frames fails: the order check draws every frame with another history', async () => {
    const e: any = await render({ film: fixtureFilm('history-between-grid'), first: 0, count: 60, scale: 0.25, out: tmp.file('bg.mp4') }).catch((x: any) => x);
    expect(e.code).toBe('time-dependence');
    expect(e.message).toMatch(/^frame 2[0-5] /);
  });

  it('a film that keeps its history in sessionStorage fails: fresh pages are new browser contexts, and storage is refused to films', async () => {
    const e: any = await render({ film: fixtureFilm('remembers-in-storage'), first: 0, count: 30, scale: 0.25, out: tmp.file('mem.mp4') }).catch((x: any) => x);
    expect(e.code).toBe('time-dependence');
    const p = await openPage({ film: SAMPLE });
    try {
      const got = await p.page.evaluate(() => ['localStorage', 'sessionStorage', 'indexedDB', 'caches'].map((n) => { try { return (window as any)[n] ? `${n}: available` : `${n}: none`; } catch (e: any) { return `${n}: refused`; } }));
      expect(got).toEqual(['localStorage: refused', 'sessionStorage: refused', 'indexedDB: refused', 'caches: refused']);
    } finally { await p.close(); }
  });

  it('a new seed for every render; the order pass is at the segment\'s own size, and the low-resolution settings it replaced are refused', async () => {
    const a = await render({ film: SAMPLE, first: 0, count: 15, scale: 0.25, out: tmp.file('f1.mp4') });
    const b = await render({ film: SAMPLE, first: 0, count: 15, scale: 0.5, out: tmp.file('f2.mp4') });
    expect(a.timeCheckPlan.seed).not.toBe(b.timeCheckPlan.seed);
    expect(a.orderCheck).toMatchObject({ frames: 15, scale: 0.25, differing: 0 });
    expect(b.orderCheck).toMatchObject({ frames: 15, scale: 0.5, differing: 0 });
    for (const gone of ['TIME_CHECK_ORDER_SCALE', 'TIME_CHECK_FULL']) {
      const old = process.env[gone];
      try { process.env[gone] = '1'; expect(() => config()).toThrow(new RegExp(`${gone} is no longer a setting`)); } finally { if (old === undefined) delete process.env[gone]; else process.env[gone] = old; }
    }
  });

  describe('the order pass against films that can tell a check from the run, or look both ways', () => {
    // fixture films written at run time under tmp/ (served from the repository root, as the engine's page needs)
    const RUN = `tmp/tech33-${process.pid}`;
    const dir = path.join(repoRoot, RUN);
    afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));
    /** A film whose frame 16 is red when the page drew any frame in `near` (offsets from 16) before it, and when `when` holds. */
    function twoSided(name: string, near: number[], when = 'true'): string {
      const d = path.join(dir, name);
      fs.mkdirSync(d, { recursive: true });
      fs.writeFileSync(path.join(d, 'film.js'), `// test fixture (REQ-TECH-33): frame 16 red if a frame at ${JSON.stringify(near)} from it was drawn first
export async function build(E) {
  const { THREE, LAYER } = E;
  const scene = new THREE.Scene();
  scene.add(E.skyDome([[-1, '#cfe9f7'], [1, '#2f7fd6']]));
  const blue = E.setLayer(E.box(2, 2, 2, E.two('#2a57b0')), LAYER.MID); scene.add(blue);
  const red = E.setLayer(E.box(2, 2, 2, E.two('#e23b33')), LAYER.MID); scene.add(red);
  const cam = E.camera(40);
  const scale = Number(new URLSearchParams(location.search).get('scale')) || 1;
  const drawn = new Set();
  function pose(t) {
    const n = Math.round(t * 30);
    const hit = (${when}) && n === 16 && ${JSON.stringify(near)}.some((k) => drawn.has(16 + k));
    drawn.add(n);
    blue.visible = !hit; red.visible = hit; blue.position.set(0, 1, 0); red.position.set(0, 1, 0);
    E.look(cam, E.V(Math.sin(t) * 3, 2, 8), E.V(0, 1, 0), 40);
    return { scene, camera: cam, mb: 1 };
  }
  return { end: 2, shots: [[0, 'one']], pose };
}
`);
      return `/${RUN}/${name}/film.js`;
    }
    const noRandom = { timeCheckRandom: 0 };

    it('a history that looks both ways, within the stride, is caught every time (the random frames switched off, so only the order pass can)', async () => {
      const stride = config().TIME_CHECK_STRIDE;
      const near = Array.from({ length: stride - 1 }, (_, i) => [-(i + 1), i + 1]).flat();
      const e: any = await render({ film: twoSided('both-ways', near), first: 0, count: 60, scale: 0.25, out: tmp.file('both.mp4'), ...noRandom }).catch((x: any) => x);
      expect(e.code).toBe('time-dependence');
      expect(e.message).toMatch(/^frame 16 drawn with another history \(the order pass/);
    });

    it('a film that keeps history only when it is drawn at its full drawing size (its address\'s scale and its canvas\'s width say so) is caught: the order pass is drawn at the run\'s own size and address', async () => {
      const e: any = await render({ film: twoSided('own-size', [-2], "scale === 0.25 && document.getElementById('c').width === 270"), first: 0, count: 30, scale: 0.25, out: tmp.file('own.mp4'), ...noRandom }).catch((x: any) => x);
      expect(e.code).toBe('time-dependence');
      expect(e.message).toMatch(/^frame 16 drawn with another history/);
    });

    it('LIMIT (stated in worker/README.md): a history that looks both ways at exactly the stride passes the order pass; only the random fresh frames can catch it', async () => {
      const stride = config().TIME_CHECK_STRIDE;
      const r: any = await render({ film: twoSided('far', [-stride, stride]), first: 0, count: 60, scale: 0.25, out: tmp.file('far.mp4'), keepFrames: tmp.file('far.frames'), ...noRandom }).catch((x: any) => x);
      expect(r).not.toBeInstanceOf(Error);
      const p = await openPage({ film: twoSided('far', [-stride, stride]), scale: 0.25 });
      try {
        // the run's frame 16 is red (12 came first), a fresh page's is blue: the film is not time-only, and got through
        const fresh = await (async () => { await p.page.evaluate(() => (window as any).renderAt({ t: 16 / 30 })); return (await import('../engine/tools/page.mjs')).still(p.page); })();
        const d = await (await import('../engine/tools/page.mjs')).diffPngs(p.page, fs.readFileSync(tmp.file('far.frames') + '/000016.png'), fresh);
        expect(d.differing).toBeGreaterThan(0);
      } finally { await p.close(); }
    });
  });

  it('the check cannot be switched off by asking for zero sampled frames', async () => {
    await expect(render({ film: SAMPLE, first: 0, count: 2, scale: 0.25, out: tmp.file('z.mp4'), timeCheckFrames: 0 })).rejects.toThrow(/timeCheckFrames/);
  });
});
