// Verifier's attacks on the lease and the fence (lib/projects worker, REQ-TECH-75), with two real workers:
//   - a worker process (tests/helpers/projects-agent-child.ts: the REAL Agent SDK runner, its own lib/gateway, the real
//     voice tool on the ElevenLabs stand-in) is FROZEN with SIGSTOP mid-turn, past its lease, with a model reply that
//     asks for the voice waiting in its socket;
//   - another worker (this process, the real runner) claims the project, closes the frozen turn as crashed and runs a
//     turn to its end;
//   - the frozen worker is thawed with SIGCONT. Does it charge, call a provider, write, or store anything?
// And, in process: a worker that loses its lease while its video is being put into storage.
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawn, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { CreditsCharger, balance } from '../lib/credits';
import { createGateway, type Gateway, type GatewayLogEntry } from '../lib/gateway';
import { createProject, crashReports, sendInput, LocalDirProjectStore, PostgresSessionRecordStore, ProjectWorker, type ProjectStore } from '../lib/projects';
import { createSdkRunner, StandInRenderer, StandInViewer } from '../lib/runner';
import { ElevenLabsVoice } from '../lib/voice';
import { startUpstream, type Upstream } from './helpers/gateway';
import { scriptModel, lastToolResults, type ScriptedModel } from './helpers/runner-upstream';
import { createLedgerTestDb, type LedgerTestDb } from './helpers/ledger-db';
import { creatorWithCredits, standInFrames, tempDir, waitForLeaseToLapse, StandInScreener, ScriptedRunner, PROJECT_ENV, fakeMp4 } from './helpers/projects-fakes';
import { startElevenLabs, type ElevenLabsStandIn } from './helpers/voice-elevenlabs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const MODEL = 'claude-haiku-5-5';
const PER_CHAR = 100;

let t: LedgerTestDb;
let up: Upstream;
let el: ElevenLabsStandIn;
let gw: Gateway;
let model: ScriptedModel;
let root: string;
let store: LocalDirProjectStore;
const settings = { AGENT_MODEL: MODEL, LOW_CREDITS_THRESHOLD: '0', AGENT_MAX_TURNS: '20' };
let env: Record<string, string>;
const logs: GatewayLogEntry[] = [];

beforeAll(async () => {
  t = await createLedgerTestDb('vprr_fence', { poolSize: 12 });
  up = await startUpstream();
  model = scriptModel(up, MODEL);
  el = await startElevenLabs();
  root = tempDir('vprr-fence');
  env = {
    ...PROJECT_ENV, PROJECT_LEASE_MS: '3000', VOICE_MAX_FILE_BYTES: '2000000',
    VOICE_MODEL: 'v-model', VOICE_ID: 'v-voice', VOICE_USD_MICROS_PER_CHARACTER: String(PER_CHAR), VOICE_RETRIES: '0', VOICE_MAX_CHARACTERS: '500',
    ELEVENLABS_API_KEY: 'verify-key', ELEVENLABS_BASE_URL: el.url,
  };
  gw = createGateway({ upstreamBaseUrl: up.url, providerApiKey: 'sk-ant-verify-test-key', charger: new CreditsCharger(t.pool, { env }), log: (e) => logs.push(e) });
  await gw.listen(0, '127.0.0.1');
  store = new LocalDirProjectStore(path.join(root, 'store'));
}, 60_000);
afterAll(async () => {
  await gw?.close();
  await up?.close();
  await el?.close();
  await t?.drop();
  if (root) fs.rmSync(root, { recursive: true, force: true });
});

const tool = (name: string, input: Record<string, unknown>) => ({ tools: [{ name, input }] });
const listAll = (dir: string): string[] => (fs.existsSync(dir) ? fs.readdirSync(dir, { recursive: true }).map(String).sort() : []);

async function snapshot(projectId: string, creatorId: string) {
  const q = async (sql: string) => (await t.pool.query(sql, [projectId])).rows;
  return {
    project: (await q(`select status, fence, session_id, work_input_id from projects where id = $1`))[0],
    turns: await q(`select id, outcome, ended_at, save_points from project_turns where project_id = $1 order by started_at`),
    versions: await q(`select version, manifest from project_code_versions where project_id = $1 order by version`),
    files: await q(`select id, kind, storage_key, deleted_at from project_files where project_id = $1 order by created_at, id`),
    objects: listAll(path.join(store.root, 'projects', projectId)),
    entries: (await t.pool.query(`select id, kind, micro_credits, provider_cost_usd_micros from credit_entries where creator_id = $1 order by id`, [creatorId])).rows,
    balance: await balance(t.pool, creatorId),
  };
}

