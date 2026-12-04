// lib/projects/media.ts and store.ts: a picture's size read from its header (PNG, JPEG, GIF, WebP), the size a
// reference is reduced to, the mp4 check, and the store's keys. Pictures other than PNG are made by ffmpeg here.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { describe, it, expect } from 'vitest';
import { assertKey, fitWithin, imageInfo, LocalDirProjectStore } from '../lib/projects';
import { hasFfmpeg, solidPng, tempDir } from './helpers/projects-fakes';

describe('lib/projects media helpers', () => {
  it('reads a PNG\'s size and refuses what is not a picture', () => {
    expect(imageInfo(solidPng(123, 45))).toEqual({ format: 'png', width: 123, height: 45 });
    expect(imageInfo(Buffer.from('hello'))).toBeNull();
    expect(imageInfo(Buffer.alloc(0))).toBeNull();
    expect(imageInfo(solidPng(3, 3).subarray(0, 20))).toBeNull();
  });

  it.skipIf(!hasFfmpeg)('reads the size of a JPEG, a GIF and a WebP', () => {
    const dir = tempDir('media');
    try {
      for (const [ext, format] of [['jpg', 'jpeg'], ['gif', 'gif'], ['webp', 'webp']] as const) {
        const f = path.join(dir, `p.${ext}`);
        try {
          execFileSync('ffmpeg', ['-v', 'error', '-nostdin', '-y', '-f', 'lavfi', '-i', 'color=c=red:s=98x32', '-frames:v', '1', f], { stdio: 'ignore' });
        } catch {
          continue; // this ffmpeg cannot write the format
        }
        expect(imageInfo(fs.readFileSync(f)), ext).toEqual({ format, width: 98, height: 32 });
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('fits a picture within a number of pixels, keeping its proportions, never enlarging it', () => {
    expect(fitWithin(50, 50, 10_000)).toEqual({ width: 50, height: 50 });
    const f = fitWithin(4000, 3000, 1_000_000);
    expect(f.width * f.height).toBeLessThanOrEqual(1_000_000);
    expect(f.width / f.height).toBeCloseTo(4 / 3, 2);
    expect(fitWithin(100_000, 1, 100)).toEqual({ width: 100, height: 1 });
    for (let i = 0; i < 200; i++) {
      const w = 1 + Math.floor(Math.random() * 5000);
      const h = 1 + Math.floor(Math.random() * 5000);
      const max = 1 + Math.floor(Math.random() * 1_000_000);
      const r = fitWithin(w, h, max);
      expect(r.width * r.height).toBeLessThanOrEqual(Math.max(max, w * h <= max ? w * h : 1));
      expect(r.width).toBeLessThanOrEqual(w);
      expect(r.height).toBeLessThanOrEqual(h);
    }
  });

  it('the store refuses a key that climbs out or is not plain', async () => {
    for (const k of ['../x', 'a/../b', '/abs', 'a//b', 'a/.', '', 'a b']) expect(() => assertKey(k), k).toThrow();
    const root = tempDir('store');
    try {
      const s = new LocalDirProjectStore(root);
      await s.put('projects/p/x', { bytes: Buffer.from('1') });
      expect(await s.list('projects/p')).toEqual(['projects/p/x']);
      await s.delete('projects/p/x');
      await s.delete('projects/p/x');
      expect(await s.has('projects/p/x')).toBe(false);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
