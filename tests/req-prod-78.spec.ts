// REQ-PROD-78 (docs/RTM.md): after a creator deletes a project it is not listed and every route and signed link refuses
// it as not found, for its creator and for another; its files, conversation, code and charges are still in storage and
// the database; a project being worked on is stopped first; another creator cannot delete it; with the switch on, the
// files, conversation and code are gone and the charge records remain.
//
// Three parts:
//   1. lib/projects on the LOCAL store (a folder), every read, write and link of the library, the worker, the database's
//      guards and the creators' row-level security;
//   2. the same marking and removal on the REAL Supabase bucket (a test bucket of its own, removed afterwards), SKIPPED
//      unless SUPABASE_REMOTE_TESTS=1; the rows are in the local test Postgres either way. Load only the SUPABASE_* lines:
//        (set -a; . <(grep '^SUPABASE_' .env); set +a; SUPABASE_REMOTE_TESTS=1 npx vitest run tests/req-prod-78.spec.ts)
//   3. the web app (built, in Chrome, the worker in --dry mode): the delete button with its confirmation, and every
//      route, page and signed link of the app answering not found afterwards, for the creator and for another.
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { balance, projectReport } from '../lib/credits';
import {
  addReference, codeVersions, conversation, createProject, currentStep, deleteProject, listProjects, LocalLinkSigner, openLocalLink,
  projectState, ProjectsError, readReference, readVideo, referenceLink, remakeableVersions, removeDeletedProjectsContent,
  removeProjectContent, removeProjectFiles, requestRemake, requestStop, sendInput, SupabaseProjectStore, videoLink,
  type DeleteDeps, type MediaLinkSigner, type ProjectStore, type Runner, type RunTurnInput, type RunTurnResult,
} from '../lib/projects';
import { PROJECT_ENV, creatorWithCredits, projectEnv, projectWorld, solidPng, standInShrinker, type ProjectWorld } from './helpers/projects-fakes';
import { workedProject, type WorkedProject } from './helpers/projects-on-store';
import { pageFetch, startProject, startWebApp, waitStatus, type WebApp } from './helpers/web-app';

const ON = process.env.SUPABASE_REMOTE_TESTS === '1';
const SWITCH_ON = projectEnv({ PROJECT_DELETE_REMOVES_CONTENT: '1' });
const SWITCH_OFF = projectEnv({});
const LINK_ENV = projectEnv({ MEDIA_LINK_SECONDS: '300' });

/** Every reader and writer of lib/projects a creator reaches, run for one creator against one project: each outcome. */
async function everyRoute(w: ProjectWorld, store: ProjectStore, links: MediaLinkSigner, p: { projectId: string; referenceId: string; videoId: string }, creatorId: string) {
  const db = w.t.pool;
  const ids = { projectId: p.projectId, creatorId };
  const calls: Record<string, () => Promise<unknown>> = {
    projectState: () => projectState(db, ids),
    conversation: () => conversation(db, ids),
    codeVersions: () => codeVersions(db, ids),
    currentStep: () => currentStep(db, ids),
    remakeableVersions: () => remakeableVersions(db, ids),
    readVideo: () => readVideo({ db, store }, { ...ids, fileId: p.videoId }),
    readReference: () => readReference({ db, store }, { ...ids, referenceId: p.referenceId }),
    videoLink: () => videoLink({ db, links, env: LINK_ENV }, { ...ids, fileId: p.videoId }),
    referenceLink: () => referenceLink({ db, links, env: LINK_ENV }, { ...ids, referenceId: p.referenceId }),
    send: () => sendInput({ db, store, screener: w.screener, env: PROJECT_ENV }, { ...ids, input: { kind: 'notes', text: 'more', wants: 'video' } }),
    resume: () => sendInput({ db, store, screener: w.screener, env: PROJECT_ENV }, { ...ids, input: { kind: 'resume' } }),
    remake: () => requestRemake({ db }, { ...ids, version: 1 }),
    stop: () => requestStop(db, ids),
    addReference: () => addReference({ db, store, shrinker: standInShrinker, env: PROJECT_ENV }, { ...ids, bytes: solidPng(20, 20) }),
    delete: () => deleteProject({ db, store, env: SWITCH_OFF }, { ...ids, deletedBy: randomUUID() }),
  };
  const out: Record<string, string> = {};
  for (const [name, f] of Object.entries(calls)) {
    try {
      await f();
      out[name] = 'answered';
    } catch (e) {
      out[name] = e instanceof ProjectsError ? e.code : `threw ${(e as Error)?.message}`;
    }
  }
  return out;
}
const ALL_NOT_FOUND = (o: Record<string, string>) => Object.fromEntries(Object.keys(o).map((k) => [k, 'not_found']));

