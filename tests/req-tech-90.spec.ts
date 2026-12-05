// REQ-TECH-90: project files live in Supabase's file storage, private, written only by the back end.
// RTM: the store's suite passes on Supabase Storage; a visitor and another creator cannot list, read or write the bucket;
// a signed link works for its owner for its time only; deleting a project removes its files.
//
// On the REAL Supabase project. SKIPPED unless SUPABASE_REMOTE_TESTS=1, so the ordinary suite never touches it. Needs
// SUPABASE_URL, SUPABASE_ANON_KEY (the publishable key), SUPABASE_SERVICE_ROLE_KEY (the secret key) and, for the policy
// check, SUPABASE_DB_URL; and the local test Postgres (the projects' rows are made there: nothing is written to the remote
// database). Load only those settings:
//   (set -a; . <(grep '^SUPABASE_' .env); set +a; SUPABASE_REMOTE_TESTS=1 npx vitest run tests/req-tech-90.spec.ts)
//
// What it makes, and removes afterwards: two buckets of its own (vf-test-req90-<hex>, vf-test-suite-<hex>; never the
// product's bucket), two throwaway Auth users (vf-storage-test-<hex>-a/b@example.com) made with the admin API and signed in
// with a password. A run that dies leaves them; the next run removes every bucket named vf-test-* and every user named
// vf-storage-test-* first. Nothing secret is printed: every error leaving this file has the project's host and keys
// replaced by <project>.
import pg from 'pg';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { randomBytes, randomUUID } from 'node:crypto';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { ProjectsError, readVideo, removeProjectFiles, SupabaseProjectStore, videoLink, referenceLink } from '../lib/projects';
import { projectStoreSuite } from './helpers/project-store-suite';
import { projectWorld, PROJECT_ENV, type ProjectWorld } from './helpers/projects-fakes';
import { workedProject, type WorkedProject } from './helpers/projects-on-store';
import { remoteSsl } from './helpers/remote-db';

const ON = process.env.SUPABASE_REMOTE_TESTS === '1';
const ROOT = fileURLToPath(new URL('..', import.meta.url));
const EMAIL_PREFIX = 'vf-storage-test-';
const BUCKET_PREFIX = 'vf-test-';
const run = promisify(execFile);

const cfg = () => {
  const missing = ['SUPABASE_URL', 'SUPABASE_ANON_KEY', 'SUPABASE_SERVICE_ROLE_KEY'].filter((k) => !process.env[k]);
  if (missing.length) throw new Error(`SUPABASE_REMOTE_TESTS=1 needs ${missing.join(', ')} in the environment`);
  return {
    url: (process.env.SUPABASE_URL as string).replace(/\/+$/, ''),
    publishable: process.env.SUPABASE_ANON_KEY as string,
    secret: process.env.SUPABASE_SERVICE_ROLE_KEY as string,
    db: process.env.SUPABASE_DB_URL,
  };
};

/** Replaces anything that names the project or is a key with <project>. */
function scrub(s: string): string {
  if (!ON) return s;
  const c = cfg();
  const words = new Set<string>([c.publishable, c.secret]);
  for (const u of [c.url, c.db ?? '']) {
    try {
      const p = new URL(u);
      words.add(p.hostname);
      if (p.password) { words.add(p.password); words.add(decodeURIComponent(p.password)); }
      if (p.username) words.add(p.username);
      for (const part of [...p.hostname.split('.'), ...p.username.split('.')]) if (/^[a-z0-9]{16,}$/.test(part)) words.add(part);
    } catch { /* not a URL */ }
  }
  let out = s;
  for (const w of [...words].filter((w) => w.length >= 6).sort((a, b) => b.length - a.length)) out = out.split(w).join('<project>');
  return out;
}
const scrubbed = <T>(name: string, fn: () => Promise<T>) => async () => {
  try {
    return await fn();
  } catch (e) {
    const err = e as Error;
    const clean = new Error(scrub(err?.message ?? String(e)));
    clean.stack = scrub(err?.stack ?? '');
    throw clean;
  }
};

