// Chaos finding 6 (store-lie_upload): an upload the store answered "stored" but lost was recorded as saved, and the
// saved file was missing. After writing an object, the store now reads back its size before the write counts as done;
// a mismatch is written again, and if it still does not match the put fails loudly (nothing is recorded as saved).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { LocalDirProjectStore, SupabaseProjectStore } from '../lib/projects';
import { startSupabaseStandIn, type SupabaseStandIn } from './chaos/lib/supabase-standin';

const BUCKET = 'vf-readback';
let sb: SupabaseStandIn;
let store: SupabaseProjectStore;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-readback-'));

beforeAll(async () => {
  sb = await startSupabaseStandIn();
  await SupabaseProjectStore.ensurePrivateBucket({ url: sb.url, secretKey: sb.storage.secret, bucket: BUCKET }, { fileSizeLimit: 10 * 1024 * 1024 });
  store = new SupabaseProjectStore({ url: sb.url, secretKey: sb.storage.secret, bucket: BUCKET, retries: 2, retryBaseMs: 1 });
});
afterAll(async () => { await sb?.close(); fs.rmSync(tmp, { recursive: true, force: true }); });

describe('a write counts as done only once the store holds it', () => {
  it('an upload answered "stored" but lost every time: the put fails loudly, it is not taken as saved', async () => {
    sb.rules.push({ id: 'lie', match: () => true, fault: { kind: 'lie_upload' } });
    try {
      await expect(store.put('projects/p/lie.mp4', { bytes: Buffer.alloc(1234, 7) })).rejects.toThrow(/read back|does not hold/);
    } finally { sb.rules.length = 0; }
    expect(await store.has('projects/p/lie.mp4')).toBe(false);
  });

  it('an upload lost once is written again and then holds; the same for a file', async () => {
    sb.rules.push({ id: 'lie-once', match: () => true, fault: { kind: 'lie_upload' }, times: 1 });
    try {
      await store.put('projects/p/once.bin', { bytes: Buffer.alloc(2048, 1) });
    } finally { sb.rules.length = 0; }
    expect(await store.size('projects/p/once.bin')).toBe(2048);
    const f = path.join(tmp, 'f.mp4');
    fs.writeFileSync(f, Buffer.alloc(4096, 2));
    sb.rules.push({ id: 'lie-once-file', match: () => true, fault: { kind: 'lie_upload' }, times: 1 });
    try { await store.put('projects/p/file.mp4', { path: f }); } finally { sb.rules.length = 0; }
    expect(await store.size('projects/p/file.mp4')).toBe(4096);
  });

  it('the local folder store reads back too', async () => {
    const local = new LocalDirProjectStore(path.join(tmp, 'local'));
    await local.put('projects/p/x.bin', { bytes: Buffer.alloc(10, 3) });
    expect(await local.size('projects/p/x.bin')).toBe(10);
  });
});
