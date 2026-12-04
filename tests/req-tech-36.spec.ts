// REQ-TECH-36: every segment records which renderer drew it and the worker image it ran in; joining
// segments that do not all match is refused.
// RTM: each segment's record names its renderer and image; joining two segments with different records is refused.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import { render, join, readRecord, imageIdentity } from '../worker/index.mjs';
import { SAMPLE, tempDir, makeTone } from './helpers/worker-media';

const tmp = tempDir('tech36');
afterAll(() => tmp.remove());
const segs = [tmp.file('a.mp4'), tmp.file('b.mp4')];
let voice = '';

beforeAll(async () => {
  await render({ film: SAMPLE, first: 0, count: 3, scale: 0.25, out: segs[0] });
  await render({ film: SAMPLE, first: 3, count: 3, scale: 0.25, out: segs[1] });
  voice = makeTone(tmp.file('v.wav'), 0.15);
}, 300_000);

/** A copy of segment b whose record has `patch` applied. */
function tampered(name: string, patch: (r: any) => void) {
  const file = tmp.file(`tampered_${name}`);
  fs.copyFileSync(segs[1], file);
  const r = readRecord(segs[1]);
  patch(r);
  fs.writeFileSync(file + '.json', JSON.stringify(r));
  return file;
}

describe('REQ-TECH-36 segments record their renderer and image; mismatches are refused', () => {
  it('each record names the browser\'s own renderer string and the image', () => {
    for (const s of segs) {
      const r = readRecord(s);
      expect(typeof r.renderer).toBe('string');
      expect(r.renderer.length).toBeGreaterThan(5);
      expect(r.image).toBe(imageIdentity());
      expect(r.encoder.ffmpeg).toMatch(/^ffmpeg version /);
      expect(r.browser).toMatch(/\d+\.\d+/);
    }
    expect(readRecord(segs[0]).renderer).toBe(readRecord(segs[1]).renderer);
  });

  it('matching segments join', async () => {
    const rec = await join({ segments: segs, audio: voice, out: tmp.file('ok.mp4') });
    expect(rec.renderer).toBe(readRecord(segs[0]).renderer);
    expect(rec.image).toBe(readRecord(segs[0]).image);
  });

  it('a segment drawn by another renderer is refused, naming both', async () => {
    const other = tampered('r.mp4', (r) => { r.renderer = 'ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero)), SwiftShader driver)'; });
    await expect(join({ segments: [segs[0], other], audio: voice, out: tmp.file('r_out.mp4') })).rejects.toThrow(/renderer.*SwiftShader/s);
    expect(fs.existsSync(tmp.file('r_out.mp4'))).toBe(false);
  });

  it('a segment from another image, browser or encoder setting is refused', async () => {
    const img = tampered('i.mp4', (r) => { r.image = 'some other image'; });
    await expect(join({ segments: [segs[0], img], audio: voice, out: tmp.file('i_out.mp4') })).rejects.toThrow(/image/);
    const br = tampered('b.mp4', (r) => { r.browser = '1.0.0.0'; });
    await expect(join({ segments: [segs[0], br], audio: voice, out: tmp.file('b_out.mp4') })).rejects.toThrow(/browser/);
    const enc = tampered('e.mp4', (r) => { r.encoder = { ...r.encoder, args: [...r.encoder.args, '-tune', 'film'] }; });
    await expect(join({ segments: [segs[0], enc], audio: voice, out: tmp.file('e_out.mp4') })).rejects.toThrow(/encoder/);
  });

  it('a segment with no record, or whose file does not hold the frames its record says, is refused', async () => {
    const bare = tmp.file('bare.mp4');
    fs.copyFileSync(segs[1], bare);
    await expect(join({ segments: [segs[0], bare], audio: voice, out: tmp.file('n_out.mp4') })).rejects.toThrow(/no record/);
    const lies = tampered('l.mp4', (r) => { r.count = 4; });
    await expect(join({ segments: [segs[0], lies], audio: voice, out: tmp.file('l_out.mp4') })).rejects.toThrow(/holds 3 frames/);
  });
});
