// Verifier (docs/ORCHESTRATION.md, role 3), fix-rounds pass, 2026-12-04: tools/ops/run-scheduler.ts (fe411a6), the
// process that runs lib/ops' three tasks and lib/credits' three sweeps (the fourth report's RISK: "no process starts a
// scheduler"). Run here as a real child process (node --import tsx) against this file's own database; for the
// database going away, through a TCP proxy this test controls. Report: docs/verification/fix-rounds-2026-12-04.md.
//
// FAULT tests fail now; RISK tests pass and record behaviour no row forbids but a reader would not expect.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createLedgerTestDb, newCreator, key, env as creditsEnv, CREDIT, type LedgerTestDb } from './helpers/credits-db';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const SCRIPT = path.join(ROOT, 'tools', 'ops', 'run-scheduler.ts');
const DAY = 86_400_000;

let t: LedgerTestDb;
beforeAll(async () => {
  t = await createLedgerTestDb('opsverify5sched', { poolSize: 20 });
});
afterAll(async () => {
  await t?.drop();
});

const FAST = {
  EXPIRE_LEASES_INTERVAL_SECONDS: '1', SWEEP_STALE_JOBS_INTERVAL_SECONDS: '1', DELIVER_ALERTS_INTERVAL_SECONDS: '1',
  CHARGE_PENDING_INTERVAL_SECONDS: '1', EXPIRE_PURCHASES_INTERVAL_SECONDS: '1', RAISE_OPEN_MODEL_CALLS_INTERVAL_SECONDS: '1',
  SCHEDULER_POLL_MS: '100', OPS_TASK_TIMEOUT_SECONDS: '60',
};

interface Sched { child: ChildProcess; lines: Record<string, unknown>[]; raw: string[]; exited: Promise<{ code: number | null; signal: string | null }> }

function start(over: Record<string, string | undefined>, url = t.url): Sched {
  const base: Record<string, string> = {};
  for (const k of ['PATH', 'HOME', 'LANG']) if (process.env[k]) base[k] = process.env[k]!;
  const e: Record<string, string> = { ...base, ...creditsEnv(), ...FAST, DATABASE_URL: url };
  for (const [k, v] of Object.entries(over)) { if (v === undefined) delete e[k]; else e[k] = v; }
  const child = spawn(process.execPath, ['--import', 'tsx', SCRIPT], { cwd: ROOT, env: e, stdio: ['ignore', 'pipe', 'pipe'] });
  const lines: Record<string, unknown>[] = [];
  const raw: string[] = [];
  let buf = '';
  child.stdout!.on('data', (d: Buffer) => {
    buf += d.toString();
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const l = buf.slice(0, i);
      buf = buf.slice(i + 1);
      raw.push(l);
      try { lines.push(JSON.parse(l)); } catch { /* not JSON */ }
    }
  });
  child.stderr!.on('data', (d: Buffer) => raw.push(`stderr: ${d.toString()}`));
  const exited = new Promise<{ code: number | null; signal: string | null }>((r) => child.on('exit', (code, signal) => r({ code, signal })));
  return { child, lines, raw, exited };
}

async function until(pred: () => boolean | Promise<boolean>, ms: number, what: string) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await pred()) return; await new Promise((r) => setTimeout(r, 50)); }
  throw new Error(`timed out waiting for ${what}`);
}
const results = (s: Sched, task?: string) => s.lines.filter((l) => l.message === 'task result' && (!task || l.task === task));
const runs = async (task?: string) => (await t.pool.query(`select task, scheduler_id, started_at, finished_at, ok, error from ops_task_runs ${task ? 'where task = $1' : ''} order by started_at`, task ? [task] : [])).rows;

/** n creators each with a purchase a year and a half old, not expired: makes expire_due_purchases take a while. */
async function duePurchases(n: number): Promise<string[]> {
  const ids: string[] = [];
  for (let i = 0; i < n; i++) ids.push((await newCreator(t.pool)).creatorId);
  const c = await t.connect();
  try {
    await c.query(`set session_replication_role = replica`);
    await c.query(
      `insert into credit_entries (creator_id, kind, micro_credits, idempotency_key, created_at, expires_after_months)
       select id, 'purchase', $2, 'due-' || id::text, $3, 12 from unnest($1::uuid[]) as id`,
      [ids, 5 * CREDIT, new Date(Date.now() - 540 * DAY)],
    );
  } finally { await c.end(); }
  return ids;
}
const expiriesOf = async (ids: string[]) => (await t.pool.query(`select creator_id, count(*)::int as n from credit_entries where kind = 'purchase_expiry' and creator_id = any($1::uuid[]) group by creator_id`, [ids])).rows;

