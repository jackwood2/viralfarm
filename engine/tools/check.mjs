// Checks a film against the engine's rules and prints what fails.
//   node engine/tools/check.mjs --film /engine/films/sample/film.js [--things "you,the car"] [--step 0.25]
// 1. It loads (the contract and word timings are validated by the page).
// 2. Every 0.25 s: nothing visible off the engine's layers; each named thing listed in --things (default:
//    every marked thing) that is in view is whole (frac >= 0.9), inside the safe area and at least
//    MIN_SIZE px on its longer side (PERSON_SIZE for a figure from E.figure).
// 3. A frame depends only on t: four times spread over the film, each drawn first by a fresh page,
//    are compared pixel for pixel with the same times drawn after the whole film.
// Exit code 1 if anything fails.
import { openPage, still, diffPngs } from './page.mjs';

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
} finally { await p.close(); }
console.log(faults ? `${faults} fault(s)` : 'all checks pass');
process.exit(faults ? 1 : 0);
