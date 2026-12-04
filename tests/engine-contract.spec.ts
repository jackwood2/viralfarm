// The engine's frame contract (A5; engine/README.md). Two films are drawn:
//   engine/films/sample   the 7 s sample short
//   engine/films/contract a test film whose red ball moves along a known path, so the frame drawn for t can be
//                         checked to show the scene at t to a single frame; its second shot overrides the grade.
// Runs in system Chrome by default (ENGINE_BROWSER=chrome) or, inside the Playwright Linux image, in bundled
// Chromium with software drawing (ENGINE_BROWSER=swiftshader).
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { openPage, still, diffPngs } from '../engine/tools/page.mjs';

const SAMPLE = '/engine/films/sample/film.js';
const CONTRACT = '/engine/films/contract/film.js';
type Page = Awaited<ReturnType<typeof openPage>>;
type Thing = { name: string; frac: number; box: number[] | null; size: number; safe: boolean; big: boolean; ok: boolean };
type Result = { t: number; shot: string; drawn: boolean; things: Thing[]; ballX?: number };

const render = (p: Page, t: number, noDraw = false): Promise<Result> =>
  p.page.evaluate(([t, noDraw]) => (window as any).renderAt({ t, noDraw }), [t, noDraw] as const);

// The contract film's ball: x(t) = -1.6 + 3.2 t / 3 m, seen from 10 m with a 40° vertical field of view.
const ballScreenX = (t: number) => 540 + (540 * (-1.6 + (3.2 * t) / 3)) / (10 * Math.tan((20 * Math.PI) / 180) * (1080 / 1920));
const FRAME = 1 / 30;

// Centre of the red pixels (r > 170, g and b < 90) in a PNG, decoded inside the page.
async function redCentre(p: Page, png: Buffer): Promise<{ x: number; y: number; n: number }> {
  return p.page.evaluate(async (b64) => {
    const bm = await createImageBitmap(await (await fetch(`data:image/png;base64,${b64}`)).blob(), { colorSpaceConversion: 'none', premultiplyAlpha: 'none' });
    const c = new OffscreenCanvas(bm.width, bm.height), g = c.getContext('2d')!; g.drawImage(bm, 0, 0);
    const d = g.getImageData(0, 0, bm.width, bm.height).data; let sx = 0, sy = 0, n = 0;
    for (let i = 0, k = 0; i < d.length; i += 4, k++) if (d[i] > 170 && d[i + 1] < 90 && d[i + 2] < 90) { sx += k % bm.width; sy += (k / bm.width) | 0; n++; }
    return { x: n ? sx / n : -1, y: n ? sy / n : -1, n };
  }, png.toString('base64'));
}

// Every connection the page makes, including WebSockets and workers, recorded from before the page loads
// anything (through openPage's onPage hook).
function recorder() {
  const urls: string[] = [];
  const onPage = (page: any) => {
    page.on('request', (r: any) => urls.push(r.url()));
    page.on('websocket', (ws: any) => urls.push(ws.url()));
    page.on('worker', (w: any) => urls.push(w.url()));
    page.context().on('request', (r: any) => urls.push(r.url()));
  };
  return { urls, onPage };
}

// Draws `t` as the first frame a fresh page draws after it is ready, and returns the PNG.
async function drawnFresh(film: string, t: number): Promise<Buffer> {
  const p = await openPage({ film });
  try { await render(p, t); return await still(p.page); } finally { await p.close(); }
}

