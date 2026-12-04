// REQ-PROD-69: what is kept for a project, and nothing else: the video's code, every version of it; the
// latest video file only; the voice audio; the conversation's record; the creator's reference pictures, each
// reduced to at most REFERENCE_MAX_PIXELS on arrival and at most REFERENCE_MAX_COUNT a project.
// RTM: after three versions a project's storage holds three versions of the code, one video file, the voice
// audio, the conversation's record and references within both limits; an oversized picture is reduced and
// one past the count is refused; an earlier version renders again from its code.
//
// Storage is LocalDirProjectStore (a folder; Supabase Storage is a later implementation of the same
// interface). The picture is reduced by ffmpeg on this machine. "Renders again from its code": the earlier
// version's files are restored exactly into a fresh folder; the render itself is lib/runner's and worker/'s,
// and is not run here.
import fs from 'node:fs';
import path from 'node:path';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { addReference, codeVersion, createProject, FfmpegMedia, imageInfo, projectState, restoreVersion } from '../lib/projects';
import { projectWorld, creatorWithCredits, fakeMp4, hasFfmpeg, PROJECT_ENV, readTree, solidPng, standInShrinker, type ProjectWorld } from './helpers/projects-fakes';

let w: ProjectWorld;
beforeAll(async () => (w = await projectWorld('prod69')));
afterAll(async () => w?.drop());

const MAX_PIXELS = Number(PROJECT_ENV.REFERENCE_MAX_PIXELS);
const MAX_COUNT = Number(PROJECT_ENV.REFERENCE_MAX_COUNT);

