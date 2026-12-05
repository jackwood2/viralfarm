// Fix round 5 for lib/projects (docs/verification/fix-rounds-2026-12-04.md, section 5.2 and the mutation survivors of
// section 8), beside the Verifier's tests/projects-verify5-final-and-files.spec.ts:
//
//   P5-1  a kept final that is missing or unreadable in storage, or whose bytes are not its recorded hash (PM2), is
//         dropped (row and object) and raised to the team; the turn goes on without it, and later turns never meet it.
//   P5-2  a final is kept only for the film it was rendered from: when its own save point failed, it is kept at the next
//         save only if the film is unchanged (a positive case beside the Verifier's negative one).
//   PM5   a final whose bytes on disk are not the ones the render tool reported is not kept.
//   P5-3  sweepStrays and purgeDeleted run as scheduled tasks (lib/ops projectsTasks): one tick removes a stray and
//         purges a deleted file, with a heartbeat; a project a worker holds is left alone.
//
// Postgres (the shared test server, a database of its own), LocalDirProjectStore, the ScriptedRunner. No provider.
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createProject, sendInput, sweepStrays, LocalDirProjectStore, PostgresSessionRecordStore, ProjectWorker, type SendInput } from '../lib/projects';
import { keys } from '../lib/projects/store';
import { createScheduler, projectsTasks, loadProjectsTaskConfig } from '../lib/ops';
import { createLedgerTestDb, type LedgerTestDb } from './helpers/ledger-db';
import { creatorWithCredits, standInFrames, tempDir, StandInScreener, ScriptedRunner, PROJECT_ENV, fakeMp4 } from './helpers/projects-fakes';

let t: LedgerTestDb;
let root: string;
let store: LocalDirProjectStore;
const env = { ...PROJECT_ENV, PROJECT_LEASE_MS: '20000' };

beforeAll(async () => {
  t = await createLedgerTestDb('fix5_projects', { poolSize: 10 });
  root = tempDir('fix5');
  store = new LocalDirProjectStore(path.join(root, 'store'));
}, 60_000);
afterAll(async () => {
  await t?.drop();
  if (root) fs.rmSync(root, { recursive: true, force: true });
});

let workers = 0;
function workerFor(runner: ScriptedRunner, s: LocalDirProjectStore = store) {
  return new ProjectWorker({ pool: t.pool, store: s, runner, sessions: new PostgresSessionRecordStore(t.pool), workRoot: path.join(root, `work-${++workers}`), workerId: `w${workers}`, frames: standInFrames, env });
}
const send = (projectId: string, creatorId: string, input: SendInput) =>
  sendInput({ db: t.pool, store, screener: new StandInScreener(t.pool), env }, { projectId, creatorId, input });
async function newProject() {
  const { creatorId } = await creatorWithCredits(t.pool, 200);
  const { projectId } = await createProject(t.pool, { creatorId });
  return { creatorId, projectId };
}
const finals = async (projectId: string) =>
  (await t.pool.query(`select id, storage_key, sha256, code_version, deleted_at from project_files where project_id = $1 and kind = 'final_render' order by created_at`, [projectId])).rows;
const alertsOf = async (kind: string, projectId: string) =>
  (await t.pool.query(`select detail from alerts where kind = $1 and detail->>'projectId' = $2`, [kind, projectId])).rows.map((r) => r.detail);
const scripted = () => new ScriptedRunner(t.pool, new PostgresSessionRecordStore(t.pool), env);

/** A project whose first turn kept an undelivered final of film version 1. */
async function projectWithKeptFinal(tag: string) {
  const { creatorId, projectId } = await newProject();
  expect(await send(projectId, creatorId, { kind: 'idea', text: tag, wants: 'video' })).toMatchObject({ ok: true });
  return { creatorId, projectId, first: async (c: Parameters<Parameters<ScriptedRunner['then']>[0]>[0]) => {
    c.write('film/film.js', `// ${tag}`); await c.save('write');
    await c.render('renders/final.mp4', fakeMp4(tag)); await c.save('render_final');
    return { kind: 'question' as const, text: 'Next?' };
  } };
}

