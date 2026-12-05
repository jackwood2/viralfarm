// REQ-TECH-90 ("What is stored and sent is counted per creator so its cost can be charged") and REQ-TECH-80 (data
// transferred out and stored files): every link lib/projects signs for a creator is recorded (who, which project and
// file, what one full fetch sends, for how long), and mediaUsage gives the team, per creator and project, the links,
// their bytes, the bytes stored now and byte-hours stored over a period. Counting only: nothing is charged.
// Also: the ceiling on MEDIA_LINK_SECONDS, the local store's link signer (the web app's stand-in for Supabase's), and
// the table's protection (team-only; append-only for every role).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  LocalLinkSigner, mediaUsage, openLocalLink, ProjectsError, readProjectSetting, referenceLink, removeProjectFiles, videoLink, purgeDeleted,
} from '../lib/projects';
import { PROJECT_ENV, projectWorld, type ProjectWorld } from './helpers/projects-fakes';
import { workedProject, type WorkedProject } from './helpers/projects-on-store';

const SECRET = 'a-local-link-secret-for-tests-only-0123456789';
const env = { ...PROJECT_ENV, MEDIA_LINK_SECONDS: '300' };
let w: ProjectWorld;
let links: LocalLinkSigner;
let x: WorkedProject;
let y: WorkedProject;

beforeAll(async () => {
  w = await projectWorld('mediausage');
  links = new LocalLinkSigner({ store: w.store, secret: SECRET, base: '/api/media/file' });
  x = await workedProject(w, w.store);
  y = await workedProject(w, w.store);
}, 120_000);
afterAll(async () => { await w?.drop(); });

const rowsOf = async (creatorId: string) =>
  (await w.t.pool.query(`select creator_id, project_id, file_id, kind, bytes::int, seconds, extract(epoch from expires_at - signed_at)::int as life from project_media_links where creator_id = $1 order by signed_at, id`, [creatorId])).rows;
const hour = 3600_000;

describe('every link signed is counted per creator (REQ-TECH-90, REQ-TECH-80)', () => {
  it('a video link and a reference link each add one row: creator, project, file, kind, bytes, lifetime', async () => {
    const v = await videoLink({ db: w.t.pool, links, env }, { projectId: x.projectId, creatorId: x.creatorId });
    const r = await referenceLink({ db: w.t.pool, links, env }, { projectId: x.projectId, creatorId: x.creatorId, referenceId: x.referenceId });
    expect(await rowsOf(x.creatorId)).toEqual([
      { creator_id: x.creatorId, project_id: x.projectId, file_id: x.video.id, kind: 'video', bytes: v.bytes, seconds: 300, life: 300 },
      { creator_id: x.creatorId, project_id: x.projectId, file_id: x.referenceId, kind: 'reference', bytes: r.bytes, seconds: 300, life: 300 },
    ]);
    expect(v.bytes).toBe(x.video.bytes);
  });

  it('a refused request (another creator, no such file) counts nothing; a link that cannot be counted is not handed out', async () => {
    const before = (await rowsOf(x.creatorId)).length + (await rowsOf(y.creatorId)).length;
    await expect(videoLink({ db: w.t.pool, links, env }, { projectId: x.projectId, creatorId: y.creatorId })).rejects.toMatchObject({ code: 'not_found' });
    await expect(referenceLink({ db: w.t.pool, links, env }, { projectId: x.projectId, creatorId: x.creatorId, referenceId: y.referenceId })).rejects.toMatchObject({ code: 'not_found' });
    expect((await rowsOf(x.creatorId)).length + (await rowsOf(y.creatorId)).length).toBe(before);
    // the database refuses the record: the caller gets the error, not a link
    const failing = {
      query: (sql: string, params?: unknown[]) => (/project_media_links/.test(sql) ? Promise.reject(new Error('the record was refused')) : w.t.pool.query(sql, params as unknown[])),
    };
    await expect(videoLink({ db: failing as never, links, env }, { projectId: x.projectId, creatorId: x.creatorId })).rejects.toThrow(/refused/);
  });

  it('mediaUsage: per creator and project, links and their bytes in the period, bytes stored now, byte-hours stored', async () => {
    const from = new Date(Date.now() - hour);
    const to = new Date(Date.now() + hour);
    await videoLink({ db: w.t.pool, links, env }, { projectId: y.projectId, creatorId: y.creatorId });
    const all = await mediaUsage(w.t.pool, { from, to });
    const ux = all.find((r) => r.projectId === x.projectId)!;
    const uy = all.find((r) => r.projectId === y.projectId)!;
    const stored = async (p: string) => (await w.t.pool.query(`select count(*)::int as n, coalesce(sum(bytes), 0)::int as b from project_files where project_id = $1 and purged_at is null`, [p])).rows[0];
    const sx = await stored(x.projectId);
    expect(ux).toMatchObject({ creatorId: x.creatorId, linksSigned: 2, storedObjects: sx.n, storedBytes: sx.b });
    expect(ux.linkedBytes).toBe(x.video.bytes + (await rowsOf(x.creatorId))[1].bytes);
    expect(uy).toMatchObject({ creatorId: y.creatorId, linksSigned: 1, linkedBytes: y.video.bytes });
    // byte-hours: the objects were stored from a moment ago until `to` (now + 1 h): about their bytes x 1 h, not more
    expect(ux.storedByteHours).toBeGreaterThan(sx.b * 0.99);
    expect(ux.storedByteHours).toBeLessThan(sx.b * 1.01);
    // one creator only; a period before anything happened counts nothing linked
    expect((await mediaUsage(w.t.pool, { from, to, creatorId: y.creatorId })).map((r) => r.projectId)).toEqual([y.projectId]);
    const early = await mediaUsage(w.t.pool, { from: new Date(Date.now() - 10 * hour), to: new Date(Date.now() - 9 * hour) });
    expect(early.every((r) => r.linksSigned === 0 && r.storedByteHours === 0)).toBe(true);
    await expect(mediaUsage(w.t.pool, { from: to, to: from })).rejects.toBeInstanceOf(ProjectsError);
  });

  it('an object removed from storage stops counting as stored once it is purged', async () => {
    const before = (await mediaUsage(w.t.pool, { from: new Date(Date.now() - hour), to: new Date(Date.now() + hour), creatorId: y.creatorId }))[0];
    await w.t.pool.query(`update project_files set deleted_at = now() where project_id = $1 and kind = 'reference'`, [y.projectId]);
    await purgeDeleted(w.t.pool, w.store);
    const after = (await mediaUsage(w.t.pool, { from: new Date(Date.now() - hour), to: new Date(Date.now() + hour), creatorId: y.creatorId }))[0];
    expect(after.storedObjects).toBe(before.storedObjects - 1);
    expect(after.storedBytes).toBeLessThan(before.storedBytes);
    void removeProjectFiles;
  });

  it('the record is team-only (no visitor or creator reads it) and append-only for every role, the owner included', async () => {
    const c = await w.t.pool.connect();
    try {
      for (const role of ['anon', 'authenticated']) {
        await c.query('begin');
        await c.query(`set local role ${role}`);
        await c.query(`select set_config('request.jwt.claims', $1, true)`, [JSON.stringify({ sub: x.creatorId, role })]);
        await expect(c.query(`select * from public.project_media_links`)).rejects.toThrow(/permission denied/);
        await c.query('rollback');
      }
      await c.query('begin');
      await c.query(`set local role service_role`);
      expect((await c.query(`select count(*)::int as n from public.project_media_links`)).rows[0].n).toBeGreaterThan(0);
      await expect(c.query(`update public.project_media_links set bytes = 0`)).rejects.toThrow(/permission denied/);
      await c.query('rollback');
      await c.query('begin');
      await c.query(`set local role service_role`);
      await expect(c.query(`delete from public.project_media_links`)).rejects.toThrow(/permission denied/);
      await c.query('rollback');
      // the owner: refused by the triggers
      await expect(c.query(`update public.project_media_links set bytes = 0`)).rejects.toThrow(/refused/);
      await expect(c.query(`delete from public.project_media_links`)).rejects.toThrow(/refused/);
      await expect(c.query(`truncate public.project_media_links`)).rejects.toThrow(/refused/);
      const rls = (await c.query(`select relrowsecurity from pg_class where oid = 'public.project_media_links'::regclass`)).rows[0].relrowsecurity;
      expect(rls).toBe(true);
    } finally {
      c.release();
    }
  });
});

