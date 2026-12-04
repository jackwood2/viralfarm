// Checks a film against the engine's rules and prints what fails.
//   node engine/tools/check.mjs --film /engine/films/sample/film.js [--things "you,the car"] [--step 0.25]
// 1. It loads (the contract and word timings are validated by the page).
// 2. Every 0.25 s: nothing visible off the engine's layers; each named thing listed in --things (default:
//    every marked thing) that is in view is whole (frac >= 0.9), inside the safe area and at least
//    MIN_SIZE px on its longer side (PERSON_SIZE for a figure from E.figure).
// 3. A frame depends only on t: four times spread over the film, each drawn first by a fresh page,
//    are compared pixel for pixel with the same times drawn after the whole film.
// 4. The shot list against the picture: the render's own cut guard (worker/cuts.mjs, REQ-TECH-40): every
//    declared cut really cuts; a shot marked "continuous" hides no hard cut near its start and has its
//    subjects on screen from its first frame. A film that passes here passes it in the render.
// 5. Advice, not faults (the check stage's inputs), per shot: how much of the safe area has something in it
//    ("fill": the share of the safe area's 20-pixel blocks with detail, and the share covered by named things)
//    and how much the picture moves ("motion": the mean change of 9 x 16 block brightnesses over a quarter of a
//    second, times four, per second; large blocks, so fine texture sliding by counts little and the picture's
//    big shapes moving count). Also the film's first second's motion. engine/GUIDE.md gives target ranges.
// Exit code 1 if anything in 1 to 4 fails.
import { openPage, still, diffPngs, SAFE } from './page.mjs';
import { measureCuts, change } from '../../worker/cuts.mjs';
import { config } from '../../worker/config.mjs';

const args = process.argv.slice(2);
const opt = (name, dflt) => { const i = args.indexOf(name); return i < 0 ? dflt : args[i + 1]; };
const film = opt('--film', '/engine/films/sample/film.js'), step = Number(opt('--step', '0.25'));
const only = opt('--things', null), names = only ? only.split(',').map((s) => s.trim()) : null;
const render = (p, t, noDraw = false) => p.page.evaluate(([t, n]) => window.renderAt({ t, noDraw: n }), [t, noDraw]);
let faults = 0;
const fault = (s) => { faults++; console.log('FAIL', s); };

