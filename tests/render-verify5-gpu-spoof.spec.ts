// Verifier pass over RENDER_MODE=sandbox-gpu (docs/verification/sandbox-gpu-2026-12-04.md): can a film make the worker
// accept a software render as one drawn on the card?
//
// The renderer string every check uses (worker/page.mjs openFilm and fresh(), the segment record, and lib/render's
// second check on the control plane, which reads the record) is `window.engineRenderer`: a global the engine's driver
// sets in the page, in the same JavaScript realm as the film's own code, before the film's build() runs. The film can
// assign it.
//
// The state used: the GPU image started by lib/host WITHOUT the card, i.e. exactly what the browser sees when the card
// does not reach it (Chrome then draws on Mesa's llvmpipe, no error). That is the state the gpu-mode refusal exists for.
//
//   RISK (passes): with an honest film the worker refuses llvmpipe ("drawing in software"), as the commit says.
//   FAULT (low) (fails now): the same film with one line, `window.engineRenderer = '... NVIDIA ...'`, is rendered,
//                accepted, and its record says NVIDIA. A render that drew in software is accepted as a GPU render.
//                The fix belongs outside the page: ask the browser process (e.g. the DevTools protocol's
//                SystemInfo.getInfo, which the film cannot touch) what it draws with, at the start and end of every chunk.
//
// Skipped without Docker or the image viralfarm-worker:gpu-test (WORKER_GPU_TEST_IMAGE). Needs no card itself.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { DockerHost, type JobContainer } from '../lib/host';

const ROOT = path.resolve(__dirname, '..');
const GPU_IMAGE = process.env.WORKER_GPU_TEST_IMAGE || 'viralfarm-worker:gpu-test';
const PREFIX = 'vf-verify5-spoof-';
const SPOOF = "ANGLE (NVIDIA Corporation, NVIDIA GeForce RTX 2060/PCIe/SSE2, OpenGL ES 3.2)";

function skipReason(): string | null {
  if (spawnSync('docker', ['version'], { timeout: 30_000 }).status !== 0) return 'no Docker daemon answers';
  if (spawnSync('docker', ['image', 'inspect', GPU_IMAGE], { timeout: 30_000 }).status !== 0) return `the image ${GPU_IMAGE} is not built`;
  return null;
}
function removeMine() {
  const r = spawnSync('docker', ['ps', '-a', '--filter', `name=^${PREFIX}`, '--format', '{{.Names}}'], { encoding: 'utf8', timeout: 30_000 });
  const names = r.stdout.split('\n').map((s) => s.trim()).filter((s) => s.startsWith(PREFIX));
  if (names.length) spawnSync('docker', ['rm', '-f', '-v', ...names], { timeout: 120_000 });
}

const sample = fs.readFileSync(path.join(ROOT, 'engine', 'films', 'sample', 'film.js'), 'utf8');
const words = fs.readFileSync(path.join(ROOT, 'engine', 'films', 'sample', 'words.json'));
const spoofed = sample.replace('export async function build(E) {', `export async function build(E) {\n  window.engineRenderer = ${JSON.stringify(SPOOF)};`);

const why = skipReason();

describe.skipIf(!!why)(`sandbox-gpu: the software refusal against a film that names the card${why ? ` - skipped: ${why}` : ''}`, () => {
  let c: JobContainer;
  beforeAll(async () => {
    expect(spoofed).not.toBe(sample);
    // the GPU image, the card NOT given: Chrome in gpu mode falls back to llvmpipe silently
    c = await new DockerHost().start({ jobId: 'spoof', namePrefix: PREFIX, image: GPU_IMAGE, stage: 'render', limits: { cpus: 4, memoryMb: 4096 } });
    await c.copyIn(new Map([
      ['honest/film.js', Buffer.from(sample)], ['honest/words.json', words],
      ['spoof/film.js', Buffer.from(spoofed)], ['spoof/words.json', words],
    ]));
  }, 180_000);
  afterAll(async () => { await c?.destroy(); removeMine(); });

  const render = (dir: string) => c.run(['node', 'worker/render.mjs', '--film', `/job/${dir}/film.js`, '--first', '30', '--count', '3', '--scale', '0.25', '--out', `${c.workDir}/${dir}/seg.mp4`],
    { cwd: '/app', timeoutMs: 600_000, env: { ENGINE_BROWSER: 'gpu', ENGINE_GPU_RENDERER: 'NVIDIA' } });

  it('RISK: no card in the container, an honest film: the worker refuses the software renderer', async () => {
    const dev = await c.run(['sh', '-c', 'ls /dev/nvidia0 2>&1; echo rc=$?'], { timeoutMs: 30_000 });
    expect(dev.stdout).toMatch(/No such file/);                       // no card here: anything drawn is software
    const r = await render('honest');
    expect(r.exitCode).not.toBe(0);
    expect(r.stdout + r.stderr).toMatch(/drawing in software .*llvmpipe/i);
  }, 600_000);

  // Day-2 pass (fork B): was "FAULT (low): ... the software render is accepted as NVIDIA"; closed by e7d9d94 (the renderer
  // is the browser process's own word, DevTools SystemInfo.getInfo, not the page's window.engineRenderer)
  it('no card in the container, the film assigns window.engineRenderer: the software render is still refused', async () => {
    const r = await render('spoof');
    const rec = r.exitCode === 0 ? JSON.parse((await c.run(['cat', `${c.workDir}/spoof/seg.mp4.json`], { timeoutMs: 30_000 })).stdout) : null;
    if (rec) console.log(`accepted: exit 0, record renderer "${rec.renderer}", mode ${rec.mode}, with no card in the container`);
    // what must hold: a render with no card is refused whatever the page says
    expect(r.exitCode, 'the worker accepted a software render because the film named the card').not.toBe(0);
    expect(r.stdout + r.stderr).toMatch(/software|not on the graphics card|renderer/i);
  }, 600_000);
});
