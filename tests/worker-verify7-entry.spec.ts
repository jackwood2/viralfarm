// Verifier, 2026-12-05 (docs/verification/web-and-fixes-2026-12-05.md): the worker entry point (tools/worker/run-worker.ts)
// as a process: SIGTERM and SIGKILL in the middle of a turn, two copies at once, its screening service, and the sweep
// that carries a project paused for credits on by itself. The real entry point in --dry mode (scripted model, stand-in
// voice and renderer: nothing is spent), on a throwaway local database, logging in as a role that may only become
// service_role (as the web tests do). "FAULT (severity) ..." fails now; "RISK ..." passes and states what was measured.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { charge, purchaseCredits } from '../lib/credits';
import { createProject, LocalDirProjectStore, sendInput } from '../lib/projects';
import { SERVICE_ROLE } from '../lib/db';
import { resumeFundedProjects } from '../tools/worker/run-worker';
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
  t = await createLedgerTestDb('v7worker', { poolSize: 6 });
  login = `vf_v7w_${randomBytes(4).toString('hex')}`;
  const pw = randomBytes(12).toString('hex');
  await t.pool.query(`create role ${login} login noinherit password '${pw}'`);
  await t.pool.query(`grant ${SERVICE_ROLE} to ${login}`);
  await t.pool.query(`grant connect on database ${new URL(t.url).pathname.slice(1)} to ${login}`);
  const u = new URL(t.url);
  u.username = login;
  u.password = pw;
  loginUrl = u.toString();
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-v7w-'));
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

interface Worker { child: ChildProcess; port: number; log: string[]; pid: number }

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
  const port = await new Promise<number>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`worker ${name} did not start: ${log.join('').slice(-2000)}`)), 60_000);
    const on = () => { const m = /WORKER READY (\d+)/.exec(log.join('')); if (m) { clearTimeout(timer); resolve(Number(m[1])); } };
    child.stdout?.on('data', on);
    child.once('exit', (code) => { clearTimeout(timer); reject(new Error(`worker ${name} exited ${code}: ${log.join('').slice(-2000)}`)); });
  });
  return { child, port, log, pid: child.pid! };
}

function exited(w: Worker): Promise<number> {
  const t0 = Date.now();
  return new Promise((r) => { if (w.child.exitCode !== null || w.child.signalCode !== null) r(0); else w.child.once('exit', () => r(Date.now() - t0)); });
}

/** Every process below `pid` (children, grandchildren). */
function descendants(pid: number): number[] {
  const out = execFileSync('ps', ['-eo', 'pid=,ppid=']).toString().trim().split('\n').map((l) => l.trim().split(/\s+/).map(Number));
  const all: number[] = [];
  const walk = (p: number) => { for (const [c, pp] of out) if (pp === p) { all.push(c); walk(c); } };
  walk(pid);
  return all;
}
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

async function newCreator(credits: number): Promise<string> {
  const id = (await t.pool.query(`insert into public.creators (user_id) values ($1) returning id`, [randomUUID()])).rows[0].id as string;
  if (credits > 0) await give(id, credits);
  return id;
}
async function give(creatorId: string, credits: number): Promise<void> {
  const r = await purchaseCredits(t.pool, { creatorId, microCredits: credits * 1_000_000, hasPaidPlan: true, verified: true, idempotencyKey: `v7w-${randomBytes(8).toString('hex')}` }, { env: ENV });
  if (!r.ok) throw new Error(r.reason);
}
const allowAll = { screen: async () => ({ allowed: true as const }) };
async function startWork(creatorId: string, text: string): Promise<string> {
  const { projectId } = await createProject(t.pool, { creatorId, title: text.slice(0, 40) });
  const r = await sendInput({ db: t.pool, store: new LocalDirProjectStore(storeDir), screener: allowAll, env: ENV }, { projectId, creatorId, input: { kind: 'idea', text, wants: 'video' } });
  if (!r.ok) throw new Error(`not sent: ${JSON.stringify(r)}`);
  return projectId;
}
const status = async (id: string) => (await t.pool.query(`select status, lease_holder from public.projects where id = $1`, [id])).rows[0];
async function waitFor<T>(fn: () => Promise<T | null | undefined | false>, ms: number, every = 25): Promise<T> {
  const end = Date.now() + ms;
  for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) throw new Error('timed out'); await new Promise((r) => setTimeout(r, every)); }
}
const charged = async (projectId: string) => (await t.pool.query(`select count(*)::int as n, coalesce(sum(micro_credits), 0)::bigint as m from public.credit_entries where project_id = $1 and micro_credits < 0`, [projectId])).rows[0];

