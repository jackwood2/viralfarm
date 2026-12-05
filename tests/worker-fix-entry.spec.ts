// Implementer, fix round of 2026-12-05 (docs/handover/fix-web-payments.md), item 8: the worker entry point
// (tools/worker/run-worker.ts) after the faults of docs/verification/web-and-fixes-2026-12-05.md (W2):
//   - the Agent SDK's program ends when the worker ends, SIGKILL included, and what an earlier worker left is swept;
//   - the sweep of paused projects goes through all of them in turn;
//   - SIGTERM: no new work, each running turn handed over at its next save point (nothing done or charged twice),
//     then exit; a turn that reaches no save point within WORKER_STOP_GRACE_MS is left as before.
// The real entry point in --dry mode, on a throwaway database, logging in as a role that may only become service_role.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { charge, purchaseCredits } from '../lib/credits';
import { createProject, LocalDirProjectStore, sendInput } from '../lib/projects';
import { SERVICE_ROLE } from '../lib/db';
import { resumeFundedProjects, SWEEP_PAGE, type SweepCursor } from '../tools/worker/run-worker';
import { OWNER_ENV, ownerGone, ownerId, sweepLeftovers } from '../tools/worker/agent-process';
import { createLedgerTestDb, type LedgerTestDb } from './helpers/ledger-db';
import { ROOT, SETTINGS } from './helpers/web-app';

let t: LedgerTestDb;
let loginUrl = '';
let login = '';
let tmp = '';
let storeDir = '';
const secret = randomBytes(24).toString('hex');
const children: ChildProcess[] = [];
const ENV: Record<string, string> = { ...SETTINGS, PROJECT_LEASE_MS: '6000' };

beforeAll(async () => {
  t = await createLedgerTestDb('fixworker', { poolSize: 6 });
  login = `vf_fixw_${randomBytes(4).toString('hex')}`;
  const pw = randomBytes(12).toString('hex');
  await t.pool.query(`create role ${login} login noinherit password '${pw}'`);
  await t.pool.query(`grant ${SERVICE_ROLE} to ${login}`);
  await t.pool.query(`grant connect on database ${new URL(t.url).pathname.slice(1)} to ${login}`);
  const u = new URL(t.url);
  u.username = login;
  u.password = pw;
  loginUrl = u.toString();
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-fixw-'));
  storeDir = path.join(tmp, 'store');
  fs.mkdirSync(storeDir);
}, 120_000);

afterAll(async () => {
  for (const c of children) if (c.exitCode === null && c.signalCode === null) c.kill('SIGKILL');
  await new Promise((r) => setTimeout(r, 300));
  await t?.drop();
  const pg = (await import('pg')).default;
  const admin = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await admin.connect();
  try { await admin.query(`drop role if exists ${login}`); } finally { await admin.end(); }
  fs.rmSync(tmp, { recursive: true, force: true });
});

interface Worker { child: ChildProcess; log: string[]; pid: number }

