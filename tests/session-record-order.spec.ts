// Chaos finding 2 (tests/chaos/findings.ts, db-unreachable): after the database was unreachable a project resumed from a
// conversation record with entries MISSING and the agent made the video without the creator's idea. What must hold:
//   - batches of the record are written in the order given; a batch the database could not take is kept and written
//     later, in order (never a record with a hole), and the SDK's retry of it is not written twice;
//   - what cannot be written by the end of the turn is given up, the record marked incomplete and the team told, so it
//     is not resumed from as if whole;
//   - a record with a hole (whatever made it) is refused on load and is not resumable (the recap instead, REQ-TECH-75);
//   - a turn that died after the record grew only by entries before the creator's message does not count the message
//     as delivered (the next turn is given it again);
//   - real Agent SDK transcripts (the real SDK, a scripted model) pass the continuity check: no false alarms.
// Drops are made deterministically with a TCP proxy in front of Postgres (tests/chaos/lib/dbproxy.ts, used as it is).
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { balance, CreditsCharger } from '../lib/credits';
import { createGateway, type Gateway } from '../lib/gateway';
import { createProject, LocalDirProjectStore, PostgresSessionRecordStore, ProjectWorker, sendInput } from '../lib/projects';
import { recordGap, RecordIncomplete, sessionResumable } from '../lib/projects/sessions';
import { createSdkRunner, StandInRenderer, StandInViewer, StandInVoice } from '../lib/runner';
import { DbProxy } from './chaos/lib/dbproxy';
import { startUpstream, type Upstream } from './helpers/gateway';
import { createLedgerTestDb, type LedgerTestDb } from './helpers/ledger-db';
import { creatorWithCredits, PROJECT_ENV, ScriptedRunner, StandInScreener, standInFrames, tempDir } from './helpers/projects-fakes';
import { scriptModel, type ScriptedModel } from './helpers/runner-upstream';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let t: LedgerTestDb;
let proxy: DbProxy;
let viaProxy: pg.Pool;
let root: string;

beforeAll(async () => {
  t = await createLedgerTestDb('vf_record_order', { poolSize: 10 });
  const u = new URL(t.url);
  proxy = new DbProxy({ host: u.hostname, port: Number(u.port || 5432) });
  u.port = String(await proxy.listen('w'));
  viaProxy = new pg.Pool({ connectionString: u.toString(), max: 4, connectionTimeoutMillis: 1000 });
  viaProxy.on('error', () => {});
  viaProxy.on('connect', (c) => c.on('error', () => {}));
  root = tempDir('vf-record-order');
}, 60_000);

afterAll(async () => {
  await viaProxy?.end().catch(() => {});
  await proxy?.close();
  await t?.drop();
  if (root) fs.rmSync(root, { recursive: true, force: true });
});

const entry = (n: number, parent: string | null) => ({ type: n === 1 ? 'user' : 'assistant', uuid: `u${n}`, parentUuid: parent, n });
async function alertsOf(projectId: string): Promise<number> {
  return (await t.pool.query(`select count(*)::int as n from alerts where kind = 'session_record_write_failed' and detail->>'projectId' = $1`, [projectId])).rows[0].n;
}