// ---------------------------------------------------------------------------------------------------------------
// The REST calls a visitor, a creator and the back end can make (fetch, no client library)
// ---------------------------------------------------------------------------------------------------------------
type Who = { label: string; token: string | null };
async function call(who: Who | 'service', method: string, p: string, body?: unknown, extra: Record<string, string> = {}): Promise<{ status: number; ok: boolean; text: string; json: unknown }> {
  const c = cfg();
  const headers: Record<string, string> = { ...extra };
  if (who === 'service') { headers.apikey = c.secret; headers.Authorization = `Bearer ${c.secret}`; }
  else { headers.apikey = c.publishable; if (who.token) headers.Authorization = `Bearer ${who.token}`; }
  let payload: string | Buffer | undefined;
  if (Buffer.isBuffer(body)) payload = body;
  else if (body !== undefined) { headers['content-type'] = 'application/json'; payload = JSON.stringify(body); }
  const r = await fetch(c.url + p, { method, headers, body: payload as BodyInit | undefined });
  const text = await r.text();
  let json: unknown = null;
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  // the real status of a Storage refusal is in the body (the HTTP status is 400)
  const inner = Number((json as { statusCode?: string } | null)?.statusCode);
  const status = r.status === 400 && Number.isFinite(inner) ? inner : r.status;
  return { status, ok: r.ok, text, json };
}

async function createUser(tag: string): Promise<{ id: string; token: string }> {
  const email = `${EMAIL_PREFIX}${tag}@example.com`;
  const password = randomBytes(18).toString('base64url');
  const made = await call('service', 'POST', '/auth/v1/admin/users', { email, password, email_confirm: true });
  if (!made.ok) throw new Error(`could not make an Auth user: ${made.status}`);
  const id = (made.json as { id: string }).id;
  const signed = await call({ label: 'visitor', token: null }, 'POST', '/auth/v1/token?grant_type=password', { email, password });
  if (!signed.ok) throw new Error(`could not sign the Auth user in: ${signed.status}`);
  return { id, token: (signed.json as { access_token: string }).access_token };
}

async function sweepUsers(): Promise<number> {
  let n = 0;
  for (let page = 1; page < 50; page++) {
    const r = await call('service', 'GET', `/auth/v1/admin/users?page=${page}&per_page=200`);
    const users = ((r.json as { users?: { id: string; email?: string }[] })?.users ?? []);
    for (const u of users.filter((u) => u.email?.startsWith(EMAIL_PREFIX))) {
      const d = await call('service', 'DELETE', `/auth/v1/admin/users/${u.id}`);
      if (!d.ok) throw new Error(`could not remove a test Auth user: ${d.status}`);
      n++;
    }
    if (users.length < 200) break;
  }
  return n;
}

async function testBuckets(): Promise<string[]> {
  const r = await call('service', 'GET', '/storage/v1/bucket');
  if (!r.ok) throw new Error(`could not list buckets: ${r.status}`);
  return (r.json as { id: string }[]).map((b) => b.id).filter((id) => id.startsWith(BUCKET_PREFIX));
}

/** Removes every object of the bucket (through the API: a SQL delete would orphan the files) and then the bucket. */
async function removeBucket(bucket: string): Promise<void> {
  const store = new SupabaseProjectStore({ url: cfg().url, secretKey: cfg().secret, bucket });
  for (;;) {
    const names = await store.listAll('');
    if (!names.length) break;
    await store.deleteMany(names);
  }
  const d = await call('service', 'DELETE', `/storage/v1/bucket/${bucket}`);
  if (!d.ok) throw new Error(`could not remove the test bucket: ${d.status} ${d.text.slice(0, 200)}`);
}

// ---------------------------------------------------------------------------------------------------------------
// The store's suite on the real project
// ---------------------------------------------------------------------------------------------------------------
projectStoreSuite('SupabaseProjectStore on the real Supabase project', async () => {
  const c = cfg();
  const bucket = `${BUCKET_PREFIX}suite-${randomBytes(4).toString('hex')}`;
  await SupabaseProjectStore.ensurePrivateBucket({ url: c.url, secretKey: c.secret, bucket }, { fileSizeLimit: 50 * 1024 * 1024 });
  // a small page, so paging is exercised as it is on the stand-in
  const store = new SupabaseProjectStore({ url: c.url, secretKey: c.secret, bucket, listPageSize: 10 });
  return { store, cleanup: () => removeBucket(bucket) };
}, { bigBytes: 20 * 1024 * 1024, listCount: 25 }, ON);

