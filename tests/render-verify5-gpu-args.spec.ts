// Verifier pass over RENDER_MODE=sandbox-gpu (docs/verification/sandbox-gpu-2026-12-04.md), part 1: the default mode.
//
// The Implementer's own test compares startArgs with a hand-made copy of the old function. This one compares with the
// REAL file before the change: lib/host as it was at the parent of commit e5772fe, read out of git into tmp/, imported,
// and run side by side with today's on many random inputs. Byte for byte, the default (no gpu option) must not move.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { hostConfig, startArgs, type ContainerLimits, type HostConfig } from '../lib/host';

const ROOT = path.resolve(__dirname, '..');
const BEFORE = 'e5772fe^';
const DIR = path.join(ROOT, 'tmp', `verify5-gpu-args-${process.pid}`);
type StartArgs = (name: string, jobId: string, image: string, limits: ContainerLimits, cfg: HostConfig, env: [string, string][], stage?: string) => string[];
let oldStartArgs: StartArgs;
let oldHostConfig: typeof hostConfig;

const gitHas = spawnSync('git', ['cat-file', '-e', `${BEFORE}:lib/host/docker.ts`], { cwd: ROOT }).status === 0;

describe.skipIf(!gitHas)('the default mode: docker run arguments byte for byte as before e5772fe', () => {
  beforeAll(async () => {
    fs.mkdirSync(path.join(DIR, 'lib', 'host'), { recursive: true });
    const ls = spawnSync('git', ['ls-tree', '--name-only', `${BEFORE}:lib/host`], { cwd: ROOT, encoding: 'utf8' });
    for (const f of ls.stdout.split('\n').filter((x) => x.endsWith('.ts'))) {
      const s = spawnSync('git', ['show', `${BEFORE}:lib/host/${f}`], { cwd: ROOT, encoding: 'utf8', maxBuffer: 1 << 24 });
      fs.writeFileSync(path.join(DIR, 'lib', 'host', f), s.stdout);
    }
    const m = await import(path.join(DIR, 'lib', 'host', 'docker.ts'));
    const c = await import(path.join(DIR, 'lib', 'host', 'config.ts'));
    oldStartArgs = m.startArgs;
    oldHostConfig = c.hostConfig;
  });
  afterAll(() => { fs.rmSync(DIR, { recursive: true, force: true }); });

  it('hostConfig and startArgs (no gpu, gpu undefined) equal the parent commit\'s on 2000 random inputs', () => {
    let seed = 12345;
    const rnd = (n: number) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % n; };
    const pick = <T>(a: T[]) => a[rnd(a.length)];
    let compared = 0;
    for (let i = 0; i < 2000; i++) {
      const envIn: Record<string, string> = {};
      if (rnd(2)) envIn.JOB_CPUS = String(1 + rnd(16));
      if (rnd(2)) envIn.JOB_MEMORY_MB = String(512 + rnd(16000));
      if (rnd(2)) envIn.JOB_RENDER_CPUS = String(1 + rnd(16));
      if (rnd(2)) envIn.JOB_RENDER_MEMORY_MB = String(1024 + rnd(16000));
      if (rnd(3) === 0) envIn.WORKER_USER = '1001:1001';
      const stage = pick([undefined, 'render', 'agent']);
      let cNew: HostConfig, cOld: HostConfig;
      try { cNew = hostConfig(envIn, stage); } catch (e) { expect(() => oldHostConfig(envIn, stage)).toThrow(); continue; }
      cOld = oldHostConfig(envIn, stage);
      expect(cNew).toEqual(cOld);
      const env: [string, string][] = Array.from({ length: rnd(4) }, (_, k) => [pick(['A', 'ENGINE_BROWSER', 'X_Y', 'GPU']) + k, pick(['1', 'gpu', 'a b', '--gpus all'])]);
      const name = `vf-job-${i}-${rnd(1e6).toString(16)}`;
      const image = pick(['viralfarm-worker:test', 'viralfarm-worker:gpu-test', 'x/y:z']);
      const a = oldStartArgs(name, `j${i}`, image, cNew.limits, cNew, env, stage);
      expect(startArgs(name, `j${i}`, image, cNew.limits, cNew, env, stage)).toEqual(a);
      expect(startArgs(name, `j${i}`, image, cNew.limits, cNew, env, stage, undefined)).toEqual(a);
      expect(JSON.stringify(startArgs(name, `j${i}`, image, cNew.limits, cNew, env, stage))).toBe(JSON.stringify(a));
      compared++;
    }
    expect(compared).toBeGreaterThan(1000);
  });

  it('RISK: a falsy-but-present gpu value: DockerHost.start refuses null/false; startArgs itself treats them as "no card"', () => {
    const c = hostConfig({}, 'render');
    const a = oldStartArgs('n', 'j', 'img', c.limits, c, [], 'render');
    // startArgs is exported; a caller passing gpu=null/false/0 gets the default arguments (no card), not an error.
    for (const v of [null, false, 0, '']) expect(startArgs('n', 'j', 'img', c.limits, c, [], 'render', v as never)).toEqual(a);
  });
});