describe('the conversation\'s record is never stored or resumed with a hole', () => {
  it('a batch the database could not take is kept and written later, IN ORDER, before the batches after it; the SDK\'s retry of it is not written twice; nothing is marked', async () => {
    const { creatorId } = await creatorWithCredits(t.pool, 1);
    const { projectId } = await createProject(t.pool, { creatorId });
    const store = new PostgresSessionRecordStore(viaProxy, { appendWaitMs: 200, retryFirstMs: 50, retryMaxMs: 200 });
    await store.append(projectId, 's', [entry(1, null)]);
    proxy.set({ kind: 'refuse' }, 'w');
    const b2 = [entry(2, 'u1')];
    await expect(store.append(projectId, 's', b2)).rejects.toThrow(/kept and will be written/);
    await expect(store.append(projectId, 's', b2)).rejects.toThrow(); // the SDK tries the same batch again
    await expect(store.append(projectId, 's', [entry(3, 'u2')])).rejects.toThrow();
    expect(store.pending(projectId)).toBe(2);
    proxy.set(null, 'w');
    expect(await store.flush(projectId, 10_000)).toBe(true);
    expect(await store.load(projectId, 's')).toEqual([entry(1, null), entry(2, 'u1'), entry(3, 'u2')]);
    expect((await t.pool.query(`select incomplete from project_sessions where project_id = $1`, [projectId])).rows[0].incomplete).toBe(false);
    expect(await alertsOf(projectId)).toBe(0);
    expect(await sessionResumable(t.pool, store, projectId, 's')).toEqual({ resumable: true });
  });

  it('what is still unwritten at the end of the turn is given up: the record is marked incomplete, the team told, it is not resumable, and the given-up batches are never written later', async () => {
    const { creatorId } = await creatorWithCredits(t.pool, 1);
    const { projectId } = await createProject(t.pool, { creatorId });
    const store = new PostgresSessionRecordStore(viaProxy, { appendWaitMs: 100, retryFirstMs: 100, retryMaxMs: 200 });
    await store.append(projectId, 's', [entry(1, null)]);
    proxy.set({ kind: 'refuse' }, 'w');
    await expect(store.append(projectId, 's', [entry(2, 'u1')])).rejects.toThrow();
    // the database comes back while the mark is being retried
    setTimeout(() => proxy.set(null, 'w'), 600);
    expect(await store.flush(projectId, 300)).toBe(false);
    await sleep(800);
    expect(await store.load(projectId, 's')).toEqual([entry(1, null)]);
    expect((await t.pool.query(`select incomplete from project_sessions where project_id = $1`, [projectId])).rows[0].incomplete).toBe(true);
    expect(await alertsOf(projectId)).toBe(1);
    expect(await sessionResumable(t.pool, store, projectId, 's')).toMatchObject({ resumable: false });
  });

  it('a lost lease drops the unwritten batches without writing them (another worker owns the record now)', async () => {
    const { creatorId } = await creatorWithCredits(t.pool, 1);
    const { projectId } = await createProject(t.pool, { creatorId });
    const store = new PostgresSessionRecordStore(viaProxy, { appendWaitMs: 100, retryFirstMs: 50, retryMaxMs: 100 });
    await store.append(projectId, 's', [entry(1, null)]);
    proxy.set({ kind: 'refuse' }, 'w');
    await expect(store.append(projectId, 's', [entry(2, 'u1')])).rejects.toThrow();
    store.drop(projectId, 'the lease was lost');
    proxy.set(null, 'w');
    await sleep(400);
    expect(await store.load(projectId, 's')).toEqual([entry(1, null)]);
    expect(store.pending(projectId)).toBe(0);
  });

  it('after a drop, a new turn\'s batches of the same project are written (the queue removes batches by identity, not by position)', async () => {
    const { creatorId } = await creatorWithCredits(t.pool, 1);
    const { projectId } = await createProject(t.pool, { creatorId });
    const store = new PostgresSessionRecordStore(viaProxy, { appendWaitMs: 100, retryFirstMs: 50, retryMaxMs: 100 });
    proxy.set({ kind: 'refuse' }, 'w');
    await expect(store.append(projectId, 'old', [entry(1, null)])).rejects.toThrow();
    store.drop(projectId, 'the lease was lost');
    proxy.set(null, 'w');
    await store.append(projectId, 'new', [entry(1, null)]);
    await store.append(projectId, 'new', [entry(2, 'u1')]);
    expect(await store.load(projectId, 'new')).toEqual([entry(1, null), entry(2, 'u1')]);
    expect(await store.load(projectId, 'old')).toBeNull();
  });

  it('a record with a hole (what the old code could store) is refused on load and is not resumable', async () => {
    const { creatorId } = await creatorWithCredits(t.pool, 1);
    const { projectId } = await createProject(t.pool, { creatorId });
    await t.pool.query(`insert into project_sessions (project_id, session_id) values ($1, 'h')`, [projectId]);
    for (const e of [entry(1, null), entry(3, 'u2')]) {
      await t.pool.query(`insert into project_session_entries (project_id, session_id, entry_uuid, entry) values ($1, 'h', $2, $3::jsonb)`, [projectId, e.uuid, JSON.stringify(e)]);
    }
    const store = new PostgresSessionRecordStore(t.pool);
    await expect(store.load(projectId, 'h')).rejects.toBeInstanceOf(RecordIncomplete);
    const r = await sessionResumable(t.pool, store, projectId, 'h');
    expect(r).toMatchObject({ resumable: false });
    expect((r as { why: string }).why).toMatch(/hole/);
    expect(recordGap([entry(1, null), entry(2, 'u1'), { type: 'title', title: 'no uuid' }, entry(3, 'u2')])).toBeNull();
  });

  it('a batch the database refuses for good (a trigger, a data error) is given up at once and raised; the batches after it go on', async () => {
    const { creatorId } = await creatorWithCredits(t.pool, 1);
    const { projectId } = await createProject(t.pool, { creatorId });
    const store = new PostgresSessionRecordStore(t.pool, { appendWaitMs: 2000 });
    await expect(store.append(projectId, 's', [{ type: 'user', uuid: 'z', text: 'bad \u0000 byte' }])).rejects.toBeTruthy();
    await store.append(projectId, 's', [entry(2, null)]);
    expect(await store.load(projectId, 's')).toEqual([entry(2, null)]);
    expect(await alertsOf(projectId)).toBe(1);
    expect((await t.pool.query(`select incomplete from project_sessions where project_id = $1`, [projectId])).rows[0].incomplete).toBe(true);
  });

  it('a turn that died after the record grew only by entries before the creator\'s message: the message is NOT taken as delivered; the next turn is given the idea again', async () => {
    const env = { ...PROJECT_ENV, PROJECT_LEASE_MS: '300' };
    const store = new LocalDirProjectStore(path.join(root, 'store1'));
    const sessions = new PostgresSessionRecordStore(t.pool);
    const { creatorId } = await creatorWithCredits(t.pool, 10);
    const { projectId } = await createProject(t.pool, { creatorId });
    expect(await sendInput({ db: t.pool, store, screener: new StandInScreener(t.pool), env }, { projectId, creatorId, input: { kind: 'idea', text: 'a heron at dusk', wants: 'video' } })).toMatchObject({ ok: true });
    // The first worker claims the turn and dies (it never renews its lease, never ends the turn) after the record grew
    // only by an entry the SDK writes before the creator's message (streamed input: a queue operation).
    const w1 = new ProjectWorker({ pool: t.pool, store, runner: new ScriptedRunner(t.pool, sessions, env), sessions, workRoot: path.join(root, 'w1'), workerId: 'w1', frames: standInFrames, env });
    const claimed = await (w1 as unknown as { claim: () => Promise<{ claim: { projectId: string } }> }).claim();
    expect(claimed.claim.projectId).toBe(projectId);
    await sessions.append(projectId, 'dead-session', [{ type: 'queue-operation', operation: 'enqueue' }]);
    await sleep(500); // the lease (300 ms) runs out
    // The next worker takes it up: the crashed turn is closed, and the input is given again (not a bare resume).
    const next = new ScriptedRunner(t.pool, sessions, env);
    let given: unknown = null;
    next.then(async (c) => { given = c.input; return { kind: 'question', text: 'which heron?' }; });
    const w2 = new ProjectWorker({ pool: t.pool, store, runner: next, sessions, workRoot: path.join(root, 'w2'), workerId: 'w2', frames: standInFrames, env });
    const r = await w2.runOnce();
    expect(r).toMatchObject({ ran: true, outcome: 'question' });
    expect(r.ran && r.crashed.length).toBe(1);
    expect((given as { input: unknown }).input).toMatchObject({ kind: 'idea', text: 'a heron at dusk' });
  });
});

