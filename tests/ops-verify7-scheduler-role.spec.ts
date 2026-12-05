// Verifier, web-and-fixes pass (2026-12-05, docs/verification/web-and-fixes-2026-12-05.md, fork C): the scheduler's
// entry point (tools/ops/run-scheduler.ts) now runs every statement as service_role (lib/db's servicePool, 7c6ab58),
// where it ran as the owner before. Does every one of its tasks still work with only service_role's rights?
//
// The real process, on the local Postgres, logged in as a NOINHERIT role that is only a member of service_role (as on
// Supabase, where the login `postgres` is switched to service_role for every statement): every task at a 1 s interval
// for a few seconds, an alert waiting to be delivered to a local webhook, the projects' sweeps on a local store. Then the
// heartbeats (ops_task_runs) say which task ran and whether it worked.
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { SERVICE_ROLE } from '../lib/db';
import { createLedgerTestDb, type LedgerTestDb } from './helpers/ledger-db';
import { PROJECT_ENV } from './helpers/projects-fakes';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
let t: LedgerTestDb;
let loginUrl: string;
let login: string;
let dir: string;

beforeAll(async () => {
  t = await createLedgerTestDb('v7c_sched', { poolSize: 4 });
  login = `vf_v7c_sched_${randomBytes(4).toString('hex')}`;
  const pw = randomBytes(12).toString('hex');
  await t.pool.query(`create role ${login} login noinherit password '${pw}'`);
  await t.pool.query(`grant ${SERVICE_ROLE} to ${login}`);
  await t.pool.query(`grant connect on database ${new URL(t.url).pathname.slice(1)} to ${login}`);
  const u = new URL(t.url);
  u.username = login;
  u.password = pw;
  loginUrl = u.toString();
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-v7c-sched-'));
}, 60_000);

afterAll(async () => {
  if (t) {
    await t.drop();
    const a = new pg.Client({ connectionString: process.env.DATABASE_URL });
    await a.connect();
    await a.query(`drop role if exists ${login}`).catch(() => {});
    await a.end();
  }
  if (dir) fs.rmSync(dir, { recursive: true, force: true });
});

describe('tools/ops/run-scheduler.ts as service_role only', () => {
  it('every task of the scheduler runs and succeeds with service_role\'s rights alone; an alert is delivered', async () => {
    const received: string[] = [];
    const hook = http.createServer((req, res) => { let b = ''; req.on('data', (d) => (b += d)); req.on('end', () => { received.push(b); res.writeHead(200).end('ok'); }); });
    await new Promise<void>((r) => hook.listen(0, '127.0.0.1', () => r()));
    const port = (hook.address() as { port: number }).port;
    await t.pool.query(`insert into public.alerts (kind, detail) values ('v7c_probe', '{"n": 1}'::jsonb)`);
    const env: Record<string, string> = {
      PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? dir, LANG: 'C.UTF-8',
      ...PROJECT_ENV, OPEN_MODEL_CALL_ALERT_MINUTES: '5',
      DATABASE_URL: loginUrl, PROJECT_STORE_DIR: path.join(dir, 'store'), ALERT_WEBHOOK_URL: `http://127.0.0.1:${port}/hook`,
      EXPIRE_LEASES_INTERVAL_SECONDS: '1', SWEEP_STALE_JOBS_INTERVAL_SECONDS: '1', DELIVER_ALERTS_INTERVAL_SECONDS: '1',
      CHARGE_PENDING_INTERVAL_SECONDS: '1', EXPIRE_PURCHASES_INTERVAL_SECONDS: '1', RAISE_OPEN_MODEL_CALLS_INTERVAL_SECONDS: '1',
      SWEEP_PROJECT_STRAYS_INTERVAL_SECONDS: '1', PURGE_DELETED_PROJECT_FILES_INTERVAL_SECONDS: '1', SCHEDULER_POLL_MS: '200',
    };
    fs.mkdirSync(env.PROJECT_STORE_DIR, { recursive: true });
    const child = spawn(process.execPath, ['--import', 'tsx', path.join(ROOT, 'tools', 'ops', 'run-scheduler.ts')], { cwd: ROOT, env });
    let out = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (out += d));
    await new Promise((r) => setTimeout(r, 9000));
    child.kill('SIGTERM');
    await new Promise((r) => child.once('exit', r));
    hook.close();
    const runs = (await t.pool.query(`select task, bool_and(ok) as ok, count(*)::int as n, max(error) as error from public.ops_task_runs group by task order by task`)).rows;
    const errors = out.split('\n').filter((l) => /"level":"error"/.test(l)).map((l) => { try { const j = JSON.parse(l); return `${j.task ?? ''}: ${j.error ?? j.message}`; } catch { return l; } });
    console.log('heartbeats:', JSON.stringify(runs), '\nerrors:', JSON.stringify([...new Set(errors)].slice(0, 12)));
    const tasks = ['expire_leases', 'sweep_stale_jobs', 'deliver_alerts', 'charge_pending_model_calls', 'expire_due_purchases', 'raise_open_model_calls', 'sweep_project_strays', 'purge_deleted_project_files'];
    expect(runs.map((r) => r.task).sort()).toEqual([...tasks].sort());
    for (const r of runs) expect({ task: r.task, ok: r.ok, error: r.error }).toEqual({ task: r.task, ok: true, error: null });
    expect(received.some((b) => b.includes('v7c_probe'))).toBe(true);
  }, 60_000);
});
