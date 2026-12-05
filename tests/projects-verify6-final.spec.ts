// Verifier, day-2 pass (2026-12-05, docs/verification/day2-2026-12-05.md, slice A): lib/projects after 3ec0430's fixes
// of P5-1 (a lost kept final stopped a project for good), P5-2 (a kept final could carry the wrong code version) and
// P5-3 (sweepStrays raced a worker).
//
// Postgres (the shared test server, a database of its own), LocalDirProjectStore (wrapped to misbehave), the
// ScriptedRunner stand-in for lib/runner, the real ProjectWorker and sweepStrays. No provider, no Docker.
//
// A FAULT test fails now and shows a row's words or the owner's rules broken; a RISK test passes and records what a
// reader would not expect.
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createProject, sendInput, sweepStrays, LocalDirProjectStore, PostgresSessionRecordStore, ProjectWorker, type SendInput } from '../lib/projects';
import { keys } from '../lib/projects/store';
import { createLedgerTestDb, type LedgerTestDb } from './helpers/ledger-db';
import { creatorWithCredits, standInFrames, tempDir, StandInScreener, ScriptedRunner, PROJECT_ENV, fakeMp4 } from './helpers/projects-fakes';

let t: LedgerTestDb;
let root: string;
let store: LocalDirProjectStore;
const env = { ...PROJECT_ENV, PROJECT_LEASE_MS: '20000' };

