// The film page's bound on what its WebGL may allocate (engine/tools/page.mjs gpuGuard; fault 1 of
// docs/verification/day2-2026-12-05.md section 2.2, defence in depth before lib/host's watchdog): with
// ENGINE_GPU_MAX_MB=768 (the sample film at full size is counted at about 510), a film that asks for 1024 MiB in any of the usual ways fails to open, readably, before the
// driver is asked; one that frees what it made may make more; a normal film opens. Runs in the engine's browser
// (ENGINE_BROWSER; system Chrome by default), on whatever this machine draws with.
import { describe, it, expect, afterAll } from 'vitest';
import { openPage, gpuMaxMb, gpuGuard, GPU_MAX_MB_DEFAULT } from '../engine/tools/page.mjs';

const FILM = '/tests/fixtures/engine-fix-day2/film.js';
const was = process.env.ENGINE_GPU_MAX_MB;
process.env.ENGINE_GPU_MAX_MB = '768';
afterAll(() => { if (was === undefined) delete process.env.ENGINE_GPU_MAX_MB; else process.env.ENGINE_GPU_MAX_MB = was; });

async function open(mode?: string): Promise<string> {
  let p: { close(): Promise<void> } | undefined;
  const r = await openPage({ film: mode ? `${FILM}?mode=${mode}` : FILM, timeout: 30_000 }).then((x: { close(): Promise<void> }) => { p = x; return 'opened'; }, (e: Error) => `refused: ${e.message}`);
  await p?.close();
  return r;
}

describe('a film\'s WebGL allocations are bounded in its page', () => {
  it('the setting: 1024 MiB by default; a malformed one throws; the script parses', () => {
    expect(gpuMaxMb({})).toBe(GPU_MAX_MB_DEFAULT);
    expect(GPU_MAX_MB_DEFAULT).toBe(1024);
    expect(gpuMaxMb({ ENGINE_GPU_MAX_MB: '256' })).toBe(256);
    expect(() => gpuMaxMb({ ENGINE_GPU_MAX_MB: '8' })).toThrow(/ENGINE_GPU_MAX_MB/);
    expect(() => new Function(gpuGuard(64))).not.toThrow();
  });

  it('control: a normal film opens; one that makes and deletes 64 MiB twenty times opens', async () => {
    expect(await open()).toBe('opened');
    expect(await open('reuse')).toBe('opened');
  });

  for (const mode of ['burst', 'upload', 'buffers']) {
    it(`${mode}: 1024 MiB asked with a bound of 768: refused before the driver is asked, readably`, async () => {
      expect(await open(mode)).toMatch(/refused: .*more graphics memory than a film may use \(768 MiB/);
    });
  }

  it('a texture side past 8192, a canvas side past 8192: refused', async () => {
    expect(await open('side')).toMatch(/refused: .*a texture of 16384 x 16/);
    expect(await open('canvas')).toMatch(/refused: .*a canvas of 20000/);
  });

  it('an iframe\'s window (unwrapped functions) is not given to a film', async () => {
    expect(await open('iframe')).toMatch(/refused: .*frames are not available to a film/);
  });
});
