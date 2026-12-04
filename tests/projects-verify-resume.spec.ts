// Verifier's attacks on the pause and the resume (lib/projects + lib/runner, REQ-PROD-63, REQ-TECH-75, 76), with the
// REAL Agent SDK runner through the REAL lib/gateway and lib/credits on Postgres; the model is the scripted upstream
// (tests/helpers/runner-upstream.ts), the renderer lib/runner's StandInRenderer charging each render through
// lib/credits' chargeUpfront (as lib/render does per block), the voice and viewer stand-ins, the screener the
// StandInScreener charging through lib/credits.
//
//   1. A final rendered and paid for, then a pause for credits before it is delivered: is the paid render kept for
//      the resume, or must the creator pay for it again?
//   2. A conversation's record cut short after the agent's last tool call (its tool result lost): what does the SDK
//      send on resume? A tool_use with no tool_result is refused by the real Messages API (400).
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { CreditsCharger, balance, chargeUpfront, purchaseCredits } from '../lib/credits';
import { createGateway, type Gateway } from '../lib/gateway';
import { createProject, projectState, sendInput, LocalDirProjectStore, PostgresSessionRecordStore, ProjectWorker, type SendInput } from '../lib/projects';
import { createSdkRunner, StandInRenderer, StandInViewer, StandInVoice } from '../lib/runner';
import { startUpstream, type Upstream } from './helpers/gateway';
import { scriptModel, lastToolResults, type ModelRequest, type ScriptedModel } from './helpers/runner-upstream';
import { createLedgerTestDb, type LedgerTestDb } from './helpers/ledger-db';
import { creatorWithCredits, standInFrames, tempDir, StandInScreener, PROJECT_ENV, CREDIT } from './helpers/projects-fakes';

const MODEL = 'claude-haiku-5-5';
const RENDER_USD = 1_000;

let t: LedgerTestDb;
let up: Upstream;
let gw: Gateway;
let model: ScriptedModel;
let store: LocalDirProjectStore;
let worker: ProjectWorker;
let root: string;
let screener: StandInScreener;
let renderCharges = 0;
const env = { ...PROJECT_ENV, PROJECT_LEASE_MS: '20000' };
const settings = { AGENT_MODEL: MODEL, LOW_CREDITS_THRESHOLD: '0', AGENT_MAX_TURNS: '20' };

beforeAll(async () => {
  t = await createLedgerTestDb('vprr_resume', { poolSize: 10 });
  up = await startUpstream();
  model = scriptModel(up, MODEL);
  root = tempDir('vprr-resume');
  gw = createGateway({ upstreamBaseUrl: up.url, providerApiKey: 'sk-ant-verify-test-key', charger: new CreditsCharger(t.pool, { env }) });
  await gw.listen(0, '127.0.0.1');
  store = new LocalDirProjectStore(path.join(root, 'store'));
  const sessions = new PostgresSessionRecordStore(t.pool);
  const renderer = new StandInRenderer();
  renderer.charge = async (r) => {
    const c = await chargeUpfront(t.pool, { creatorId: r.creatorId, projectId: r.projectId, kind: 'renderer', providerCostUsdMicros: RENDER_USD, idempotencyKey: `renderer:${randomUUID()}` }, { env });
    if (c.ok) renderCharges += 1;
    return c.ok;
  };
  fs.mkdirSync(path.join(root, 'scratch'));
  const runner = createSdkRunner({
    gateway: gw, sessions,
    tools: { renderer, voice: new StandInVoice(), viewer: new StandInViewer(), balanceOf: (c) => balance(t.pool, c) },
    settings, scratchDir: path.join(root, 'scratch'), baseEnv: { PATH: process.env.PATH, LANG: 'C.UTF-8' },
  });
  worker = new ProjectWorker({ pool: t.pool, store, runner, sessions, workRoot: path.join(root, 'work'), workerId: 'w', frames: standInFrames, env });
  screener = new StandInScreener(t.pool);
}, 60_000);
afterAll(async () => {
  await gw?.close();
  await up?.close();
  await t?.drop();
  if (root) fs.rmSync(root, { recursive: true, force: true });
});