async function startWorker(name: string, extra: Record<string, string> = {}): Promise<Worker> {
  const env = {
    PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? tmp, LANG: 'C.UTF-8', ...ENV,
    DATABASE_URL: loginUrl, PROJECT_STORE_DIR: storeDir, WORKER_DATA_DIR: path.join(tmp, name), SCREENING_SECRET: secret, SCREENING_PORT: '0', ...extra,
  };
  const child = spawn(process.execPath, ['--import', 'tsx', path.join(ROOT, 'tools', 'worker', 'run-worker.ts'), '--dry'], { cwd: ROOT, env });
  children.push(child);
  const log: string[] = [];
  child.stdout?.on('data', (d) => log.push(d.toString()));
  child.stderr?.on('data', (d) => log.push(d.toString()));
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`worker ${name} did not start: ${log.join('').slice(-2000)}`)), 60_000);
    child.stdout?.on('data', () => { if (/WORKER READY/.test(log.join(''))) { clearTimeout(timer); resolve(); } });
    child.once('exit', (code) => { clearTimeout(timer); reject(new Error(`worker ${name} exited ${code}: ${log.join('').slice(-2000)}`)); });
  });
  return { child, log, pid: child.pid! };
}
const exited = (w: Worker) => new Promise<number>((r) => { const t0 = Date.now(); if (w.child.exitCode !== null || w.child.signalCode !== null) r(0); else w.child.once('exit', () => r(Date.now() - t0)); });
function descendants(pid: number): number[] {
  const out = execFileSync('ps', ['-eo', 'pid=,ppid=']).toString().trim().split('\n').map((l) => l.trim().split(/\s+/).map(Number));
  const all: number[] = [];
  const walk = (p: number) => { for (const [c, pp] of out) if (pp === p) { all.push(c); walk(c); } };
  walk(pid);
  return all;
}
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const cmdline = (pid: number) => { try { return fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').join(' ').slice(0, 120); } catch { return ''; } };

async function newCreator(credits: number): Promise<string> {
  const id = (await t.pool.query(`insert into public.creators (user_id) values ($1) returning id`, [randomUUID()])).rows[0].id as string;
  if (credits > 0) await give(id, credits);
  return id;
}
async function give(creatorId: string, credits: number): Promise<void> {
  const r = await purchaseCredits(t.pool, { creatorId, microCredits: credits * 1_000_000, hasPaidPlan: true, verified: true, idempotencyKey: `fixw-${randomBytes(8).toString('hex')}` }, { env: ENV });
  if (!r.ok) throw new Error(r.reason);
}
const allowAll = { screen: async () => ({ allowed: true as const }) };
async function startWork(creatorId: string, text: string): Promise<string> {
  const { projectId } = await createProject(t.pool, { creatorId, title: text.slice(0, 40) });
  const r = await sendInput({ db: t.pool, store: new LocalDirProjectStore(storeDir), screener: allowAll, env: ENV }, { projectId, creatorId, input: { kind: 'idea', text, wants: 'video' } });
  if (!r.ok) throw new Error(`not sent: ${JSON.stringify(r)}`);
  return projectId;
}
const status = async (id: string) => (await t.pool.query(`select status from public.projects where id = $1`, [id])).rows[0].status as string;
async function waitFor<T>(fn: () => Promise<T | null | undefined | false>, ms: number, every = 10): Promise<T> {
  const end = Date.now() + ms;
  for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) throw new Error('timed out'); await new Promise((r) => setTimeout(r, every)); }
}

describe('the Agent SDK\'s program ends with its worker', () => {
  it('SIGKILL of the worker mid-turn: the program is gone within seconds; it held no secret of the worker; the next worker carries the turn on', async () => {
    const creator = await newCreator(3000);
    const w1 = await startWorker('k1');
    const id = await startWork(creator, 'A film to be killed.');
    await waitFor(async () => (await status(id)) === 'running', 30_000);
    await new Promise((r) => setTimeout(r, 300));
    const kids = descendants(w1.pid);
    expect(kids.length, 'the program and its watcher').toBeGreaterThanOrEqual(1);
    for (const k of kids) {
      let environ = '';
      try { environ = fs.readFileSync(`/proc/${k}/environ`, 'utf8'); } catch { continue; }
      expect(environ, cmdline(k)).not.toContain(secret);
      expect(environ, cmdline(k)).not.toContain(new URL(loginUrl).password);
    }
    w1.child.kill('SIGKILL');
    await exited(w1);
    const t0 = Date.now();
    while (kids.some(alive) && Date.now() - t0 < 10_000) await new Promise((r) => setTimeout(r, 50));
    expect(kids.filter(alive).map(cmdline)).toEqual([]);
    const w2 = await startWorker('k2');
    await waitFor(async () => ['awaiting_input', 'failed'].includes(await status(id)), 90_000, 100);
    expect((await t.pool.query(`select outcome from public.project_turns where project_id = $1 order by started_at`, [id])).rows.map((r) => r.outcome)).toEqual(['crashed', 'video']);
    w2.child.kill('SIGTERM');
    await exited(w2);
  }, 180_000);

  it('a leftover of a worker that is gone (its watcher killed with it) is swept at start; a live owner\'s process is not touched', async () => {
    // Stands for the Agent SDK's program: a process carrying an owner that is gone, and one carrying a live owner.
    const goneOwner = `${ownerId().split('/')[0]}/999999/1`;
    const left = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { env: { PATH: process.env.PATH ?? '', [OWNER_ENV]: goneOwner }, stdio: 'ignore' });
    const live = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { env: { PATH: process.env.PATH ?? '', [OWNER_ENV]: ownerId() }, stdio: 'ignore' });
    children.push(left, live);
    await new Promise((r) => setTimeout(r, 300));
    expect(ownerGone(goneOwner)).toBe(true);
    expect(ownerGone(ownerId())).toBe(false);
    const w = await startWorker('sweep');
    await waitFor(async () => !alive(left.pid!), 5000, 50);
    expect(alive(live.pid!)).toBe(true);
    expect(w.log.join('')).toMatch(/leftovers_swept/);
    live.kill('SIGKILL');
    w.child.kill('SIGTERM');
    await exited(w);
    expect(sweepLeftovers()).toEqual([]);
  }, 120_000);
});

