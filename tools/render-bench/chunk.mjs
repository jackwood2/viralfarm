// One Chrome drawing one share of the frames. node chunk.mjs '<json config>' -> one JSON line of timings.
import http from 'node:http'; import fs from 'node:fs'; import path from 'node:path'; import { pathToFileURL } from 'node:url';
const c = JSON.parse(process.argv[2]);
const mime = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.json': 'application/json', '.png': 'image/png', '.jpg': 'image/jpeg', '.hdr': 'application/octet-stream', '.glb': 'model/gltf-binary' };
const server = http.createServer((req, res) => {
  const file = path.join(c.root, decodeURIComponent(req.url.split('?')[0]));
  if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) { res.writeHead(404); res.end(); return; }
  res.writeHead(200, { 'Content-Type': mime[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-store' });
  fs.createReadStream(file).pipe(res);
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const { chromium } = await import(pathToFileURL(path.join(c.root, 'node_modules/playwright-core/index.mjs')).href);
const launch = c.mode === 'gpu'
  ? { channel: 'chrome', headless: true, args: ['--use-angle=metal', '--enable-gpu', '--ignore-gpu-blocklist'] }
  : { headless: true, args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist', '--no-sandbox'] };
const T = () => Number(process.hrtime.bigint()) / 1e6;
const start = T();
const browser = await chromium.launch(launch);
const page = await browser.newPage({ viewport: { width: 1080, height: 1920 }, deviceScaleFactor: 1 });
const errors = []; page.on('pageerror', (e) => errors.push(e.message.slice(0, 200)));
await page.goto(`http://127.0.0.1:${server.address().port}/index.html`);
await page.waitForFunction('window.ready === true', null, { timeout: 120000 });
const ready = T();
const info = await page.evaluate(() => { const g = document.createElement('canvas').getContext('webgl2'); const e = g && g.getExtension('WEBGL_debug_renderer_info'); return { renderer: e ? g.getParameter(e.UNMASKED_RENDERER_WEBGL) : 'none', filmEnd: window.filmEnd }; });
fs.mkdirSync(c.frames, { recursive: true });
let draw = 0, save = 0; const per = [];
for (let k = 0; k < c.n; k++) {
  const i = c.i0 + k, t = c.t0 + i / c.fps;
  const a = T(); await page.evaluate((t) => { window.renderAt({ t }); }, t);
  const b = T(); await page.screenshot({ path: path.join(c.frames, `f_${String(i).padStart(5, '0')}.jpg`), type: 'jpeg', quality: 93, clip: { x: 0, y: 0, width: 1080, height: 1920 }, timeout: 0 });
  const d = T(); draw += b - a; save += d - b; if (c.per) per.push(Math.round(d - a));
  if (c.keep && c.keep.includes(i)) await page.screenshot({ path: path.join(c.out, `${c.tag}_f${i}.png`), type: 'png', clip: { x: 0, y: 0, width: 1080, height: 1920 }, timeout: 0 });
}
const end = T();
await Promise.race([browser.close(), new Promise((r) => setTimeout(r, 5000))]).catch(() => {}); server.close();
console.log(JSON.stringify({ i0: c.i0, n: c.n, startup_s: +((ready - start) / 1000).toFixed(2), loop_s: +((end - ready) / 1000).toFixed(2), draw_ms: +(draw / c.n).toFixed(1), save_ms: +(save / c.n).toFixed(1), renderer: info.renderer, filmEnd: info.filmEnd, errors: errors.slice(0, 3), per }));
process.exit(0);
