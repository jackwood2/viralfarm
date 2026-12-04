// REQ-TECH-44: the worker image is built from one file in the repo with every version pinned (the browser,
// ffmpeg, the engine, fonts), so that every container draws the same pixels.
// RTM: the image file pins every version (no floating tags); two containers from the image draw an
// identical frame.
// The second part needs Docker; it is skipped, saying so, when no Docker daemon answers.
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { repoRoot, dockerRunning } from './helpers/worker-media';

const DOCKERFILE = path.join(repoRoot, 'worker/Dockerfile');
const TAG = 'viralfarm-worker:test';
const text = fs.readFileSync(DOCKERFILE, 'utf8');
// instructions with their continuation lines joined, comments dropped
const instructions = text.replace(/\\\n/g, ' ').split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));

describe('REQ-TECH-44 the worker image file pins every version', () => {
  it('every base image is pinned by digest, never by a tag alone', () => {
    const froms = instructions.filter((l) => /^FROM\s/i.test(l));
    expect(froms.length).toBeGreaterThan(0);
    for (const f of froms) expect(f).toMatch(/@sha256:[0-9a-f]{64}(\s|$)/);
    expect(froms[0]).toMatch(/^FROM mcr\.microsoft\.com\/playwright:v1\.63\.0-noble@sha256:/);
    expect(text).not.toMatch(/:latest\b/);
    expect(text).not.toMatch(/^#\s*syntax=/m);                       // a syntax line would pull a floating frontend
  });

  it('every system package is installed at an exact version, ffmpeg among them', () => {
    const installs = instructions.filter((l) => /apt-get install/.test(l));
    expect(installs.length).toBeGreaterThan(0);
    for (const line of installs) {
      const after = line.split(/apt-get install/)[1].split(/&&|;/)[0];
      const pkgs = after.split(/\s+/).filter((w) => w && !w.startsWith('-'));
      expect(pkgs.length).toBeGreaterThan(0);
      for (const p of pkgs) expect(p).toMatch(/^[a-z0-9.+-]+=[0-9][^\s]*$/);
    }
    expect(text).toMatch(/\bffmpeg=\S+/);
  });

  it('node packages come from the lock file (npm ci), and the browser is the one the base image carries for the locked Playwright', () => {
    expect(text).toMatch(/\bnpm ci\b/);
    expect(text).not.toMatch(/\bnpm (install|i)\b/);
    expect(text).toMatch(/COPY package\.json package-lock\.json/);
    const lock = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package-lock.json'), 'utf8'));
    expect(lock.packages['node_modules/playwright-core'].version).toBe('1.63.0');
    expect(text).toMatch(/ENV ENGINE_BROWSER=swiftshader/);
  });
});

const docker = dockerRunning();
if (!docker) console.warn('REQ-TECH-44: Docker is not running, so the image is not built and the two-container test is SKIPPED.');

function sh(cmd: string, args: string[], timeout: number): Promise<{ code: number | null; out: string; err: string }> {
  return new Promise((resolve) => {
    const p = spawn(cmd, args, { cwd: repoRoot });
    let out = '', err = '';
    p.stdout.on('data', (d) => (out += d));
    p.stderr.on('data', (d) => (err += d));
    const timer = setTimeout(() => p.kill('SIGKILL'), timeout);
    p.on('close', (code) => { clearTimeout(timer); resolve({ code, out, err }); });
  });
}

describe.skipIf(!docker)('REQ-TECH-44 two containers from the image draw an identical frame (needs Docker)', () => {
  it('builds the image, and two containers draw frame 99 of the sample in software, pixel for pixel the same', async () => {
    const build = spawnSync('docker', ['build', '-f', 'worker/Dockerfile', '-t', TAG, '.'], { cwd: repoRoot, encoding: 'utf8', timeout: 1_500_000 });
    expect(build.status, build.stderr.slice(-2000)).toBe(0);

    // each container draws frame 99 (3.3 s, inside the fast move with motion blur) through the worker's
    // render command, then prints the frame's raw pixels' hash and its PNG's size
    const script = [
      'set -e',
      'node worker/render.mjs --film /engine/films/sample/film.js --first 99 --count 1 --scale 1 --fps 30 --out /tmp/seg.mp4 --keep-frames /tmp/frames',
      'echo "PIXELS $(ffmpeg -v error -i /tmp/frames/000099.png -f rawvideo -pix_fmt rgb24 - | sha256sum | cut -d" " -f1)"',
      'echo "PNGSIZE $(stat -c%s /tmp/frames/000099.png)"',
      'echo "FFMPEG $(ffmpeg -version | head -1)"',
    ].join('\n');
    const run = () => sh('docker', ['run', '--rm', '--shm-size=2g', TAG, 'bash', '-c', script], 900_000);
    const [a, b] = await Promise.all([run(), run()]);
    expect(a.code, a.err.slice(-2000)).toBe(0);
    expect(b.code, b.err.slice(-2000)).toBe(0);

    const parse = (o: string) => {
      const lines = o.trim().split('\n');
      const rec = JSON.parse(lines.find((l) => l.startsWith('{'))!);
      const get = (k: string) => lines.find((l) => l.startsWith(k + ' '))!.slice(k.length + 1);
      return { rec, pixels: get('PIXELS'), pngSize: Number(get('PNGSIZE')), ffmpeg: get('FFMPEG') };
    };
    const A = parse(a.out), B = parse(b.out);
    console.log(`REQ-TECH-44: renderer "${A.rec.renderer}"; image "${A.rec.image}"; ${A.ffmpeg}; frame 99 pixels sha256 ${A.pixels}`);
    // software drawing, really: the browser's own report
    expect(A.rec.renderer).toMatch(/SwiftShader/);
    expect(B.rec.renderer).toBe(A.rec.renderer);
    expect(B.rec.image).toBe(A.rec.image);
    expect(A.rec.image).toMatch(/^viralfarm-worker /);
    // the pinned ffmpeg is the one in use
    const pinned = /\bffmpeg=\d+:([^\s]+)/.exec(text)![1];
    expect(A.ffmpeg).toContain(`ffmpeg version ${pinned}`);
    // a real picture, not an empty frame, and identical in both containers
    expect(A.pngSize).toBeGreaterThan(200_000);
    expect(A.pixels).toMatch(/^[0-9a-f]{64}$/);
    expect(B.pixels).toBe(A.pixels);
  }, 2_400_000);
});