const tool = (name: string, input: Record<string, unknown>, usage?: { input?: number; output?: number }) => ({ tools: [{ name, input }], ...(usage ? { usage } : {}) });
async function send(projectId: string, creatorId: string, input: SendInput) {
  const r = await sendInput({ db: t.pool, store, screener, env }, { projectId, creatorId, input });
  await gw.settled();
  return r;
}
async function runOnce(expected: string) {
  const r = await worker.runOnce();
  await gw.settled();
  expect(model.errors).toEqual([]);
  expect((r as { outcome?: string }).outcome).toBe(expected);
  return r;
}

describe('pause between a paid render and its delivery', () => {
  // Rewritten in the fix-rounds pass (was FAULT (medium) P1): since 99ebcac an undelivered final is kept across the pause.
  it('a final rendered and paid for, then a pause before delivery: after the resume the agent is told the final is back and delivers it without a second render; it is then the one video kept and the kept final is dropped (P1, closed in 99ebcac)', async () => {
    const { creatorId } = await creatorWithCredits(t.pool, 40);
    const { projectId } = await createProject(t.pool, { creatorId });
    expect(await send(projectId, creatorId, { kind: 'idea', text: 'A heron fishing at dusk', wants: 'video' })).toMatchObject({ ok: true });
    const beats = [{ shot: 'heron', word: 0 }];
    model.push(
      tool('write_file', { path: 'film/film.js', content: '// the heron film' }),
      tool('make_voice', { text: 'A heron waits.' }),
      tool('render_final', { beats }),
      // the agent looks at its final (a costly request: frames are input) and the balance goes below zero on it;
      // the next request is refused by the gateway: the work pauses with the final made, paid for, not delivered
      (req) => { expect(lastToolResults(req)[0].text).toContain('renders/final.mp4'); return tool('look_at_frames', { seconds: [0.5] }, { output: 100_000 }); },
    );
    await runOnce('out_of_credits');
    expect(renderCharges).toBe(1);
    expect((await projectState(t.pool, { projectId, creatorId })).status).toBe('paused_no_credits');

    await purchaseCredits(t.pool, { creatorId, microCredits: 500 * CREDIT, hasPaidPlan: true, verified: true, idempotencyKey: `buy-${randomUUID()}` });
    expect(await send(projectId, creatorId, { kind: 'resume' })).toMatchObject({ ok: true });
    const kept = (await t.pool.query(`select sha256, storage_key from project_files where project_id = $1 and kind = 'final_render' and deleted_at is null`, [projectId])).rows;
    expect(kept).toHaveLength(1);
    let told = '';
    model.push(
      // the agent, told credits were added and that its final is back, delivers it
      (req) => { told = JSON.stringify(req.body.messages); return tool('deliver_video', { summary: 'The heron at dusk.' }); },
    );
    await runOnce('video');
    expect(model.remaining()).toBe(0);
    expect(told).toContain('The final rendered before the pause is in renders/final.mp4');
    // One final was asked for and delivered: it was paid for once.
    expect(renderCharges).toBe(1);
    const files = (await t.pool.query(`select kind, sha256, storage_key, deleted_at, purged_at from project_files where project_id = $1 and kind in ('video', 'final_render') order by created_at`, [projectId])).rows;
    const live = files.filter((f) => f.deleted_at === null);
    expect(live.map((f) => [f.kind, f.sha256])).toEqual([['video', kept[0].sha256]]);
    expect(await store.has(kept[0].storage_key)).toBe(false);   // the kept final's object is gone
    expect(await store.list(`projects/${projectId}/renders`)).toEqual([]);
  }, 180_000);
});

/** Every tool_use in an assistant message is answered by a tool_result in the next message (the Messages API's rule). */
function danglingToolUses(req: ModelRequest): string[] {
  const msgs = req.body.messages;
  const out: string[] = [];
  for (let i = 0; i < msgs.length; i++) {
    const m = msgs[i];
    if (m.role !== 'assistant' || !Array.isArray(m.content)) continue;
    const ids = (m.content as { type: string; id?: string }[]).filter((b) => b.type === 'tool_use').map((b) => b.id!);
    const next = msgs[i + 1];
    const answered = new Set(Array.isArray(next?.content) ? (next!.content as { type: string; tool_use_id?: string }[]).filter((b) => b.type === 'tool_result').map((b) => b.tool_use_id) : []);
    for (const id of ids) if (!answered.has(id)) out.push(id);
  }
  return out;
}

