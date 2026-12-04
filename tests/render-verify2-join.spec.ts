// Verifier phase 2 (2026-12-04): join after the fix round (REQ-TECH-34, 36). FAULT tests fail now, for the
// reason in their names; the rest pass and stay as coverage.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { render, join, sha256File } from '../worker/index.mjs';
import { tempDir, makeTone, repoRoot } from './helpers/worker-media';

const tmp = tempDir('rv2-join');
const work = path.join(repoRoot, 'tmp', 'render-verify2', 'join');
afterAll(() => { tmp.remove(); fs.rmSync(work, { recursive: true, force: true }); });
const opts = { scale: 0.25, fps: 30 } as const;
const FILM = '/tests/fixtures/render-verify2/between-grid/film.js';
const rec = (f: string) => JSON.parse(fs.readFileSync(f + '.json', 'utf8'));
const put = (f: string, r: any) => fs.writeFileSync(f + '.json', JSON.stringify(r, null, 2));
let voice = '';
const seg = (name: string) => tmp.file(`${name}.mp4`);

beforeAll(async () => {
  voice = makeTone(tmp.file('v.wav'), 0.95);
  // frames 0-14, 15-29 and 45-59 of one film
  await Promise.all([[0, 'a0'], [15, 'a15'], [45, 'a45']].map(([first, n]) => render({ film: FILM, first: first as number, count: 15, ...opts, out: seg(n as string) })));
}, 300_000);

describe('render-verify2: join', () => {
  it('coverage: a segment whose record is moved onto other frames (frames 45-59 given the record of 15-29) is refused by its hash', async () => {
    fs.copyFileSync(seg('a45'), seg('moved'));
    put(seg('moved'), rec(seg('a15')));
    const e: any = await join({ segments: [seg('a0'), seg('moved')], audio: voice, out: tmp.file('moved-film.mp4') }).catch((x) => x);
    expect(e.code).toBe('join-mismatch');
    expect(e.message).toMatch(/hash/);
  });

  it('FAULT REQ-TECH-36 (low, see report): records are not signed; anyone who can write a segment and its record can claim any renderer, image, frames or time check, and join accepts it', async () => {
    // a segment drawn on this machine's Chrome, given a record that says it was drawn in the worker image in software
    fs.copyFileSync(seg('a15'), seg('forged'));
    const r = rec(seg('a15'));
    const forged = { ...r, renderer: 'ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (LLVM 10.0.0)))', image: 'viralfarm-worker arm64 0000000000000000', timeCheck: [] };
    put(seg('forged'), forged);
    const r0 = { ...rec(seg('a0')), renderer: forged.renderer, image: forged.image };
    fs.copyFileSync(seg('a0'), seg('forged0')); put(seg('forged0'), r0);
    const e: any = await join({ segments: [seg('forged0'), seg('forged')], audio: voice, out: tmp.file('forged-film.mp4') }).catch((x) => x);
    console.log(`forged records: ${e && e.code ? e.code : 'JOINED, recorded as ' + rec(tmp.file('forged-film.mp4')).renderer}`);
    // and the moved record of the test above, with only its hash recomputed: frames 45-59 joined as 15-29
    fs.copyFileSync(seg('a45'), seg('moved2'));
    put(seg('moved2'), { ...rec(seg('a15')), sha256: sha256File(seg('moved2')) });
    const e2: any = await join({ segments: [seg('a0'), seg('moved2')], audio: voice, out: tmp.file('moved2-film.mp4') }).catch((x) => x);
    console.log(`moved record with its hash recomputed: ${e2 && e2.code ? e2.code : 'JOINED'}`);
    expect(e && e.code).toBeTruthy();
    expect(e2 && e2.code).toBeTruthy();
  });

  it('FAULT REQ-TECH-34/36: chunks drawn from two versions of the film (the film edited between chunk renders) are joined as one film', async () => {
    const dir = path.join(work, 'edited');
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(dir, { recursive: true });
    const film = '/tmp/render-verify2/join/edited/film.js';
    const src = fs.readFileSync(path.join(repoRoot, 'tests/fixtures/render-verify2/similar-cut/film.js'), 'utf8');
    fs.writeFileSync(path.join(dir, 'film.js'), src);
    await render({ film, first: 0, count: 15, ...opts, out: seg('v1-0') });
    // version 2: from 0.6 s on the box is red (frame 15, at 0.5 s, the seam, is unchanged)
    fs.writeFileSync(path.join(dir, 'film.js'), src.replace("const box = E.setLayer(E.box(2, 2, 2, E.two('#2a57b0')), LAYER.MID); scene.add(box);",
      "const box = E.setLayer(E.box(2, 2, 2, E.two('#2a57b0')), LAYER.MID); scene.add(box); const red = E.two('#e23b33'), blue = box.material;")
      .replace('box.position.set(0, 1, 0);', 'box.position.set(0, 1, 0); box.material = t >= 0.6 ? red : blue;'));
    await render({ film, first: 15, count: 15, ...opts, out: seg('v2-15') });
    const e: any = await join({ segments: [seg('v1-0'), seg('v2-15')], audio: voice, out: tmp.file('two-versions.mp4') }).catch((x) => x);
    console.log(`two versions of one film: ${e && e.code ? e.code : 'JOINED'}; records name the film by path only: ${JSON.stringify(rec(seg('v1-0')).film)}`);
    expect(e && e.code).toBeTruthy();
  });

  it('coverage: segments of two different films are refused', async () => {
    await render({ film: '/tests/fixtures/render-verify2/similar-cut/film.js', first: 15, count: 15, ...opts, out: seg('other15') });
    const e: any = await join({ segments: [seg('a0'), seg('other15')], audio: voice, out: tmp.file('two-films.mp4') }).catch((x) => x);
    expect(e.code).toBe('join-mismatch');
  });

  it('coverage: an untouched segment of another time range given another name is refused (gap, or head/tail mismatch)', async () => {
    fs.copyFileSync(seg('a45'), seg('renamed')); fs.copyFileSync(seg('a45') + '.json', seg('renamed') + '.json');
    const e: any = await join({ segments: [seg('a0'), seg('renamed')], audio: voice, out: tmp.file('renamed.mp4') }).catch((x) => x);
    expect(e.code).toBe('join-gap');
  });
});
void crypto;
