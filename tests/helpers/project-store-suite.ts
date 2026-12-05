// The ProjectStore suite (lib/projects/store.ts): one set of checks every implementation must pass, so the local folder
// and Supabase Storage behave the same (REQ-TECH-90: "the same suite passes on both"). Run by tests/project-store.spec.ts
// (the local folder, and SupabaseProjectStore on the local Storage stand-in) and by tests/req-tech-90.spec.ts (on the
// real Supabase project, with SUPABASE_REMOTE_TESTS=1).
//
// Every check works under its own `projects/<random id>` folder, so a shared bucket needs no clearing between checks;
// `cleanup` removes whatever is left.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { isMissingObject, removeProjectFiles, type ProjectStore } from '../../lib/projects';

export interface StoreUnderTest {
  store: ProjectStore;
  /** Removes everything the suite made (a bucket, a folder). */
  cleanup(): Promise<void>;
}

export interface SuiteOptions {
  /** Size of the large object put from a file and read back (a video). */
  bigBytes: number;
  /** Objects listed in the paging check; above the implementation's page size when it can be made small. */
  listCount: number;
}

const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');
const fileSha = (f: string) => createHash('sha256').update(fs.readFileSync(f)).digest('hex');

async function expectMissing(p: Promise<unknown>): Promise<void> {
  let caught: unknown = null;
  try {
    await p;
  } catch (e) {
    caught = e;
  }
  expect(caught, 'expected a missing-object error').not.toBeNull();
  expect(isMissingObject(caught), `not a missing-object error: ${String(caught)}`).toBe(true);
}