describe('a conversation record cut short', () => {
  it('RISK: a record that lost its last tool result is still resumed; what the SDK then sends is recorded', async () => {
    const { creatorId } = await creatorWithCredits(t.pool, 200);
    const { projectId } = await createProject(t.pool, { creatorId });
    expect(await send(projectId, creatorId, { kind: 'idea', text: 'A kettle that sings opera', wants: 'video' })).toMatchObject({ ok: true });
    model.push(
      tool('write_file', { path: 'film/film.js', content: '// kettle' }),
      tool('ask_creator', { question: 'Which opera?' }),
    );
    await runOnce('question');
    // Cut the record: drop the last entry that carries a tool result, and everything after it.
    const cut = (await t.pool.query(
      `select max(seq) as s from project_session_entries where project_id = $1 and entry::text like '%tool_result%'`, [projectId],
    )).rows[0].s;
    expect(cut).not.toBeNull();
    // (the table refuses deletes; the loss is simulated as the database owner, as if the last batch never arrived:
    // a worker killed before the SDK's mirror flushed it)
    const c = await t.pool.connect();
    let removed = 0;
    try {
      await c.query('begin');
      await c.query(`set local session_replication_role = replica`);
      removed = (await c.query(`delete from project_session_entries where project_id = $1 and seq >= $2`, [projectId, cut])).rowCount ?? 0;
      await c.query('commit');
    } finally { c.release(); }
    expect(removed).toBeGreaterThan(0);

    expect(await send(projectId, creatorId, { kind: 'answer', text: 'Carmen.', wants: 'intermediate' })).toMatchObject({ ok: true });
    let dangling: string[] | null = null;
    model.push((req) => { dangling = danglingToolUses(req); return tool('show_plan', { title: 'Carmen', markdown: 'the kettle sings' }); });
    const r = await worker.runOnce();
    await gw.settled();
    console.log(`[verify] truncated record: outcome ${JSON.stringify((r as { outcome?: string }).outcome)}, tool_use ids without a tool_result in the first request: ${JSON.stringify(dangling)}`);
    // The record is resumed (it holds entries); the SDK must send a well-formed conversation or the real API refuses it.
    expect(dangling).not.toBeNull();
    expect(dangling).toEqual([]);
  }, 180_000);
});

describe('the balance at exactly zero', () => {
  it('a project reaching a worker at a balance of exactly 0 pauses before the runner is called; sendInput refuses at 0', async () => {
    const { ScriptedRunner } = await import('./helpers/projects-fakes');
    const { charge } = await import('../lib/credits');
    const sessions = new PostgresSessionRecordStore(t.pool);
    const runner = new ScriptedRunner(t.pool, sessions, env).then(() => ({ kind: 'question', text: 'should not run' }));
    const w0 = new ProjectWorker({ pool: t.pool, store, runner, sessions, workRoot: path.join(root, 'work0'), workerId: 'z', frames: standInFrames, env });
    const { creatorId } = await creatorWithCredits(t.pool, 1);
    const { projectId } = await createProject(t.pool, { creatorId });
    expect(await send(projectId, creatorId, { kind: 'idea', text: 'Zero', wants: 'video' })).toMatchObject({ ok: true });
    const left = await balance(t.pool, creatorId);
    // spend exactly what is left (a credit covers $0.0005 in PROJECT_ENV: micro-credits * 0.0005 = micro-dollars)
    const usd = left / 2_000;
    expect(Number.isInteger(usd)).toBe(true);
    await charge(t.pool, { creatorId, projectId, kind: 'model', providerCostUsdMicros: usd, idempotencyKey: `zero-${projectId}` }, { env });
    expect(await balance(t.pool, creatorId)).toBe(0);
    expect(await w0.runOnce()).toMatchObject({ projectId, outcome: 'paused_before_run' });
    expect(runner.seen).toHaveLength(0);
    expect(await sendInput({ db: t.pool, store, screener, env }, { projectId, creatorId, input: { kind: 'resume' } })).toEqual({ ok: false, reason: 'no_credits' });
  }, 60_000);
});
