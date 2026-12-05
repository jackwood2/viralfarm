// REQ-PROD-81 in the real program: tools/worker/run-worker.ts passes lib/ops' alertingProblemReporter to the runner, so
// the agent of a real worker is offered report_problem and its instructions say so. (tests/req-prod-81.spec.ts proves
// the tool itself on a harness; this proves the worker wires it.) The real entry point in its REAL mode (not --dry),
// with the model provider a local stand-in (MODEL_UPSTREAM_URL) that records what the Agent SDK sent, the stand-in
// renderer, and the chaos suite's network guard (tests/chaos/bin/preload.mjs) so no request can leave the machine.
// Also checks the billing proxy now names its instance on each call (REQ-PROD-58: settleOpenModelCalls).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { purchaseCredits } from '../lib/credits';
import { createProject, LocalDirProjectStore, sendInput } from '../lib/projects';
import { SERVICE_ROLE } from '../lib/db';
import { REPORT_TOOL } from '../lib/runner';
import { createLedgerTestDb, type LedgerTestDb } from './helpers/ledger-db';
import { startUpstream, type Upstream } from './helpers/gateway';
import { scriptModel, MCP_PREFIX, type ScriptedModel } from './helpers/runner-upstream';
import { ROOT, SETTINGS } from './helpers/web-app';

const PRELOAD = path.join(ROOT, 'tests', 'chaos', 'bin', 'preload.mjs');
let t: LedgerTestDb;
let up: Upstream;
let model: ScriptedModel;
let loginUrl = '';
let login = '';
let tmp = '';
let child: ChildProcess | null = null;
const ENV: Record<string, string> = { ...SETTINGS, PROJECT_LEASE_MS: '6000' };

beforeAll(async () => {
  t = await createLedgerTestDb('workerreport', { poolSize: 6 });
  login = `vf_wrep_${randomBytes(4).toString('hex')}`;
  const pw = randomBytes(12).toString('hex');
  await t.pool.query(`create role ${login} login noinherit password '${pw}'`);
  await t.pool.query(`grant ${SERVICE_ROLE} to ${login}`);
  await t.pool.query(`grant connect on database ${new URL(t.url).pathname.slice(1)} to ${login}`);
  const u = new URL(t.url);
  u.username = login;
  u.password = pw;
  loginUrl = u.toString();
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-wrep-'));
  fs.mkdirSync(path.join(tmp, 'store'));
  up = await startUpstream();
  // The agent asks the creator a question at once: the turn ends at the first request.
  model = scriptModel(up, ENV.AGENT_MODEL, [{ tools: [{ name: 'ask_creator', input: { question: 'Which cat?' } }] }, { text: 'Done.' }, { text: 'Done.' }]);
}, 120_000);

afterAll(async () => {
  if (child && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  await new Promise((r) => setTimeout(r, 300));
  await up?.close();
  await t?.drop();
  const pg = (await import('pg')).default;
  const admin = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await admin.connect();
  try { await admin.query(`drop role if exists ${login}`); } finally { await admin.end(); }
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('the real worker offers the agent report_problem', () => {
  it('the Agent SDK\'s request through the worker lists report_problem among its tools and its instructions name it; the call names the proxy\'s instance', async () => {
    const env = {
      PATH: process.env.PATH ?? '', HOME: tmp, LANG: 'C.UTF-8', TMPDIR: tmp, ...ENV,
      DATABASE_URL: loginUrl, PROJECT_STORE_DIR: path.join(tmp, 'store'), WORKER_DATA_DIR: path.join(tmp, 'w'),
      SCREENING_SECRET: randomBytes(24).toString('hex'), SCREENING_PORT: '0',
      MODEL_UPSTREAM_URL: up.url, ANTHROPIC_API_KEY: 'sk-ant-test-worker-report-not-a-key-0000000000',
      ELEVENLABS_API_KEY: 'test-not-a-key', ELEVENLABS_BASE_URL: 'http://127.0.0.1:9',
      AGENT_MAX_OUTPUT_TOKENS: '4096', WORKER_RENDERER: 'standin',
      VOICE_MODEL: 'test-voice-model', VOICE_ID: 'test-voice', VOICE_USD_MICROS_PER_CHARACTER: '100', VOICE_RETRIES: '1', VOICE_MAX_CHARACTERS: '500', VOICE_REQUEST_TIMEOUT_MS: '20000',
    };
    const log: string[] = [];
    child = spawn(process.execPath, ['--import', 'tsx', '--import', PRELOAD, path.join(ROOT, 'tools', 'worker', 'run-worker.ts')], { cwd: ROOT, env });
    child.stdout?.on('data', (d) => log.push(d.toString()));
    child.stderr?.on('data', (d) => log.push(d.toString()));
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`the worker did not start: ${log.join('').slice(-2000)}`)), 90_000);
      child!.stdout?.on('data', () => { if (/WORKER READY/.test(log.join(''))) { clearTimeout(timer); resolve(); } });
      child!.once('exit', (code) => { clearTimeout(timer); reject(new Error(`the worker exited ${code}: ${log.join('').slice(-2000)}`)); });
    });

    const creatorId = (await t.pool.query(`insert into public.creators (user_id) values ($1) returning id`, [randomUUID()])).rows[0].id as string;
    const bought = await purchaseCredits(t.pool, { creatorId, microCredits: 100 * 1_000_000, hasPaidPlan: true, verified: true, idempotencyKey: `wrep-${randomUUID()}` }, { env: ENV });
    expect(bought.ok).toBe(true);
    const { projectId } = await createProject(t.pool, { creatorId, title: 'a cat' });
    const sent = await sendInput({ db: t.pool, store: new LocalDirProjectStore(path.join(tmp, 'store')), screener: { screen: async () => ({ allowed: true as const }) }, env: ENV }, { projectId, creatorId, input: { kind: 'idea', text: 'A cat in a café', wants: 'video' } });
    expect(sent.ok).toBe(true);

    const end = Date.now() + 90_000;
    while (!model.requests.some((r) => (r.body.tools ?? []).length > 0) && Date.now() < end) await new Promise((r) => setTimeout(r, 200));
    const req = model.requests.find((r) => (r.body.tools ?? []).length > 0);
    expect(req, `no request with tools reached the stand-in: ${log.join('').slice(-1500)}`).toBeTruthy();
    const names = (req!.body.tools ?? []).map((x) => x.name);
    expect(names).toContain(`${MCP_PREFIX}${REPORT_TOOL}`);
    expect(JSON.stringify(req!.body.system ?? '')).toContain(REPORT_TOOL);
    expect(log.join('')).not.toMatch(/CHAOS NETWORK GUARD BLOCKED/);
    // The billing proxy names its instance (the worker's heartbeat) on the call it opened.
    const calls = (await t.pool.query(`select c.proxy_instance, exists (select 1 from public.program_heartbeats h where h.instance = c.proxy_instance and h.program = 'worker') as beating from public.credit_model_calls c where c.project_id = $1`, [projectId])).rows;
    expect(calls.length).toBeGreaterThan(0);
    for (const c of calls) expect(c).toMatchObject({ beating: true });
    child.kill('SIGTERM');
    await new Promise<void>((r) => { if (child!.exitCode !== null || child!.signalCode !== null) r(); else child!.once('exit', () => r()); });
  }, 180_000);
});