describe('the worker entry point (Verifier, verify7)', () => {
  it('RISK: SIGTERM in the middle of a turn is handled as a crash: the process exits within about 5 s without ending the turn; the next worker waits for the lease, raises project_turn_crashed and charges the redone work again', async () => {
    const creator = await newCreator(3000);
    const w1 = await startWorker('w-term');
    const id = await startWork(creator, 'A film to be interrupted by a deploy.');
    await waitFor(async () => (await status(id)).status === 'running', 30_000, 10);
    await new Promise((r) => setTimeout(r, 400)); // a model call or two into the turn
    const kids = descendants(w1.pid);
    const before = await charged(id);
    // A real turn lasts minutes; the dry one a second or two. To stand for a model call still in flight, the agent's
    // program (the worker's child) is paused while the worker is asked to stop, and let go after the worker exited.
    const what = execFileSync('ps', ['-o', 'args=', '-p', kids.join(',')]).toString().trim().slice(0, 300);
    // The agent's program holds none of the worker's secrets: not the database's address, not the screening secret.
    for (const k of kids) {
      const environ = fs.readFileSync(`/proc/${k}/environ`, 'utf8');
      expect(environ).not.toContain(secret);
      expect(environ).not.toContain(new URL(loginUrl).password);
      const names = environ.split('\0').map((l) => l.split('=')[0]).filter(Boolean);
      expect(names.filter((n) => /DATABASE|SUPABASE|SCREENING|STRIPE|ELEVENLABS|MEDIA_LINK/.test(n))).toEqual([]);
      console.log('agent-env-names', names.sort().join(','));
    }
    for (const k of kids) try { process.kill(k, 'SIGSTOP'); } catch { /* gone */ }
    w1.child.kill('SIGTERM');
    const took = await exited(w1);
    for (const k of kids) try { process.kill(k, 'SIGCONT'); } catch { /* gone */ }
    console.log('sigterm-children', what.replace(/\/home\/[^ ]*/g, '<path>'));
    const after = await t.pool.query(`select p.status, p.lease_expires_at is not null as leased, (select count(*)::int from public.project_turns where project_id = p.id and ended_at is null) as open
                                        from public.projects p where p.id = $1`, [id]);
    await new Promise((r) => setTimeout(r, 500));
    const orphans = kids.filter(alive);
    console.log('sigterm', JSON.stringify({ tookMs: took, row: after.rows[0], childrenBefore: kids.length, orphansAfter: orphans.length, chargedBefore: before, chargedAtExit: await charged(id) }));
    for (const p of orphans) try { process.kill(p, 'SIGKILL'); } catch { /* gone */ }
    expect(took).toBeLessThan(9000);

    const w2 = await startWorker('w-term-2');
    const t0 = Date.now();
    await waitFor(async () => ['awaiting_input', 'failed', 'paused_no_credits'].includes((await status(id)).status), 90_000, 100);
    const resumedAfter = Date.now() - t0;
    const turns = await t.pool.query(`select outcome, ours from public.project_turns where project_id = $1 order by started_at`, [id]);
    const crashed = await t.pool.query(`select count(*)::int as n from public.alerts where kind = 'project_turn_crashed' and detail->>'projectId' = $1`, [id]);
    const videos = await t.pool.query(`select count(*)::int as n from public.project_files where project_id = $1 and kind = 'video' and deleted_at is null`, [id]);
    console.log('sigterm-after', JSON.stringify({ resumedAfterMs: resumedAfter, turns: turns.rows, crashAlerts: crashed.rows[0].n, videos: videos.rows[0].n, charged: await charged(id) }));
    w2.child.kill('SIGTERM');
    await exited(w2);
    expect(videos.rows[0].n).toBe(1); // nothing saved was lost; the work finished
  }, 180_000);

  it('FAULT (low): SIGKILL of the worker in the middle of a turn leaves the program of the agent (the process of the Agent SDK) running after the worker is gone; the next worker takes the turn up after the lease (measured: still alive after 120 s, about 210 MB)', async () => {
    const creator = await newCreator(3000);
    const w1 = await startWorker('w-kill');
    const id = await startWork(creator, 'A film to be killed.');
    await waitFor(async () => (await status(id)).status === 'running', 30_000, 10);
    await new Promise((r) => setTimeout(r, 400));
    const kids = descendants(w1.pid);
    w1.child.kill('SIGKILL');
    await exited(w1);
    // The agent's program (the Agent SDK's CLI, the worker's child) outlives the worker: how long?
    const t0 = Date.now();
    while (kids.some(alive) && Date.now() - t0 < 30_000) await new Promise((r) => setTimeout(r, 100));
    const orphans = kids.filter(alive);
    console.log('sigkill', JSON.stringify({ childrenBefore: kids.length, orphansGoneAfterMs: orphans.length ? null : Date.now() - t0, stillAliveAfter30s: orphans.length, rssKb: orphans.length ? execFileSync('ps', ['-o', 'rss=', '-p', orphans.join(',')]).toString().trim() : null }));
    for (const p of orphans) try { process.kill(p, 'SIGKILL'); } catch { /* gone */ }
    expect(orphans).toEqual([]);
    const w2 = await startWorker('w-kill-2');
    await waitFor(async () => ['awaiting_input', 'failed'].includes((await status(id)).status), 90_000, 100);
    const turns = await t.pool.query(`select outcome from public.project_turns where project_id = $1 order by started_at`, [id]);
    console.log('sigkill-after', JSON.stringify({ turns: turns.rows, charged: await charged(id) }));
    expect(turns.rows.map((r) => r.outcome)).toEqual(['crashed', 'video']);
    w2.child.kill('SIGTERM');
    await exited(w2);
  }, 180_000);

  it('two copies at once: each project is taken by one worker at a time, every turn once; with the default port the second copy cannot start', async () => {
    const creator = await newCreator(20_000);
    const a = await startWorker('w-two-a');
    const b = await startWorker('w-two-b');
    const ids: string[] = [];
    for (let i = 0; i < 8; i++) ids.push(await startWork(creator, `Film ${i} for two workers.`));
    for (const id of ids) await waitFor(async () => (await status(id)).status === 'awaiting_input', 120_000, 100);
    const turns = await t.pool.query(`select project_id, count(*)::int as n, count(distinct worker)::int as workers, array_agg(outcome) as outcomes from public.project_turns where project_id = any($1) group by project_id`, [ids]);
    for (const r of turns.rows) expect(r.n, JSON.stringify(r)).toBe(1);
    const byWorker = await t.pool.query(`select worker, count(*)::int as n from public.project_turns where project_id = any($1) group by worker`, [ids]);
    console.log('two-copies', JSON.stringify(byWorker.rows));
    expect(byWorker.rows.length).toBe(2); // both did work
    // The default SCREENING_PORT (4790) is one fixed port: a second copy on the same machine fails to start.
    let second: Error | null = null;
    const port = 40000 + Math.floor(Math.random() * 20000);
    const c1 = await startWorker('w-port-1', { SCREENING_PORT: String(port) });
    try { await startWorker('w-port-2', { SCREENING_PORT: String(port) }); } catch (e) { second = e as Error; }
    expect(second?.message).toMatch(/EADDRINUSE|exited/);
    for (const w of [a, b, c1]) { w.child.kill('SIGTERM'); await exited(w); }
  }, 240_000);

  it('the screening service: only on 127.0.0.1, only POST /screen with the exact secret, before the body is read; a refused or broken request reveals nothing', async () => {
    const w = await startWorker('w-screen');
    const u = `http://127.0.0.1:${w.port}/screen`;
    const bad = [
      await fetch(u, { method: 'POST', body: '{}' }),
      await fetch(u, { method: 'POST', headers: { authorization: `Bearer ${'x'.repeat(secret.length)}` }, body: '{}' }),
      await fetch(u, { method: 'POST', headers: { authorization: `Bearer ${secret}x` }, body: '{}' }),
      await fetch(u, { method: 'POST', headers: { authorization: `bearer ${secret}` }, body: '{}' }),
      await fetch(`http://127.0.0.1:${w.port}/screen/`, { method: 'POST', headers: { authorization: `Bearer ${secret}` }, body: '{}' }),
      await fetch(u, { method: 'GET', headers: { authorization: `Bearer ${secret}` } }),
    ];
    expect(bad.map((r) => r.status)).toEqual([403, 403, 403, 403, 403, 403]);
    // not on any other interface of this machine
    const other = Object.values(os.networkInterfaces()).flat().find((i) => i && i.family === 'IPv4' && !i.internal);
    if (other) await expect(fetch(`http://${other.address}:${w.port}/screen`, { method: 'POST', signal: AbortSignal.timeout(2000) })).rejects.toThrow();
    // an image name that is not ours is refused before anything is written
    const r = await fetch(u, { method: 'POST', headers: { authorization: `Bearer ${secret}` }, body: JSON.stringify({ projectId: randomUUID(), creatorId: randomUUID(), inputId: randomUUID(), texts: ['x'], images: [{ id: '../../etc/x', ext: 'png', base64: '' }] }) });
    expect(await r.json()).toEqual({ unavailable: 'failed' });
    const r2 = await fetch(u, { method: 'POST', headers: { authorization: `Bearer ${secret}` }, body: 'not json' });
    expect(await r2.json()).toEqual({ unavailable: 'failed' });
    expect(w.log.join('')).not.toContain(secret);
    w.child.kill('SIGTERM');
    await exited(w);
  }, 120_000);

  it('FAULT (low): the sweep that carries paused projects on looks at the 50 oldest only: 50 paused projects of creators still in deficit after a small payment keep every other paused project waiting for ever', async () => {
    // 50 projects paused for credits, of creators who then received credits that did not lift them above zero.
    const stuck = await newCreator(1000);
    const covers = Number(ENV.CREDIT_COVERS_USD_MICROS);
    let first = '';
    for (let i = 0; i < 50; i++) {
      const id = await startWork(stuck, `stuck ${i}`); // queued (no worker runs now)
      await t.pool.query(`update public.projects set status = 'paused_no_credits' where id = $1`, [id]);
      first ||= id;
    }
    await charge(t.pool, { creatorId: stuck, projectId: first, kind: 'model', providerCostUsdMicros: 2000 * covers, idempotencyKey: `v7w-deficit-${first}` }, { env: ENV });
    await give(stuck, 1); // a small grant after the pauses: still in deficit
    // Another creator's project is paused, then their credits arrive: they are above zero.
    const funded = await newCreator(1);
    const waiting = await startWork(funded, 'should go on');
    await t.pool.query(`update public.projects set status = 'paused_no_credits' where id = $1`, [waiting]);
    await new Promise((r) => setTimeout(r, 20));
    await give(funded, 500);
    const resumed = await resumeFundedProjects(t.pool, new LocalDirProjectStore(storeDir), ENV);
    const resumedAgain = await resumeFundedProjects(t.pool, new LocalDirProjectStore(storeDir), ENV);
    console.log('sweep', JSON.stringify({ resumed, resumedAgain, waiting: (await status(waiting)).status }));
    expect([...resumed, ...resumedAgain]).toContain(waiting);
  }, 120_000);
});
