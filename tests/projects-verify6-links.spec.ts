// Verifier's attacks (day 2, slice E) on REQ-TECH-90's signed links in lib/projects (read.ts), with the real
// SupabaseProjectStore against the local Storage stand-in and the local test Postgres. Runs in the ordinary suite.
//
// "FAULT (severity) ..." fails now; "RISK ..." passes and records a weakness; plain titles hold.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { ProjectsError, referenceLink, SupabaseProjectStore, videoLink } from '../lib/projects';
import { startStorageStandIn, type StorageStandIn } from './helpers/storage-standin';
import { projectWorld, PROJECT_ENV, type ProjectWorld } from './helpers/projects-fakes';
import { workedProject, type WorkedProject } from './helpers/projects-on-store';

const BUCKET = 'vf-test-verify6';
let api: StorageStandIn;
let store: SupabaseProjectStore;
let w: ProjectWorld;
let x: WorkedProject;
let y: WorkedProject;
const env = { ...PROJECT_ENV, MEDIA_LINK_SECONDS: '600' };

beforeAll(async () => {
  api = await startStorageStandIn();
  await SupabaseProjectStore.ensurePrivateBucket({ url: api.url, secretKey: api.secret, bucket: BUCKET }, { fileSizeLimit: 100 * 1024 * 1024 });
  store = new SupabaseProjectStore({ url: api.url, secretKey: api.secret, bucket: BUCKET, retryBaseMs: 1 });
  w = await projectWorld('v6links');
  x = await workedProject(w, store);
  y = await workedProject(w, store);
}, 120_000);
afterAll(async () => {
  await w?.drop();
  await api?.close();
});

/** Rows in every table of `public`, by table. */
async function rowCounts(): Promise<Record<string, number>> {
  const { rows } = await w.t.pool.query(`select c.relname from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'public' and c.relkind = 'r' order by 1`);
  const out: Record<string, number> = {};
  for (const r of rows) out[r.relname] = Number((await w.t.pool.query(`select count(*) from public.${r.relname}`)).rows[0].count);
  return out;
}

describe('REQ-TECH-90: links, attacked', () => {
  it('a creator cannot get a link to another project\'s video or reference by naming it under their own project', async () => {
    const signs = () => api.requests.filter((r) => r.method === 'POST' && r.path.includes('/object/sign/')).length;
    const before = signs();
    for (const call of [
      () => videoLink({ db: w.t.pool, links: store, env }, { projectId: x.projectId, creatorId: x.creatorId, fileId: y.video.id }),
      () => referenceLink({ db: w.t.pool, links: store, env }, { projectId: x.projectId, creatorId: x.creatorId, referenceId: y.referenceId }),
      () => videoLink({ db: w.t.pool, links: store, env }, { projectId: y.projectId, creatorId: x.creatorId, fileId: y.video.id }),
      () => videoLink({ db: w.t.pool, links: store, env }, { projectId: x.projectId, creatorId: x.creatorId, fileId: x.referenceId }), // a reference's id as a video
    ]) {
      const e = await call().catch((err) => err);
      expect(e).toBeInstanceOf(ProjectsError);
      expect(e.code).toBe('not_found');
    }
    for (const bad of ["x' or '1'='1", '../' + y.video.id, y.video.id.toUpperCase() + ' ']) {
      const e = await videoLink({ db: w.t.pool, links: store, env }, { projectId: x.projectId, creatorId: x.creatorId, fileId: bad }).catch((err) => err);
      expect(e).toBeInstanceOf(ProjectsError);
    }
    expect(signs()).toBe(before);
  });

  // Was: 'FAULT (medium): what a signed link sends is recorded nowhere per creator ...' (closed in 7c6ab58:
  // project_media_links; re-judged in docs/verification/web-and-fixes-2026-12-05.md).
  it('a signed link is recorded per creator with what it may send (REQ-TECH-90: "What is stored and sent is counted per creator so its cost can be charged"; REQ-TECH-80)', async () => {
    const before = await rowCounts();
    const v = await videoLink({ db: w.t.pool, links: store, env }, { projectId: x.projectId, creatorId: x.creatorId });
    await referenceLink({ db: w.t.pool, links: store, env }, { projectId: x.projectId, creatorId: x.creatorId, referenceId: x.referenceId });
    expect(v.bytes).toBeGreaterThan(0); // the answer carries the size; nothing keeps it
    const after = await rowCounts();
    const grew = Object.keys(after).filter((t) => after[t] > (before[t] ?? 0));
    // Two links signed for creator X (a whole video and a picture): some table should now hold what they may send.
    expect(grew, 'no table records a signed link or the bytes it may send').not.toEqual([]);
  });

  // Was: 'RISK (low): MEDIA_LINK_SECONDS has no ceiling: a ten-year link is signed without complaint' (7c6ab58 added a
  // ceiling of 900 s on purpose; re-judged in docs/verification/web-and-fixes-2026-12-05.md).
  it('MEDIA_LINK_SECONDS has a ceiling: a ten-year (or 901 s) link is refused and nothing signed; 900 s is signed', async () => {
    const before = await rowCounts();
    for (const s of [String(10 * 365 * 24 * 3600), '901']) {
      const e = await videoLink({ db: w.t.pool, links: store, env: { ...env, MEDIA_LINK_SECONDS: s } }, { projectId: x.projectId, creatorId: x.creatorId }).catch((err) => err);
      expect(e.code).toBe('config');
    }
    expect(await rowCounts()).toEqual(before);
    const v = await videoLink({ db: w.t.pool, links: store, env: { ...env, MEDIA_LINK_SECONDS: '900' } }, { projectId: x.projectId, creatorId: x.creatorId });
    expect(new Date(v.expiresAt).getTime() - Date.now()).toBeLessThanOrEqual(900_000 + 2_000);
  });

  it('RISK (medium): no operation deletes a project: after its files are removed its rows still say a video is kept, it is still listed, and only a link request finds the gap', async () => {
    const { removeProjectFiles, listProjects } = await import('../lib/projects');
    await removeProjectFiles(store, y.projectId);
    const kept = await w.t.pool.query(`select count(*)::int n from public.project_files where project_id = $1 and deleted_at is null`, [y.projectId]);
    expect(kept.rows[0].n).toBeGreaterThan(0);
    const listed = await listProjects(w.t.pool, { creatorId: y.creatorId });
    expect(JSON.stringify(listed)).toContain(y.projectId);
    const e = await videoLink({ db: w.t.pool, links: store, env }, { projectId: y.projectId, creatorId: y.creatorId }).catch((err) => err);
    expect(e.code).toBe('not_found');
  });
});