describe('real Agent SDK transcripts pass the continuity check (no false alarms), and the creator\'s message is a `user` entry', () => {
  let up: Upstream;
  let gw: Gateway;
  let model: ScriptedModel;
  const MODEL = 'claude-haiku-5-5';
  beforeAll(async () => {
    up = await startUpstream();
    model = scriptModel(up, MODEL);
    gw = createGateway({ upstreamBaseUrl: up.url, providerApiKey: 'sk-ant-record-order-test', charger: new CreditsCharger(t.pool, { env: PROJECT_ENV }) });
    await gw.listen(0, '127.0.0.1');
  });
  afterAll(async () => { await gw?.close(); await up?.close(); });

  it('two turns of one conversation (the second resumed from the stored record): every parent is in the record before its child', async () => {
    const env = { ...PROJECT_ENV, PROJECT_LEASE_MS: '20000' };
    const store = new LocalDirProjectStore(path.join(root, 'store2'));
    const sessions = new PostgresSessionRecordStore(t.pool);
    fs.mkdirSync(path.join(root, 'scratch'), { recursive: true });
    const runner = createSdkRunner({
      gateway: gw, sessions,
      tools: { renderer: new StandInRenderer(), voice: new StandInVoice(), viewer: new StandInViewer(), balanceOf: (c) => balance(t.pool, c) },
      settings: { AGENT_MODEL: MODEL, LOW_CREDITS_THRESHOLD: '0', AGENT_MAX_TURNS: '20' }, scratchDir: path.join(root, 'scratch'), baseEnv: { PATH: process.env.PATH, LANG: 'C.UTF-8' },
    });
    const worker = new ProjectWorker({ pool: t.pool, store, runner, sessions, workRoot: path.join(root, 'work'), workerId: 'real', frames: standInFrames, env });
    const screener = new StandInScreener(t.pool);
    const { creatorId } = await creatorWithCredits(t.pool, 40);
    const { projectId } = await createProject(t.pool, { creatorId });
    const ask = (q: string) => ({ tools: [{ name: 'ask_creator', input: { question: q } }] });
    expect(await sendInput({ db: t.pool, store, screener, env }, { projectId, creatorId, input: { kind: 'idea', text: 'A heron fishing at dusk', wants: 'video' } })).toMatchObject({ ok: true });
    model.push({ tools: [{ name: 'write_file', input: { path: 'film/film.js', content: '// heron' } }] }, ask('Calm or wild water?'));
    expect(await worker.runOnce()).toMatchObject({ outcome: 'question' });
    await gw.settled();
    expect(await sendInput({ db: t.pool, store, screener, env }, { projectId, creatorId, input: { kind: 'answer', text: 'Calm.', wants: 'video' } })).toMatchObject({ ok: true });
    model.push(ask('Morning or dusk light?'));
    expect(await worker.runOnce()).toMatchObject({ outcome: 'question' });
    await gw.settled();
    const { rows } = await t.pool.query(`select session_id, entry from project_session_entries where project_id = $1 order by seq`, [projectId]);
    expect(rows.length).toBeGreaterThan(4);
    const sessionIds = [...new Set(rows.map((r) => r.session_id))];
    expect(sessionIds).toHaveLength(1);
    const entries = rows.map((r) => r.entry);
    expect(entries.filter((e: { parentUuid?: unknown }) => typeof e.parentUuid === 'string').length).toBeGreaterThan(2);
    expect(recordGap(entries)).toBeNull();
    expect(await sessionResumable(t.pool, sessions, projectId, sessionIds[0])).toEqual({ resumable: true });
    // the creator's idea is in an entry of type `user` (what the worker's "delivered" rule looks for)
    expect(entries.some((e: { type?: string }) => e.type === 'user' && JSON.stringify(e).includes('A heron fishing at dusk'))).toBe(true);
    const types = [...new Set(entries.map((e: { type?: string }) => e.type))];
    console.log(`entry types in a real transcript: ${types.join(', ')}; the first: ${entries.slice(0, 3).map((e: { type?: string }) => e.type).join(', ')}`);
    void randomUUID;
  }, 180_000);
});