// ---------------------------------------------------------------------------------------------------------------
// Closed to everyone but the back end; links; deleting a project
// ---------------------------------------------------------------------------------------------------------------
describe.skipIf(!ON)('REQ-TECH-90 on the real Supabase project', () => {
  const tag = randomBytes(4).toString('hex');
  const bucket = `${BUCKET_PREFIX}req90-${tag}`;
  let store: SupabaseProjectStore;
  let w: ProjectWorld;
  let p: WorkedProject;
  let visitor: Who;
  let owner: Who;
  let other: Who;
  const userIds: string[] = [];

  beforeAll(scrubbed('set up', async () => {
    const c = cfg();
    // what an earlier run that died left
    for (const b of await testBuckets()) await removeBucket(b);
    await sweepUsers();
    store = new SupabaseProjectStore({ url: c.url, secretKey: c.secret, bucket });
    w = await projectWorld('req90');
    const a = await createUser(`${tag}-a`);
    const b = await createUser(`${tag}-b`);
    userIds.push(a.id, b.id);
    visitor = { label: 'a visitor (publishable key, no sign-in)', token: null };
    owner = { label: 'the project\'s own creator, signed in', token: a.token };
    other = { label: 'another creator, signed in', token: b.token };
  }));

  afterAll(scrubbed('clean up', async () => {
    await w?.drop();
    for (const b of await testBuckets()) await removeBucket(b);
    await sweepUsers();
    expect(await testBuckets()).toEqual([]);
    const left = await call('service', 'GET', '/auth/v1/admin/users?page=1&per_page=200');
    expect(((left.json as { users: { email?: string }[] }).users ?? []).filter((u) => u.email?.startsWith(EMAIL_PREFIX))).toEqual([]);
  }));

  it('tools/storage/setup-supabase.ts makes the bucket private with a per-file limit, again without change, and prints nothing secret', scrubbed('setup', async () => {
    const env = { PATH: process.env.PATH, HOME: process.env.HOME, SUPABASE_URL: process.env.SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY: process.env.SUPABASE_SERVICE_ROLE_KEY, PROJECT_STORE_BUCKET: bucket, PROJECT_STORE_FILE_LIMIT_MB: '50' };
    const tsx = path.join(ROOT, 'node_modules', '.bin', 'tsx');
    const first = await run(tsx, [path.join(ROOT, 'tools/storage/setup-supabase.ts')], { env, cwd: ROOT });
    const second = await run(tsx, [path.join(ROOT, 'tools/storage/setup-supabase.ts')], { env, cwd: ROOT });
    const c = cfg();
    for (const out of [first.stdout, first.stderr, second.stdout, second.stderr]) {
      for (const s of [c.secret, c.publishable, new URL(c.url).hostname]) expect(out.includes(s)).toBe(false);
    }
    expect(first.stdout).toMatch(/created/);
    expect(second.stdout).toMatch(/already there, unchanged/);
    const b = await call('service', 'GET', `/storage/v1/bucket/${bucket}`);
    expect(b.json).toMatchObject({ id: bucket, public: false, file_size_limit: 50 * 1024 * 1024 });
  }));

  it('the project\'s files go up through the back end (a worker turn), and the studio\'s ranged read works', scrubbed('worked', async () => {
    p = await workedProject(w, store);
    const objects = await store.list(`projects/${p.projectId}`);
    expect(objects.filter((k) => k.includes('/video/'))).toEqual([p.video.storage_key]);
    expect(objects.length).toBeGreaterThanOrEqual(4);
    const part = await readVideo({ db: w.t.pool, store }, { projectId: p.projectId, creatorId: p.creatorId, range: { start: 8, end: 40 } });
    expect(part.bytes.equals(p.mp4.subarray(8, 41))).toBe(true);
  }));

  it('no storage policy grants anon, authenticated or PUBLIC anything (read from the catalog)', scrubbed('policies', async () => {
    const c = cfg();
    if (!c.db) throw new Error('SUPABASE_DB_URL is needed for this check');
    const client = new pg.Client({ connectionString: c.db, ssl: remoteSsl(c.db) });
    await client.connect();
    try {
      const { rows } = await client.query(`select tablename, policyname, roles::text[] as roles, cmd from pg_policies where schemaname = 'storage'`);
      expect(rows.filter((r) => r.roles.some((x: string) => ['anon', 'authenticated', 'public'].includes(x)))).toEqual([]);
      const rls = await client.query(`select relname, relrowsecurity from pg_class where relnamespace = 'storage'::regnamespace and relname in ('objects', 'buckets') order by 1`);
      expect(rls.rows).toEqual([{ relname: 'buckets', relrowsecurity: true }, { relname: 'objects', relrowsecurity: true }]);
    } finally {
      await client.end();
    }
  }));

  it('a visitor, another creator, and the project\'s own creator cannot list, read or write the bucket through the Storage API', scrubbed('closed', async () => {
    const key = p.video.storage_key;
    const enc = key.split('/').map(encodeURIComponent).join('/');
    const before = await store.get(key);
    const all = await store.list(`projects/${p.projectId}`);
    const refused: string[] = [];
    for (const who of [visitor, other, owner]) {
      const no = (label: string, r: { status: number; ok: boolean }) => {
        expect(r.ok, `${who.label}: ${label} answered ${r.status}`).toBe(false);
        refused.push(`${who.label} / ${label}: ${r.status}`);
      };
      // buckets: not listed, not readable, not changeable
      const lb = await call(who, 'GET', '/storage/v1/bucket');
      expect(lb.ok ? (lb.json as { id: string }[]).map((b) => b.id) : [], `${who.label}: bucket list`).not.toContain(bucket);
      no('read the bucket', await call(who, 'GET', `/storage/v1/bucket/${bucket}`));
      no('make the bucket public', await call(who, 'PUT', `/storage/v1/bucket/${bucket}`, { public: true }));
      no('empty the bucket', await call(who, 'POST', `/storage/v1/bucket/${bucket}/empty`));
      no('delete the bucket', await call(who, 'DELETE', `/storage/v1/bucket/${bucket}`));
      no('create a bucket', await call(who, 'POST', '/storage/v1/bucket', { id: `${BUCKET_PREFIX}evil-${tag}`, name: `${BUCKET_PREFIX}evil-${tag}`, public: true }));
      // listing: nothing comes back
      const l1 = await call(who, 'POST', `/storage/v1/object/list/${bucket}`, { prefix: `projects/${p.projectId}/video`, limit: 100, offset: 0 });
      expect(l1.ok ? (l1.json as unknown[]).length : 0, `${who.label}: list`).toBe(0);
      const l2 = await call(who, 'POST', `/storage/v1/object/list-v2/${bucket}`, { prefix: 'projects/', limit: 100 });
      expect(l2.ok ? ((l2.json as { objects: unknown[]; folders: unknown[] }).objects.length + (l2.json as { folders: unknown[] }).folders.length) : 0, `${who.label}: list-v2`).toBe(0);
      // reading: every way in
      no('read the video', await call(who, 'GET', `/storage/v1/object/authenticated/${bucket}/${enc}`));
      no('read the video (plain path)', await call(who, 'GET', `/storage/v1/object/${bucket}/${enc}`));
      no('read the video (public path)', await call(who, 'GET', `/storage/v1/object/public/${bucket}/${enc}`));
      no('read its details', await call(who, 'GET', `/storage/v1/object/info/authenticated/${bucket}/${enc}`));
      no('sign a link', await call(who, 'POST', `/storage/v1/object/sign/${bucket}/${enc}`, { expiresIn: 600 }));
      // the batch endpoint answers 200 with a refusal per path (measured): no link may come back
      const batch = await call(who, 'POST', `/storage/v1/object/sign/${bucket}`, { expiresIn: 600, paths: [key] });
      const links = batch.ok ? (batch.json as { signedURL?: string | null }[]).map((x) => x.signedURL ?? null) : [];
      expect(links.filter((x) => x !== null), `${who.label}: sign links`).toEqual([]);
      refused.push(`${who.label} / sign links: ${batch.status} with no link`);
      // writing: a new object, an overwrite, a delete, a move, a copy, a signed upload
      const mine = `projects/${p.projectId}/video/${randomUUID()}.mp4`;
      no('upload', await call(who, 'POST', `/storage/v1/object/${bucket}/${mine}`, Buffer.from('not ours'), { 'content-type': 'video/mp4' }));
      no('overwrite', await call(who, 'POST', `/storage/v1/object/${bucket}/${enc}`, Buffer.from('not ours'), { 'content-type': 'video/mp4', 'x-upsert': 'true' }));
      no('replace', await call(who, 'PUT', `/storage/v1/object/${bucket}/${enc}`, Buffer.from('not ours'), { 'content-type': 'video/mp4' }));
      const del = await call(who, 'DELETE', `/storage/v1/object/${bucket}`, { prefixes: [key] });
      expect(del.ok ? (del.json as unknown[]).length : 0, `${who.label}: delete`).toBe(0);
      no('delete one', await call(who, 'DELETE', `/storage/v1/object/${bucket}/${enc}`));
      no('move', await call(who, 'POST', '/storage/v1/object/move', { bucketId: bucket, sourceKey: key, destinationKey: mine }));
      no('copy', await call(who, 'POST', '/storage/v1/object/copy', { bucketId: bucket, sourceKey: key, destinationKey: mine }));
      no('sign an upload', await call(who, 'POST', `/storage/v1/object/upload/sign/${bucket}/${mine}`));
      expect(await store.has(mine)).toBe(false);
    }
    // nothing changed
    expect((await store.get(key)).equals(before)).toBe(true);
    expect(await store.list(`projects/${p.projectId}`)).toEqual(all);
    const b = await call('service', 'GET', `/storage/v1/bucket/${bucket}`);
    expect((b.json as { public: boolean }).public).toBe(false);
    expect((await testBuckets()).filter((x) => x.includes('evil'))).toEqual([]);
    console.log(`[req-tech-90] refused: ${refused.length} attempts (3 kinds of user × ${refused.length / 3}); e.g. ${refused.slice(0, 3).join('; ')}`);
  }));

  it('a link the back end signs for the owner works for MEDIA_LINK_SECONDS and then fails; another creator gets none', scrubbed('links', async () => {
    const env = { ...PROJECT_ENV, MEDIA_LINK_SECONDS: '3' };
    const v = await videoLink({ db: w.t.pool, links: store, env }, { projectId: p.projectId, creatorId: p.creatorId });
    const signedAt = Date.now();
    expect(v.url.startsWith(`${cfg().url}/storage/v1/object/sign/${bucket}/`)).toBe(true);
    const whole = await fetch(v.url);
    expect(whole.status).toBe(200);
    expect(Buffer.from(await whole.arrayBuffer()).equals(p.mp4)).toBe(true);
    const part = await fetch(v.url, { headers: { Range: 'bytes=0-7' } });
    expect(part.status).toBe(206);
    expect(Buffer.from(await part.arrayBuffer()).equals(p.mp4.subarray(0, 8))).toBe(true);
    const ref = await referenceLink({ db: w.t.pool, links: store, env }, { projectId: p.projectId, creatorId: p.creatorId, referenceId: p.referenceId });
    expect((await fetch(ref.url)).status).toBe(200);
    for (const q of [
      () => videoLink({ db: w.t.pool, links: store, env }, { projectId: p.projectId, creatorId: p.otherCreatorId }),
      () => referenceLink({ db: w.t.pool, links: store, env }, { projectId: p.projectId, creatorId: p.otherCreatorId, referenceId: p.referenceId }),
    ]) {
      const e = await q().catch((x) => x);
      expect(e).toBeInstanceOf(ProjectsError);
      expect(e.code).toBe('not_found');
    }
    await new Promise((ok) => setTimeout(ok, Math.max(0, signedAt + 4500 - Date.now())));
    const late = await fetch(v.url);
    expect(late.ok).toBe(false);
    expect((await fetch(ref.url)).ok).toBe(false);
    console.log(`[req-tech-90] link: 200 within its 3 s, ${late.status} after`);
  }));

  it('deleting a project removes its files; a link signed before stops working (at once if never used; within about a minute if the CDN holds a copy)', scrubbed('delete', async () => {
    const env = { ...PROJECT_ENV, MEDIA_LINK_SECONDS: '600' };
    const used = await videoLink({ db: w.t.pool, links: store, env }, { projectId: p.projectId, creatorId: p.creatorId });
    const unused = await videoLink({ db: w.t.pool, links: store, env }, { projectId: p.projectId, creatorId: p.creatorId });
    expect(used.url).not.toBe(unused.url);
    expect((await fetch(used.url)).status).toBe(200);
    const n = (await store.list(`projects/${p.projectId}`)).length;
    expect(await removeProjectFiles(store, p.projectId)).toBe(n);
    const removedAt = Date.now();
    expect(await store.list(`projects/${p.projectId}`)).toEqual([]);
    expect(await store.has(p.video.storage_key)).toBe(false);
    const u = await fetch(unused.url);
    expect(u.ok).toBe(false);
    await u.arrayBuffer();
    // Supabase's CDN keeps the copy it served for a link already used; measured: refused 48 to 68 s after the delete.
    let stoppedAfter = -1;
    while (Date.now() - removedAt < 90_000) {
      const r = await fetch(used.url);
      await r.arrayBuffer();
      if (!r.ok) { stoppedAfter = Math.round((Date.now() - removedAt) / 1000); break; }
      await new Promise((ok) => setTimeout(ok, 5000));
    }
    console.log(`[req-tech-90] after deleting the project's files: a link never used refused at once; a link used before refused after ${stoppedAfter} s`);
    expect(stoppedAfter).toBeGreaterThanOrEqual(0);
  }), 120_000);
});