describe('tools/ops/run-scheduler.ts as a process', () => {
  it('runs all six tasks, writes their heartbeats, prints one JSON line each, never the database password; SIGTERM stops it with exit 0', async () => {
    const s = start({});
    try {
      await until(() => new Set(results(s).filter((r) => r.outcome === 'ok').map((r) => r.task)).size === 6, 60_000, 'six tasks ok');
      const tasks = new Set((await runs()).map((r) => r.task));
      expect([...tasks].sort()).toEqual(['charge_pending_model_calls', 'deliver_alerts', 'expire_due_purchases', 'expire_leases', 'raise_open_model_calls', 'sweep_stale_jobs']);
    } finally {
      s.child.kill('SIGTERM');
    }
    expect(await s.exited).toEqual({ code: 0, signal: null });
    expect(s.lines.at(-1)?.message).toBe('scheduler stopped');
    const password = new URL(t.url).password;
    expect(password.length).toBeGreaterThan(3);
    expect(s.raw.join('\n')).not.toContain(password);
  }, 120_000);

  it('a task that throws every run (BOUGHT_CREDITS_MONTHS not a number: expire_due_purchases reads it each run) is reported as an error each run, its heartbeat says why, the other tasks go on and the process lives; a missing CREDIT_COVERS_USD_MICROS is read only when there is something to charge', async () => {
    const s = start({ BOUGHT_CREDITS_MONTHS: 'twelve', CREDIT_COVERS_USD_MICROS: undefined });
    const since = new Date();
    try {
      await until(() => results(s, 'expire_due_purchases').filter((r) => r.outcome === 'error').length >= 3 && results(s, 'expire_leases').filter((r) => r.outcome === 'ok').length >= 3, 60_000, 'three failed and three good runs');
      const failed = (await runs('expire_due_purchases')).filter((r) => !r.ok && r.started_at >= since);
      expect(failed.length).toBeGreaterThanOrEqual(3);
      expect(failed[0].error).toMatch(/BOUGHT_CREDITS_MONTHS/);
      expect(results(s, 'charge_pending_model_calls').some((r) => r.outcome === 'ok')).toBe(true);
      expect(s.child.exitCode).toBeNull();
    } finally {
      s.child.kill('SIGTERM');
    }
    expect((await s.exited).code).toBe(0);
  }, 120_000);

  it('two copies at once: every due purchase is expired exactly once, the runs of one task never overlap across the copies, and a copy that finds a task running elsewhere reports it busy', async () => {
    const ids = await duePurchases(1500);
    const since = new Date();
    const a = start({});
    const b = start({});
    try {
      await until(async () => (await expiriesOf(ids)).length === ids.length, 120_000, 'every purchase expired');
      await new Promise((r) => setTimeout(r, 2_500));
    } finally {
      a.child.kill('SIGTERM');
      b.child.kill('SIGTERM');
    }
    expect((await a.exited).code).toBe(0);
    expect((await b.exited).code).toBe(0);
    const ex = await expiriesOf(ids);
    expect(ex.length).toBe(ids.length);
    expect(ex.every((r) => r.n === 1)).toBe(true);
    for (const task of ['expire_due_purchases', 'charge_pending_model_calls', 'expire_leases']) {
      const rs = (await runs(task)).filter((r) => r.started_at >= since);
      for (let i = 1; i < rs.length; i++) {
        if (rs[i].scheduler_id !== rs[i - 1].scheduler_id) expect(rs[i].started_at.getTime(), task).toBeGreaterThanOrEqual(rs[i - 1].finished_at.getTime() - 5);
      }
      expect(new Set(rs.map((r) => r.scheduler_id)).size, task).toBeLessThanOrEqual(2);
    }
    const busy = [...a.lines, ...b.lines].filter((l) => l.outcome === 'busy');
    expect(busy.length).toBeGreaterThan(0);
  }, 300_000);

  it('SIGTERM in the middle of a long run lets it finish (its result and heartbeat written, exit 0); a second signal exits 1 at once; a stop grace shorter than the run exits 1 and the next start finishes the work', async () => {
    // 1. grace long enough
    let ids = await duePurchases(1500);
    let s = start({ SCHEDULER_STOP_GRACE_MS: '120000' });
    await until(() => s.lines.some((l) => l.message === 'scheduler started'), 30_000, 'started');
    await new Promise((r) => setTimeout(r, 700));
    s.child.kill('SIGTERM');
    let ex = await s.exited;
    expect(ex.code).toBe(0);
    expect(results(s, 'expire_due_purchases').some((r) => r.outcome === 'ok')).toBe(true);
    expect((await expiriesOf(ids)).length).toBe(ids.length);

    // 2. a second signal while runs are still in progress
    ids = await duePurchases(1500);
    s = start({ SCHEDULER_STOP_GRACE_MS: '120000' });
    await until(() => s.lines.some((l) => l.message === 'scheduler started'), 30_000, 'started');
    await new Promise((r) => setTimeout(r, 500));
    s.child.kill('SIGTERM');
    await new Promise((r) => setTimeout(r, 100));
    const t0 = Date.now();
    s.child.kill('SIGINT');
    ex = await s.exited;
    expect(ex.code).toBe(1);
    expect(Date.now() - t0).toBeLessThan(3_000);
    expect(s.lines.some((l) => l.message === 'second signal: exiting now')).toBe(true);

    // 3. a short grace: exit 1, part done; the next start finishes it, each purchase expired once
    ids = await duePurchases(1500);
    s = start({ SCHEDULER_STOP_GRACE_MS: '300' });
    await until(() => s.lines.some((l) => l.message === 'scheduler started'), 30_000, 'started');
    await new Promise((r) => setTimeout(r, 500));
    s.child.kill('SIGTERM');
    ex = await s.exited;
    expect(ex.code).toBe(1);
    const partly = (await expiriesOf(ids)).length;
    s = start({});
    await until(async () => (await expiriesOf(ids)).length === ids.length, 120_000, 'rest expired');
    s.child.kill('SIGTERM');
    await s.exited;
    expect((await expiriesOf(ids)).every((r) => r.n === 1)).toBe(true);
    console.log('short grace: purchases expired before exit', partly, 'of', ids.length);
  }, 600_000);
});