/** What the database holds of a project: per table, the count of its rows and a digest of their content. */
async function holdings(db: pg.Pool, projectId: string) {
  const one = async (sql: string) => (await db.query(sql, [projectId])).rows[0];
  return {
    entries: await one(`select count(*)::int as n, coalesce(sum(micro_credits), 0)::bigint::text as sum, coalesce(sum(provider_cost_usd_micros), 0)::bigint::text as usd from credit_entries where project_id = $1`),
    inputs: await one(`select count(*)::int as n, md5(string_agg(payload::text || coalesce(refusal_reason, ''), '|' order by created_at)) as h from project_inputs where project_id = $1`),
    turns: await one(`select count(*)::int as n, md5(string_agg(coalesce(outcome_detail::text, '') || coalesce(internal_reason, ''), '|' order by started_at)) as h,
                             coalesce(sum(cost_usd_micros), 0)::bigint::text as usd, coalesce(sum(micro_credits), 0)::bigint::text as mc from project_turns where project_id = $1`),
    versions: await one(`select count(*)::int as n from project_code_versions where project_id = $1`),
    sessions: await one(`select count(*)::int as n from project_sessions where project_id = $1`),
    record: await one(`select count(*)::int as n from project_session_entries where project_id = $1`),
    files: await one(`select count(*)::int as n, count(*) filter (where deleted_at is null)::int as live, count(*) filter (where render_request is not null)::int as with_request from project_files where project_id = $1`),
    links: await one(`select count(*)::int as n from project_media_links where project_id = $1`),
    stops: await one(`select count(*)::int as n from project_stop_requests where project_id = $1`),
  };
}

/** A runner that charges, writes the film, and waits to be stopped (as a long agent turn would). */
function waitingRunner(w: ProjectWorld, o: { ignoreAbortMs?: number } = {}): Runner & { started: boolean } {
  const r = {
    started: false,
    async runTurn(input: RunTurnInput): Promise<RunTurnResult> {
      const sessionId = input.sessionId ?? randomUUID();
      fs.mkdirSync(path.join(input.workspaceDir, 'film'), { recursive: true });
      fs.writeFileSync(path.join(input.workspaceDir, 'film', 'film.js'), `// ${input.turnId}`);
      await w.sessions.append(input.projectId, sessionId, [{ type: 'assistant', uuid: randomUUID(), message: { role: 'assistant', content: [{ type: 'text', text: 'working' }] } }]);
      const { charge } = await import('../lib/credits');
      await charge(w.t.pool, { creatorId: input.creatorId, projectId: input.projectId, kind: 'model', providerCostUsdMicros: 1500, idempotencyKey: `m-${input.turnId}` }, { env: PROJECT_ENV });
      r.started = true;
      await new Promise<void>((resolve) => { if (input.signal.aborted) resolve(); else input.signal.addEventListener('abort', () => resolve(), { once: true }); });
      if (o.ignoreAbortMs) await new Promise((x) => setTimeout(x, o.ignoreAbortMs));
      return { sessionId, outcome: { kind: 'failed', reason: 'aborted', ours: true }, savePoints: 0 };
    },
  };
  return r;
}
const until = async (f: () => Promise<boolean> | boolean, ms = 15_000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await f()) return; await new Promise((r) => setTimeout(r, 25)); }
  throw new Error('timed out');
};

