// The picture-based guard on the film's shot list (REQ-TECH-40). A film's shot list says when each shot starts;
// the sync check rests on it. For a shot the film declares a cut (the default) the picture must really change
// sharply at that shot's first frame, and not at the frames just before or after it; for a shot it declares
// "continuous" there must be no hidden hard cut near its start, and its subjects must be on screen from its
// first frame. Otherwise the shot list is not telling the truth about the picture.
//
// The measure: each frame reduced to a grid of 54 x 96 block averages of its brightness (which washes out
// the engine's per-pixel grain), and the change between two frames is the mean absolute difference of
// those blocks, on a 0 to 255 scale.
import { RenderError } from './errors.mjs';
import { firstFrameAt } from './sync.mjs';

const GX = 54, GY = 96;

/** Block-averaged brightness of a PNG, decoded in the page: GX * GY numbers, 0 to 255. */
export function blocks(page, png) {
  return page.evaluate(async ([b64, GX, GY]) => {
    const bm = await createImageBitmap(await (await fetch(`data:image/png;base64,${b64}`)).blob(), { colorSpaceConversion: 'none', premultiplyAlpha: 'none' });
    const c = new OffscreenCanvas(bm.width, bm.height), g = c.getContext('2d'); g.drawImage(bm, 0, 0);
    const d = g.getImageData(0, 0, bm.width, bm.height).data, sum = new Float64Array(GX * GY), n = new Float64Array(GX * GY);
    for (let y = 0; y < bm.height; y++) {
      const by = Math.min(GY - 1, Math.floor((y * GY) / bm.height));
      for (let x = 0; x < bm.width; x++) {
        const i = (y * bm.width + x) * 4, k = by * GX + Math.min(GX - 1, Math.floor((x * GX) / bm.width));
        sum[k] += 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2]; n[k]++;
      }
    }
    return Array.from(sum, (s, k) => s / n[k]);
  }, [Buffer.from(png).toString('base64'), GX, GY]);
}

/**
 * Block-averaged colour of a PNG, decoded in the page: { r, g, b }, each GX * GY numbers, 0 to 255. The draft
 * comparison (REQ-TECH-39) uses it: a change of hue at the same brightness is invisible to `blocks`.
 */
export function colourBlocks(page, png) {
  return page.evaluate(async ([b64, GX, GY]) => {
    const bm = await createImageBitmap(await (await fetch(`data:image/png;base64,${b64}`)).blob(), { colorSpaceConversion: 'none', premultiplyAlpha: 'none' });
    const c = new OffscreenCanvas(bm.width, bm.height), g = c.getContext('2d'); g.drawImage(bm, 0, 0);
    const d = g.getImageData(0, 0, bm.width, bm.height).data, n = new Float64Array(GX * GY);
    const sum = [new Float64Array(GX * GY), new Float64Array(GX * GY), new Float64Array(GX * GY)];
    for (let y = 0; y < bm.height; y++) {
      const by = Math.min(GY - 1, Math.floor((y * GY) / bm.height));
      for (let x = 0; x < bm.width; x++) {
        const i = (y * bm.width + x) * 4, k = by * GX + Math.min(GX - 1, Math.floor((x * GX) / bm.width));
        sum[0][k] += d[i]; sum[1][k] += d[i + 1]; sum[2][k] += d[i + 2]; n[k]++;
      }
    }
    const [r, gg, b] = sum.map((s) => Array.from(s, (v, k) => v / n[k]));
    return { r, g: gg, b };
  }, [Buffer.from(png).toString('base64'), GX, GY]);
}

/** Per block, the largest of the three channels' absolute differences between two colour block grids. */
export const colourDiff = (a, b) => a.r.map((v, k) => Math.max(Math.abs(v - b.r[k]), Math.abs(a.g[k] - b.g[k]), Math.abs(a.b[k] - b.b[k])));

/** Mean absolute difference between two block grids. */
export const change = (a, b) => a.reduce((s, v, i) => s + Math.abs(v - b[i]), 0) / a.length;

