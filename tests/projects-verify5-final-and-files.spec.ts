// Verifier's fifth-pass attacks on lib/projects as changed in 99ebcac (REQ-PROD-63, 69, REQ-TECH-74, 75):
//
//   1. The undelivered final (P1): restored only for the code it was rendered from; dropped when it should be; what a
//      lost kept-final object does to the project.
//   2. sweepStrays (P4) against a worker that claims a project after the sweep read the project list.
//   3. write_file's rule (P2), fuzzed: the REAL write_file tool (lib/runner's turnServer) with the REAL worker's
//      checkWrite hook and the REAL save: what the agent was answered "Wrote" is exactly what the next version keeps.
//
// Postgres (the shared test server, a database of its own), lib/projects' LocalDirProjectStore, the ScriptedRunner of
// tests/helpers/projects-fakes.ts (or a runner made here around the real tool server). No provider is called.
// A test showing a fault FAILS now and is titled FAULT; a recorded risk passes and is titled RISK.
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { purchaseCredits } from '../lib/credits';
import { createProject, sendInput, sweepStrays, LocalDirProjectStore, PostgresSessionRecordStore, ProjectWorker, type SendInput } from '../lib/projects';
import type { Runner, RunTurnInput, RunTurnResult, TurnHooks } from '../lib/projects/types';
import { StandInRenderer, StandInViewer, StandInVoice } from '../lib/runner';
import { turnServer, newTurnState, type TurnContext } from '../lib/runner/tools';
import { createLedgerTestDb, type LedgerTestDb } from './helpers/ledger-db';
import { creatorWithCredits, standInFrames, tempDir, StandInScreener, ScriptedRunner, PROJECT_ENV, CREDIT, fakeMp4, type TurnScript } from './helpers/projects-fakes';

let t: LedgerTestDb;
let root: string;
let store: LocalDirProjectStore;
const env = { ...PROJECT_ENV, PROJECT_LEASE_MS: '20000' };

beforeAll(async () => {
  t = await createLedgerTestDb('vp5_final', { poolSize: 10 });
  root = tempDir('vp5-final');
  store = new LocalDirProjectStore(path.join(root, 'store'));
}, 60_000);
afterAll(async () => {
  await t?.drop();
  if (root) fs.rmSync(root, { recursive: true, force: true });
});

const sha = (b: Buffer | string) => createHash('sha256').update(b).digest('hex');
let workers = 0;
function workerFor(runner: Runner, s: typeof store = store) {
  return new ProjectWorker({ pool: t.pool, store: s, runner, sessions: new PostgresSessionRecordStore(t.pool), workRoot: path.join(root, `work-${++workers}`), workerId: `w${workers}`, frames: standInFrames, env });
}
async function send(projectId: string, creatorId: string, input: SendInput) {
  return sendInput({ db: t.pool, store, screener: new StandInScreener(t.pool), env }, { projectId, creatorId, input });
}
async function newProject(credits = 200) {
  const { creatorId } = await creatorWithCredits(t.pool, credits);
  const { projectId } = await createProject(t.pool, { creatorId });
  return { creatorId, projectId };
}
const liveFinals = async (projectId: string) => (await t.pool.query(`select id, storage_key, sha256, code_version from project_files where project_id = $1 and kind = 'final_render' and deleted_at is null`, [projectId])).rows;

