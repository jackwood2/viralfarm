// Verifier's attack: a worker killed while its render runs (REQ-PROD-58 "ViralFarm absorbs no provider cost", REQ-PROD-61
// renderer blocks). The render tool charges blocks from the worker's process; when that process dies, does the render
// container (the renderer's running time, billed by the host provider) die with it?
//
// NEEDS DOCKER and viralfarm-worker:test: skipped unless VPRR_DOCKER=1 (another test may hold Docker).
import { spawn, spawnSync } from 'node:child_process';
import path from 'node:path';
import { describe, it, expect, afterAll } from 'vitest';
import { ROOT, TEST_IMAGE } from './helpers/render-fixtures';

const PREFIX = 'vf-test-rvt-orphan-';
const docker = (...a: string[]) => spawnSync('docker', a, { encoding: 'utf8', timeout: 60_000 });

describe.skipIf(process.env.VPRR_DOCKER !== '1')('a worker killed mid-render', () => {
  afterAll(() => {
    const names = docker('ps', '-a', '--filter', `name=^${PREFIX}`, '--format', '{{.Names}}').stdout.split('\n').filter(Boolean);
    if (names.length) docker('rm', '-f', ...names);
  });

  it('FAULT (medium): the render container and the render inside it outlive the killed worker (until JOB_MAX_SECONDS, an hour by default): running time nobody charges', async () => {
    const child = spawn(process.execPath, ['--import', 'tsx', path.join(ROOT, 'tests', 'helpers', 'render-verify-orphan-child.ts'), PREFIX, TEST_IMAGE], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] });
    const name = await new Promise<string>((resolve, reject) => {
      let out = '';
      child.stdout.on('data', (b) => { out += b; const m = /BOX (\S+)/.exec(out); if (m) resolve(m[1]); });
      child.on('exit', (c) => reject(new Error(`child exited ${c}`)));
      setTimeout(() => reject(new Error('no box within 60 s')), 60_000);
    });
    await new Promise((r) => setTimeout(r, 2_000));   // the long command is running in the box
    child.kill('SIGKILL');
    await new Promise((r) => setTimeout(r, 10_000));
    const running = docker('ps', '--filter', `name=^${name}$`, '--format', '{{.Names}}').stdout.trim();
    const top = running ? docker('top', name).stdout : '';
    console.log(`[render-verify] 10 s after the worker was killed: container ${running || '(gone)'}; processes:\n${top}`);
    expect({ container: running, renderStillRunning: /sleep 600/.test(top) }).toEqual({ container: '', renderStillRunning: false });
  }, 120_000);
});