/** The same steps on any store: the local folder here, the real bucket in part 2. */
function deletionOnStore(label: string, enabled: boolean, makeStore: () => Promise<{ store: ProjectStore; links: MediaLinkSigner; cleanup: () => Promise<void>; fetchLink?: (url: string) => Promise<number> }>) {
  describe.skipIf(!enabled)(label, () => {
    let w: ProjectWorld;
    let store: ProjectStore;
    let links: MediaLinkSigner;
    let cleanup: () => Promise<void> = async () => {};
    let fetchLink: ((url: string) => Promise<number>) | undefined;
    beforeAll(async () => {
      w = await projectWorld(`prod78${label.length}`);
      ({ store, links, cleanup, fetchLink } = await makeStore());
    }, 120_000);
    afterAll(async () => { await cleanup().catch(() => {}); await w?.drop(); });

    let marked: WorkedProject;

    it('another creator cannot delete it: not found, and nothing is marked', async () => {
      marked = await workedProject(w, store);
      await expect(deleteProject({ db: w.t.pool, store, env: SWITCH_OFF }, { projectId: marked.projectId, creatorId: marked.otherCreatorId, deletedBy: randomUUID() }))
        .rejects.toMatchObject({ code: 'not_found' });
      expect((await w.t.pool.query(`select deleted_at from projects where id = $1`, [marked.projectId])).rows[0].deleted_at).toBeNull();
    });

    it('deleting marks it (when, by whom): not listed; every read, send, re-make, stop, link and delete refuses it as not found, for its creator and for another', async () => {
      const p = { projectId: marked.projectId, referenceId: marked.referenceId, videoId: marked.video.id };
      // Before: the creator reaches everything; the other creator nothing.
      const before = await everyRoute(w, store, links, p, marked.creatorId);
      expect(before.projectState).toBe('answered');
      expect(before.videoLink).toBe('answered');
      expect(await everyRoute(w, store, links, p, marked.otherCreatorId)).toEqual(ALL_NOT_FOUND(before));
      // (the creator's `send` above queued work and `stop` took it off the queue again, `delete` deleted it: start over)
      expect(before.delete).toBe('answered');
      const row = (await w.t.pool.query(`select deleted_at, deleted_by from projects where id = $1`, [p.projectId])).rows[0];
      expect(row.deleted_at).toBeInstanceOf(Date);
      expect(row.deleted_by).toMatch(/^[0-9a-f-]{36}$/);

      expect((await listProjects(w.t.pool, { creatorId: marked.creatorId })).map((x) => x.id)).not.toContain(p.projectId);
      for (const who of [marked.creatorId, marked.otherCreatorId]) {
        const after = await everyRoute(w, store, links, p, who);
        expect({ who, after }).toEqual({ who, after: ALL_NOT_FOUND(after) });
      }
    });

    it('nothing is removed while the switch is off: its files, conversation, code versions and charges are all kept', async () => {
      const h = await holdings(w.t.pool, marked.projectId);
      expect(h.versions.n).toBeGreaterThan(0);
      expect(h.record.n).toBeGreaterThan(0);
      expect(h.inputs.n).toBeGreaterThan(0);
      expect(h.entries.n).toBeGreaterThan(0);
      expect(h.files.live).toBeGreaterThan(0);
      // every recorded object is still in storage
      const live = (await w.t.pool.query(`select storage_key from project_files where project_id = $1 and deleted_at is null`, [marked.projectId])).rows;
      for (const r of live) expect(await store.has(r.storage_key), r.storage_key).toBe(true);
      // the payload as the creator sent it
      expect((await w.t.pool.query(`select payload->>'text' as t from project_inputs where project_id = $1 and kind = 'idea'`, [marked.projectId])).rows[0].t).toBe('a heron at dawn');
    });

    it('a link signed before the deletion: no new one is signed; on the local store the app refuses it; with removal its object is gone', async () => {
      // (the route-level refusal of the local link is in part 3; here: the object, which removal takes away)
      const w2 = await workedProject(w, store);
      const link = await videoLink({ db: w.t.pool, links, env: LINK_ENV }, { projectId: w2.projectId, creatorId: w2.creatorId, fileId: w2.video.id });
      const r = await deleteProject({ db: w.t.pool, store, env: SWITCH_ON }, { projectId: w2.projectId, creatorId: w2.creatorId, deletedBy: randomUUID() });
      expect(r).toEqual({ ok: true, stopped: null, stopEnded: true, removal: 'done' });
      expect(await store.has(w2.video.storage_key)).toBe(false);
      if (fetchLink) expect(await fetchLink(link.url)).not.toBe(200);
    });

    it('with the switch on: the files, the conversation and the code are gone; the charge records and the team\'s figures remain; safe to repeat', async () => {
      const p = await workedProject(w, store);
      const reportBefore = await projectReport(w.t.pool, p.projectId, { creatorId: p.creatorId });
      const balBefore = await balance(w.t.pool, p.creatorId);
      const before = await holdings(w.t.pool, p.projectId);
      expect((await store.list(`projects/${p.projectId}`)).length).toBeGreaterThan(0);

      const r = await deleteProject({ db: w.t.pool, store, env: SWITCH_ON }, { projectId: p.projectId, creatorId: p.creatorId, deletedBy: randomUUID() });
      expect(r.removal).toBe('done');
      expect(await store.list(`projects/${p.projectId}`)).toEqual([]);
      const after = await holdings(w.t.pool, p.projectId);
      // gone: the code versions and the conversation's record
      expect({ versions: after.versions.n, sessions: after.sessions.n, record: after.record.n }).toEqual({ versions: 0, sessions: 0, record: 0 });
      // emptied: what the creator sent and what they were shown; every file marked removed, no render request
      const inputs = (await w.t.pool.query(`select kind, payload, refusal_reason, screening from project_inputs where project_id = $1`, [p.projectId])).rows;
      expect(inputs.every((i) => JSON.stringify(i.payload) === '{}')).toBe(true);
      const turns = (await w.t.pool.query(`select outcome, outcome_detail, internal_reason, cost_usd_micros from project_turns where project_id = $1`, [p.projectId])).rows;
      expect(turns.every((t) => JSON.stringify(t.outcome_detail) === '{}' && t.internal_reason === null)).toBe(true);
      expect(turns.map((t) => t.outcome)).toEqual(['video']); // the outcome stays: it is part of what was charged for
      expect(after.files).toMatchObject({ n: before.files.n, live: 0, with_request: 0 });
      expect((await w.t.pool.query(`select count(*)::int as n from project_files where project_id = $1 and purged_at is null`, [p.projectId])).rows[0].n).toBe(0);
      const proj = (await w.t.pool.query(`select title, session_id, deleted_at, content_removed_at from projects where id = $1`, [p.projectId])).rows[0];
      expect(proj).toMatchObject({ title: null, session_id: null });
      expect(proj.content_removed_at).toBeInstanceOf(Date);
      // kept: every charge (count, credits, provider cost), the turns' costs, the links counted, the report and the balance
      expect(after.entries).toEqual(before.entries);
      expect({ n: after.turns.n, usd: after.turns.usd, mc: after.turns.mc }).toEqual({ n: before.turns.n, usd: before.turns.usd, mc: before.turns.mc });
      expect(after.links).toEqual(before.links);
      expect(await projectReport(w.t.pool, p.projectId, { creatorId: p.creatorId })).toEqual(reportBefore);
      expect(await balance(w.t.pool, p.creatorId)).toBe(balBefore);
      // and it still refuses everyone
      expect(await everyRoute(w, store, links, { projectId: p.projectId, referenceId: p.referenceId, videoId: p.video.id }, p.creatorId)).toEqual(ALL_NOT_FOUND({ projectState: '', conversation: '', codeVersions: '', currentStep: '', remakeableVersions: '', readVideo: '', readReference: '', videoLink: '', referenceLink: '', send: '', resume: '', remake: '', stop: '', addReference: '', delete: '' }));

      // Safe to repeat: nothing more is done.
      const again = await holdings(w.t.pool, p.projectId);
      expect(await removeProjectContent({ db: w.t.pool, store }, p.projectId)).toBe('done');
      expect(await holdings(w.t.pool, p.projectId)).toEqual(again);
    });

    it('removal resumes after a crash half-way (storage removed, the rows not; or the rows\' transaction cut): the later job finishes it once', async () => {
      // Crash after the storage step: marked with the switch off, then only the objects removed.
      const a = await workedProject(w, store);
      await deleteProject({ db: w.t.pool, store, env: SWITCH_OFF }, { projectId: a.projectId, creatorId: a.creatorId, deletedBy: randomUUID() });
      await removeProjectFiles(store, a.projectId);
      // Crash inside the rows' transaction: everything of it is rolled back.
      const b = await workedProject(w, store);
      await deleteProject({ db: w.t.pool, store, env: SWITCH_OFF }, { projectId: b.projectId, creatorId: b.creatorId, deletedBy: randomUUID() });
      const beforeB = await holdings(w.t.pool, b.projectId);
      const cut = cuttingPool(w.t.url, /update public\.project_files/);
      try {
        await expect(removeProjectContent({ db: cut, store }, b.projectId)).rejects.toThrow(/cut half-way/);
      } finally {
        await cut.end();
      }
      expect(await holdings(w.t.pool, b.projectId)).toEqual(beforeB); // nothing of the rows' step was kept
      expect((await w.t.pool.query(`select content_removed_at from projects where id = $1`, [b.projectId])).rows[0].content_removed_at).toBeNull();
      // The later job (not scheduled) finishes both, and a second run finds nothing to do.
      const job = await removeDeletedProjectsContent({ db: w.t.pool, store });
      expect(job.failed).toEqual([]);
      expect(job.done).toEqual(expect.arrayContaining([a.projectId, b.projectId]));
      for (const id of [a.projectId, b.projectId]) {
        expect(await store.list(`projects/${id}`)).toEqual([]);
        expect((await holdings(w.t.pool, id)).versions.n).toBe(0);
      }
      const second = await removeDeletedProjectsContent({ db: w.t.pool, store });
      expect(second.done).not.toContain(a.projectId);
      expect(second.done).not.toContain(b.projectId);
    });
  });
}