describe('engine frame contract', () => {
  let sample: Page;
  let contract: Page;
  const rec = recorder();
  beforeAll(async () => {
    sample = await openPage({ film: SAMPLE, onPage: rec.onPage } as any);
    contract = await openPage({ film: CONTRACT });
  });
  afterAll(async () => {
    await sample?.close();
    await contract?.close();
  });

  it('the sample film page becomes ready and states its length and shots', async () => {
    const info = await sample.page.evaluate(() => ({
      ready: (window as any).ready, end: (window as any).filmEnd, shots: (window as any).shotTimes, error: (window as any).engineError ?? null,
    }));
    expect(info.error).toBeNull();
    expect(info.ready).toBe(true);
    expect(info.end).toBeGreaterThanOrEqual(6);
    expect(info.end).toBeLessThanOrEqual(8);
    expect(info.shots.length).toBeGreaterThanOrEqual(2);
    expect(info.shots.length).toBeLessThanOrEqual(3);
    expect(info.shots[0][0]).toBe(0);
    for (const [t0, name] of info.shots) { expect(typeof t0).toBe('number'); expect(typeof name).toBe('string'); }
    for (let i = 1; i < info.shots.length; i++) expect(info.shots[i][0]).toBeGreaterThan(info.shots[i - 1][0]);
    expect(typeof sample.renderer).toBe('string');
  });

  it('renderAt draws the scene at the time it is given, to a single frame', async () => {
    for (const t0 of [0.4, 1.0, 2.2]) {
      const seen: (number | Buffer)[] = [];
      for (const t of [t0, t0 + FRAME]) {
        const posed = await render(contract, t, true);
        const ball = posed.things.find((x) => x.name === 'the ball')!;
        // the no-draw data puts the ball where its known path says
        expect(posed.ballX).toBeCloseTo(-1.6 + (3.2 * t) / 3, 6);
        expect(Math.abs((ball.box![0] + ball.box![2]) / 2 - ballScreenX(t))).toBeLessThan(2);
        const drawn = await render(contract, t);
        expect(drawn.t).toBe(t);
        // the picture shows it there (the second shot washes the colour out, so pixels are located in the first shot only)
        if (t < 1.5) {
          const c = await redCentre(contract, await still(contract.page));
          expect(c.n).toBeGreaterThan(5000);
          expect(Math.abs(c.x - ballScreenX(t))).toBeLessThan(2);
          seen.push(c.x);
        } else seen.push(await still(contract.page));
      }
      // one frame later is a different picture: in the first shot the ball has moved about 9.4 px
      if (t0 < 1.5) expect(Math.abs((seen[1] as number) - (seen[0] as number) - (ballScreenX(t0 + FRAME) - ballScreenX(t0)))).toBeLessThan(1.5);
      else expect((await diffPngs(contract.page, seen[0] as Buffer, seen[1] as Buffer)).differing).toBeGreaterThan(1000);
    }
    expect((await render(sample, 6.5)).shot).toBe('land');
  });

  it('a frame depends only on its time: each target drawn first by its own fresh page equals it drawn mid-run', async () => {
    const cases: [string, Page, number[]][] = [[CONTRACT, contract, [0.7, 2.6]], [SAMPLE, sample, [0.6, 3.3, 6.4]]];
    for (const [film, p, targets] of cases) {
      const fresh: Buffer[] = [];
      for (const t of targets) fresh.push(await drawnFresh(film, t));
      const end: number = await p.page.evaluate(() => (window as any).filmEnd);
      // the long-running page draws the film backwards then forwards (every shot, and the contract film's
      // grade override), then each target straight after a frame from the film's last shot
      for (let t = end; t >= 0; t -= 0.2) await render(p, t);
      for (let t = 0; t <= end; t += 0.2) await render(p, t);
      for (let i = 0; i < targets.length; i++) {
        await render(p, end - 0.05);
        await render(p, targets[i]);
        const d = await diffPngs(p.page, fresh[i], await still(p.page));
        expect({ film, t: targets[i], differing: d.differing, box: d.box }).toEqual({ film, t: targets[i], differing: 0, box: null });
      }
    }
  });

  it('the page connects to nothing but its local server (HTTP, WebSocket, workers)', async () => {
    await render(sample, 3.3);
    await sample.page.waitForTimeout(500);
    expect(rec.urls.length).toBeGreaterThan(0);
    const local = (u: string) => u.startsWith(sample.base + '/') || u.startsWith('data:') || u.startsWith('blob:');
    expect([...new Set(rec.urls)].filter((u) => !local(u))).toEqual([]);
    const resources: string[] = await sample.page.evaluate(() => performance.getEntriesByType('resource').map((e) => e.name));
    expect(resources.filter((u) => !local(u))).toEqual([]);
    expect(sample.failed).toEqual([]);
  });

  it('the no-draw switch poses the scene and reports where things are without drawing', async () => {
    const drawn = await render(sample, 1.0);
    const before = await still(sample.page);
    const posed = await render(sample, 6.5, true);
    const after = await still(sample.page);
    expect(posed.drawn).toBe(false);
    expect((await diffPngs(sample.page, before, after)).differing).toBe(0);
    const you1 = drawn.things.find((x) => x.name === 'you');
    const you2 = posed.things.find((x) => x.name === 'you');
    expect(you1 && you2).toBeTruthy();
    expect(you2!.box).not.toEqual(you1!.box);
    expect(posed.shot).not.toBe(drawn.shot);
  });

  it('the sample keeps "you" whole, big enough and inside the safe area all film', async () => {
    const end: number = await sample.page.evaluate(() => (window as any).filmEnd);
    const out: { t: number; you?: Thing }[] = [];
    for (let t = 0; t < end; t += 0.25) {
      const you = (await render(sample, t, true)).things.find((x) => x.name === 'you');
      if (!you || !you.ok || you.frac < 0.98) out.push({ t: +t.toFixed(2), you });
    }
    expect(out).toEqual([]);
  });

  it('a page whose film is missing fails fast with the page\'s own error', async () => {
    const t0 = Date.now();
    await expect(openPage({ film: '/engine/films/no-such-film/film.js', timeout: 60_000 })).rejects.toThrow(/no-such-film/);
    expect(Date.now() - t0).toBeLessThan(20_000);
  });

  // Found 2026-12-04 on an x86 Linux machine: two Chromes at once on an NVIDIA card (ANGLE on Vulkan) lost the
  // page's WebGL context; the page went on "drawing" blank frames without a word, and only the time check's
  // comparison happened to refuse them. A page that has lost its context must refuse to draw, saying why.
  it('a page whose WebGL context is lost refuses to draw, with the reason', async () => {
    const p = await openPage({ film: SAMPLE });
    try {
      await render(p, 0.5);
      await p.page.evaluate(() => { const gl = (document.getElementById('c') as HTMLCanvasElement).getContext('webgl2')!; gl.getExtension('WEBGL_lose_context')!.loseContext(); });
      await new Promise((r) => setTimeout(r, 200));
      await expect(render(p, 0.6)).rejects.toThrow(/WebGL context .*lost/);
      await expect(render(p, 0.6, true)).rejects.toThrow(/WebGL context .*lost/);
    } finally { await p.close(); }
  });
});
