// Draws stills of a film to PNG files.
//   node engine/tools/still.mjs [--film /engine/films/sample/film.js] [--out out/stills] 0.5 3.3 6.4
// Each time t gives <out>/still_<t>.png and a line of what the page reported (shot, things on screen).
// ENGINE_BROWSER=swiftshader draws in software, as inside the Linux image.
import fs from 'node:fs';
import path from 'node:path';
import { openPage, still } from './page.mjs';

const args = process.argv.slice(2);
const opt = (name, dflt) => { const i = args.indexOf(name); if (i < 0) return dflt; const v = args[i + 1]; args.splice(i, 2); return v; };
const film = opt('--film', '/engine/films/sample/film.js');
const out = path.resolve(opt('--out', 'out/stills'));
const times = args.map(Number);
if (!times.length || times.some((t) => !Number.isFinite(t))) {
  console.error('usage: node engine/tools/still.mjs [--film /path/film.js] [--out dir] <t> [t ...]');
  process.exit(2);
}
fs.mkdirSync(out, { recursive: true });
const { page, renderer, close } = await openPage({ film, log: (s) => console.error(s) });
console.log(`renderer: ${renderer}`);
try {
  for (const t of times) {
    const r = await page.evaluate((t) => window.renderAt({ t }), t);
    const file = path.join(out, `still_${t.toFixed(2)}.png`);
    await still(page, file);
    console.log(file, JSON.stringify({ shot: r.shot, things: r.things.map((x) => [x.name, x.box, x.safe]) }));
  }
} finally {
  await close();
}
