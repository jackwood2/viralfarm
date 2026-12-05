// lib/projects worked on a given ProjectStore (not the world's own local folder): a project of one creator, with a reference
// picture and one worker turn that delivers a video (put under its temporary key, recorded, moved). Used to run the same
// project steps on SupabaseProjectStore, on the local stand-in (tests/project-store-supabase.spec.ts) and on the real
// project (tests/req-tech-90.spec.ts). The database is the local test Postgres either way.
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { addReference, createProject, ProjectWorker, sendInput, type ProjectStore } from '../../lib/projects';
import { creatorWithCredits, fakeMp4, PROJECT_ENV, ScriptedRunner, solidPng, standInFrames, standInShrinker, type ProjectWorld } from './projects-fakes';

export interface WorkedProject {
  projectId: string;
  creatorId: string;
  otherCreatorId: string;
  referenceId: string;
  video: { id: string; storage_key: string; sha256: string; bytes: number };
  mp4: Buffer;
}

export async function workedProject(w: ProjectWorld, store: ProjectStore, o: { videoBytes?: number } = {}): Promise<WorkedProject> {
  const { creatorId } = await creatorWithCredits(w.t.pool, 100);
  const other = await creatorWithCredits(w.t.pool, 100);
  const { projectId } = await createProject(w.t.pool, { creatorId, title: 'on another store' });
  const ref = await addReference({ db: w.t.pool, store, shrinker: standInShrinker, env: PROJECT_ENV }, { projectId, creatorId, bytes: solidPng(40, 30) });
  const sent = await sendInput({ db: w.t.pool, store, screener: w.screener, env: PROJECT_ENV }, { projectId, creatorId, input: { kind: 'idea', text: 'a heron at dawn', wants: 'video', referenceIds: [ref.referenceId] } });
  if (!sent.ok) throw new Error(`send refused: ${JSON.stringify(sent)}`);
  const mp4 = fakeMp4(`heron ${randomUUID()}`, o.videoBytes ?? 4096);
  const runner = new ScriptedRunner(w.t.pool, w.sessions).then(async (c) => {
    c.write('film/film.js', '// a heron');
    await c.voice('voice/line.mp3', Buffer.from('ID3 a heron line'));
    await c.render('renders/final.mp4', mp4);
    return { kind: 'video', mp4Path: 'renders/final.mp4', summary: 'heron' };
  });
  const workerId = `s-${randomUUID().slice(0, 8)}`;
  const r = await new ProjectWorker({ pool: w.t.pool, store, runner, sessions: w.sessions, workRoot: path.join(w.root, `work-${workerId}`), workerId, frames: standInFrames, env: PROJECT_ENV }).runOnce();
  if ((r as { outcome?: string }).outcome !== 'video') throw new Error(`the turn ended ${JSON.stringify(r)}`);
  const video = (await w.t.pool.query(`select id, storage_key, sha256, bytes from project_files where project_id = $1 and kind = 'video' and deleted_at is null`, [projectId])).rows[0];
  return { projectId, creatorId, otherCreatorId: other.creatorId, referenceId: ref.referenceId, video: { ...video, bytes: Number(video.bytes) }, mp4 };
}
