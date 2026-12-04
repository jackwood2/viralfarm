// The agent's tools for the studio: the renderer chosen by STUDIO_RENDERER, the frame viewer, the voice (lib/voice on
// ElevenLabs, or lib/runner's stand-in in a dry run), each wrapped so what it takes is added to the running total.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { pathToFileURL } from 'node:url';
import type pg from 'pg';
import { StandInRenderer, StandInViewer, StandInVoice, type FrameViewer, type Renderer, type VoiceTool } from '../../lib/runner';
import { ElevenLabsVoice } from '../../lib/voice';
import { ROOT, type StudioConfig } from './config';
import { usdFor, type SpendBook } from './money';

const run = promisify(execFile);

export class RendererUnavailable extends Error {}

/**
 * lib/runner's stand-in renderer, whose placeholder file is then replaced by a short playable test picture made by
 * ffmpeg (so the page's player and the frames taken at marks work); the hash and length reported are the new file's.
 * Nothing is charged: a stand-in render costs nobody anything.
 */
export class PlayableStandInRenderer implements Renderer {
  private readonly inner = new StandInRenderer(0);
  async render(r: Parameters<Renderer['render']>[0]): ReturnType<Renderer['render']> {
    const out = await this.inner.render(r);
    if (!out.ok) return out;
    const file = path.join(r.workspaceDir, out.mp4Path);
    const tmp = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'vf-studio-render-')), 'v.mp4');
    try {
      const seconds = 4;
      await run('ffmpeg', [
        '-v', 'error', '-nostdin', '-y',
        '-f', 'lavfi', '-i', `testsrc2=s=270x480:r=15:d=${seconds}`,
        '-f', 'lavfi', '-i', `sine=frequency=440:duration=${seconds}`,
        '-shortest', '-pix_fmt', 'yuv420p', '-c:v', 'libx264', '-c:a', 'aac', '-movflags', '+faststart', tmp,
      ], { signal: r.signal });
      const bytes = fs.readFileSync(tmp);
      fs.writeFileSync(file, bytes);
      return { ...out, sha256: createHash('sha256').update(bytes).digest('hex'), bytes: bytes.length, seconds };
    } finally {
      fs.rmSync(path.dirname(tmp), { recursive: true, force: true });
    }
  }
}

/** Adds what each render took (renderer blocks, in credits) to the running total, in dollars. */
class CountingRenderer implements Renderer {
  constructor(private readonly inner: Renderer, private readonly book: SpendBook, private readonly covers: number) {}
  async render(r: Parameters<Renderer['render']>[0]): ReturnType<Renderer['render']> {
    const out = await this.inner.render(r);
    this.book.addTools(usdFor(out.costMicroCredits, this.covers));
    return out;
  }
}

class CountingVoice implements VoiceTool {
  constructor(private readonly inner: VoiceTool, private readonly book: SpendBook, private readonly covers: number) {}
  async speak(r: Parameters<VoiceTool['speak']>[0]): ReturnType<VoiceTool['speak']> {
    const out = await this.inner.speak(r);
    this.book.addTools(usdFor(out.costMicroCredits, this.covers));
    return out;
  }
}

export async function checkFfmpeg(): Promise<void> {
  try {
    await run('ffmpeg', ['-version']);
  } catch {
    throw new RendererUnavailable('ffmpeg is not installed: the studio needs it to reduce reference pictures and take frames at marks');
  }
}

export async function buildTools(o: { cfg: StudioConfig; pool: pg.Pool; book: SpendBook; log: (e: Record<string, unknown>) => void }): Promise<{ renderer: Renderer; viewer: FrameViewer; voice: VoiceTool; rendererLabel: string }> {
  const { cfg, pool, book } = o;
  let renderer: Renderer;
  let viewer: FrameViewer;
  let rendererLabel: string;
  if (cfg.renderer === 'standin') {
    renderer = new PlayableStandInRenderer();
    viewer = new StandInViewer();
    rendererLabel = 'standin (lib/runner stand-in; a test picture, not the film)';
  } else {
    const file = path.join(ROOT, 'lib', 'render', 'index.ts');
    if (!fs.existsSync(file)) throw new RendererUnavailable(`STUDIO_RENDERER=${cfg.renderer} needs lib/render, which is not in this checkout`);
    let mod: { createRenderTools?: unknown };
    try {
      mod = await import(pathToFileURL(file).href);
    } catch (e) {
      throw new RendererUnavailable(`STUDIO_RENDERER=${cfg.renderer}: lib/render could not be loaded: ${String((e as Error)?.message ?? e).slice(0, 300)}`);
    }
    if (typeof mod.createRenderTools !== 'function') throw new RendererUnavailable(`STUDIO_RENDERER=${cfg.renderer}: lib/render has no createRenderTools`);
    let made: { renderer: Renderer; viewer: FrameViewer };
    try {
      made = (mod.createRenderTools as (x: unknown) => { renderer: Renderer; viewer: FrameViewer })({ db: pool, env: cfg.env, log: (e: unknown) => o.log({ event: 'render', ...(e as object) }) });
    } catch (e) {
      throw new RendererUnavailable(`STUDIO_RENDERER=${cfg.renderer}: lib/render refused its settings: ${String((e as Error)?.message ?? e).slice(0, 500)}`);
    }
    renderer = made.renderer;
    viewer = made.viewer;
    rendererLabel = cfg.renderer === 'sandbox' ? 'sandbox (lib/render, in a job container)' : 'local-gpu-test-only (lib/render, UNSANDBOXED on this machine)';
  }
  // The ElevenLabs key is given to the voice tool alone (its own copy of the settings), never to the other modules.
  const voice: VoiceTool = cfg.dry ? new StandInVoice(0) : new ElevenLabsVoice({ db: pool, env: { ...cfg.env, ELEVENLABS_API_KEY: cfg.secrets.elevenLabsKey ?? '' } });
  return {
    renderer: new CountingRenderer(renderer, book, cfg.coversUsdMicros),
    viewer,
    voice: new CountingVoice(voice, book, cfg.coversUsdMicros),
    rendererLabel,
  };
}