describe('the undelivered final (P1)', () => {
  it('a final kept at a pause, then a later turn changes the film: the kept final is dropped (row and object) and not offered again', async () => {
    const { creatorId, projectId } = await newProject();
    expect(await send(projectId, creatorId, { kind: 'idea', text: 'A paper boat', wants: 'video' })).toMatchObject({ ok: true });
    const runner = new ScriptedRunner(t.pool, new PostgresSessionRecordStore(t.pool), env).then(
      async (c) => {
        c.write('film/film.js', '// boat v1'); await c.save('write');
        await c.render('renders/final.mp4', fakeMp4('boat-1')); await c.save('render_final');
        return { kind: 'question', text: 'Blue or white paper?' };
      },
      async (c) => {
        expect(c.input.restoredFinal).toBe('renders/final.mp4');      // the code is unchanged: offered
        c.write('film/film.js', '// boat v2 (white paper)'); await c.save('write');
        return { kind: 'question', text: 'Sails?' };
      },
      async (c) => {
        expect(c.input.restoredFinal).toBeNull();                     // dropped with the code change
        expect(fs.existsSync(path.join(c.input.workspaceDir, 'renders/final.mp4'))).toBe(false);
        return { kind: 'question', text: 'Done?' };
      },
    );
    const w = workerFor(runner);
    expect(await w.runOnce()).toMatchObject({ outcome: 'question' });
    const kept = await liveFinals(projectId);
    expect(kept).toHaveLength(1);
    expect(await send(projectId, creatorId, { kind: 'answer', text: 'White.', wants: 'video' })).toMatchObject({ ok: true });
    expect(await w.runOnce()).toMatchObject({ outcome: 'question' });
    expect(await liveFinals(projectId)).toEqual([]);
    expect(await store.has(kept[0].storage_key)).toBe(false);
    expect(await send(projectId, creatorId, { kind: 'answer', text: 'No sails.', wants: 'video' })).toMatchObject({ ok: true });
    expect(await w.runOnce()).toMatchObject({ outcome: 'question' });
  }, 60_000);

  it('a newer final replaces the kept one: one live kept final per project, the older object removed', async () => {
    const { creatorId, projectId } = await newProject();
    expect(await send(projectId, creatorId, { kind: 'idea', text: 'Two takes', wants: 'video' })).toMatchObject({ ok: true });
    const runner = new ScriptedRunner(t.pool, new PostgresSessionRecordStore(t.pool), env).then(async (c) => {
      c.write('film/film.js', '// take'); await c.save('write');
      await c.render('renders/final.mp4', fakeMp4('take-1')); await c.save('render_final');
      await c.render('renders/final.mp4', fakeMp4('take-2')); await c.save('render_final');
      await c.render('renders/final.mp4', fakeMp4('take-3')); await c.save('render_final');
      return { kind: 'question', text: 'Which?' };
    });
    expect(await workerFor(runner).runOnce()).toMatchObject({ outcome: 'question' });
    const live = await liveFinals(projectId);
    expect(live.map((f) => f.sha256)).toEqual([sha(fakeMp4('take-3'))]);
    expect(await store.list(`projects/${projectId}/renders`)).toEqual([live[0].storage_key]);
  }, 60_000);

  // Was: "FAULT (low): a final whose own save point failed is kept at the NEXT save ..." (P5-2). Closed by 3ec0430; retitled
  // by the day-2 Verifier (docs/verification/day2-2026-12-05.md).
  it('a final whose own save point failed, the film then changed: the stale final is not kept, and nothing is offered as deliverable after the pause', async () => {
    // In the real runner render_final's save point can fail (the database briefly away: "The host could not save
    // this point"); the next write_file's save then copies the final out and records it with the code it saves.
    const { creatorId, projectId } = await newProject();
    expect(await send(projectId, creatorId, { kind: 'idea', text: 'A lighthouse', wants: 'video' })).toMatchObject({ ok: true });
    let restored: string | null | undefined;
    const runner = new ScriptedRunner(t.pool, new PostgresSessionRecordStore(t.pool), env).then(
      async (c) => {
        c.write('film/film.js', '// lighthouse, red'); await c.save('write');
        await c.render('renders/final.mp4', fakeMp4('red'));        // rendered from the red film; its save point failed
        c.write('film/film.js', '// lighthouse, blue'); await c.save('write'); // the film changes after the render
        return { kind: 'question', text: 'Is blue better?' };
      },
      async (c) => { restored = c.input.restoredFinal; return { kind: 'question', text: 'ok' }; },
    );
    const w = workerFor(runner);
    expect(await w.runOnce()).toMatchObject({ outcome: 'question' });
    const versions = (await t.pool.query(`select version from project_code_versions where project_id = $1 order by version`, [projectId])).rows.map((r) => r.version);
    const fin = await liveFinals(projectId);
    console.log(`[verify] code versions ${JSON.stringify(versions)}; kept final recorded with code_version ${fin[0]?.code_version} (rendered from version 1)`);
    expect(await send(projectId, creatorId, { kind: 'answer', text: 'Yes.', wants: 'video' })).toMatchObject({ ok: true });
    expect(await w.runOnce()).toMatchObject({ outcome: 'question' });
    // The final of the red film must not be offered as the blue film's.
    expect(restored).toBeNull();
  }, 60_000);

  // Was: "FAULT (medium): the kept final's object missing from storage ... makes every later turn fail" (P5-1). Closed by
  // 3ec0430; retitled by the day-2 Verifier (docs/verification/day2-2026-12-05.md).
  it('the kept final\'s object missing from storage: every later turn goes on (the final dropped and raised)', async () => {
    const { creatorId, projectId } = await newProject();
    expect(await send(projectId, creatorId, { kind: 'idea', text: 'A clock tower', wants: 'video' })).toMatchObject({ ok: true });
    const runner = new ScriptedRunner(t.pool, new PostgresSessionRecordStore(t.pool), env).then(
      async (c) => {
        c.write('film/film.js', '// clock'); await c.save('write');
        await c.render('renders/final.mp4', fakeMp4('clock')); await c.save('render_final');
        return { kind: 'question', text: 'Chimes?' };
      },
      async () => ({ kind: 'question', text: 'second' }),
      async () => ({ kind: 'question', text: 'third' }),
    );
    const w = workerFor(runner);
    expect(await w.runOnce()).toMatchObject({ outcome: 'question' });
    const [fin] = await liveFinals(projectId);
    await store.delete(fin.storage_key);
    const outcomes: string[] = [];
    for (const text of ['Yes, chimes.', 'Please go on.']) {
      const s = await send(projectId, creatorId, { kind: 'answer', text, wants: 'video' });
      if (!(s as { ok: boolean }).ok) { outcomes.push(`send refused: ${JSON.stringify(s).slice(0, 120)}`); continue; }
      const r = await w.runOnce();
      const turn = (await t.pool.query(`select outcome, internal_reason from project_turns where project_id = $1 order by started_at desc limit 1`, [projectId])).rows[0];
      outcomes.push(`${(r as { outcome?: string }).outcome}: ${String(turn.internal_reason ?? '').slice(0, 120)}`);
    }
    const screening = (await t.pool.query(`select count(*)::int as n from credit_entries where project_id = $1 and kind = 'screening'`, [projectId])).rows[0].n;
    console.log(`[verify] after the kept final's object was lost: ${JSON.stringify(outcomes)}; screening charges ${screening}`);
    expect(outcomes.every((o) => o.startsWith('question'))).toBe(true);
  }, 60_000);
});

