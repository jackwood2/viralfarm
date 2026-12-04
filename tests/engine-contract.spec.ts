// The engine's frame contract (A5; engine/README.md): the sample film's page becomes ready, draws the frame
// for a time, draws the same pixels for a time whatever was drawn before, asks nothing of the network, and
// can pose without drawing. Runs in system Chrome by default (ENGINE_BROWSER=chrome) or, inside the
// Playwright Linux image, in bundled Chromium with software drawing (ENGINE_BROWSER=swiftshader).
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { openPage, still, diffPngs, SAFE } from '../engine/tools/page.mjs';

const FILM = '/engine/films/sample/film.js';
type Page = Awaited<ReturnType<typeof openPage>>;
type Thing = { name: string; frac: number; box: number[]; safe: boolean };
type Result = { t: number; shot: string; drawn: boolean; things: Thing[] };

const render = (p: Page, t: number, noDraw = false): Promise<Result> =>
  p.page.evaluate(([t, noDraw]) => (window as any).renderAt({ t, noDraw }), [t, noDraw] as const);

describe('engine frame contract', () => {
  let a: Page;
  let b: Page;
  beforeAll(async () => {
    a = await openPage({ film: FILM });
    b = await openPage({ film: FILM });
  });
  afterAll(async () => {
    await a?.close();
    await b?.close();
  });

  it('the sample film page becomes ready and states its length and shots', async () => {
    const info = await a.page.evaluate(() => ({
      ready: (window as any).ready,
      end: (window as any).filmEnd,
      shots: (window as any).shotTimes,
      error: (window as any).engineError ?? null,
    }));
    expect(info.error).toBeNull();
    expect(info.ready).toBe(true);
    expect(info.end).toBeGreaterThanOrEqual(6);
    expect(info.end).toBeLessThanOrEqual(8);
    expect(info.shots.length).toBeGreaterThanOrEqual(2);
    expect(info.shots.length).toBeLessThanOrEqual(3);
    expect(info.shots[0][0]).toBe(0);
    for (let i = 1; i < info.shots.length; i++) expect(info.shots[i][0]).toBeGreaterThan(info.shots[i - 1][0]);
    expect(typeof a.renderer).toBe('string');
  });

  it('renderAt draws the frame for the time it is given', async () => {
    const shots: [number, string][] = await a.page.evaluate(() => (window as any).shotTimes);
    const r1 = await render(a, 0.5);
    expect(r1.t).toBe(0.5);
    expect(r1.drawn).toBe(true);
    expect(r1.shot).toBe(shots[0][1]);
    const png1 = await still(a.page);
    const last = shots[shots.length - 1];
    const r2 = await render(a, last[0] + 0.4);
    expect(r2.shot).toBe(last[1]);
    const png2 = await still(a.page);
    const d = await diffPngs(a.page, png1, png2);
    expect(d.differing).toBeGreaterThan(d.total * 0.2);
    // not a blank or one-colour frame
    expect(d.distinctColoursA).toBeGreaterThan(500);
  });

  it('a frame depends only on its time, not on the frames drawn before it', async () => {
    const end: number = await a.page.evaluate(() => (window as any).filmEnd);
    // b is fresh: it has drawn only the frame at t = 0 that every page draws before it is ready
    const targets = [0.6, 3.3, 6.4];
    const fresh: Buffer[] = [];
    for (const t of targets) { await render(b, t); fresh.push(await still(b.page)); }
    // a draws the whole film backwards and forwards at 5 frames a second first
    for (let t = end; t >= 0; t -= 0.2) await render(a, t);
    for (let t = 0; t <= end; t += 0.2) await render(a, t);
    for (let i = 0; i < targets.length; i++) {
      await render(a, targets[i]);
      const after = await still(a.page);
      const d = await diffPngs(a.page, fresh[i], after);
      expect({ t: targets[i], differing: d.differing, box: d.box }).toEqual({ t: targets[i], differing: 0, box: null });
    }
  });

  it('the page makes no request outside the local server', async () => {
    expect(a.requests.length).toBeGreaterThan(0);
    const outside = a.requests.filter((u: string) => !u.startsWith(a.base + '/') && !u.startsWith('data:') && !u.startsWith('blob:'));
    expect(outside).toEqual([]);
    expect(a.failed).toEqual([]);
  });

  it('the no-draw switch poses the scene and reports where things are without drawing', async () => {
    const drawn = await render(a, 1.0);
    const before = await still(a.page);
    const posed = await render(a, 6.5, true);
    const after = await still(a.page);
    expect(posed.drawn).toBe(false);
    const d = await diffPngs(a.page, before, after);
    expect(d.differing).toBe(0);
    const you1 = drawn.things.find((x) => x.name === 'you');
    const you2 = posed.things.find((x) => x.name === 'you');
    expect(you1).toBeTruthy();
    expect(you2).toBeTruthy();
    expect(you2!.box).not.toEqual(you1!.box);
    expect(posed.shot).not.toBe(drawn.shot);
  });

  it('the sample keeps "you" whole and inside the safe area all film', async () => {
    const end: number = await a.page.evaluate(() => (window as any).filmEnd);
    const out: { t: number; box: number[] }[] = [];
    for (let t = 0; t < end; t += 0.25) {
      const r = await render(a, t, true);
      const you = r.things.find((x) => x.name === 'you');
      if (!you || you.frac < 0.98 || !you.safe) out.push({ t: +t.toFixed(2), box: you ? you.box : [] });
    }
    expect(out).toEqual([]);
    expect(SAFE.x1).toBeGreaterThan(SAFE.x0);
  });

  it('a page whose film is missing fails fast with the page\'s own error', async () => {
    const t0 = Date.now();
    await expect(openPage({ film: '/engine/films/no-such-film/film.js', timeout: 60_000 })).rejects.toThrow(/no-such-film/);
    expect(Date.now() - t0).toBeLessThan(20_000);
  });
});