describe('a worker frozen past its lease, thawed after another worker finished the project\'s turn', () => {
  it('writes nothing and stores nothing; every provider call it still makes is charged to the creator', async () => {
    const { creatorId } = await creatorWithCredits(t.pool, 200);
    const { projectId } = await createProject(t.pool, { creatorId });
    const screener = new StandInScreener(t.pool);
    expect(await sendInput({ db: t.pool, store, screener, env }, { projectId, creatorId, input: { kind: 'idea', text: 'Owls at a chess club', wants: 'intermediate' } })).toMatchObject({ ok: true });

    let child: ChildProcess | null = null;
    let frozen = false;
    model.push(
      tool('write_file', { path: 'film/film.js', content: '// owls v1, saved by the frozen worker' }),
      () => {
        // the frozen worker's next reply asks for the voice; it sits in the socket while the worker is stopped
        process.kill(-child!.pid!, 'SIGSTOP');
        frozen = true;
        return tool('make_voice', { text: 'Stale words from a frozen worker.' });
      },
    );
    const childLogs: GatewayLogEntry[] = [];
    let out = '';
    let err = '';
    let done = false;
    const cfg = {
      dbUrl: t.url, storeRoot: store.root, workRoot: path.join(root, 'work-child'), scratchDir: path.join(root, 'scratch-child'), workerId: 'frozen',
      upstreamUrl: up.url, env, settings, renderUsdMicros: 1000,
    };
    child = spawn(process.execPath, ['--import', 'tsx', path.join(ROOT, 'tests', 'helpers', 'projects-agent-child.ts'), JSON.stringify(cfg)], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
    child.stdout!.on('data', (d) => {
      out += d;
      let i: number;
      while ((i = out.indexOf('\n')) >= 0) {
        const line = out.slice(0, i);
        out = out.slice(i + 1);
        if (line.startsWith('LOG ')) childLogs.push(JSON.parse(line.slice(4)));
        if (line.startsWith('DONE')) done = true;
      }
    });
    child.stderr!.on('data', (d) => (err += d));
    const exited = new Promise<void>((r) => child!.on('exit', () => r()));
    try {
      for (let i = 0; i < 1800 && !frozen; i++) await new Promise((r) => setTimeout(r, 50));
      expect(frozen, `the child never reached the freeze: ${err.slice(-1500)}`).toBe(true);
      await new Promise((r) => setTimeout(r, 300));
      await waitForLeaseToLapse(t.pool, projectId);

      // Another worker takes the project over and finishes the turn.
      fs.mkdirSync(path.join(root, 'scratch-parent'), { recursive: true });
      const sessions = new PostgresSessionRecordStore(t.pool);
      const runner = createSdkRunner({
        gateway: gw, sessions,
        tools: { renderer: new StandInRenderer(), voice: new ElevenLabsVoice({ db: t.pool, env, backoffMs: () => 0 }), viewer: new StandInViewer(), balanceOf: (c) => balance(t.pool, c) },
        settings, scratchDir: path.join(root, 'scratch-parent'), baseEnv: { PATH: process.env.PATH, LANG: 'C.UTF-8' },
      });
      const worker = new ProjectWorker({ pool: t.pool, store, runner, sessions, workRoot: path.join(root, 'work-parent'), workerId: 'parent', frames: standInFrames, env });
      model.push(tool('show_plan', { title: 'Owls', markdown: 'the parent finished this turn' }));
      const r = await worker.runOnce();
      expect(r).toMatchObject({ ran: true, outcome: 'intermediate' });
      expect((r as { crashed: string[] }).crashed).toHaveLength(1);
      await gw.settled();
      const before = await snapshot(projectId, creatorId);
      const voiceBefore = el.requests.length;

      // Thaw the frozen worker. Anything it asks of the model from now on is answered with writes and a plan.
      model.push(
        tool('write_file', { path: 'film/film.js', content: '// STALE: written by the thawed worker' }),
        tool('show_plan', { title: 'STALE', markdown: 'from the thawed worker' }),
      );
      process.kill(-child.pid!, 'SIGCONT');
      for (let i = 0; i < 400 && !done; i++) await new Promise((r) => setTimeout(r, 50));
      await new Promise((r) => setTimeout(r, 2000));
      const after = await snapshot(projectId, creatorId);

      const voiceByStale = el.requests.length - voiceBefore;
      console.log(`[verify] steps left unused after the thaw: ${model.remaining()}; tool results the thawed agent sent: ${JSON.stringify(model.requests.slice(-3).map((q) => lastToolResults(q).map((x) => x.text.slice(0, 160))))}`);
      const newEntries = after.entries.slice(before.entries.length);
      const crash = (await crashReports(t.pool, { projectId }))[0];
      console.log(`[verify] thawed worker: DONE=${done}; ElevenLabs requests after the thaw: ${voiceByStale}; new credit entries: ${JSON.stringify(newEntries.map((e) => e.kind))}; model calls its gateway closed after the thaw: ${childLogs.filter((l) => l.event === 'call.closed').length}; crash report lost credits ${crash?.lostMicroCredits}, turn credits ${crash?.turnMicroCredits}`);

      // Nothing written or stored by the thawed worker.
      expect(after.project).toEqual(before.project);
      expect(after.turns).toEqual(before.turns);
      expect(after.versions).toEqual(before.versions);
      expect(after.files).toEqual(before.files);
      expect(after.objects).toEqual(before.objects);
      // Every provider call it made is on the balance: a voice request it sent is a voice charge (not returned).
      const voiceCharges = newEntries.filter((e) => e.kind === 'voice').length - newEntries.filter((e) => e.kind === 'voice_return').length;
      expect(voiceCharges).toBe(voiceByStale);
    } finally {
      try { process.kill(-child!.pid!, 'SIGCONT'); } catch { /* gone */ }
      try { process.kill(-child!.pid!, 'SIGKILL'); } catch { /* gone */ }
      await Promise.race([exited, new Promise((r) => setTimeout(r, 5000))]);
    }
  }, 240_000);
});

/** A store whose put of a video waits until released (a slow upload), in process. */
class SlowVideoStore extends LocalDirProjectStore implements ProjectStore {
  gate: Promise<void> | null = null;
  entered: (() => void) | null = null;
  override async put(key: string, source: { path: string } | { bytes: Buffer }): Promise<void> {
    if (key.includes('/video/') && this.gate) { this.entered?.(); await this.gate; }
    return super.put(key, source);
  }
}

describe('a worker that loses its lease while its video is being stored', () => {
  it('a worker fenced out while it stores its video leaves no unrecorded mp4: one video object, the recorded one (P4, closed in 99ebcac; was FAULT (low))', async () => {
    const { creatorId } = await creatorWithCredits(t.pool, 100);
    const { projectId } = await createProject(t.pool, { creatorId });
    const slow = new SlowVideoStore(path.join(root, 'slow-store'));
    const sessions = new PostgresSessionRecordStore(t.pool);
    const e = { ...env, PROJECT_LEASE_MS: '1500' };
    const screener = new StandInScreener(t.pool);
    expect(await sendInput({ db: t.pool, store: slow, screener, env: e }, { projectId, creatorId, input: { kind: 'idea', text: 'A dancing lamp', wants: 'video' } })).toMatchObject({ ok: true });
    const runnerA = new ScriptedRunner(t.pool, sessions, e).then(async (c) => {
      c.write('film/film.js', '// lamp');
      await c.render('renders/final.mp4', fakeMp4('A'));
      return { kind: 'video', mp4Path: 'renders/final.mp4', summary: 'A' };
    });
    const runnerB = new ScriptedRunner(t.pool, sessions, e).then(async (c) => {
      c.write('film/film.js', '// lamp, B');
      await c.render('renders/final.mp4', fakeMp4('B'));
      return { kind: 'video', mp4Path: 'renders/final.mp4', summary: 'B' };
    });
    const A = new ProjectWorker({ pool: t.pool, store: slow, runner: runnerA, sessions, workRoot: path.join(root, 'wa'), workerId: 'A', frames: standInFrames, env: e });
    const B = new ProjectWorker({ pool: t.pool, store: slow, runner: runnerB, sessions, workRoot: path.join(root, 'wb'), workerId: 'B', frames: standInFrames, env: e });
    let release!: () => void;
    slow.gate = new Promise<void>((r) => (release = r));
    const entered = new Promise<void>((r) => (slow.entered = r));
    const aRun = A.runOnce();
    await entered;                                   // A is putting its video into storage
    // A's lease is renewed by a timer while it waits; make the database say it ran out (as a worker cut off for longer
    // than its lease would see it), then B claims and finishes.
    await t.pool.query(`update projects set lease_expires_at = now() - interval '1 second' where id = $1`, [projectId]);
    slow.gate = null;
    const b = await B.runOnce();
    expect(b).toMatchObject({ ran: true, outcome: 'video' });
    release();
    const a = await aRun;
    expect(a).toMatchObject({ outcome: 'lease_lost' });
    const recorded = (await t.pool.query(`select storage_key from project_files where project_id = $1 and kind = 'video'`, [projectId])).rows.map((r) => r.storage_key);
    const objects = await slow.list(`projects/${projectId}/video`);
    console.log(`[verify] video rows ${recorded.length}, video objects in storage ${objects.length}`);
    expect(await (await import('../lib/projects')).purgeDeleted(t.pool, slow)).toBe(0);
    // The latest video only (REQ-PROD-69): one object, the recorded one.
    expect(objects).toEqual(recorded);
  }, 60_000);
});

void randomUUID;

describe('a worker that learns it lost its lease while its agent is working', () => {
  // Rewritten in the fix-rounds pass (was RISK: a burst of up to 18 requests after the worker knew): since 99ebcac the
  // runner ends the run credential in the abort handler.
  it('once the worker knows it lost its lease, its agent sends no further request (the run credential ended at the abort); the request already in flight is still read and charged once', async () => {
    // Steps an earlier test in this file left unused would be taken by this turn: spent here, straight at the stand-in.
    while (model.remaining() > 0) {
      await fetch(`${up.url}/v1/messages`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: MODEL, max_tokens: 1, messages: [{ role: 'user', content: 'drain' }] }) }).then((r) => r.arrayBuffer()).catch(() => undefined);
    }
    const { creatorId } = await creatorWithCredits(t.pool, 400);
    const { projectId } = await createProject(t.pool, { creatorId });
    const e = { ...env, PROJECT_LEASE_MS: '1500' };
    const screener = new StandInScreener(t.pool);
    expect(await sendInput({ db: t.pool, store, screener, env: e }, { projectId, creatorId, input: { kind: 'idea', text: 'A stolen lease', wants: 'intermediate' } })).toMatchObject({ ok: true });
    fs.mkdirSync(path.join(root, 'scratch-steal'), { recursive: true });
    const sessions = new PostgresSessionRecordStore(t.pool);
    const runner = createSdkRunner({
      gateway: gw, sessions,
      tools: { renderer: new StandInRenderer(), voice: new ElevenLabsVoice({ db: t.pool, env: e, backoffMs: () => 0 }), viewer: new StandInViewer(), balanceOf: (c) => balance(t.pool, c) },
      settings, scratchDir: path.join(root, 'scratch-steal'), baseEnv: { PATH: process.env.PATH, LANG: 'C.UTF-8' },
    });
    const logLines: Record<string, unknown>[] = [];
    const tl0 = Date.now();
    const worker = new ProjectWorker({ pool: t.pool, store, runner, sessions, workRoot: path.join(root, 'work-steal'), workerId: 'victim', frames: standInFrames, env: e, log: (l) => logLines.push({ ...l, at: Date.now() - tl0 }) });
    let lostAt = -1;
    const startCount = model.requests.length;
    model.push(
      tool('write_file', { path: 'film/film.js', content: '// before the steal' }),
      () => {
        // another claim takes the project (as a worker that found the lease run out would): fence and token change
        void t.pool.query(`update projects set fence = fence + 1, lease_token = gen_random_uuid() where id = $1`, [projectId]);
        return { ...tool('write_file', { path: 'film/film.js', content: '// after the steal' }), delayMs: 1200 };
      },
    );
    const times: number[] = [];
    const t0 = Date.now();
    for (let i = 0; i < 30; i++) model.push(() => { times.push(Date.now() - t0); if (lostAt < 0) lostAt = model.requests.length; return tool('list_files', {}); });
    const r = await worker.runOnce();
    const returnedAt = Date.now() - t0;
    const atReturn = model.requests.length - startCount;
    await new Promise((res) => setTimeout(res, 3000));
    await gw.settled();
    const after = model.requests.length - startCount;
    const leaseLostLogged = logLines.some((l) => l.event === 'lease.lost');
    const lostLog = logLines.find((l) => l.event === 'lease.lost');
    console.log(`[verify] request times after the steal (ms): ${times.join(',')}; runOnce returned at ${returnedAt} ms with ${atReturn} requests; lease.lost logged at ${lostLog?.at} ms (worker clock)`);
    console.log(`[verify] stolen lease: outcome ${JSON.stringify((r as { outcome?: string }).outcome)}; lease.lost logged ${leaseLostLogged}; model requests in all ${after} (2 before the steal); steps left ${model.remaining()}`);
    expect(leaseLostLogged).toBe(true);
    expect(times).toEqual([]);                           // not one request after the steal reached the provider
    expect(after).toBe(2);
    // the one in flight when the lease was lost was billed by the provider: it is on the balance, once
    const charges = (await t.pool.query(`select count(*)::int as n from credit_entries where project_id = $1 and kind = 'model'`, [projectId])).rows[0].n;
    const calls = (await t.pool.query(`select outcome from credit_model_calls where project_id = $1`, [projectId])).rows.map((x) => x.outcome);
    expect({ charges, calls }).toEqual({ charges: 2, calls: ['charged', 'charged'] });
  }, 120_000);
});