describe('P5-1: a kept final that cannot be restored is dropped and raised, never blocks a turn', () => {
  for (const [what, spoil] of [
    ['missing from storage', async (key: string) => { await store.delete(key); }],
    ['tampered in storage (its bytes not its recorded hash: PM2)', async (key: string) => { await store.put(key, { bytes: fakeMp4('someone else\'s video') }); }],
  ] as const) {
    it(`${what}: the turn runs without it (restoredFinal null, no renders/final.mp4), the row is dropped, one kept_final_lost alert; the next turn meets nothing`, async () => {
      const p = await projectWithKeptFinal(`lost-${what.slice(0, 7)}`);
      const seen: { restored: string | null | undefined; onDisk: boolean }[] = [];
      const look = async (c: Parameters<Parameters<ScriptedRunner['then']>[0]>[0]) => {
        seen.push({ restored: c.input.restoredFinal, onDisk: fs.existsSync(path.join(c.input.workspaceDir, 'renders', 'final.mp4')) });
        return { kind: 'question' as const, text: `turn ${seen.length}` };
      };
      const w = workerFor(scripted().then(p.first, look, look));
      expect(await w.runOnce()).toMatchObject({ outcome: 'question' });
      const [fin] = await finals(p.projectId);
      expect(fin.deleted_at).toBeNull();
      await spoil(fin.storage_key);

      expect(await send(p.projectId, p.creatorId, { kind: 'answer', text: 'Go on.', wants: 'video' })).toMatchObject({ ok: true });
      expect(await w.runOnce()).toMatchObject({ outcome: 'question' });
      expect(seen[0]).toEqual({ restored: null, onDisk: false });
      const after = await finals(p.projectId);
      expect(after).toHaveLength(1);
      expect(after[0].deleted_at).not.toBeNull();
      expect(await store.has(fin.storage_key)).toBe(false);
      const raised = await alertsOf('kept_final_lost', p.projectId);
      expect(raised).toHaveLength(1);
      expect(raised[0]).toMatchObject({ projectId: p.projectId, fileId: fin.id, creatorId: p.creatorId });

      expect(await send(p.projectId, p.creatorId, { kind: 'answer', text: 'Again.', wants: 'video' })).toMatchObject({ ok: true });
      expect(await w.runOnce()).toMatchObject({ outcome: 'question' });
      expect(seen[1]).toEqual({ restored: null, onDisk: false });
      expect(await alertsOf('kept_final_lost', p.projectId)).toHaveLength(1);
    }, 60_000);
  }

  it('an intact kept final is still restored (the check does not drop a good one)', async () => {
    const p = await projectWithKeptFinal('intact');
    let restored: string | null | undefined;
    const w = workerFor(scripted().then(p.first, async (c) => { restored = c.input.restoredFinal; return { kind: 'question', text: 'ok' }; }));
    expect(await w.runOnce()).toMatchObject({ outcome: 'question' });
    expect(await send(p.projectId, p.creatorId, { kind: 'answer', text: 'Go.', wants: 'video' })).toMatchObject({ ok: true });
    expect(await w.runOnce()).toMatchObject({ outcome: 'question' });
    expect(restored).toBe('renders/final.mp4');
    expect((await finals(p.projectId))[0].deleted_at).toBeNull();
    expect(await alertsOf('kept_final_lost', p.projectId)).toEqual([]);
  }, 60_000);
});

describe('P5-2: a final is kept only for the film it was rendered from', () => {
  it('its own save point failed (no save after the render), the next save has the same film: kept under that version and restored after the pause', async () => {
    const { creatorId, projectId } = await newProject();
    expect(await send(projectId, creatorId, { kind: 'idea', text: 'A kite', wants: 'video' })).toMatchObject({ ok: true });
    let restored: string | null | undefined;
    const w = workerFor(scripted().then(
      async (c) => {
        c.write('film/film.js', '// kite'); await c.save('write');
        await c.render('renders/final.mp4', fakeMp4('kite'));       // its save point "failed": none here
        c.write('film/film.js', '// kite');                          // written again, the same bytes: the film is unchanged
        return { kind: 'question', text: 'Fly it?' };                // the stop's save keeps it
      },
      async (c) => { restored = c.input.restoredFinal; return { kind: 'question', text: 'ok' }; },
    ));
    expect(await w.runOnce()).toMatchObject({ outcome: 'question' });
    const versions = (await t.pool.query(`select version, manifest from project_code_versions where project_id = $1 order by version`, [projectId])).rows;
    const live = (await finals(projectId)).filter((f) => !f.deleted_at);
    expect(live).toHaveLength(1);
    // the version whose film the render used: the last saved version, unchanged at the stop's save
    expect(live[0].code_version).toBe(versions.at(-1).version);
    expect(await send(projectId, creatorId, { kind: 'answer', text: 'Yes.', wants: 'video' })).toMatchObject({ ok: true });
    expect(await w.runOnce()).toMatchObject({ outcome: 'question' });
    expect(restored).toBe('renders/final.mp4');
  }, 60_000);

  it('the voice changed after the render (a new take), then a save: the stale final is not kept', async () => {
    const { creatorId, projectId } = await newProject();
    expect(await send(projectId, creatorId, { kind: 'idea', text: 'A drum', wants: 'video' })).toMatchObject({ ok: true });
    const w = workerFor(scripted().then(async (c) => {
      c.write('film/film.js', '// drum'); await c.voice('voice/narration.wav', 'take one'); await c.save('write');
      await c.render('renders/final.mp4', fakeMp4('drum'));
      await c.voice('voice/narration.wav', 'take two'); await c.save('make_voice');
      return { kind: 'question', text: 'Louder?' };
    }));
    expect(await w.runOnce()).toMatchObject({ outcome: 'question' });
    expect((await finals(projectId)).filter((f) => !f.deleted_at)).toEqual([]);
  }, 60_000);
});

