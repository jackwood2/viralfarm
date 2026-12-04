// The picture-based guard for declared cuts (REQ-TECH-40). A film's shot list says when each shot starts;
// for a shot the film declares as a cut (the default; a shot the camera moves into says "continuous"), the
// picture must really change sharply at that shot's first frame, and not at the frames just before or
// after it. Otherwise the shot list, and so the sync check built on it, is not telling the truth about the
// picture (a film that declares a cut at 1.0 s but cuts at 1.3 s).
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

/** Mean absolute difference between two block grids. */
export const change = (a, b) => a.reduce((s, v, i) => s + Math.abs(v - b[i]), 0) / a.length;

/**
 * For every shot the film declares a cut (every shot but the first, unless it says "continuous"; the beats'
 * shots among them), draws the frames
 * around the shot's first frame n and measures the change into n-1, n and n+1. Returns
 * [{ shot, frame, before, at, after, ok }]. A cut passes if the change at n is at least `minChange` and at
 * least `ratio` times the larger change just before and after it.
 */
export async function measureCuts({ p, fps, minChange, ratio, draw }) {
  const out = [];
  for (const shot of p.shots) {
    const b = { shot: shot[1] };
    if (shot[0] === 0 || (p.kinds[b.shot] || 'cut') !== 'cut') continue;
    const n = firstFrameAt(shot[0], fps);
    const g = [];
    for (const k of [n - 2, n - 1, n, n + 1]) g.push(await blocks(p.page, await draw(Math.max(0, k))));
    const before = change(g[0], g[1]), at = change(g[1], g[2]), after = change(g[2], g[3]);
    const r = (x) => Math.round(x * 100) / 100;
    out.push({ shot: b.shot, frame: n, before: r(before), at: r(at), after: r(after), ok: at >= minChange && at >= ratio * Math.max(before, after) });
  }
  return out;
}

/** Throws a RenderError('sync') naming every declared cut the picture does not show. */
export function assertCuts(cuts, { minChange, ratio }) {
  const bad = cuts.filter((c) => !c.ok);
  if (!bad.length) return;
  throw new RenderError('sync', `the picture does not cut where the film says: ${bad.map((c) => `shot "${c.shot}" is declared to cut at frame ${c.frame}, but the picture changes by ${c.at} there (needs at least ${minChange}, and ${ratio} times the ${c.before} before and ${c.after} after); if the camera moves into this shot without a cut, declare it [start, "${c.shot}", "continuous"]`).join('; ')}`, { cuts });
}