describe('tools/ops/run-scheduler.ts when the database goes away', () => {
  /** A TCP proxy to the test database that can cut every connection (reset), refuse new ones, or hold them silent. */
  async function proxy() {
    const target = new URL(t.url);
    const socks = new Set<net.Socket>();
    let mode: 'up' | 'down' | 'blackhole' = 'up';
    const server = net.createServer((client) => {
      if (mode === 'down') { client.destroy(); return; }
      if (mode === 'blackhole') { socks.add(client); client.on('error', () => {}); client.on('close', () => socks.delete(client)); return; }
      const upstream = net.connect(Number(target.port), target.hostname);
      socks.add(client); socks.add(upstream);
      const end = () => { client.destroy(); upstream.destroy(); socks.delete(client); socks.delete(upstream); };
      client.on('error', end); upstream.on('error', end); client.on('close', end); upstream.on('close', end);
      client.pipe(upstream); upstream.pipe(client);
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const u = new URL(t.url);
    u.hostname = '127.0.0.1';
    u.port = String((server.address() as net.AddressInfo).port);
    return {
      url: u.toString(),
      set(m: 'up' | 'down' | 'blackhole') { mode = m; for (const s of socks) s.destroy(); socks.clear(); },
      cutHeld() { for (const s of socks) s.destroy(); socks.clear(); },
      close: () => new Promise<void>((r) => { for (const s of socks) s.destroy(); server.close(() => r()); }),
    };
  }

  it('connections reset and refused for 5 s: each run in that time is reported heartbeat_failed (or error), the process lives, and once the database is back every task runs and writes its heartbeat again', async () => {
    const p = await proxy();
    const s = start({}, p.url);
    try {
      await until(() => new Set(results(s).filter((r) => r.outcome === 'ok').map((r) => r.task)).size === 6, 60_000, 'six tasks ok');
      p.set('down');
      const cutAt = new Date();
      await new Promise((r) => setTimeout(r, 5_000));
      const during = results(s).filter((r) => r.outcome !== 'ok' && r.outcome !== 'busy');
      expect(during.length).toBeGreaterThan(0);
      expect(s.child.exitCode).toBeNull();
      p.set('up');
      const backAt = new Date();
      await until(async () => new Set((await runs()).filter((r) => r.ok && r.started_at >= backAt).map((r) => r.task)).size === 6, 60_000, 'six heartbeats after the database came back');
      expect(s.child.exitCode).toBeNull();
      void cutAt;
    } finally {
      s.child.kill('SIGTERM');
      const ex = await s.exited;
      await p.close();
      expect(ex.code).toBe(0);
    }
  }, 180_000);

  it('RISK: a database that goes SILENT (a network partition: connections accepted, nothing answered) stalls the whole loop, not only one task: tick waits for every task and the pool has no connect or query timeout; it goes on only once the held connections fail (the kernel gives up after minutes in a real partition)', async () => {
    const p = await proxy();
    const s = start({ OPS_TASK_TIMEOUT_SECONDS: '2' }, p.url);
    try {
      await until(() => new Set(results(s).filter((r) => r.outcome === 'ok').map((r) => r.task)).size === 6, 60_000, 'six tasks ok');
      p.set('blackhole');
      await new Promise((r) => setTimeout(r, 1_500));
      const before = results(s).length;
      await new Promise((r) => setTimeout(r, 8_000));
      const during = results(s).slice(before);
      // what was reported while silent (timeouts are reported; connects that hang are not)
      console.log('while silent, 8 s:', JSON.stringify(during.map((r) => [r.task, r.outcome])));
      expect(during.filter((r) => r.outcome === 'ok')).toEqual([]);
      expect(s.child.exitCode).toBeNull();
      p.set('up'); // the held sockets are reset, as a kernel would after its retries
      const backAt = new Date();
      await until(async () => new Set((await runs()).filter((r) => r.ok && r.started_at >= backAt).map((r) => r.task)).size === 6, 90_000, 'six heartbeats after the partition');
      expect(s.child.exitCode).toBeNull();
    } finally {
      s.child.kill('SIGTERM');
      await s.exited;
      await p.close();
    }
  }, 240_000);
});