/** A pool whose transactions fail (once) at the first statement matching `cut`: a crash inside a transaction. */
function cuttingPool(url: string, cut: RegExp): pg.Pool {
  const pool = new pg.Pool({ connectionString: url, max: 2 });
  pool.on('error', () => {});
  let done = false;
  const connect = pool.connect.bind(pool) as (cb?: unknown) => Promise<pg.PoolClient>;
  (pool as unknown as { connect: (cb?: unknown) => unknown }).connect = (cb?: unknown) => {
    if (typeof cb === 'function') return connect(cb);
    return connect().then((c) => {
      const q = c.query.bind(c) as (...a: unknown[]) => Promise<unknown>;
      (c as unknown as { query: (...a: unknown[]) => Promise<unknown> }).query = (...args: unknown[]) => {
        if (!done && typeof args[0] === 'string' && cut.test(args[0])) { done = true; return Promise.reject(new Error('cut half-way (a crash)')); }
        return q(...args);
      };
      return c;
    });
  };
  return pool;
}

// ---------------------------------------------------------------------------------------------------------------
// 1. The local store, and what does not depend on the store
// ---------------------------------------------------------------------------------------------------------------
deletionOnStore('REQ-PROD-78 with lib/projects on the local store', true, async () => {
  const dir = fs.mkdtempSync(path.join((await import('node:os')).tmpdir(), 'vf-prod78-'));
  const { LocalDirProjectStore } = await import('../lib/projects');
  const store = new LocalDirProjectStore(dir);
  const secret = randomBytes(24).toString('hex');
  const links = new LocalLinkSigner({ store, secret, base: '/api/media/file' });
  return {
    store, links,
    cleanup: async () => fs.rmSync(dir, { recursive: true, force: true }),
    // what the app's route does with a local link: open it, then serve the object if it is there
    fetchLink: async (url: string) => {
      const l = openLocalLink(secret, new URL(url, 'http://x').searchParams.get('t'));
      if (!l.ok) return 403;
      return (await store.has(l.key)) ? 200 : 404;
    },
  };
});