describe('a normal stop (SIGTERM)', () => {
  it('the running turn goes on to its next save point and is handed over there: closed with nothing lost, no crash raised, queued again; the next worker carries the same conversation on at once; nothing is charged twice', async () => {
    let handed: string | null = null;
    for (let attempt = 0; attempt < 6 && !handed; attempt++) {
      const creator = await newCreator(3000);
      const w1 = await startWorker(`term-${attempt}`, { WORKER_STOP_GRACE_MS: '30000' });
      const id = await startWork(creator, `A film interrupted by a deploy ${attempt}.`);
      // After the turn's first save point (the film's file), and before its last.
      await waitFor(async () => Number((await t.pool.query(`select coalesce(max(save_points), 0) as n from public.project_turns where project_id = $1 and ended_at is null`, [id])).rows[0].n) >= 1 || (await status(id)) === 'awaiting_input', 60_000, 5);
      w1.child.kill('SIGTERM');
      const took = await exited(w1);
      const turns = (await t.pool.query(`select outcome, internal_reason, lost_micro_credits, lost_cost_usd_micros from public.project_turns where project_id = $1 order by started_at`, [id])).rows;
      // Its own outcome since docs/handover/delete-and-team-page.md (item 2): `handed_over`, nothing recorded as lost.
      if (turns.length !== 1 || turns[0].outcome !== 'handed_over') continue; // the dry turn finished before the signal: again
      expect(took).toBeLessThan(15_000);
      expect(turns[0].internal_reason).toMatch(/^handed over at a save point/);
      expect(turns[0].lost_micro_credits).toBeNull();
      expect(turns[0].lost_cost_usd_micros).toBeNull();
      expect(await status(id)).toBe('queued');
      expect((await t.pool.query(`select lease_holder from public.projects where id = $1`, [id])).rows[0].lease_holder).toBeNull();
      expect((await t.pool.query(`select count(*)::int as n from public.alerts where kind = 'project_turn_crashed' and detail->>'projectId' = $1`, [id])).rows[0].n).toBe(0);
      expect(w1.log.join('')).toMatch(/turn\.handed_over/);
      // The next worker takes it at once (no lease to wait out) and finishes the film in the same conversation.
      const t0 = Date.now();
      const w2 = await startWorker(`term-next-${attempt}`);
      await waitFor(async () => (await status(id)) === 'awaiting_input', 60_000, 50);
      const after = (await t.pool.query(`select outcome, runner_input_kind, session_id_in from public.project_turns where project_id = $1 order by started_at`, [id])).rows;
      expect(after.map((r) => r.outcome)).toEqual(['handed_over', 'video']);
      expect(after[1].runner_input_kind).toBe('resume');
      expect(after[1].session_id_in).toBeTruthy();
      expect(Date.now() - t0).toBeLessThan(30_000);
      expect((await t.pool.query(`select count(*)::int as n from public.project_files where project_id = $1 and kind = 'video' and deleted_at is null`, [id])).rows[0].n).toBe(1);
      w2.child.kill('SIGTERM');
      await exited(w2);
      handed = id;
    }
    expect(handed, 'a SIGTERM landed between two save points in one of the tries').toBeTruthy();
  }, 400_000);

  it('a turn that reaches no save point within WORKER_STOP_GRACE_MS: the worker ends after the grace, the turn is left as before (the next worker takes it up after the lease)', async () => {
    let checked = false;
    for (let attempt = 0; attempt < 6 && !checked; attempt++) {
      const creator = await newCreator(3000);
      const w1 = await startWorker(`grace-${attempt}`, { WORKER_STOP_GRACE_MS: '1500' });
      const id = await startWork(creator, `A film whose agent is frozen ${attempt}.`);
      // As soon as the agent's program runs, it is frozen (with anything else the worker started): it can ask for no
      // tool, so no save point can come.
      await waitFor(async () => descendants(w1.pid).some((k) => cmdline(k).includes('stream-json')), 30_000, 2);
      const kids = descendants(w1.pid);
      for (const k of kids) try { process.kill(k, 'SIGSTOP'); } catch { /* gone */ }
      w1.child.kill('SIGTERM');
      const took = await exited(w1);
      for (const k of kids) try { process.kill(k, 'SIGCONT'); } catch { /* gone */ }
      const t0 = Date.now();
      while (kids.some(alive) && Date.now() - t0 < 10_000) await new Promise((r) => setTimeout(r, 50));
      expect(kids.filter(alive)).toEqual([]);
      const now = await status(id);
      if (now !== 'running') { console.log('grace attempt', attempt, now); continue; } // it got to a save point first: again
      expect(took).toBeGreaterThanOrEqual(1400);
      expect(took).toBeLessThan(6000);
      expect(w1.log.join('')).toMatch(/stopping_with_turns_open/);
      const w2 = await startWorker(`grace-next-${attempt}`);
      await waitFor(async () => (await status(id)) === 'awaiting_input', 90_000, 100);
      expect((await t.pool.query(`select outcome from public.project_turns where project_id = $1 order by started_at`, [id])).rows.map((r) => r.outcome)).toEqual(['crashed', 'video']);
      expect((await t.pool.query(`select count(*)::int as n from public.alerts where kind = 'project_turn_crashed' and detail->>'projectId' = $1`, [id])).rows[0].n).toBe(1);
      w2.child.kill('SIGTERM');
      await exited(w2);
      checked = true;
    }
    expect(checked).toBe(true);
  }, 400_000);

  it('WORKER_STOP_GRACE_MS that is not a whole number of milliseconds is refused at start', async () => {
    await expect(startWorker('bad-grace', { WORKER_STOP_GRACE_MS: 'soon' })).rejects.toThrow(/WORKER_STOP_GRACE_MS/);
  });
});