/**
 * Checks the picture against the film's shot list, before anything is rendered. `draw(n)` draws frame n and
 * returns its PNG; `pose(n)` poses it without drawing and returns the page's report (things on screen).
 *   - a shot declared a cut (every shot but the first, unless "continuous"): the change into its first frame n
 *     is above `floor` and at least `ratio` times the change into n-1 and into n+1;
 *   - a shot declared "continuous": no hidden cut within `window` seconds of its start (no frame whose change
 *     is above `floor` and `contRatio` times both neighbours'), and every marked thing that is on screen half a
 *     second into the shot is on screen at its first frame (the shot's subjects are there when it starts).
 * Returns [{ shot, kind, frame, before, at, after, ok, why? }].
 */
export async function measureCuts({ p, fps, ratio, floor, contRatio, window: win, draw, pose = null }) {
  const out = [];
  const r = (x) => Math.round(x * 100) / 100;
  const cache = new Map();
  const grid = async (n) => { if (!cache.has(n)) cache.set(n, await blocks(p.page, await draw(Math.max(0, n)))); return cache.get(n); };
  const delta = async (n) => change(await grid(n - 1), await grid(n));
  const last = Math.ceil(p.end * fps - 1e-6) - 1;
  for (const shot of p.shots) {
    const name = shot[1], kind = p.kinds[name] || 'cut';
    if (shot[0] === 0) continue;
    const n = firstFrameAt(shot[0], fps);
    if (kind === 'cut') {
      const before = await delta(n - 1), at = await delta(n), after = n + 1 <= last ? await delta(n + 1) : 0;
      out.push({ shot: name, kind, frame: n, before: r(before), at: r(at), after: r(after), ok: at > floor && at >= ratio * Math.max(before, after) });
      continue;
    }
    // continuous: look for a hidden cut near the declared start
    const lo = Math.max(1, firstFrameAt(Math.max(0, shot[0] - win), fps)), hi = Math.min(last, firstFrameAt(shot[0] + win, fps));
    const ch = new Map();
    for (let k = lo - 1; k <= hi + 1; k++) if (k >= 1 && k <= last) ch.set(k, await delta(k));
    let hidden = null;
    for (let k = lo; k <= hi; k++) {
      const at = ch.get(k), before = ch.get(k - 1) ?? 0, after = ch.get(k + 1) ?? 0;
      if (at > floor && at >= contRatio * Math.max(before, after) && (!hidden || at > hidden.at)) hidden = { frame: k, before: r(before), at: r(at), after: r(after) };
    }
    let why = hidden ? `a hard cut at frame ${hidden.frame} (${(hidden.frame / fps).toFixed(3)} s): change ${hidden.at} against ${hidden.before} before and ${hidden.after} after` : '';
    // its subjects on screen from its first frame
    if (!why && pose) {
      const later = Math.min(last, n + Math.round(0.5 * fps));
      const want = (await pose(later)).things.filter((x) => x.frac >= 0.5).map((x) => x.name);
      const have = new Set((await pose(n)).things.filter((x) => x.frac >= 0.5).map((x) => x.name));
      const late = want.filter((x) => !have.has(x));
      if (late.length) why = `${late.map((x) => `"${x}"`).join(', ')} on screen half a second into the shot but not at its first frame ${n}`;
    }
    out.push({ shot: name, kind, frame: n, ...(hidden || {}), ok: !why, ...(why ? { why } : {}) });
  }
  return out;
}

/** Throws a RenderError('sync') naming every shot whose picture does not match how the film declares it. */
export function assertCuts(cuts, { ratio, floor }) {
  const bad = cuts.filter((c) => !c.ok);
  if (!bad.length) return;
  throw new RenderError('sync', `the picture does not match the film's shot list: ${bad.map((c) => (c.kind === 'cut'
    ? `shot "${c.shot}" is declared to cut at frame ${c.frame}, but the picture changes by ${c.at} there, against ${c.before} before and ${c.after} after (a cut must be above ${floor} and ${ratio} times both); if the camera moves into this shot without a cut, declare it [start, "${c.shot}", "continuous"]`
    : `shot "${c.shot}" is declared continuous from frame ${c.frame}, but the picture shows ${c.why}; declare the cut where the picture makes it`)).join('; ')}`, { cuts });
}