describe('REQ-PROD-78: stopped first, never worked on again, and closed in the database', () => {
  let w: ProjectWorld;
  beforeAll(async () => { w = await projectWorld('prod78stop'); }, 60_000);
  afterAll(async () => { await w?.drop(); });
  const deps = (env = SWITCH_OFF): DeleteDeps => ({ db: w.t.pool, store: w.store, env });

  it('a running turn is stopped first (the existing stop): it ends `stopped`, its charges stay, and the project is never claimed again', async () => {
    const { creatorId } = await creatorWithCredits(w.t.pool, 50);
    const { projectId } = await createProject(w.t.pool, { creatorId });
    expect(await w.send(projectId, creatorId, { kind: 'idea', text: 'long', wants: 'video' })).toMatchObject({ ok: true });
    const runner = waitingRunner(w);
    const worker = new (await import('../lib/projects')).ProjectWorker({
      pool: w.t.pool, store: w.store, runner, sessions: w.sessions, workRoot: path.join(w.root, 'work-stop'), workerId: 'stop-w',
      frames: (await import('./helpers/projects-fakes')).standInFrames, env: PROJECT_ENV, stopPollMs: 50,
    });
    const run = worker.runOnce();
    await until(() => runner.started);
    const spent = await holdings(w.t.pool, projectId);
    const r = await deleteProject(deps(), { projectId, creatorId, deletedBy: randomUUID() });
    expect(r).toEqual({ ok: true, stopped: 'running', stopEnded: true, removal: 'off' });
    expect(await run).toMatchObject({ outcome: 'stopped' });
    const turns = (await w.t.pool.query(`select outcome from project_turns where project_id = $1`, [projectId])).rows;
    expect(turns.map((t) => t.outcome)).toEqual(['stopped']);
    expect((await holdings(w.t.pool, projectId)).entries).toEqual(spent.entries); // nothing returned, nothing added
    expect((await w.t.pool.query(`select status from projects where id = $1`, [projectId])).rows[0].status).toBe('awaiting_input');
    expect(await w.worker().runOnce()).toEqual({ ran: false, crashed: [] });
  });

  it('queued work is taken off the queue and never claimed; a pause for credits is ended so the resume sweep never takes it', async () => {
    const { creatorId } = await creatorWithCredits(w.t.pool, 50);
    const { projectId } = await createProject(w.t.pool, { creatorId });
    await w.send(projectId, creatorId, { kind: 'idea', text: 'queued', wants: 'video' });
    expect(await deleteProject(deps(), { projectId, creatorId, deletedBy: randomUUID() })).toMatchObject({ stopped: 'queued' });
    expect(await w.worker().runOnce()).toEqual({ ran: false, crashed: [] });
    const paused = await createProject(w.t.pool, { creatorId });
    await w.send(paused.projectId, creatorId, { kind: 'idea', text: 'paused', wants: 'video' });
    await w.t.pool.query(`update projects set status = 'paused_no_credits' where id = $1`, [paused.projectId]);
    await deleteProject(deps(), { projectId: paused.projectId, creatorId, deletedBy: randomUUID() });
    expect((await w.t.pool.query(`select status from projects where id = $1`, [paused.projectId])).rows[0].status).toBe('awaiting_input');
  });

  it('a deleted project whose worker died: the next claim closes its turn as any crash and does not carry it on', async () => {
    const { creatorId } = await creatorWithCredits(w.t.pool, 50);
    const { projectId } = await createProject(w.t.pool, { creatorId });
    const s = await w.send(projectId, creatorId, { kind: 'idea', text: 'dies', wants: 'video' });
    if (!s.ok) throw new Error('not sent');
    // a worker took it and died (its turn open, its lease run out)
    await w.t.pool.query(`update projects set status = 'running', fence = 1, lease_token = gen_random_uuid(), lease_holder = 'dead', lease_expires_at = now() + interval '1 minute' where id = $1`, [projectId]);
    await w.t.pool.query(`insert into project_turns (project_id, creator_id, input_id, fence, worker, runner_input_kind, credit_mark, session_mark) values ($1, $2, $3, 1, 'dead', 'idea', 0, 0)`, [projectId, creatorId, s.inputId]);
    expect(await deleteProject({ ...deps(), stopWaitMs: 50 }, { projectId, creatorId, deletedBy: randomUUID() })).toMatchObject({ stopped: 'running', stopEnded: false, removal: 'off' });
    await w.t.pool.query(`update projects set lease_expires_at = now() - interval '1 second' where id = $1`, [projectId]);
    const r = await w.worker().runOnce();
    expect(r).toMatchObject({ ran: true, projectId, outcome: 'stopped' });
    expect((await w.t.pool.query(`select outcome from project_turns where project_id = $1`, [projectId])).rows.map((x) => x.outcome)).toEqual(['crashed']);
    expect((await w.t.pool.query(`select status from projects where id = $1`, [projectId])).rows[0].status).toBe('awaiting_input');
    expect(await w.worker().runOnce()).toEqual({ ran: false, crashed: [] });
  });

  it('with the switch on, a turn that has not ended yet leaves the removal pending (nothing removed); the later job removes it once it ended', async () => {
    const { creatorId } = await creatorWithCredits(w.t.pool, 50);
    const { projectId } = await createProject(w.t.pool, { creatorId });
    await w.send(projectId, creatorId, { kind: 'idea', text: 'slow to stop', wants: 'video' });
    const runner = waitingRunner(w, { ignoreAbortMs: 1500 });
    const worker = new (await import('../lib/projects')).ProjectWorker({
      pool: w.t.pool, store: w.store, runner, sessions: w.sessions, workRoot: path.join(w.root, 'work-slow'), workerId: 'slow-w',
      frames: (await import('./helpers/projects-fakes')).standInFrames, env: PROJECT_ENV, stopPollMs: 50,
    });
    const run = worker.runOnce();
    await until(() => runner.started);
    const r = await deleteProject({ ...deps(SWITCH_ON), stopWaitMs: 100 }, { projectId, creatorId, deletedBy: randomUUID() });
    expect(r).toMatchObject({ stopped: 'running', stopEnded: false, removal: 'pending' });
    expect((await holdings(w.t.pool, projectId)).record.n).toBeGreaterThan(0); // nothing removed
    await run;
    const job = await removeDeletedProjectsContent({ db: w.t.pool, store: w.store });
    expect(job.done).toContain(projectId);
    expect((await holdings(w.t.pool, projectId)).record.n).toBe(0);
  });

  it('the database: a deleted project cannot be queued or claimed again; its content cannot be removed without the removal named, nor a live project\'s with it', async () => {
    const { creatorId } = await creatorWithCredits(w.t.pool, 50);
    const live = await workedProject(w, w.store);
    const { projectId } = await createProject(w.t.pool, { creatorId });
    await deleteProject(deps(), { projectId, creatorId, deletedBy: randomUUID() });
    await expect(w.t.pool.query(`update projects set status = 'queued', queued_at = now(), work_input_id = null where id = $1`, [projectId])).rejects.toMatchObject({ code: '42501' });
    await expect(w.t.pool.query(`update projects set deleted_at = null, deleted_by = null where id = $1`, [projectId])).rejects.toMatchObject({ code: '42501' });
    const c = await w.t.connect();
    try {
      const tryIn = async (sql: string, setting: string | null) => {
        await c.query('begin');
        try {
          await c.query(`set local role service_role`);
          if (setting) await c.query(`select set_config('viralfarm.remove_project_content', $1, true)`, [setting]);
          await c.query(sql);
          return 'allowed';
        } catch (e) {
          return (e as { code?: string }).code;
        } finally {
          await c.query('rollback');
        }
      };
      // a live project: never, named or not
      for (const sql of [
        `delete from public.project_code_versions where project_id = '${live.projectId}'`,
        `delete from public.project_session_entries where project_id = '${live.projectId}'`,
        `delete from public.project_sessions where project_id = '${live.projectId}'`,
        `update public.project_inputs set payload = '{}'::jsonb where project_id = '${live.projectId}'`,
        `update public.project_turns set outcome_detail = '{}'::jsonb, internal_reason = null where project_id = '${live.projectId}'`,
        `update public.project_files set render_request = null, deleted_at = now() where project_id = '${live.projectId}' and kind = 'code_blob'`,
      ]) {
        expect({ sql, without: await tryIn(sql, null), named: await tryIn(sql, live.projectId) }).toEqual({ sql, without: '42501', named: '42501' });
      }
      // a deleted project: only with its removal named (and not by naming another)
      const doomed = await workedProject(w, w.store);
      await deleteProject(deps(), { projectId: doomed.projectId, creatorId: doomed.creatorId, deletedBy: randomUUID() });
      const del = `delete from public.project_code_versions where project_id = '${doomed.projectId}'`;
      expect(await tryIn(del, null)).toBe('42501');
      expect(await tryIn(del, live.projectId)).toBe('42501');
      expect(await tryIn(del, doomed.projectId)).toBe('allowed');
      // and nothing that is a charge record can go, named or not
      expect(await tryIn(`delete from public.credit_entries where project_id = '${doomed.projectId}'`, doomed.projectId)).toBe('42501');
      expect(await tryIn(`delete from public.project_turns where project_id = '${doomed.projectId}'`, doomed.projectId)).toBe('42501');
      expect(await tryIn(`update public.project_turns set cost_usd_micros = 0 where project_id = '${doomed.projectId}'`, doomed.projectId)).toBe('42501');
    } finally {
      await c.end();
    }
  });

  it('a creator reading the database directly (row-level security) sees none of a deleted project\'s rows', async () => {
    const p = await workedProject(w, w.store);
    const userId = (await w.t.pool.query(`select user_id from creators where id = $1`, [p.creatorId])).rows[0].user_id;
    const read = async () => {
      const c = await w.t.connect();
      try {
        await c.query('begin');
        await c.query(`select set_config('request.jwt.claim.sub', $1, true)`, [userId]);
        await c.query('set local role authenticated');
        const out: Record<string, number> = {};
        for (const [t, col] of [['projects', 'id'], ['project_inputs', 'project_id'], ['project_turns', 'project_id'], ['project_code_versions', 'project_id'], ['project_files', 'project_id']]) {
          out[t] = (await c.query(`select count(*)::int as n from public.${t} where ${col} = $1`, [p.projectId])).rows[0].n;
        }
        await c.query('rollback');
        return out;
      } finally {
        await c.end();
      }
    };
    const before = await read();
    expect(Object.values(before).every((n) => n > 0)).toBe(true);
    await deleteProject(deps(), { projectId: p.projectId, creatorId: p.creatorId, deletedBy: randomUUID() });
    expect(await read()).toEqual({ projects: 0, project_inputs: 0, project_turns: 0, project_code_versions: 0, project_files: 0 });
  });
});

