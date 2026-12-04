// REQ-TECH-36: every segment records which renderer drew it and the worker image it ran in; joining
// segments that do not all match is refused.
// RTM: each segment's record names its renderer and image; joining two segments with different records is refused.
// A record is also bound to its file (the file's hash) and to its neighbours (the frame after a chunk, drawn at
// its end, must equal the next chunk's first frame), so a record cannot vouch for other pictures.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import { render, join, readRecord, imageIdentity, measuredParts } from '../worker/index.mjs';
import { SAMPLE, tempDir, makeTone } from './helpers/worker-media';

const tmp = tempDir('tech36');
afterAll(() => tmp.remove());
const segs = [tmp.file('a.mp4'), tmp.file('b.mp4')];
let voice = '';

beforeAll(async () => {
  await Promise.all([
    render({ film: SAMPLE, first: 0, count: 15, scale: 0.25, out: segs[0] }),
    render({ film: SAMPLE, first: 15, count: 15, scale: 0.25, out: segs[1] }),
  ]);
  voice = makeTone(tmp.file('v.wav'), 0.9);
}, 300_000);

/** A copy of segment b (its bytes changed by `bytes`, if given) whose record has `patch` applied. */
function tampered(name: string, patch: (r: any) => void, bytes?: (b: Buffer) => void) {
  const file = tmp.file(`tampered_${name}`);
  const buf = fs.readFileSync(segs[1]);
  if (bytes) bytes(buf);
  fs.writeFileSync(file, buf);
  const r = readRecord(segs[1]);
  patch(r);
  fs.writeFileSync(file + '.json', JSON.stringify(r));
  return file;
}

describe('REQ-TECH-36 segments record their renderer and image; mismatches are refused', () => {
  it('each record names the browser\'s own renderer string, the measured image identity and the file\'s hash', () => {
    for (const s of segs) {
      const r = readRecord(s);
      expect(typeof r.renderer).toBe('string');
      expect(r.renderer.length).toBeGreaterThan(5);
      expect(r.image).toBe(imageIdentity());
      expect(r.image).toMatch(/^(local|viralfarm-worker) \S+ [0-9a-f]{16}$/);
      expect(r.encoder.ffmpeg).toMatch(/^ffmpeg version /);
      expect(r.browser).toMatch(/\d+\.\d+/);
      expect(r.sha256).toMatch(/^[0-9a-f]{64}$/);
    }
    expect(readRecord(segs[0]).renderer).toBe(readRecord(segs[1]).renderer);
    // the identity is measured from files, the engine and the worker among them (in the image also the
    // browser, fonts, graphics libraries and ffmpeg: tests/req-tech-44.spec.ts)
    const parts = measuredParts().flatMap(([, roots]: [string, string[]]) => roots).join(' ');
    expect(parts).toMatch(/\/engine\b/);
    expect(parts).toMatch(/\/worker\b/);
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

  it('a segment whose bytes are not the ones its record was written for is refused (changed, damaged or swapped)', async () => {
    const flipped = tampered('f.mp4', () => {}, (b) => { for (let i = b.length >> 1; i < (b.length >> 1) + 64; i++) b[i] ^= 0x5a; });
    await expect(join({ segments: [segs[0], flipped], audio: voice, out: tmp.file('f_out.mp4') })).rejects.toThrow(/hash differs/);
  });

  it('a record moved onto other frames is refused: its first frame does not match the previous chunk\'s last-drawn frame', async () => {
    const moved = tampered('m.mp4', (r) => { r.head = { ...r.head, png: '0'.repeat(64) }; });
    await expect(join({ segments: [segs[0], moved], audio: voice, out: tmp.file('m_out.mp4') })).rejects.toMatchObject({ code: 'time-dependence' });
  });

  it('a segment with no record, or whose file does not hold the frames its record says, is refused', async () => {
    const bare = tmp.file('bare.mp4');
    fs.copyFileSync(segs[1], bare);
    await expect(join({ segments: [segs[0], bare], audio: voice, out: tmp.file('n_out.mp4') })).rejects.toThrow(/no record/);
    const lies = tampered('l.mp4', (r) => { r.count = 4; });
    await expect(join({ segments: [segs[0], lies], audio: voice, out: tmp.file('l_out.mp4') })).rejects.toMatchObject({ code: 'join-mismatch' });
  });

  it('a segment of another version of the film (its film hash differs) is refused', async () => {
    expect(readRecord(segs[0]).filmHash).toMatch(/^[0-9a-f]{64}$/);
    const v2 = tampered('v.mp4', (r) => { r.filmHash = 'f'.repeat(64); });
    await expect(join({ segments: [segs[0], v2], audio: voice, out: tmp.file('v_out.mp4') })).rejects.toThrow(/filmHash/);
  });

  it('a segment drawn in another image than the joiner\'s, or whose record lacks a check its plan requires, is refused', async () => {
    const both = (r: any) => { r.image = 'viralfarm-worker arm64 0000000000000000'; };
    const a2 = tmp.file('img_a.mp4'); fs.copyFileSync(segs[0], a2); const ra = readRecord(segs[0]); both(ra); fs.writeFileSync(a2 + '.json', JSON.stringify(ra));
    const b2 = tampered('img_b.mp4', both);
    await expect(join({ segments: [a2, b2], audio: voice, out: tmp.file('img_out.mp4') })).rejects.toThrow(/not this one/);
    const unchecked = tampered('u.mp4', (r) => { r.timeCheck = r.timeCheck.filter((x: any) => x.why !== 'random'); });
    await expect(join({ segments: [segs[0], unchecked], audio: voice, out: tmp.file('u_out.mp4') })).rejects.toThrow(/does not show the time checks/);
  });
});
