// SupabaseProjectStore (lib/projects/supabase-store.ts, REQ-TECH-90) without the network, against the local stand-in of
// Supabase's Storage API (tests/helpers/storage-standin.ts): retries with a limit on transient failures and none on a
// refusal; nothing secret in an error; large objects streamed (the upload carries its length; memory stays bounded);
// signed links that work for their time; the settings; and lib/projects on this store with the local test Postgres:
// a worker turn, the ranged read the studio uses, links signed only after checking the project is the creator's,
// sweepStrays, and deleting a project's files.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import {
  isMissingObject, keys, mediaLinkSeconds, ProjectsError, projectStoreFromEnv, readVideo, referenceLink, removeProjectFiles,
  StorageRequestError, SupabaseProjectStore, sweepStrays, videoLink, LocalDirProjectStore,
} from '../lib/projects';
import { startStorageStandIn, type StorageStandIn } from './helpers/storage-standin';
import { fakeMp4, projectWorld, PROJECT_ENV, type ProjectWorld } from './helpers/projects-fakes';
import { workedProject } from './helpers/projects-on-store';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const BUCKET = 'vf-test-unit';
let api: StorageStandIn;
let store: SupabaseProjectStore;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-supa-unit-'));
const sleeps: number[] = [];

beforeAll(async () => {
  api = await startStorageStandIn();
  await SupabaseProjectStore.ensurePrivateBucket({ url: api.url, secretKey: api.secret, bucket: BUCKET }, { fileSizeLimit: 100 * 1024 * 1024 });
  store = new SupabaseProjectStore({
    url: api.url, secretKey: api.secret, bucket: BUCKET, retries: 3, retryBaseMs: 1,
    sleep: async (ms) => { sleeps.push(ms); },
  });
});
afterAll(async () => {
  await api?.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

const forKey = (k: string) => (_m: string, p: string) => p.endsWith(k);
const seen = (k: string) => api.requests.filter((r) => r.path.endsWith(k));
const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');

describe('retries with a limit', () => {
  it('a 503, a 500 in the body (the real server answers 400 with the status inside), a cut connection and SlowDown are retried; the call succeeds', async () => {
    const k = `projects/${randomUUID()}/code/a`;
    api.failNext(1, 'http503', forKey(k));
    api.failNext(1, 'body500', forKey(k));
    await store.put(k, { bytes: Buffer.from('abc') });
    // the last 200 is the size read back after the write (chaos finding 6: a write counts once the store holds it)
    expect(seen(k).map((r) => r.status)).toEqual([503, 400, 200, 200]);
    api.failNext(1, 'reset', forKey(k));
    api.failNext(1, 'slowdown', forKey(k));
    expect((await store.get(k)).toString()).toBe('abc');
    const p = `projects/${randomUUID()}/code/b`;
    api.failNext(2, 'reset', (_m, path) => path.includes('/object/info/') && path.endsWith(p));
    expect(await store.has(p)).toBe(false);
  });

  it('gives up after `retries` more attempts (4 in all), with growing waits, and says it was a transient failure', async () => {
    const k = `projects/${randomUUID()}/code/a`;
    sleeps.length = 0;
    api.failNext(4, 'http503', forKey(k));
    const e = await store.put(k, { bytes: Buffer.from('x') }).catch((x) => x);
    expect(e).toBeInstanceOf(StorageRequestError);
    expect(e.retryable).toBe(true);
    expect(e.message).toMatch(/after 4 attempts/);
    expect(seen(k)).toHaveLength(4);
    expect(sleeps).toHaveLength(3);
    expect(sleeps[1]).toBeGreaterThanOrEqual(sleeps[0]);
    expect(await store.has(k)).toBe(false); // nothing was stored
  });

  it('a refusal is not retried: an object over the bucket\'s size limit is refused once, plainly', async () => {
    const small = new SupabaseProjectStore({ url: api.url, secretKey: api.secret, bucket: 'vf-test-small', retryBaseMs: 1 });
    await SupabaseProjectStore.ensurePrivateBucket({ url: api.url, secretKey: api.secret, bucket: 'vf-test-small' }, { fileSizeLimit: 1000 });
    const k = `projects/${randomUUID()}/video/v.mp4`;
    const e = await small.put(k, { bytes: Buffer.alloc(2000) }).catch((x) => x);
    expect(e).toBeInstanceOf(StorageRequestError);
    expect(e.retryable).toBe(false);
    expect(e.storageCode).toBe('EntityTooLarge');
    expect(e.message).toMatch(/too large/);
    expect(seen(k)).toHaveLength(1);
  });

  it('a download cut half way is fetched again whole; nothing partial is left', async () => {
    const k = `projects/${randomUUID()}/video/v.mp4`;
    const bytes = randomBytes(3 * 1024 * 1024);
    await store.put(k, { bytes });
    api.failNext(1, 'reset-mid-body', (m, p) => m === 'GET' && p.endsWith(k));
    const dest = path.join(tmp, 'cut', 'v.mp4');
    await store.getToFile(k, dest);
    expect(sha(fs.readFileSync(dest))).toBe(sha(bytes));
    expect(fs.readdirSync(path.dirname(dest))).toEqual(['v.mp4']);
    api.failNext(1, 'reset-mid-body', (m, p) => m === 'GET' && p.endsWith(k));
    expect(sha(await store.get(k))).toBe(sha(bytes));
  });
});

describe('nothing secret in an error', () => {
  it('a wrong key, an unreachable server and a missing bucket: the message names the operation and the key, never the secret, the host or the port', async () => {
    const wrong = new SupabaseProjectStore({ url: api.url, secretKey: `${api.secret}-wrong`, bucket: BUCKET, retryBaseMs: 1 });
    const host = new URL(api.url).host;
    const port = new URL(api.url).port;
    const msgs: string[] = [];
    for (const p of [
      () => wrong.get('projects/p/x'),
      () => wrong.put('projects/p/x', { bytes: Buffer.from('1') }),
      () => new SupabaseProjectStore({ url: 'http://127.0.0.1:9', secretKey: api.secret, bucket: BUCKET, retries: 1, retryBaseMs: 1 }).size('projects/p/x'),
      () => new SupabaseProjectStore({ url: api.url, secretKey: api.secret, bucket: 'vf-test-no-such-bucket', retryBaseMs: 1 }).list('projects/p'),
    ]) {
      const e = await p().then(() => null, (x) => x as Error);
      expect(e).not.toBeNull();
      msgs.push(`${e!.message}\n${e!.stack ?? ''}\n${JSON.stringify(e)}`);
    }
    for (const m of msgs) {
      expect(m).not.toContain(api.secret);
      expect(m).not.toContain(host);
      expect(m).not.toContain(`:${port}`);
      expect(m).not.toContain(':9/');
    }
    expect(msgs[0]).toMatch(/projects\/p\/x/);
    expect(msgs[3]).toMatch(/bucket/);
  });

  it('a missing object is the same error as the local store\'s (code ENOENT), not a request failure', async () => {
    const e = await store.get(`projects/${randomUUID()}/none`).catch((x) => x);
    expect(isMissingObject(e)).toBe(true);
    expect(e.code).toBe('ENOENT');
    const local = new LocalDirProjectStore(path.join(tmp, 'local'));
    expect(isMissingObject(await local.get('projects/p/none').catch((x) => x))).toBe(true);
    expect(isMissingObject(new Error('other'))).toBe(false);
  });
});

describe('large objects are streamed', () => {
  it('a 60 MB video goes up with its length (not held in memory) and comes down to a file with memory bounded', async () => {
    const big = path.join(tmp, 'big.mp4');
    const fd = fs.openSync(big, 'w');
    const block = randomBytes(1024 * 1024);
    for (let i = 0; i < 60; i++) fs.writeSync(fd, block);
    fs.closeSync(fd);
    const k = `projects/${randomUUID()}/video/big.mp4`;
    const dest = path.join(tmp, 'big-out.mp4');
    // in a child process, so only the store's own memory is measured (the stand-in serves from this one)
    const out = await new Promise<string>((ok, fail) => {
      execFile(process.execPath, ['--expose-gc', '--import', 'tsx', path.join(ROOT, 'tests', 'helpers', 'storage-stream-child.ts'), api.url, api.secret, BUCKET, big, k, dest],
        { cwd: ROOT, timeout: 120_000 }, (e, stdout, stderr) => (e ? fail(new Error(`${e.message} ${stderr}`)) : ok(stdout)));
    });
    const { up, down } = JSON.parse(out) as { up: number; down: number };
    console.log(`[streaming] 60 MB: most array-buffer memory held, up ${(up / 1048576).toFixed(1)} MB, down ${(down / 1048576).toFixed(1)} MB`);
    expect(seen(k).filter((r) => r.method === 'POST').map((r) => r.bodyKind)).toEqual(['length']);
    expect(fs.statSync(dest).size).toBe(60 * 1024 * 1024);
    expect(fs.readFileSync(dest).equals(fs.readFileSync(big))).toBe(true);
    expect(up).toBeLessThan(16 * 1024 * 1024);
    expect(down).toBeLessThan(16 * 1024 * 1024);
    await store.delete(k);
  });
});

describe('signed links', () => {
  it('an absolute link to the object, readable (whole and by range) for its time, refused after; none for a missing object', async () => {
    const k = `projects/${randomUUID()}/video/v.mp4`;
    await store.put(k, { bytes: Buffer.from('0123456789') });
    const before = Date.now();
    const link = await store.signLink(k, 1);
    expect(link.url.startsWith(`${api.url}/storage/v1/object/sign/${BUCKET}/`)).toBe(true);
    expect(Date.parse(link.expiresAt)).toBeGreaterThanOrEqual(before + 1000);
    let r = await fetch(link.url);
    expect([r.status, await r.text()]).toEqual([200, '0123456789']);
    r = await fetch(link.url, { headers: { Range: 'bytes=2-4' } });
    expect([r.status, await r.text()]).toEqual([206, '234']);
    await new Promise((ok) => setTimeout(ok, 1300));
    r = await fetch(link.url);
    expect(r.ok).toBe(false);
    expect(isMissingObject(await store.signLink(`${k}-none`, 60).catch((x) => x))).toBe(true);
    for (const s of [0, -1, 1.5, Number.NaN]) await expect(store.signLink(k, s)).rejects.toThrow(/seconds/);
  });
});

describe('settings', () => {
  it('PROJECT_STORE picks the store; each missing setting is named, no value is echoed', () => {
    const dir = path.join(tmp, 'env-local');
    const local = projectStoreFromEnv({ PROJECT_STORE: 'local', PROJECT_STORE_DIR: dir });
    expect(local.store).toBeInstanceOf(LocalDirProjectStore);
    expect(local.links).toBeNull();
    const supa = projectStoreFromEnv({ PROJECT_STORE: 'supabase', SUPABASE_URL: api.url, SUPABASE_SERVICE_ROLE_KEY: api.secret, PROJECT_STORE_BUCKET: BUCKET });
    expect(supa.store).toBeInstanceOf(SupabaseProjectStore);
    expect(supa.links).toBe(supa.store);
    expect(() => projectStoreFromEnv({})).toThrow(/PROJECT_STORE/);
    expect(() => projectStoreFromEnv({ PROJECT_STORE: 's3' })).toThrow(/PROJECT_STORE/);
    expect(() => projectStoreFromEnv({ PROJECT_STORE: 'local' })).toThrow(/PROJECT_STORE_DIR/);
    expect(() => projectStoreFromEnv({ PROJECT_STORE: 'supabase', SUPABASE_URL: api.url, PROJECT_STORE_BUCKET: BUCKET })).toThrow(/SUPABASE_SERVICE_ROLE_KEY/);
    expect(() => projectStoreFromEnv({ PROJECT_STORE: 'supabase', SUPABASE_SERVICE_ROLE_KEY: api.secret, PROJECT_STORE_BUCKET: BUCKET })).toThrow(/SUPABASE_URL/);
    const e = (() => { try { projectStoreFromEnv({ PROJECT_STORE: 'supabase', SUPABASE_URL: api.url, SUPABASE_SERVICE_ROLE_KEY: api.secret, PROJECT_STORE_BUCKET: 'Bad Name!' }); } catch (x) { return x as Error; } return null; })();
    expect(e?.message).toMatch(/PROJECT_STORE_BUCKET/);
    expect(e?.message).not.toContain(api.secret);
    expect(mediaLinkSeconds({ MEDIA_LINK_SECONDS: '300' })).toBe(300);
    expect(() => mediaLinkSeconds({})).toThrow(/MEDIA_LINK_SECONDS/);
    expect(() => mediaLinkSeconds({ MEDIA_LINK_SECONDS: '0' })).toThrow(/MEDIA_LINK_SECONDS/);
  });

  it('ensurePrivateBucket is idempotent and makes a public bucket private', async () => {
    const o = { url: api.url, secretKey: api.secret, bucket: 'vf-test-ensure' };
    expect(await SupabaseProjectStore.ensurePrivateBucket(o, { fileSizeLimit: 1234 })).toMatchObject({ created: true, changed: [] });
    expect(await SupabaseProjectStore.ensurePrivateBucket(o, { fileSizeLimit: 1234 })).toMatchObject({ created: false, changed: [] });
    await fetch(`${api.url}/storage/v1/bucket/vf-test-ensure`, { method: 'PUT', headers: { apikey: api.secret, Authorization: `Bearer ${api.secret}`, 'content-type': 'application/json' }, body: JSON.stringify({ public: true }) });
    const again = await SupabaseProjectStore.ensurePrivateBucket(o, { fileSizeLimit: 999 });
    expect(again).toMatchObject({ created: false, public: false, fileSizeLimit: 999 });
    expect(again.changed.sort()).toEqual(['file_size_limit', 'public']);
  });
});

describe('lib/projects on SupabaseProjectStore (local Postgres, the Storage stand-in)', () => {
  let w: ProjectWorld;
  beforeAll(async () => (w = await projectWorld('supastore')));
  afterAll(async () => w?.drop());
  const env = { ...PROJECT_ENV, MEDIA_LINK_SECONDS: '1' };

  it('a worker turn stores the video through the temporary key; the studio\'s ranged read works; links are signed only for the owner\'s kept files', async () => {
    const p = await workedProject(w, store);
    const objects = await store.list(`projects/${p.projectId}`);
    expect(objects.filter((k) => k.includes('/video/'))).toEqual([p.video.storage_key]);
    expect(objects.filter((k) => k.includes('/references/'))).toHaveLength(1);
    expect(seen(`projects/${p.projectId}/video/incoming/${p.video.id}.mp4`).map((r) => r.method)).toContain('POST');

    const part = await readVideo({ db: w.t.pool, store }, { projectId: p.projectId, creatorId: p.creatorId, range: { start: 4, end: 11 } });
    expect(part.bytes.equals(p.mp4.subarray(4, 12))).toBe(true);
    expect(part.total).toBe(p.mp4.length);

    const v = await videoLink({ db: w.t.pool, links: store, env }, { projectId: p.projectId, creatorId: p.creatorId });
    expect(v).toMatchObject({ fileId: p.video.id, bytes: p.mp4.length, sha256: p.video.sha256 });
    const got = Buffer.from(await (await fetch(v.url)).arrayBuffer());
    expect(got.equals(p.mp4)).toBe(true);
    const ref = await referenceLink({ db: w.t.pool, links: store, env }, { projectId: p.projectId, creatorId: p.creatorId, referenceId: p.referenceId });
    expect(ref).toMatchObject({ referenceId: p.referenceId, width: 40, height: 30, format: 'png' });
    expect((await fetch(ref.url)).status).toBe(200);

    // another creator, an unknown project, an unknown reference: not_found, and nothing signed
    const signs = () => api.requests.filter((r) => r.method === 'POST' && r.path.includes('/object/sign/')).length;
    const before = signs();
    for (const call of [
      () => videoLink({ db: w.t.pool, links: store, env }, { projectId: p.projectId, creatorId: p.otherCreatorId }),
      () => referenceLink({ db: w.t.pool, links: store, env }, { projectId: p.projectId, creatorId: p.otherCreatorId, referenceId: p.referenceId }),
      () => videoLink({ db: w.t.pool, links: store, env }, { projectId: randomUUID(), creatorId: p.creatorId }),
      () => videoLink({ db: w.t.pool, links: store, env }, { projectId: p.projectId, creatorId: p.creatorId, fileId: randomUUID() }),
      () => referenceLink({ db: w.t.pool, links: store, env }, { projectId: p.projectId, creatorId: p.creatorId, referenceId: randomUUID() }),
    ]) {
      const e = await call().catch((x) => x);
      expect(e).toBeInstanceOf(ProjectsError);
      expect(e.code).toBe('not_found');
    }
    expect(signs()).toBe(before);
    // the link lives MEDIA_LINK_SECONDS
    await new Promise((ok) => setTimeout(ok, 1300));
    expect((await fetch(v.url)).ok).toBe(false);
    await expect(videoLink({ db: w.t.pool, links: store, env: PROJECT_ENV }, { projectId: p.projectId, creatorId: p.creatorId })).rejects.toThrow(/MEDIA_LINK_SECONDS/);
  });

  it('sweepStrays on this store: a recorded video left under its temporary key is moved; strays are removed', async () => {
    const p = await workedProject(w, store);
    await store.move(p.video.storage_key, keys.incomingVideo(p.projectId, p.video.id));
    const stray = keys.incomingVideo(p.projectId, randomUUID());
    await store.put(stray, { bytes: fakeMp4('stray') });
    const unrecorded = keys.video(p.projectId, randomUUID());
    await store.put(unrecorded, { bytes: fakeMp4('unrecorded') });
    const r = await sweepStrays(w.t.pool, store);
    expect(r.failed).toEqual([]);
    expect(r.moved).toEqual([keys.incomingVideo(p.projectId, p.video.id)]);
    expect(r.removed.sort()).toEqual([stray, unrecorded].sort());
    expect(await store.list(`projects/${p.projectId}/video`)).toEqual([p.video.storage_key]);
  });

  it('deleting a project\'s files removes every one of them; its links stop working', async () => {
    const p = await workedProject(w, store);
    const v = await videoLink({ db: w.t.pool, links: store, env: { ...env, MEDIA_LINK_SECONDS: '600' } }, { projectId: p.projectId, creatorId: p.creatorId });
    const n = (await store.list(`projects/${p.projectId}`)).length;
    expect(n).toBeGreaterThanOrEqual(4); // code, voice, video, reference
    expect(await removeProjectFiles(store, p.projectId)).toBe(n);
    expect(await store.list(`projects/${p.projectId}`)).toEqual([]);
    expect((await fetch(v.url)).ok).toBe(false);
  });
});