// ---------------------------------------------------------------------------------------------------------------
// 2. The real Supabase bucket (SUPABASE_REMOTE_TESTS=1)
// ---------------------------------------------------------------------------------------------------------------
deletionOnStore('REQ-PROD-78 with lib/projects on the real Supabase bucket', ON, async () => {
  const url = (process.env.SUPABASE_URL ?? '').replace(/\/+$/, '');
  const secretKey = process.env.SUPABASE_SERVICE_ROLE_KEY ?? '';
  if (!url || !secretKey) throw new Error('SUPABASE_REMOTE_TESTS=1 needs SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY');
  const bucket = `vf-test-req78-${randomBytes(4).toString('hex')}`;
  await SupabaseProjectStore.ensurePrivateBucket({ url, secretKey, bucket }, { fileSizeLimit: 50 * 1024 * 1024 });
  const store = new SupabaseProjectStore({ url, secretKey, bucket });
  return {
    store, links: store,
    fetchLink: async (u: string) => (await fetch(u)).status,
    cleanup: async () => {
      for (;;) {
        const names = await store.listAll('');
        if (!names.length) break;
        await store.deleteMany(names);
      }
      const d = await fetch(`${url}/storage/v1/bucket/${bucket}`, { method: 'DELETE', headers: { apikey: secretKey, authorization: `Bearer ${secretKey}` } });
      if (!d.ok) throw new Error(`the test bucket was not removed: ${d.status}`);
    },
  };
});