export function projectStoreSuite(name: string, make: () => Promise<StoreUnderTest>, o: SuiteOptions, enabled = true): void {
  describe.skipIf(!enabled)(`ProjectStore suite: ${name}`, () => {
    let u: StoreUnderTest;
    let s: ProjectStore;
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-store-suite-'));
    const folder = () => `projects/${randomUUID()}`;
    beforeAll(async () => {
      u = await make();
      s = u.store;
    });
    afterAll(async () => {
      fs.rmSync(tmp, { recursive: true, force: true });
      await u?.cleanup();
    });

    it('put bytes, get, size, has, list, delete (twice: removing what is not there is not an error)', async () => {
      const f = folder();
      const k = `${f}/x`;
      expect(await s.has(k)).toBe(false);
      await s.put(k, { bytes: Buffer.from('hello') });
      expect(await s.has(k)).toBe(true);
      expect((await s.get(k)).toString()).toBe('hello');
      expect(await s.size(k)).toBe(5);
      expect(await s.list(f)).toEqual([k]);
      await s.delete(k);
      await s.delete(k);
      expect(await s.has(k)).toBe(false);
      expect(await s.list(f)).toEqual([]);
    });

    it('an empty object is kept and read back as empty', async () => {
      const k = `${folder()}/empty`;
      await s.put(k, { bytes: Buffer.alloc(0) });
      expect(await s.has(k)).toBe(true);
      expect(await s.size(k)).toBe(0);
      expect((await s.get(k)).length).toBe(0);
      await s.delete(k);
    });

    it('put overwrites: the second object is the one read, whole', async () => {
      const k = `${folder()}/video/a.mp4`;
      await s.put(k, { bytes: Buffer.from('first version, longer than the second') });
      await s.put(k, { bytes: Buffer.from('second') });
      expect((await s.get(k)).toString()).toBe('second');
      expect(await s.size(k)).toBe(6);
      await s.delete(k);
    });

    it(`a large object (${o.bigBytes} bytes) put from a file and read back to a file is the same bytes`, async () => {
      const f = folder();
      const src = path.join(tmp, `big-${randomUUID()}`);
      const big = randomBytes(o.bigBytes);
      fs.writeFileSync(src, big);
      const k = `${f}/video/${randomUUID()}.mp4`;
      await s.put(k, { path: src });
      expect(await s.size(k)).toBe(o.bigBytes);
      const dest = path.join(tmp, 'out', `${randomUUID()}.mp4`);
      await s.getToFile(k, dest);
      expect(fileSha(dest)).toBe(sha(big));
      // ranges at the start, the middle, across the end (clipped) and past it (empty)
      expect((await s.getRange(k, 0, 9)).equals(big.subarray(0, 10))).toBe(true);
      const mid = Math.floor(o.bigBytes / 2);
      expect((await s.getRange(k, mid, mid + 65_535)).equals(big.subarray(mid, mid + 65_536))).toBe(true);
      expect((await s.getRange(k, o.bigBytes - 5, o.bigBytes + 100)).equals(big.subarray(o.bigBytes - 5))).toBe(true);
      expect((await s.getRange(k, o.bigBytes + 10, o.bigBytes + 20)).length).toBe(0);
      // no partial file is left beside the destination
      expect(fs.readdirSync(path.dirname(dest)).filter((n) => n.includes('.partial-'))).toEqual([]);
      await s.delete(k);
    });

    it('a range must be a range', async () => {
      const k = `${folder()}/r`;
      await s.put(k, { bytes: Buffer.from('0123456789') });
      for (const [a, b] of [[-1, 3], [5, 4], [1.5, 3], [0, Number.NaN]]) await expect(s.getRange(k, a, b)).rejects.toThrow();
      expect((await s.getRange(k, 3, 3)).toString()).toBe('3');
      await s.delete(k);
    });

    it('a missing object: get, getRange, size, getToFile and move throw the same missing-object error; has is false; delete is fine', async () => {
      const k = `${folder()}/none`;
      await expectMissing(s.get(k));
      await expectMissing(s.getRange(k, 0, 10));
      await expectMissing(s.size(k));
      const dest = path.join(tmp, `missing-${randomUUID()}`);
      await expectMissing(s.getToFile(k, dest));
      expect(fs.existsSync(dest)).toBe(false);
      expect(fs.readdirSync(tmp).filter((n) => n.startsWith(path.basename(dest)))).toEqual([]);
      await expectMissing(s.move(k, `${k}-elsewhere`));
      expect(await s.has(k)).toBe(false);
      await s.delete(k);
    });

    it('move: to a new key (gone from the old one), and onto an existing key (overwritten)', async () => {
      const f = folder();
      const incoming = `${f}/video/incoming/v1.mp4`;
      const kept = `${f}/video/v1.mp4`;
      await s.put(incoming, { bytes: Buffer.from('video one') });
      await s.move(incoming, kept);
      expect(await s.has(incoming)).toBe(false);
      expect((await s.get(kept)).toString()).toBe('video one');
      await s.put(incoming, { bytes: Buffer.from('video two') });
      await s.move(incoming, kept);
      expect(await s.has(incoming)).toBe(false);
      expect((await s.get(kept)).toString()).toBe('video two');
      expect(await s.list(f)).toEqual([kept]);
      await s.delete(kept);
    });

    it('list: every key under the folder, at any depth, sorted; not a sibling folder sharing its first letters', async () => {
      const id = randomUUID();
      const f = `projects/${id}`;
      const sibling = `projects/${id}x`;
      const want = [`${f}/code/b`, `${f}/code/a`, `${f}/video/incoming/z.mp4`, `${f}/video/v.mp4`, `${f}/references/r.png`];
      for (const k of want) await s.put(k, { bytes: Buffer.from(k) });
      await s.put(`${sibling}/code/a`, { bytes: Buffer.from('other') });
      expect(await s.list(f)).toEqual([...want].sort());
      expect(await s.list(`${f}/video`)).toEqual([`${f}/video/incoming/z.mp4`, `${f}/video/v.mp4`]);
      expect(await s.list(`${f}/video/incoming`)).toEqual([`${f}/video/incoming/z.mp4`]);
      expect(await s.list(`${f}/nothing`)).toEqual([]);
      await removeProjectFiles(s, id);
      await removeProjectFiles(s, `${id}x`);
      expect(await s.list(f)).toEqual([]);
      expect(await s.list(sibling)).toEqual([]);
    });

    it(`list pages through ${o.listCount} keys`, async () => {
      const f = folder();
      const want = Array.from({ length: o.listCount }, (_, i) => `${f}/code/${String(i).padStart(4, '0')}`);
      await Promise.all(want.map((k) => s.put(k, { bytes: Buffer.from('1') })));
      expect(await s.list(f)).toEqual(want);
      await removeProjectFiles(s, f.slice('projects/'.length));
      expect(await s.list(f)).toEqual([]);
    });

    it('removeProjectFiles removes every file of the project and nothing of another', async () => {
      const a = randomUUID();
      const b = randomUUID();
      for (const p of [a, b]) {
        for (const k of ['code/c1', 'voice/v1', 'video/f.mp4', 'renders/r.mp4', 'references/x.png']) await s.put(`projects/${p}/${k}`, { bytes: Buffer.from(k) });
      }
      expect(await removeProjectFiles(s, a)).toBe(5);
      expect(await s.list(`projects/${a}`)).toEqual([]);
      expect(await s.list(`projects/${b}`)).toHaveLength(5);
      expect(await removeProjectFiles(s, a)).toBe(0);
      await removeProjectFiles(s, b);
    });

    it('a key that climbs out or is not plain is refused by every method', async () => {
      for (const k of ['../x', 'a/../b', '/abs', 'a//b', 'a/.', '', 'a b', 'projects/p/x?y', 'projects/p/%2e%2e']) {
        await expect(s.put(k, { bytes: Buffer.from('1') }), k).rejects.toThrow(/storage key/);
        await expect(s.get(k), k).rejects.toThrow(/storage key/);
        await expect(s.getRange(k, 0, 1), k).rejects.toThrow(/storage key/);
        await expect(s.size(k), k).rejects.toThrow(/storage key/);
        await expect(s.has(k), k).rejects.toThrow(/storage key/);
        await expect(s.delete(k), k).rejects.toThrow(/storage key/);
        await expect(s.move(k, 'projects/p/ok'), k).rejects.toThrow(/storage key/);
        await expect(s.move('projects/p/ok', k), k).rejects.toThrow(/storage key/);
        await expect(s.list(k), k).rejects.toThrow(/storage key/);
        await expect(s.getToFile(k, path.join(tmp, 'never')), k).rejects.toThrow(/storage key/);
      }
      await expect(removeProjectFiles(s, '../x')).rejects.toThrow(/storage key/);
    });
  });
}