describe('the sweep of paused projects goes through all of them', () => {
  it('more than a page of paused projects of creators still in deficit: another creator\'s funded project is resumed within two sweeps, and every candidate is looked at', async () => {
    const stuck = await newCreator(1000);
    const covers = Number(ENV.CREDIT_COVERS_USD_MICROS);
    let first = '';
    for (let i = 0; i < SWEEP_PAGE + 10; i++) {
      const id = await startWork(stuck, `stuck ${i}`);
      await t.pool.query(`update public.projects set status = 'paused_no_credits' where id = $1`, [id]);
      first ||= id;
    }
    await charge(t.pool, { creatorId: stuck, projectId: first, kind: 'model', providerCostUsdMicros: 2000 * covers, idempotencyKey: `fixw-deficit-${first}` }, { env: ENV });
    await give(stuck, 1);
    const funded = await newCreator(1);
    const waiting = await startWork(funded, 'should go on');
    await t.pool.query(`update public.projects set status = 'paused_no_credits' where id = $1`, [waiting]);
    await new Promise((r) => setTimeout(r, 20));
    await give(funded, 500);
    const cursor: SweepCursor = { after: null };
    const store = new LocalDirProjectStore(storeDir);
    const one = await resumeFundedProjects(t.pool, store, ENV, cursor);
    expect(one).toEqual([]);
    expect(cursor.after).not.toBeNull();
    const two = await resumeFundedProjects(t.pool, store, ENV, cursor);
    expect(two).toEqual([waiting]);
    expect(cursor.after).toBeNull(); // the end reached: the next sweep starts again at the beginning
    const three = await resumeFundedProjects(t.pool, store, ENV, cursor);
    expect(three).toEqual([]);
    expect(cursor.after).not.toBeNull();
  }, 120_000);
});