const p = await openPage({ film, log: (s) => console.error(s) });
try {
  const end = await p.page.evaluate(() => window.filmEnd), shots = await p.page.evaluate(() => window.shotTimes);
  console.log(`loaded ${film}: ${end} s, shots ${JSON.stringify(shots)}, renderer ${p.renderer}`);
  for (let t = 0; t < end; t += step) {
    const r = await render(p, +t.toFixed(3), true);
    if (r.offLayer.length) fault(`t=${t.toFixed(2)} not on a layer (never drawn): ${r.offLayer.join(', ')}`);
    for (const x of r.things) {
      if (names && !names.includes(x.name)) continue;
      if (!x.ok) fault(`t=${t.toFixed(2)} ${r.shot}: "${x.name}" frac ${x.frac}, box ${JSON.stringify(x.box)}, size ${x.size}px${x.safe ? '' : ', outside SAFE'}${x.big ? '' : `, too small (needs ${x.min}px)`}`);
    }
  }
  const times = [0.05, 0.35, 0.65, 0.95].map((k) => +(k * end).toFixed(3)), fresh = [];
  for (const t of times) { const q = await openPage({ film }); try { await render(q, t); fresh.push(await still(q.page)); } finally { await q.close(); } }
  for (let t = end; t >= 0; t -= 0.2) await render(p, t);
  for (let i = 0; i < times.length; i++) {
    await render(p, end - 0.05); await render(p, times[i]);
    const d = await diffPngs(p.page, fresh[i], await still(p.page));
    if (d.differing) fault(`t=${times[i]} drawn mid-run differs from drawn fresh in ${d.differing} px, inside ${JSON.stringify(d.box)}: something carries over between frames`);
  }
  // 4. the shot list against the picture, at 30 fps and full size, as the final render checks it
  const c = config(), fps = 30;
  const kinds = await p.page.evaluate(() => window.shotKinds);
  const draw = async (n) => { await render(p, n / fps); return still(p.page); };
  const cuts = await measureCuts({ p: { page: p.page, end, shots, kinds }, fps, ratio: c.CUT_RATIO, floor: c.CUT_NOISE_FLOOR, contRatio: c.CONTINUOUS_CUT_RATIO, window: c.CONTINUOUS_WINDOW, draw, pose: (n) => render(p, n / fps, true) });
  for (const x of cuts) {
    if (!x.ok) fault(x.kind === 'cut' ? `shot "${x.shot}" is declared a cut at frame ${x.frame} (${(x.frame / fps).toFixed(2)} s), but the picture changes by ${x.at} there against ${x.before} before and ${x.after} after (a cut needs ${c.CUT_RATIO} times both): move the cut, or mark the shot "continuous"` : `shot "${x.shot}" is marked continuous, but ${x.why}`);
    else console.log(`shot "${x.shot}" (${x.kind}) at frame ${x.frame}: matches the picture${x.kind === 'cut' ? ` (change ${x.at} against ${x.before} and ${x.after})` : ''}`);
  }
  // 5. fill and motion per shot (advice)
  const measure = async (png) => p.page.evaluate(async ([b64, S]) => {
    const bm = await createImageBitmap(await (await fetch(`data:image/png;base64,${b64}`)).blob());
    const k = bm.width / 1080, B = 20, cv = new OffscreenCanvas(bm.width, bm.height), g = cv.getContext('2d'); g.drawImage(bm, 0, 0);
    const d = g.getImageData(0, 0, bm.width, bm.height).data;
    let busy = 0, all = 0;
    for (let by = S.y0; by + B <= S.y1; by += B) for (let bx = S.x0; bx + B <= S.x1; bx += B) {
      let s = 0, s2 = 0, n = 0;
      for (let y = Math.floor(by * k); y < Math.floor((by + B) * k); y++) for (let x = Math.floor(bx * k); x < Math.floor((bx + B) * k); x++) { const i = (y * bm.width + x) * 4, l = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2]; s += l; s2 += l * l; n++; }
      const sd = Math.sqrt(Math.max(0, s2 / n - (s / n) ** 2)); all++; if (sd >= 6) busy++;
    }
    return busy / all;
  }, [png.toString('base64'), SAFE]);
  const coarse = (png) => p.page.evaluate(async (b64) => {
    const GX = 9, GY = 16, bm = await createImageBitmap(await (await fetch(`data:image/png;base64,${b64}`)).blob());
    const cv = new OffscreenCanvas(bm.width, bm.height), g = cv.getContext('2d'); g.drawImage(bm, 0, 0);
    const d = g.getImageData(0, 0, bm.width, bm.height).data, sum = new Float64Array(GX * GY), n = new Float64Array(GX * GY);
    for (let y = 0; y < bm.height; y++) { const by = Math.min(GY - 1, Math.floor((y * GY) / bm.height)); for (let x = 0; x < bm.width; x++) { const i = (y * bm.width + x) * 4, k = by * GX + Math.min(GX - 1, Math.floor((x * GX) / bm.width)); sum[k] += 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2]; n[k]++; } }
    return Array.from(sum, (v, k) => v / n[k]);
  }, png.toString('base64'));
  const per = new Map(), sa = (SAFE.x1 - SAFE.x0) * (SAFE.y1 - SAFE.y0), opening = [];
  for (let t = 0; t + 0.25 <= end; t += 0.25) {
    const r = await render(p, +t.toFixed(3));
    const a = await still(p.page); await render(p, +(t + 0.25).toFixed(3)); const b = await still(p.page);
    let things = 0; for (const x of r.things) if (x.box) things += Math.max(0, Math.min(x.box[2], SAFE.x1) - Math.max(x.box[0], SAFE.x0)) * Math.max(0, Math.min(x.box[3], SAFE.y1) - Math.max(x.box[1], SAFE.y0));
    const motion = change(await coarse(a), await coarse(b)) * 4;
    if (t < 1) opening.push(motion);
    const row = per.get(r.shot) || { n: 0, detail: 0, subject: 0, motion: 0, least: Infinity };
    row.n++; row.detail += await measure(a); row.subject += Math.min(1, things / sa); row.motion += motion; row.least = Math.min(row.least, motion);
    per.set(r.shot, row);
  }
  console.log('advice per shot (targets in engine/GUIDE.md): fill = share of the safe area with detail / covered by named things; motion per second, mean and least');
  for (const [shot, x] of per) console.log(`  ${shot}: fill ${(x.detail / x.n).toFixed(2)} / ${(x.subject / x.n).toFixed(2)}, motion ${(x.motion / x.n).toFixed(0)} (least ${x.least.toFixed(0)})`);
  console.log(`  the first second: motion ${(opening.reduce((s2, v) => s2 + v, 0) / Math.max(1, opening.length)).toFixed(0)} (least ${Math.min(...opening).toFixed(0)})`);
} finally { await p.close(); }
console.log(faults ? `${faults} fault(s)` : 'all checks pass');
process.exit(faults ? 1 : 0);