/** A store whose list() of one prefix waits for a signal, and whose put() of the worker's incoming video waits for another. */
class GatedStore extends LocalDirProjectStore {
  listGate: { prefix: string; reached: () => void; wait: Promise<void> } | null = null;
  putGate: { match: string; reached: () => void; wait: Promise<void> } | null = null;
  async list(prefix: string): Promise<string[]> {
    const g = this.listGate;
    if (g && prefix === g.prefix) { this.listGate = null; g.reached(); await g.wait; }
    return super.list(prefix);
  }
  async put(key: string, source: { path: string } | { bytes: Buffer }): Promise<void> {
    const g = this.putGate;
    await super.put(key, source);
    if (g && key.includes(g.match)) { this.putGate = null; g.reached(); await g.wait; }
  }
}
const signal = () => { let fire!: () => void; const p = new Promise<void>((r) => (fire = r)); return { p, fire }; };

describe('sweepStrays (P4) against a worker that claims the project while the sweep runs', () => {
  // Was: "FAULT (low): the sweep read the project as free, a worker then finishes a turn ..." (P5-3). Closed by 3ec0430;
  // retitled by the day-2 Verifier (docs/verification/day2-2026-12-05.md).
  it('the sweep read the project as free, a worker then claims it and finishes a turn: the sweep skips it, the worker\'s video is recorded with its object', async () => {
    const { creatorId, projectId } = await newProject();
    expect(await send(projectId, creatorId, { kind: 'idea', text: 'A swing', wants: 'video' })).toMatchObject({ ok: true });
    const dir = path.join(root, 'store');
    const sweepStore = new GatedStore(dir);
    const workerStore = new GatedStore(dir);
    const atList = signal();
    const workerPut = signal();
    const sweepDone = signal();
    sweepStore.listGate = { prefix: `projects/${projectId}/video/incoming`, reached: atList.fire, wait: workerPut.p };
    workerStore.putGate = { match: `projects/${projectId}/video/incoming`, reached: workerPut.fire, wait: sweepDone.p };
    const sweep = sweepStrays(t.pool, sweepStore).finally(() => sweepDone.fire());
    await atList.p;                                    // the sweep has read the project list (the project was free) and its rows
    const runner = new ScriptedRunner(t.pool, new PostgresSessionRecordStore(t.pool), env).then(async (c) => {
      c.write('film/film.js', '// swing'); await c.save('write');
      await c.render('renders/draft.mp4', fakeMp4('swing'));
      return { kind: 'video', mp4Path: 'renders/draft.mp4', summary: 'the swing' };
    });
    const run = workerFor(runner, workerStore).runOnce();
    const swept = await sweep;
    const r = await run;
    const video = (await t.pool.query(`select storage_key from project_files where project_id = $1 and kind = 'video' and deleted_at is null`, [projectId])).rows;
    console.log(`[verify] sweep removed ${JSON.stringify(swept.removed.map((k) => k.replace(projectId, '<p>')))}; turn ${JSON.stringify((r as { outcome?: string }).outcome)}; live video rows ${video.length}, object present ${video.length ? await store.has(video[0].storage_key) : 'n/a'}`);
    expect(r).toMatchObject({ outcome: 'video' });
    expect(video).toHaveLength(1);
    expect(await store.has(video[0].storage_key)).toBe(true);
  }, 60_000);
});

