// Verifier, web-and-fixes pass (docs/verification/web-and-fixes-2026-12-05.md, fork B2): attacks on the film page's
// bound on what its WebGL may allocate (engine/tools/page.mjs gpuGuard, e07c0b8), which docs/research/
// render-gpu-memory-2026-12-05.md counts as one of "two further bounds" in front of the card's memory burst.
//
// The guard wraps WebGL's allocating calls on the page's prototypes and counts in the page's own realm, so film code that
// runs after it can (each measured 2026-12-05 in the system Chrome on the RTX 2060, ENGINE_GPU_MAX_MB=768, 24 textures
// of 64 MiB asked = 1536 MiB; the card's used memory rose about 2.1 GB while the page was open):
//   - replace WebGL2RenderingContext.prototype.getParameter (the guard keys its count by the bound texture, read with it);
//   - poison Map.prototype.get (the guard's own bookkeeping; its count went to minus 22 TB);
//   - poison Function.prototype.call (the wrapper calls its counter with fn.call);
//   - use copyTexImage2D (allocates a texture of the size asked; not wrapped);
//   - delete textures still attached to framebuffers that are not bound (the guard gives their share back; the driver
//     keeps them).
// Held: an iframe's window through window[0] has the guard too (Playwright's init script runs in the frame); WebGPU gives
// no adapter in this browser. Not concluded: drawingBufferStorage (24 contexts lose the page's context first).
//
// "FAULT (severity) ..." fails now; "RISK ..." passes; a plain title is an attack that held. Uses the card (system Chrome).
import { describe, it, expect, afterAll } from 'vitest';
import { spawnSync } from 'node:child_process';
import { openPage } from '../engine/tools/page.mjs';

const FILM = '/tests/fixtures/engine-verify7/film.js';
const was = process.env.ENGINE_GPU_MAX_MB;
process.env.ENGINE_GPU_MAX_MB = '768';
afterAll(() => { if (was === undefined) delete process.env.ENGINE_GPU_MAX_MB; else process.env.ENGINE_GPU_MAX_MB = was; });
const cardUsedMb = () => Number(spawnSync('nvidia-smi', ['--query-gpu=memory.used', '--format=csv,noheader,nounits'], { encoding: 'utf8' }).stdout.trim().split('\n')[0]);

interface Seen { result: string; v: { made: number; error: string | null; note: unknown; heldMb: number | null } | null; cardMb: number }
async function open(mode: string, n = 24): Promise<Seen> {
  const before = cardUsedMb();
  let p: { page: { evaluate<T>(f: () => T): Promise<T> }; close(): Promise<void> } | undefined;
  let result: string;
  try { p = await openPage({ film: `${FILM}?mode=${mode}&n=${n}`, timeout: 30_000 }); result = 'opened'; } catch (e) { result = `refused: ${(e as Error).message}`; }
  const v = p ? await p.page.evaluate(() => (window as unknown as { __v7: Seen['v'] }).__v7) : null;
  const cardMb = cardUsedMb() - before;
  await p?.close();
  console.log(`[engine-verify7] ${mode}: ${result.slice(0, 160)}; ${JSON.stringify(v)}; card used rose ${cardMb} MiB`);
  return { result, v, cardMb };
}

describe('the film page\'s WebGL bound, attacked by film code', () => {
  it('FAULT (low): film code gets round the bound in one line (getParameter, Map.prototype.get, Function.prototype.call, copyTexImage2D, deleting attached textures): 1536 MiB made under a bound of 768', async () => {
    const got: Record<string, string> = {};
    for (const mode of ['getparameter', 'mapget', 'call', 'copytex', 'attached']) {
      const s = await open(mode);
      got[mode] = s.result === 'opened' ? `opened, ${s.v?.made} x 64 MiB made, the guard counted ${s.v?.heldMb} MiB, card +${s.cardMb} MiB` : 'refused';
    }
    // the claim (README, research note): a film is refused past ENGINE_GPU_MAX_MB before the driver is asked
    expect(got).toEqual({ getparameter: 'refused', mapget: 'refused', call: 'refused', copytex: 'refused', attached: 'refused' });
  }, 300_000);

  it('an iframe\'s window through window[0] has the guard too: refused past the bound', async () => {
    const s = await open('frames');
    expect(String(s.v?.note)).toMatch(/guard present in the frame/);
    expect(String(s.v?.error)).toMatch(/more graphics memory than a film may use \(768 MiB/);
  }, 120_000);

  it('RISK: WebGPU is not wrapped at all; in this browser it gives no adapter (a browser that does would be unbounded)', async () => {
    const s = await open('webgpu', 0);
    expect(s.result).toBe('opened');
    expect(String(s.v?.note)).not.toBe('true');
  }, 120_000);
});