describe('PM5: the kept final is the file the render tool reported', () => {
  it('a final.mp4 whose bytes changed after the render tool reported it is not kept', async () => {
    const { creatorId, projectId } = await newProject();
    expect(await send(projectId, creatorId, { kind: 'idea', text: 'A bell', wants: 'video' })).toMatchObject({ ok: true });
    const w = workerFor(scripted().then(async (c) => {
      c.write('film/film.js', '// bell'); await c.save('write');
      await c.render('renders/final.mp4', fakeMp4('bell'));
      c.write('renders/final.mp4', fakeMp4('not the render'));
      await c.save('render_final');
      return { kind: 'question', text: 'Ring?' };
    }));
    expect(await w.runOnce()).toMatchObject({ outcome: 'question' });
    expect(await finals(projectId)).toEqual([]);
    expect(await store.list(`projects/${projectId}/renders`)).toEqual([]);
  }, 60_000);
});

describe('P5-3: the sweeps as scheduled tasks (lib/ops projectsTasks)', () => {
  it('one scheduler tick runs sweep_project_strays and purge_deleted_project_files: a stray of a free project removed, a deleted file purged, a held project left alone; heartbeats written', async () => {
    const free = await newProject();
    const held = await newProject();
    const stray = keys.incomingVideo(free.projectId, randomUUID());
    await store.put(stray, { bytes: fakeMp4('stray') });
    const heldIncoming = keys.incomingVideo(held.projectId, randomUUID());
    await store.put(heldIncoming, { bytes: fakeMp4('a live worker\'s') });
    expect(await send(held.projectId, held.creatorId, { kind: 'idea', text: 'held', wants: 'video' })).toMatchObject({ ok: true });
    await t.pool.query(`update projects set status = 'running', lease_token = $2, lease_holder = 'live', lease_expires_at = now() + interval '1 hour' where id = $1`, [held.projectId, randomUUID()]);
    const gone = keys.video(free.projectId, randomUUID());
    await store.put(gone, { bytes: fakeMp4('replaced') });
    const goneId = (await t.pool.query(
      `insert into project_files (project_id, kind, storage_key, sha256, bytes, deleted_at) values ($1, 'video', $2, $3, 10, now()) returning id`,
      [free.projectId, gone, 'a'.repeat(64)],
    )).rows[0].id;

    const tasks = projectsTasks(t.pool, store, { config: loadProjectsTaskConfig({}) });
    expect(tasks.map((x) => x.name).sort()).toEqual(['purge_deleted_project_files', 'sweep_project_strays']);
    const ac = new AbortController();
    const outcomes = await createScheduler(t.pool, tasks, { signal: ac.signal, timeoutSeconds: 60 }).tick();
    ac.abort();
    expect(outcomes.map((o) => [o.task, o.outcome]).sort()).toEqual([['purge_deleted_project_files', 'ok'], ['sweep_project_strays', 'ok']]);
    expect(await store.has(stray)).toBe(false);
    expect(await store.has(gone)).toBe(false);
    expect(await store.has(heldIncoming)).toBe(true);
    expect((await t.pool.query(`select purged_at from project_files where id = $1`, [goneId])).rows[0].purged_at).not.toBeNull();
    const beats = (await t.pool.query(`select task, ok from ops_task_runs where task in ('sweep_project_strays', 'purge_deleted_project_files')`)).rows;
    expect(beats.every((b) => b.ok)).toBe(true);
    expect(beats).toHaveLength(2);
  }, 60_000);

  it('sweepStrays goes on past an object it cannot act on, and reports it', async () => {
    const a = await newProject();
    const b = await newProject();
    class FailingDelete extends LocalDirProjectStore {
      async delete(key: string) { if (key.includes(a.projectId)) throw new Error('storage said no'); return super.delete(key); }
    }
    const s = new FailingDelete(path.join(root, 'store'));
    const ka = keys.incomingVideo(a.projectId, randomUUID());
    const kb = keys.incomingVideo(b.projectId, randomUUID());
    await store.put(ka, { bytes: fakeMp4('a') });
    await store.put(kb, { bytes: fakeMp4('b') });
    const r = await sweepStrays(t.pool, s);
    expect(r.failed.map((f) => f.key)).toContain(ka);
    expect(r.removed).toContain(kb);
    expect(await store.has(kb)).toBe(false);
    await store.delete(ka);
  }, 60_000);
});
