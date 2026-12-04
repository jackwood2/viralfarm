// N Chromes at once, each on its own share. node run.mjs <mode> <chromes> <root> <out> <t0> <frames> <label> [keep=0,150,299]
import { spawn } from 'node:child_process'; import fs from 'node:fs'; import path from 'node:path'; import { fileURLToPath } from 'node:url';
const here = path.dirname(fileURLToPath(import.meta.url));
const [mode, nC, root, out, t0, frames, label, keepArg = ''] = process.argv.slice(2); const N = Number(nC), F = Number(frames);
const keep = keepArg ? keepArg.split(',').map(Number) : [];
const cpu = () => { try { return Number(/usage_usec (\d+)/.exec(fs.readFileSync('/sys/fs/cgroup/cpu.stat', 'utf8'))[1]) / 1e6; } catch { return null; } };
const tag = `${label}_${mode}_${N}`; const framesDir = path.join(process.env.FRAMES_DIR || '/tmp', `frames_${tag}`);
fs.rmSync(framesDir, { recursive: true, force: true });
const c0 = cpu(), w0 = Date.now(); const share = Math.ceil(F / N);
const jobs = [...Array(N)].map((_, j) => new Promise((res) => {
  const i0 = j * share, n = Math.min(share, F - i0);
  const p = spawn(process.execPath, [path.join(here, 'chunk.mjs'), JSON.stringify({ root, mode, t0: Number(t0), i0, n, fps: 30, frames: framesDir, out, tag, keep })], { stdio: ['ignore', 'pipe', 'pipe'] });
  let o = '', e = ''; p.stdout.on('data', (d) => o += d); p.stderr.on('data', (d) => e += d);
  p.on('exit', (code) => { try { res(JSON.parse(o.trim().split('\n').pop())); } catch { res({ failed: true, code, err: e.slice(-400) }); } });
}));
const r = await Promise.all(jobs); const wall = (Date.now() - w0) / 1000, c1 = cpu();
const ok = r.filter((x) => !x.failed); const loop = Math.max(...ok.map((x) => x.loop_s), 0);
const files = fs.existsSync(framesDir) ? fs.readdirSync(framesDir).length : 0;
const sum = { label, mode, chromes: N, frames: F, frames_written: files, failed: r.length - ok.length, wall_s: +wall.toFixed(1), startup_s: +Math.max(...ok.map((x) => x.startup_s), 0).toFixed(1), loop_s: loop,
  fpm_loop: loop ? Math.round(F / loop * 60) : 0, fpm_wall: Math.round(F / wall * 60), draw_ms: +(ok.reduce((a, x) => a + x.draw_ms, 0) / (ok.length || 1)).toFixed(0), save_ms: +(ok.reduce((a, x) => a + x.save_ms, 0) / (ok.length || 1)).toFixed(0),
  cores_used: c0 !== null ? +((c1 - c0) / wall).toFixed(2) : null, renderer: ok[0]?.renderer, errors: r.flatMap((x) => x.errors || (x.failed ? [x.err] : [])).slice(0, 3) };
fs.rmSync(framesDir, { recursive: true, force: true });
fs.appendFileSync(path.join(out, 'results.jsonl'), JSON.stringify(sum) + '\n'); console.log(JSON.stringify(sum));