// ---------------------------------------------------------------------------------------------------------------------
// write_file's rule, fuzzed through the real tool, the real hook and the real save
// ---------------------------------------------------------------------------------------------------------------------

/** A tiny seeded generator (mulberry32), so a failure can be replayed. */
function rng(seed: number) {
  let a = seed >>> 0;
  return () => { a = (a + 0x6d2b79f5) >>> 0; let x = a; x = Math.imul(x ^ (x >>> 15), x | 1); x ^= x + Math.imul(x ^ (x >>> 7), x | 61); return ((x ^ (x >>> 14)) >>> 0) / 4294967296; };
}
const NAMES = ['a', 'film', 'Scene_1', 'x-y', '9lives', 'é', 'ß', 'ｆｕｌｌ', '.hidden', '-dash', '_under', 'sp ace', 'tab\tname', 'a'.repeat(128), 'b'.repeat(129), 'con', 'nul', 'Ünïcödé', 'a.b.c', 'emoji😀', 'semi;colon', 'q?', 'star*', 'back\\slash', 'colon:x', 'zero​width'];
const EXTS = ['.js', '.JS', '.Js', '.mjs', '.json', '.glsl', '.vert', '.frag', '.css', '.html', '.md', '.txt', '.svg', '.ts', '.png', '', '.js.bak', '.min.js', '.', '.jsx', '.MD', '.svgz', '.js ', '.js\u0000'];
const PREFIXES = ['film/', 'film/', 'film/', './film/', 'film//', 'film/./', 'Film/', 'renders/', 'voice/', '', 'film/../film/'];

function randomWrite(r: () => number): { path: string; content: string } {
  const pick = <T,>(xs: T[]) => xs[Math.floor(r() * xs.length)];
  const depth = r() < 0.6 ? 0 : r() < 0.5 ? Math.floor(r() * 3) : Math.floor(r() * 11);
  const folders = Array.from({ length: depth }, () => (r() < 0.8 ? pick(['d', 'sub', 'lib', 'x1', 'A_b']) : pick(NAMES)));
  const name = (r() < 0.7 ? pick(['a', 'scene', 'S2', 'x_y', 'z-9', 'main', 'b.c']) : pick(NAMES)) + (r() < 0.7 ? pick(['.js', '.json', '.glsl', '.md', '.JS']) : pick(EXTS));
  const p = (r() < 0.75 ? 'film/' : pick(PREFIXES)) + [...folders, name].join('/');
  const size = pick([0, 1, 100, 2047, 2048, 4095, 4096, 4097, 5000]);
  const unit = r() < 0.3 ? 'é' : r() < 0.1 ? '😀' : 'a';
  let content = unit.repeat(Math.max(0, Math.floor(size / Buffer.byteLength(unit))));
  if (r() < 0.05) content += '\u0000';
  if (r() < 0.05) content = content.slice(0, -1) + '\ud800';
  return { path: p, content };
}