// ---------------------------------------------------------------------------------------------------------------
// 3. The web app
// ---------------------------------------------------------------------------------------------------------------
describe('REQ-PROD-78 in the web app: the delete button, and every route, page and link refusing the project afterwards', () => {
  let h: WebApp;
  beforeAll(async () => { h = await startWebApp('prod78'); }, 600_000);
  afterAll(async () => { await h?.close(); });

  it('another creator cannot delete it; the creator deletes it after confirming; then it is not listed and everything answers not found, for both', async () => {
    const owner = await h.signedIn();
    const other = await h.signedIn();
    await h.give(owner.creatorId, 3000);
    const id = await startProject(owner.page, h, { text: 'A project to delete.', wants: 'video' });
    await waitStatus(h, id, ['awaiting_input'], 90_000);
    const view = await pageFetch(owner.page, `/api/projects/${id}`);
    expect(view.status).toBe(200);
    const videoUrl: string = view.json.video.url;
    expect((await owner.page.evaluate(async (u) => (await fetch(u, { headers: { range: 'bytes=0-0' } })).status, videoUrl))).toBe(206);

    // Another creator: not found, and nothing changes.
    const otherTry = await pageFetch(other.page, `/api/projects/${id}`, { method: 'DELETE' });
    expect(otherTry.status).toBe(404);
    expect((await h.db.pool.query(`select deleted_at from projects where id = $1`, [id])).rows[0].deleted_at).toBeNull();

    // The creator: the button asks first; cancelling keeps it.
    await owner.page.goto(`/projects/${id}`);
    await owner.page.getByRole('button', { name: 'Delete this project' }).click();
    await owner.page.getByRole('button', { name: 'Keep it' }).click();
    expect((await h.db.pool.query(`select deleted_at from projects where id = $1`, [id])).rows[0].deleted_at).toBeNull();
    await owner.page.getByRole('button', { name: 'Delete this project' }).click();
    await owner.page.getByRole('button', { name: 'Yes, delete it' }).click();
    await owner.page.waitForURL(`${h.url}/`);
    const row = (await h.db.pool.query(`select deleted_at, deleted_by from projects where id = $1`, [id])).rows[0];
    expect(row.deleted_at).toBeInstanceOf(Date);
    expect(row.deleted_by).toBe(owner.userId);
    expect(await owner.page.getByText('A project to delete.').count()).toBe(0);

    const list = await pageFetch(owner.page, '/api/projects');
    expect(list.json.projects.map((p: { id: string }) => p.id)).not.toContain(id);
    // The credits page still accounts for what it used, on one line for deleted projects, without naming it.
    const credits = await pageFetch(owner.page, '/api/credits');
    expect(credits.status).toBe(200);
    expect(JSON.stringify(credits.json)).not.toContain(id);
    expect(credits.json.spending.find((r: { id: string }) => r.id === 'deleted')).toMatchObject({ title: 'Deleted projects' });
    for (const who of [owner, other]) {
      const answers: Record<string, number> = {
        view: (await pageFetch(who.page, `/api/projects/${id}`)).status,
        send: (await pageFetch(who.page, `/api/projects/${id}/send`, { json: { kind: 'notes', text: 'more', wants: 'video' } })).status,
        remake: (await pageFetch(who.page, `/api/projects/${id}/send`, { json: { kind: 'remake', version: 1 } })).status,
        stop: (await pageFetch(who.page, `/api/projects/${id}/stop`, { json: {} })).status,
        delete: (await pageFetch(who.page, `/api/projects/${id}`, { method: 'DELETE' })).status,
        link: await who.page.evaluate(async (u) => (await fetch(u, { headers: { range: 'bytes=0-0' } })).status, videoUrl),
      };
      expect(answers).toEqual({ view: 404, send: 404, remake: 404, stop: 404, delete: 404, link: 404 });
      const page = await who.page.goto(`/projects/${id}`);
      expect(page?.status()).toBe(404);
    }
    // Kept: the video's object is still in the store (the switch is off).
    expect(fs.readdirSync(path.join(h.storeDir, 'projects', id), { recursive: true }).length).toBeGreaterThan(0);
  });
});
