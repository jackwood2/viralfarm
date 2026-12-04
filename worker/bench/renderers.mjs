// Experiment, not part of the pipeline: Mesa's llvmpipe against SwiftShader for the sample film's fast shot,
// inside the worker image (docs/research/render-benchmark-2026-12-04.md, "llvmpipe against SwiftShader").
// It launches Chromium itself because it needs launch flags the engine's openPage does not offer; the page,
// the server and the pixel comparison are the engine's own.
//
//   docker run --rm --cpus=4 --memory=7g --shm-size=2g viralfarm-worker \
//     xvfb-run -a -s "-screen 0 1280x2000x24" node worker/bench/renderers.mjs <renderer> <first> <count> [headless|headed]
//   renderer: swiftshader | llvmpipe.  Prints one JSON line; writes /tmp/bench_<renderer>_<frame>.png for the
//   middle frame. Fails unless the browser's own renderer string names the renderer asked for.
//   node worker/bench/renderers.mjs compare a.png b.png    -> pixel differences between two PNGs
import fs from 'node:fs';
import { chromium } from 'playwright-core';
import { serve, still, diffPngs, W, H } from '../../engine/tools/page.mjs';

const [what, a1, a2, a3] = process.argv.slice(2);
const T = () => Number(process.hrtime.bigint()) / 1e6;

async function open(args, headless) {
  const { server, base } = await serve();
  const browser = await chromium.launch({ headless, args });
  const page = await browser.newPage({ viewport: { width: W, height: H }, deviceScaleFactor: 1 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`${base}/engine/index.html?film=/engine/films/sample/film.js`);
  await page.waitForFunction('window.ready === true || !!window.engineError', null, { timeout: 120_000 });
  const err = await page.evaluate(() => window.engineError || null);
  if (err) throw new Error(err);
  return { page, browser, server, errors };
}

if (what === 'compare') {
  const { server, base } = await serve();
  const browser = await chromium.launch({ headless: true, args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--no-sandbox'] });
  const page = await browser.newPage();
  await page.goto(`${base}/engine/index.html`).catch(() => {});
  const d = await diffPngs(page, fs.readFileSync(a1), fs.readFileSync(a2));
  console.log(JSON.stringify({ ...d, share: +(d.differing / d.total).toFixed(4) }));
  await browser.close(); server.close();
} else {
  const renderer = what, first = Number(a1), count = Number(a2), headless = a3 !== 'headed';
  const args = renderer === 'llvmpipe'
    ? ['--use-gl=angle', '--use-angle=gl', '--ignore-gpu-blocklist', '--no-sandbox']
    : ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist', '--no-sandbox'];
  const t0 = T();
  const p = await open(args, headless);
  const ready = T();
  const reported = await p.page.evaluate(() => window.engineRenderer);
  const want = renderer === 'llvmpipe' ? /llvmpipe/i : /SwiftShader/i;
  if (!want.test(reported)) {
    console.log(JSON.stringify({ renderer, headless, ok: false, reported, note: 'the browser is not drawing with the renderer asked for' }));
    await p.browser.close(); p.server.close(); process.exit(1);
  }
  const mid = first + Math.floor(count / 2), per = [];
  for (let n = first; n < first + count; n++) {
    const a = T();
    await p.page.evaluate((t) => { window.renderAt({ t }); }, n / 30);
    const png = await still(p.page);
    per.push(T() - a);
    if (n === mid) fs.writeFileSync(`/tmp/bench_${renderer}_${n}.png`, png);
  }
  const mean = per.reduce((s, x) => s + x, 0) / per.length;
  console.log(JSON.stringify({ renderer, headless, ok: true, reported, frames: count, first, startupS: +((ready - t0) / 1000).toFixed(1),
    meanS: +(mean / 1000).toFixed(2), minS: +(Math.min(...per) / 1000).toFixed(2), maxS: +(Math.max(...per) / 1000).toFixed(2), errors: p.errors.slice(0, 3) }));
  await p.browser.close(); p.server.close();
}