beforeAll(async () => {
  t = await createLedgerTestDb('v6_projects_final', { poolSize: 12 });
  root = tempDir('v6-final');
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
type Ctx = Parameters<Parameters<ScriptedRunner['then']>[0]>[0];

/** First turn: film v1 written and saved, a final rendered and saved (kept, undelivered). */
const keepAFinal = (tag: string) => async (c: Ctx) => {
  c.write('film/film.js', `// ${tag}`); await c.save('write');
  await c.render('renders/final.mp4', fakeMp4(tag)); await c.save('render_final');
  return { kind: 'question' as const, text: 'Next?' };
};

describe('P5-1 after 3ec0430: a kept final that cannot be restored', () => {
  // Was: 'FAULT (low): a passing storage error (not a missing object: the store answers 503 once) while the next turn
  // restores the kept final makes the worker DELETE the intact, paid final, ...' (closed in 7c6ab58; re-judged in
  // docs/verification/web-and-fixes-2026-12-05.md).
  it('a passing storage error (not a missing object: the store answers 503 once) while the next turn restores the kept final keeps the intact, paid final, row and object; only a missing object or wrong bytes drop it', async () => {
    const p = await newProject();
    expect(await send(p.projectId, p.creatorId, { kind: 'idea', text: 'flaky', wants: 'video' })).toMatchObject({ ok: true });
    let failNext = false;
    class FlakyStore extends LocalDirProjectStore {
      async getToFile(key: string, dest: string) {
        if (failNext && key.includes('/renders/')) { failNext = false; throw Object.assign(new Error('storage answered 503 Service Unavailable'), { status: 503 }); }
        return super.getToFile(key, dest);
      }
    }
    const flaky = new FlakyStore(path.join(root, 'store'));
    let restored: string | null | undefined = 'unset';
    const w = workerFor(scripted().then(keepAFinal('flaky'), async (c) => { restored = c.input.restoredFinal; return { kind: 'question', text: 'ok' }; }), flaky);
    expect(await w.runOnce()).toMatchObject({ outcome: 'question' });
    const [fin] = await finals(p.projectId);
    expect(fin.deleted_at).toBeNull();
    failNext = true;
    expect(await send(p.projectId, p.creatorId, { kind: 'answer', text: 'Go on.', wants: 'video' })).toMatchObject({ ok: true });
    expect(await w.runOnce()).toMatchObject({ outcome: 'question' });
    // the turn went on (P5-1's fix holds) ...
    expect(restored).toBeNull();
    const raised = await alertsOf('kept_final_lost', p.projectId);
    console.log('after one 503:', JSON.stringify({ rowDeleted: (await finals(p.projectId))[0].deleted_at !== null, objectKept: await store.has(fin.storage_key), raised: raised.map((r) => r.why) }));
    // ... but the final was intact: one failed read must not destroy it
    expect(await store.has(fin.storage_key), 'the intact object of a paid final was removed after one passing storage error').toBe(true);
    expect((await finals(p.projectId))[0].deleted_at, 'the paid final was dropped after one passing storage error').toBeNull();
  }, 60_000);

  for (const [what, spoil] of [
    ['cut short (its first half only)', async (key: string) => { const f = path.join(root, 'store', ...key.split('/')); const b = fs.readFileSync(f); fs.writeFileSync(f, b.subarray(0, b.length >> 1)); }],
    ['emptied', async (key: string) => { fs.writeFileSync(path.join(root, 'store', ...key.split('/')), Buffer.alloc(0)); }],
    ['replaced by a directory', async (key: string) => { const f = path.join(root, 'store', ...key.split('/')); fs.rmSync(f); fs.mkdirSync(f); }],
  ] as const) {
    it(`a kept final ${what} in storage: dropped and raised once, the turn goes on without it, nothing left in renders/`, async () => {
      const p = await newProject();
      expect(await send(p.projectId, p.creatorId, { kind: 'idea', text: what, wants: 'video' })).toMatchObject({ ok: true });
      const seen: (string | null | undefined)[] = [];
      const look = async (c: Ctx) => { seen.push(c.input.restoredFinal); expect(fs.existsSync(path.join(c.input.workspaceDir, 'renders', 'final.mp4'))).toBe(false); return { kind: 'question' as const, text: 'ok' }; };
      const w = workerFor(scripted().then(keepAFinal(what), look));
      expect(await w.runOnce()).toMatchObject({ outcome: 'question' });
      const [fin] = await finals(p.projectId);
      await spoil(fin.storage_key);
      expect(await send(p.projectId, p.creatorId, { kind: 'answer', text: 'Go on.', wants: 'video' })).toMatchObject({ ok: true });
      expect(await w.runOnce()).toMatchObject({ outcome: 'question' });
      expect(seen).toEqual([null]);
      expect((await finals(p.projectId))[0].deleted_at).not.toBeNull();
      expect(await alertsOf('kept_final_lost', p.projectId)).toHaveLength(1);
      if (what !== 'replaced by a directory') expect(await store.has(fin.storage_key)).toBe(false);
    }, 60_000);
  }
});

describe('P5-2 after 3ec0430: the film a kept final is recorded under', () => {
  it('the film changed and then changed back before the save (A, render, B, A): the final is kept under the saved version, whose film is the rendered one (no fault: the bytes are the same)', async () => {
    const p = await newProject();
    expect(await send(p.projectId, p.creatorId, { kind: 'idea', text: 'aba', wants: 'video' })).toMatchObject({ ok: true });
    const w = workerFor(scripted().then(async (c) => {
      c.write('film/film.js', '// A'); await c.save('write');
      await c.render('renders/final.mp4', fakeMp4('A'));
      c.write('film/film.js', '// B');
      c.write('film/film.js', '// A');
      await c.save('write');
      return { kind: 'question', text: 'ok' };
    }));
    expect(await w.runOnce()).toMatchObject({ outcome: 'question' });
    const live = (await finals(p.projectId)).filter((f) => !f.deleted_at);
    expect(live).toHaveLength(1);
    const v = (await t.pool.query(`select version, manifest from project_code_versions where project_id = $1 and version = $2`, [p.projectId, live[0].code_version])).rows[0];
    expect(JSON.stringify(v.manifest)).toContain(createHash('sha256').update('// A').digest('hex'));
  }, 60_000);

  it('a film file added after the render (a second file, the entry unchanged), then a save: the final is not kept (the film is the whole of film/ and voice/, not the entry alone)', async () => {
    const p = await newProject();
    expect(await send(p.projectId, p.creatorId, { kind: 'idea', text: 'extra', wants: 'video' })).toMatchObject({ ok: true });
    const w = workerFor(scripted().then(async (c) => {
      c.write('film/film.js', '// main'); await c.save('write');
      await c.render('renders/final.mp4', fakeMp4('main'));
      c.write('film/shots.js', '// added later');
      await c.save('write');
      return { kind: 'question', text: 'ok' };
    }));
    expect(await w.runOnce()).toMatchObject({ outcome: 'question' });
    expect((await finals(p.projectId)).filter((f) => !f.deleted_at)).toEqual([]);
  }, 60_000);

  it('RISK the film is read when the render tool REPORTS the final, not when the render started: a film changed while the render ran (a second tool call at the same time) is recorded as the final\'s film; lib/runner refuses to deliver it in that turn (finalWriteSeq), but after a pause the restored final is judged by code version only and offered as deliverable. Shown here at the worker\'s boundary; whether the real SDK runs our tools at the same time is in tests/runner-verify6-parallel.spec.ts', async () => {
    const p = await newProject();
    expect(await send(p.projectId, p.creatorId, { kind: 'idea', text: 'race', wants: 'video' })).toMatchObject({ ok: true });
    let restored: string | null | undefined;
    const w = workerFor(scripted().then(
      async (c) => {
        c.write('film/film.js', '// rendered film'); await c.save('write');
        // the render starts from "rendered film"; meanwhile a write changes the film; the render reports after it
        c.write('film/film.js', '// changed during the render');
        await c.render('renders/final.mp4', fakeMp4('picture of the rendered film'));
        await c.save('render_final');
        return { kind: 'question', text: 'ok' };
      },
      async (c) => { restored = c.input.restoredFinal; return { kind: 'question', text: 'ok' }; },
    ));
    expect(await w.runOnce()).toMatchObject({ outcome: 'question' });
    const live = (await finals(p.projectId)).filter((f) => !f.deleted_at);
    expect(live).toHaveLength(1);
    expect(await send(p.projectId, p.creatorId, { kind: 'answer', text: 'ok', wants: 'video' })).toMatchObject({ ok: true });
    expect(await w.runOnce()).toMatchObject({ outcome: 'question' });
    // recorded and restored as the changed film's final
    expect(restored).toBe('renders/final.mp4');
  }, 60_000);
});

describe('P5-3 after 3ec0430: sweepStrays beside workers and another sweep', () => {
  it('a worker that claims the project between the sweep\'s listing and its lock: the sweep skips the project, the worker\'s incoming video survives and is recorded', async () => {
    const p = await newProject();
    expect(await send(p.projectId, p.creatorId, { kind: 'idea', text: 'claim mid-sweep', wants: 'video' })).toMatchObject({ ok: true });
    const stray = keys.incomingVideo(p.projectId, randomUUID());
    await store.put(stray, { bytes: fakeMp4('an earlier dead worker\'s') });
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    let listed = 0;
    class SlowList extends LocalDirProjectStore {
      async list(prefix: string) { const r = await super.list(prefix); if (prefix.includes(p.projectId) && ++listed === 3) await gate; return r; }
    }
    const sweep = sweepStrays(t.pool, new SlowList(path.join(root, 'store')));
    // while the sweep waits after listing, a worker claims the project and renders a final (an incoming object)
    let during = false;
    const w = workerFor(scripted().then(async (c) => {
      c.write('film/film.js', '// x'); await c.save('write');
      await c.render('renders/final.mp4', fakeMp4('claimed mid-sweep')); await c.save('render_final');
      during = true;
      return { kind: 'question', text: 'ok' };
    }));
    while (listed < 3) await new Promise((r) => setTimeout(r, 5));
    expect(await w.runOnce()).toMatchObject({ outcome: 'question' });
    expect(during).toBe(true);
    release();
    const r = await sweep;
    expect(r.skipped).toContain(p.projectId);
    expect(r.removed.filter((k) => k.includes(p.projectId))).toEqual([]);
    const live = (await finals(p.projectId)).filter((f) => !f.deleted_at);
    expect(live).toHaveLength(1);
    expect(await store.has(live[0].storage_key)).toBe(true);
  }, 60_000);

  it('two sweeps at once over 40 projects with strays: every stray removed once in all, recorded-but-unmoved videos moved, none failed', async () => {
    const recorded: { key: string; incoming: string }[] = [];
    const strays: string[] = [];
    for (let i = 0; i < 40; i++) {
      const p = await newProject();
      const k = keys.incomingVideo(p.projectId, randomUUID());
      await store.put(k, { bytes: fakeMp4(`stray ${i}`) });
      strays.push(k);
      if (i % 4 === 0) {
        const fileId = randomUUID();
        const incoming = keys.incomingVideo(p.projectId, fileId);
        const key = keys.video(p.projectId, fileId);
        await store.put(incoming, { bytes: fakeMp4(`recorded ${i}`) });
        await t.pool.query(`insert into project_files (id, project_id, kind, storage_key, sha256, bytes) values ($1, $2, 'video', $3, $4, 64)`, [fileId, p.projectId, key, 'b'.repeat(64)]);
        recorded.push({ key, incoming });
      }
    }
    const [a, b] = await Promise.all([sweepStrays(t.pool, store), sweepStrays(t.pool, store)]);
    expect([...a.failed, ...b.failed]).toEqual([]);
    for (const k of strays) expect(await store.has(k)).toBe(false);
    for (const r of recorded) { expect(await store.has(r.key)).toBe(true); expect(await store.has(r.incoming)).toBe(false); }
    const moved = [...a.moved, ...b.moved];
    expect(new Set(moved).size).toBe(recorded.length);
  }, 120_000);
});