describe('MEDIA_LINK_SECONDS has a ceiling in code (15 minutes)', () => {
  it('900 is accepted, 901 refused before anything is signed or counted', async () => {
    expect(readProjectSetting('MEDIA_LINK_SECONDS', { MEDIA_LINK_SECONDS: '900' })).toBe(900);
    expect(() => readProjectSetting('MEDIA_LINK_SECONDS', { MEDIA_LINK_SECONDS: '901' })).toThrow(/at most 900/);
    const before = (await rowsOf(x.creatorId)).length;
    await expect(videoLink({ db: w.t.pool, links, env: { ...env, MEDIA_LINK_SECONDS: String(10 * 365 * 24 * 3600) } }, { projectId: x.projectId, creatorId: x.creatorId })).rejects.toMatchObject({ code: 'config' });
    expect((await rowsOf(x.creatorId)).length).toBe(before);
  });
});

describe('the local store\'s links (the web app\'s stand-in for Supabase\'s signed links)', () => {
  it('opens to its own object until it expires; a changed token or another secret is refused; no link to a missing object', async () => {
    const v = await videoLink({ db: w.t.pool, links, env }, { projectId: x.projectId, creatorId: x.creatorId });
    const token = new URL(v.url, 'http://x').searchParams.get('t');
    expect(v.url.startsWith('/api/media/file?t=')).toBe(true);
    expect(openLocalLink(SECRET, token)).toEqual({ ok: true, key: x.video.storage_key });
    expect(openLocalLink('another-secret-of-at-least-thirty-two-chars', token)).toEqual({ ok: false, why: 'refused' });
    const [body, sig] = token!.split('.');
    const forged = Buffer.from(JSON.stringify({ k: y.video.storage_key, e: 9_999_999_999 })).toString('base64url');
    expect(openLocalLink(SECRET, `${forged}.${sig}`)).toEqual({ ok: false, why: 'refused' });
    expect(openLocalLink(SECRET, `${body}.${'A'.repeat(43)}`)).toEqual({ ok: false, why: 'refused' });
    expect(openLocalLink(SECRET, 'nonsense')).toEqual({ ok: false, why: 'malformed' });
    expect(openLocalLink(SECRET, token, Date.parse(v.expiresAt) + 2000)).toEqual({ ok: false, why: 'expired' });
    // a recorded file whose object is gone: not_found, nothing counted
    await w.store.delete(y.video.storage_key);
    const before = (await rowsOf(y.creatorId)).length;
    await expect(videoLink({ db: w.t.pool, links, env }, { projectId: y.projectId, creatorId: y.creatorId })).rejects.toMatchObject({ code: 'not_found' });
    expect((await rowsOf(y.creatorId)).length).toBe(before);
    expect(() => new LocalLinkSigner({ store: w.store, secret: 'short', base: '/x' })).toThrow(/32/);
  });
});