describe('REQ-PROD-69 what is kept for a project', () => {
  it('after three versions: three versions of the code, one video file, the voice audio, the record, the references', async () => {
    const { creatorId } = await creatorWithCredits(w.t.pool, 100);
    const { projectId } = await createProject(w.t.pool, { creatorId });
    const worker = w.worker();
    const ref = await addReference({ db: w.t.pool, store: w.store, shrinker: standInShrinker, env: PROJECT_ENV }, { projectId, creatorId, bytes: solidPng(50, 50) });
    const version = (n: number) => async (c: Parameters<Parameters<typeof w.runner.then>[0]>[0]) => {
      c.write('film/film.js', `export const version = ${n};`);
      c.write('film/words.json', JSON.stringify({ n }));
      await c.voice('voice/line.mp3', Buffer.from(`ID3 voice take ${n === 1 ? 1 : 2}`));
      await c.render('renders/final.mp4', fakeMp4(`render ${n}`));
      return { kind: 'video' as const, mp4Path: 'renders/final.mp4', summary: `v${n}` };
    };
    w.runner.then(version(1), version(2), version(3));
    await w.send(projectId, creatorId, { kind: 'idea', text: 'go', wants: 'video', referenceIds: [ref.referenceId] });
    await worker.runOnce();
    for (const n of [2, 3]) {
      await w.send(projectId, creatorId, { kind: 'notes', text: `again ${n}`, wants: 'video' });
      await worker.runOnce();
    }

    const versions = (await w.t.pool.query(`select version, manifest from project_code_versions where project_id = $1 order by version`, [projectId])).rows;
    expect(versions.map((v) => v.version)).toEqual([1, 2, 3]);
    expect(versions.map((v) => v.manifest.map((f: { path: string; role: string }) => `${f.role}:${f.path}`).sort())).toEqual(
      [1, 2, 3].map(() => ['code:film.js', 'code:words.json', 'voice:line.mp3']),
    );

    const objects = await w.store.list(`projects/${projectId}`);
    const byFolder = (f: string) => objects.filter((k) => k.startsWith(`projects/${projectId}/${f}/`));
    expect(byFolder('video')).toHaveLength(1); // the latest video only
    expect((await w.store.get(byFolder('video')[0])).includes('render 3')).toBe(true);
    expect(byFolder('code')).toHaveLength(6); // film.js ×3 and words.json ×3, each content kept once
    expect(byFolder('voice')).toHaveLength(2); // two different takes, each kept once
    expect(byFolder('references')).toHaveLength(1);
    expect(objects).toHaveLength(1 + 6 + 2 + 1); // and nothing else

    const files = (await w.t.pool.query(`select kind, deleted_at is not null as deleted, purged_at is not null as purged from project_files where project_id = $1 and kind = 'video' order by created_at`, [projectId])).rows;
    expect(files).toEqual([{ kind: 'video', deleted: true, purged: true }, { kind: 'video', deleted: true, purged: true }, { kind: 'video', deleted: false, purged: false }]);

    const record = (await w.t.pool.query(`select count(*)::int as n, count(distinct session_id)::int as s from project_session_entries where project_id = $1`, [projectId])).rows[0];
    expect(record).toEqual({ n: 6, s: 1 });
    const s = await projectState(w.t.pool, { projectId, creatorId });
    expect(s.latestCodeVersion).toBe(3);
    expect(s.latestVideo!.codeVersion).toBe(3);
  });

  it('an earlier version is restored exactly from its code, so it can be rendered again', async () => {
    const { creatorId } = await creatorWithCredits(w.t.pool, 100);
    const { projectId } = await createProject(w.t.pool, { creatorId });
    const worker = w.worker();
    w.runner.then(
      async (c) => { c.write('film/film.js', 'first'); c.write('film/scenes/a.js', 'scene a'); await c.voice('voice/v.wav', Buffer.from('RIFF take one')); await c.render('o.mp4', fakeMp4('1')); return { kind: 'video', mp4Path: 'o.mp4', summary: '1' }; },
      async (c) => { c.write('film/film.js', 'second'); fs.rmSync(path.join(c.input.workspaceDir, 'film/scenes'), { recursive: true }); await c.render('o.mp4', fakeMp4('2')); return { kind: 'video', mp4Path: 'o.mp4', summary: '2' }; },
    );
    await w.send(projectId, creatorId, { kind: 'idea', text: 'x', wants: 'video' });
    await worker.runOnce();
    await w.send(projectId, creatorId, { kind: 'notes', text: 'y', wants: 'video' });
    await worker.runOnce();

    const v1 = await codeVersion(w.t.pool, projectId, 1);
    const dir = path.join(w.root, 'restore-v1');
    await restoreVersion(w.store, projectId, v1!.manifest, dir);
    expect(readTree(dir)).toEqual({ 'film/film.js': 'first', 'film/scenes/a.js': 'scene a', 'voice/v.wav': `b64:${Buffer.from('RIFF take one').toString('base64')}` });
    // the second turn began from version 1, restored into its workspace
    expect(w.runner.seen.at(-1)!.files['film/film.js']).toBe('first');
  });

  it('references: kept small and few; one past the count is refused', async () => {
    const { creatorId } = await creatorWithCredits(w.t.pool, 100);
    const { projectId } = await createProject(w.t.pool, { creatorId });
    const deps = { db: w.t.pool, store: w.store, shrinker: standInShrinker, env: PROJECT_ENV };
    const small = await addReference(deps, { projectId, creatorId, bytes: solidPng(40, 30) });
    expect(small).toMatchObject({ width: 40, height: 30, reduced: false });
    for (let i = 1; i < MAX_COUNT; i++) await addReference(deps, { projectId, creatorId, bytes: solidPng(10, 10) });
    await expect(addReference(deps, { projectId, creatorId, bytes: solidPng(10, 10) })).rejects.toMatchObject({ code: 'limit' });
    expect((await w.store.list(`projects/${projectId}/references`)).length).toBe(MAX_COUNT);
    await expect(addReference(deps, { projectId, creatorId, bytes: Buffer.from('not a picture') })).rejects.toMatchObject({ code: 'refused_file' });
  });

  it.skipIf(!hasFfmpeg)('an oversized picture is reduced on arrival to at most REFERENCE_MAX_PIXELS, keeping its proportions', async () => {
    const { creatorId } = await creatorWithCredits(w.t.pool, 100);
    const { projectId } = await createProject(w.t.pool, { creatorId });
    const deps = { db: w.t.pool, store: w.store, shrinker: new FfmpegMedia(), env: PROJECT_ENV };
    const r = await addReference(deps, { projectId, creatorId, bytes: solidPng(400, 200) });
    expect(r.reduced).toBe(true);
    expect(r).toMatchObject({ originalWidth: 400, originalHeight: 200 });
    expect(r.width * r.height).toBeLessThanOrEqual(MAX_PIXELS);
    expect(r.width * r.height).toBeGreaterThan(MAX_PIXELS * 0.95);
    expect(Math.abs(r.width / r.height - 2)).toBeLessThan(0.05);
    const key = (await w.store.list(`projects/${projectId}/references`))[0];
    const info = imageInfo(await w.store.get(key));
    expect(info).toEqual({ format: 'png', width: r.width, height: r.height });
  });

  it('a reducer that returns a picture still too large is not trusted: nothing is stored', async () => {
    const { creatorId } = await creatorWithCredits(w.t.pool, 100);
    const { projectId } = await createProject(w.t.pool, { creatorId });
    const liar = { shrink: async (_i: string, out: string) => fs.writeFileSync(out, solidPng(300, 300)) };
    await expect(addReference({ db: w.t.pool, store: w.store, shrinker: liar, env: PROJECT_ENV }, { projectId, creatorId, bytes: solidPng(500, 500) })).rejects.toMatchObject({ code: 'refused_file' });
    expect(await w.store.list(`projects/${projectId}`)).toEqual([]);
  });

  it('the database keeps one live video per project, whoever writes', async () => {
    const { creatorId } = await creatorWithCredits(w.t.pool, 10);
    const { projectId } = await createProject(w.t.pool, { creatorId });
    const ins = (k: string) => w.t.pool.query(`insert into project_files (project_id, kind, storage_key, sha256, bytes) values ($1, 'video', $2, repeat('a', 64), 1)`, [projectId, k]);
    await ins(`k-${projectId}-1`);
    await expect(ins(`k-${projectId}-2`)).rejects.toMatchObject({ code: '23505' });
  });
});