/** A runner that drives the REAL write_file tool, with the worker's REAL hooks, for a scripted list of writes. */
class FuzzRunner implements Runner {
  results: { path: string; content: string; reply: string; isError: boolean }[] = [];
  constructor(private readonly writes: { path: string; content: string }[]) {}
  async runTurn(input: RunTurnInput, hooks: TurnHooks): Promise<RunTurnResult> {
    const ctx: TurnContext = {
      projectId: input.projectId, creatorId: input.creatorId, turnId: input.turnId, workspaceDir: input.workspaceDir, signal: input.signal,
      tools: { renderer: new StandInRenderer(), voice: new StandInVoice(), viewer: new StandInViewer(), balanceOf: async () => 100 * CREDIT },
      lowCreditsThresholdMicroCredits: 0,
      onSavePoint: (l) => hooks.onSavePoint(l), onToolOutput: (o) => hooks.onToolOutput(o),
      restoredFinal: input.restoredFinal ?? null,
      ...(hooks.checkWrite ? { checkWrite: (p: string, b: number) => hooks.checkWrite!(p, b) } : {}),
    };
    const server = turnServer(ctx, newTurnState());
    const handler = (server.instance as unknown as { _registeredTools: Record<string, { handler: (a: unknown, extra: unknown) => Promise<{ content: { type: string; text?: string }[]; isError?: boolean }> }> })._registeredTools.write_file.handler;
    for (const w of this.writes) {
      const r = await handler(w, {});
      this.results.push({ ...w, reply: r.content.filter((b) => b.type === 'text').map((b) => b.text).join('\n'), isError: r.isError === true });
    }
    return { sessionId: randomUUID(), outcome: { kind: 'question', text: 'done' }, savePoints: this.writes.length };
  }
}

describe('write_file\'s rule against the save (P2), fuzzed', () => {
  for (const seed of [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]) {
    it(`seed ${seed}: 120 random writes; every "Wrote" is in the saved version with its content, nothing else is`, async () => {
      const r = rng(seed);
      const writes = Array.from({ length: 120 }, () => randomWrite(r));
      const { creatorId, projectId } = await newProject();
      expect(await send(projectId, creatorId, { kind: 'idea', text: 'Fuzz', wants: 'intermediate' })).toMatchObject({ ok: true });
      const runner = new FuzzRunner(writes);
      expect(await workerFor(runner).runOnce()).toMatchObject({ outcome: 'question' });
      // What the agent was told: the last "Wrote" of each path is its content.
      const told = new Map<string, string>();
      for (const x of runner.results) {
        const m = /^Wrote (\S+) \((\d+) bytes\)/.exec(x.reply);
        if (!m) { expect(x.isError, `${x.path}: ${x.reply.slice(0, 200)}`).toBe(true); continue; }
        expect(m[1].startsWith('film/'), x.path).toBe(true);
        told.set(m[1].slice('film/'.length), sha(Buffer.from(x.content, 'utf8')));
      }
      const v = (await t.pool.query(`select manifest from project_code_versions where project_id = $1 order by version desc limit 1`, [projectId])).rows[0];
      const kept = new Map<string, string>(((v?.manifest ?? []) as { path: string; sha256: string; role: string }[]).filter((f) => f.role === 'code').map((f) => [f.path, f.sha256]));
      const skipped = (await t.pool.query(`select count(*)::int as n from project_turns where project_id = $1`, [projectId])).rows[0].n;
      const wrote = runner.results.filter((x) => x.reply.startsWith('Wrote')).length;
      console.log(`[verify] seed ${seed}: ${wrote} Wrote, ${runner.results.length - wrote} refused; kept ${kept.size} files; turns ${skipped}`);
      expect(Object.fromEntries([...kept].sort())).toEqual(Object.fromEntries([...told].sort()));
    }, 120_000);
  }
});

void purchaseCredits;
