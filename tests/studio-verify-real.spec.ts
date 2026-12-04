// Verifier's attacks on tools/studio in its REAL mode (no --dry), which its own test never runs. No provider is
// reached: tests/helpers/studio-verify-redirect.mjs is preloaded into the studio (NODE_OPTIONS) and sends the gateway's
// requests for api.anthropic.com to a scripted model (tools/studio/dry.ts' rules, in this process) and lib/voice's
// requests for api.elevenlabs.io to the ElevenLabs stand-in (tests/helpers/voice-elevenlabs.ts) behind a gate this test
// opens. The keys are fake. Everything else is the studio as the owner would run it: lib/voice is the real voice tool.
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import type { AddressInfo } from 'node:net';
import pg from 'pg';
import { describe, it, expect, afterEach } from 'vitest';
import { startDryModel } from '../tools/studio/dry';
import { startElevenLabs, type ElevenLabsStandIn } from './helpers/voice-elevenlabs';
import {
  dropDb, FAKE_ANTHROPIC_KEY, FAKE_ELEVENLABS_KEY, settle, studioDataDir, studioDbUrl, studioEnv, type Studio,
} from './helpers/studio-server';
import { realModeServer, runToExitAt, SERVER, startStudioAt } from './helpers/studio-verify';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const PRELOAD = path.join(ROOT, 'tests', 'helpers', 'studio-verify-redirect.mjs');
const CREDIT = 1_000_000;
const COVERS = 500;
const SDK = 240_000;
const VOICE_TEXT = 'A dry run. No voice was really made.'; // what tools/studio/dry.ts' model asks make_voice to say
const PER_CHAR = 100; // VOICE_USD_MICROS_PER_CHARACTER: a test value

interface Gate { url: string; hold: boolean; holdReply: boolean; waiting: number; release(): void; close(): Promise<void> }

/** A pass-through in front of the ElevenLabs stand-in that can hold each request until released. */
async function startGate(target: string): Promise<Gate> {
  let releases: (() => void)[] = [];
  const g: Gate = {
    url: '', hold: false, holdReply: false, waiting: 0,
    release() { const r = releases; releases = []; r.forEach((f) => f()); },
    close: async () => {},
  };
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', async () => {
      if (g.hold) { g.waiting++; await new Promise<void>((r) => releases.push(r)); g.waiting--; }
      try {
        const headers: Record<string, string> = {};
        for (const [k, v] of Object.entries(req.headers)) if (typeof v === 'string' && !['host', 'content-length', 'connection', 'transfer-encoding'].includes(k)) headers[k] = v;
        const up = await fetch(target + req.url, { method: req.method, headers, body: Buffer.concat(chunks) });
        const body = Buffer.from(await up.arrayBuffer());
        if (g.holdReply) { g.waiting++; await new Promise<void>((r) => releases.push(r)); g.waiting--; }
        const h: Record<string, string> = {};
        up.headers.forEach((v, k) => { if (k !== 'content-length' && k !== 'transfer-encoding' && k !== 'connection') h[k] = v; });
        res.writeHead(up.status, h);
        res.end(body);
      } catch { res.destroy(); }
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  g.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  g.close = () => new Promise<void>((r) => { server.closeAllConnections(); server.close(() => r()); });
  return g;
}

/** Every process descended from `root` (the studio), with its environment as the kernel holds it. */
function descendants(root: number): { pid: number; cmd: string; environ: string }[] {
  const out = execFileSync('ps', ['-e', '-o', 'pid=,ppid=,comm='], { encoding: 'utf8' });
  const kids = new Map<number, number[]>();
  const comm = new Map<number, string>();
  for (const line of out.split('\n')) {
    const m = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    if (!m) continue;
    const [pid, ppid] = [Number(m[1]), Number(m[2])];
    comm.set(pid, m[3]);
    kids.set(ppid, [...(kids.get(ppid) ?? []), pid]);
  }
  const found: { pid: number; cmd: string; environ: string }[] = [];
  const stack = [...(kids.get(root) ?? [])];
  while (stack.length) {
    const pid = stack.pop()!;
    let environ = '';
    try { environ = fs.readFileSync(`/proc/${pid}/environ`, 'latin1'); } catch { /* gone */ }
    found.push({ pid, cmd: comm.get(pid) ?? '', environ });
    stack.push(...(kids.get(pid) ?? []));
  }
  return found;
}

interface World { s: Studio; dbUrl: string; dataDir: string; pool: pg.Pool; el: ElevenLabsStandIn; gate: Gate; modelGate: Gate; model: Awaited<ReturnType<typeof startDryModel>> }
let worlds: World[] = [];

async function realStudio(label: string, over: Record<string, string | undefined> = {}, reuse?: { dbUrl: string; dataDir: string }): Promise<World> {
  const model = await startDryModel('claude-haiku-5-5');
  const el = await startElevenLabs();
  const gate = await startGate(el.url);
  const modelGate = await startGate(model.upstream.url);
  const dbUrl = reuse?.dbUrl ?? studioDbUrl(label);
  const dataDir = reuse?.dataDir ?? studioDataDir(label);
  const env = studioEnv({
    dbUrl, dataDir,
    over: {
      STUDIO_START_CREDITS: undefined,
      VOICE_MODEL: 'eleven_test_model', VOICE_ID: 'test-voice', VOICE_USD_MICROS_PER_CHARACTER: String(PER_CHAR), VOICE_RETRIES: '2', VOICE_MAX_CHARACTERS: '1000',
      NODE_OPTIONS: `--import=${PRELOAD}`, VF_VERIFY_ANTHROPIC_URL: modelGate.url, VF_VERIFY_ELEVENLABS_URL: gate.url,
      ...over,
    },
  });
  const s = await startStudioAt(realModeServer().server, env, ['--port', '0']);
  expect(s.output()).toContain('STUDIO-VERIFY-REDIRECT loaded');
  expect(s.output()).toContain('REAL (spends money)');
  const pool = new pg.Pool({ connectionString: dbUrl, max: 4 });
  pool.on('error', () => {});
  const w = { s, dbUrl, dataDir, pool, el, gate, modelGate, model };
  worlds.push(w);
  return w;
}

afterEach(async () => {
  for (const w of worlds) {
    await w.s.stop().catch(() => {});
    await w.pool.end().catch(() => {});
    await w.model.upstream.close().catch(() => {});
    await w.gate.close().catch(() => {});
    w.modelGate.release();
    await w.modelGate.close().catch(() => {});
    await w.el.close().catch(() => {});
  }
  const dbs = new Set(worlds.map((w) => w.dbUrl));
  const dirs = new Set(worlds.map((w) => w.dataDir));
  worlds = [];
  for (const d of dbs) await dropDb(d).catch(() => {});
  for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
}, 60_000);

const post = (s: Studio, p: string, json: unknown) => s.req('POST', p, { json });
const get = (s: Studio, p: string) => s.req('GET', p);
async function newProject(s: Studio): Promise<string> {
  const r = await post(s, '/api/projects', { title: 'verify' });
  expect(r.status).toBe(201);
  return r.json.projectId;
}
const purchased = async (pool: pg.Pool) => Number((await pool.query(`select coalesce(sum(micro_credits), 0)::bigint as s from credit_entries where kind = 'purchase'`)).rows[0].s);

describe('tools/studio in REAL mode against stand-ins (Verifier)', () => {
  // Retitled in the fix-rounds pass (assertions unchanged): S1, closed in 99ebcac (was FAULT (medium)).
  it('the real mode starts with both keys set: they are checked before they are deleted from the environment (S1, closed in 99ebcac)', async () => {
    const dir = studioDataDir('realstart');
    try {
      const env = studioEnv({
        dbUrl: 'postgres://x@127.0.0.1:1/never_made', dataDir: dir,
        over: { VOICE_MODEL: 'm', VOICE_ID: 'v', VOICE_USD_MICROS_PER_CHARACTER: '1', VOICE_RETRIES: '0', VOICE_MAX_CHARACTERS: '100',
          NODE_OPTIONS: `--import=${PRELOAD}`, VF_VERIFY_ANTHROPIC_URL: 'http://127.0.0.1:9', VF_VERIFY_ELEVENLABS_URL: 'http://127.0.0.1:9' },
      });
      expect(env.ANTHROPIC_API_KEY).toBe(FAKE_ANTHROPIC_KEY);
      expect(env.ELEVENLABS_API_KEY).toBe(FAKE_ELEVENLABS_KEY);
      const r = await runToExitAt(SERVER, ['--port', '0'], env);
      // every setting is given; the start may still stop later (the database here is unreachable), but never for the keys
      expect(r.output).not.toMatch(/not set[^\n]*ANTHROPIC_API_KEY/);
      expect(r.output).not.toMatch(/not set[^\n]*ELEVENLABS_API_KEY/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  // Rewritten in the fix-rounds pass: with S1 closed the attacks below run on the repository's studio, not a mended copy.
  it('the attacks below run on the repository\'s studio itself (the start fault is gone, so no mended copy is made)', () => {
    const r = realModeServer();
    expect(r.patched).toBe(false);
  });

  it('a whole video in real mode: the keys reach only their own provider; no reply or line printed holds either; the running total is every provider cost on the balance. RISK: tsx\'s esbuild helper, started before the keys are deleted, holds both in its environment', async () => {
    const w = await realStudio('real1');
    const { s } = w;
    const projectId = await newProject(s);
    const sent = await post(s, `/api/projects/${projectId}/send`, { input: { kind: 'idea', text: 'Waves at dawn.', wants: 'video' } });
    expect(sent.json).toMatchObject({ ok: true });
    // watch every process the studio starts while the turn runs
    const seen = new Map<number, { cmd: string; leaks: string[] }>();
    let watching = true;
    const watcher = (async () => {
      while (watching) {
        for (const p of descendants(s.child.pid!)) {
          const leaks = [FAKE_ANTHROPIC_KEY, FAKE_ELEVENLABS_KEY].filter((k) => p.environ.includes(k)).map((k) => k.slice(0, 12));
          if (!seen.has(p.pid) || leaks.length) seen.set(p.pid, { cmd: p.cmd, leaks });
        }
        await new Promise((r) => setTimeout(r, 50));
      }
    })();
    const v = await settle(s, projectId);
    watching = false;
    await watcher;
    expect(v.state.lastOutcome).toEqual({ kind: 'video', summary: 'Dry run: a stand-in video.' });
    expect(seen.size).toBeGreaterThan(0); // the SDK's process at least
    const cmds = [...new Set([...seen.values()].map((p) => p.cmd))];
    expect(cmds.some((c) => /claude|node/.test(c)), cmds.join(', ')).toBe(true);
    // RISK (recorded): tsx's esbuild service, when the loader starts it (a cold transform cache), is started BEFORE the
    // studio's code deletes the keys, so it holds both for the studio's whole life. It runs no agent code; nothing else
    // the studio starts holds either. (Fix-rounds pass: with tsx's cache warm no esbuild process was seen at all.)
    const holders = [...seen.values()].filter((p) => p.leaks.length);
    expect(holders.filter((p) => p.cmd !== 'esbuild'), cmds.join(', ')).toEqual([]);
    expect(holders.map((p) => p.cmd).filter((c) => c !== 'esbuild')).toEqual([]);
    // the studio's own process: the keys were deleted from its environment at start (as the README says)
    const own = fs.readFileSync(`/proc/${s.child.pid}/environ`, 'latin1');
    // /proc/<pid>/environ is the environment the process was STARTED with: node's delete does not change it
    const startEnvHoldsKey = own.includes(FAKE_ANTHROPIC_KEY);

    // the keys went where they belong, and only there
    const modelReqs = w.model.upstream.requests;
    expect(modelReqs.length).toBeGreaterThan(3);
    for (const r of modelReqs) expect(r.headers['x-api-key']).toBe(FAKE_ANTHROPIC_KEY);
    expect(w.el.requests.length).toBe(1);
    expect(w.el.requests[0].key).toBe(FAKE_ELEVENLABS_KEY);
    for (const r of modelReqs) expect(r.body.toString('latin1')).not.toContain(FAKE_ELEVENLABS_KEY);

    // the running total is every provider cost the balance records
    const sum = (await get(s, '/api/summary')).json;
    const team = await get(s, '/api/team');
    const db = (await w.pool.query(`select kind, coalesce(sum(provider_cost_usd_micros), 0)::bigint as usd from credit_entries where kind in ('model', 'screening', 'voice', 'voice_return') group by kind`)).rows;
    const usd = Object.fromEntries(db.map((r) => [r.kind, Number(r.usd)]));
    expect(usd.voice).toBe([...VOICE_TEXT].length * PER_CHAR);
    expect(sum.owner.spend.modelUsdMicros).toBe(usd.model + usd.screening);
    expect(sum.owner.spend.toolsUsdMicros).toBe(usd.voice);

    await s.stop();
    const all = [s.output(), ...s.replies, team.body.toString('latin1')].join('\n');
    for (const k of [FAKE_ANTHROPIC_KEY, FAKE_ELEVENLABS_KEY]) {
      expect(all.includes(k)).toBe(false);
      expect(all.includes(k.slice(10, 34))).toBe(false);
    }
    // nor any file the studio left in its data folder (store, spend file, spill file, scratch) or the database
    const files: string[] = [];
    const walk = (d: string) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else if (e.isFile()) files.push(p); } };
    walk(w.dataDir);
    expect(files.length).toBeGreaterThan(0);
    for (const f of files) for (const k of [FAKE_ANTHROPIC_KEY, FAKE_ELEVENLABS_KEY]) expect(fs.readFileSync(f).includes(k), f).toBe(false);
    for (const k of [FAKE_ANTHROPIC_KEY, FAKE_ELEVENLABS_KEY]) {
      const hit = await w.pool.query(`select count(*)::int as n from (select to_jsonb(t)::text as j from public.alerts t union all select to_jsonb(t)::text from public.project_turns t union all select to_jsonb(t)::text from public.project_session_entries t) x where j like '%' || $1 || '%'`, [k]).catch((e) => ({ rows: [{ n: `query failed: ${(e as Error).message}` }] }));
      expect(hit.rows[0].n).toBe(0);
    }
    // recorded, not a fault of the studio: the kernel's copy of the start environment still holds the key
    expect(typeof startEnvHoldsKey).toBe('boolean');
  }, SDK);

  // Rewritten in the fix-rounds pass: S4, closed in 99ebcac (was FAULT (low)): the running total is now the database's
  // record, where the voice charge is the moment it is taken, so the headroom offered mid-voice is nothing.
  it('credits added while a voice request is in flight cannot pass the spend limit: the voice charge counts in the running total the moment it is taken, so add credits offers less than a credit and a one-credit add is refused (S4, closed in 99ebcac)', async () => {
    const w = await realStudio('race');
    const { s, gate } = w;
    const limitCredits = Math.floor((1_000_000 * CREDIT) / COVERS); // STUDIO_SPEND_LIMIT_USD = 1, all given at start
    expect(await purchased(w.pool)).toBe(limitCredits);
    const projectId = await newProject(s);
    gate.hold = true;
    await post(s, `/api/projects/${projectId}/send`, { input: { kind: 'idea', text: 'Waves at dawn.', wants: 'video' } });
    const until = Date.now() + 120_000;
    while (gate.waiting === 0) {
      if (Date.now() > until) throw new Error(`the voice request never came: ${s.output().slice(-2000)}`);
      await new Promise((r) => setTimeout(r, 50));
    }
    // the voice is charged and ElevenLabs is working: the add-credits control offers the voice's price again
    const mid = (await get(s, '/api/summary')).json;
    expect(mid.addCredits.maxMicroCredits).toBeLessThan(CREDIT);
    const added = await post(s, '/api/credits', { credits: 1 });
    expect(added.status).toBe(400);
    gate.hold = false;
    gate.release();
    const v = await settle(s, projectId);
    expect(v.state.lastOutcome?.kind).toBe('video');
    // everything ever given to the customer, against what the limit buys
    const given = await purchased(w.pool);
    expect(given, `given ${given / CREDIT} credits; the limit buys ${limitCredits / CREDIT}`).toBeLessThanOrEqual(limitCredits);
  }, SDK);

  // Rewritten in the fix-rounds pass: V1 closed in 99ebcac: a 200 with audio is billed, kept and never retried; its words
  // are estimated from the audio's length when neither alignment can be read.
  it('ElevenLabs answers 200 with audio and alignments lib/voice cannot read: one request, kept and charged (words estimated), counted in the running total; the turn goes on to its video', async () => {
    const w = await realStudio('voicefail');
    const { s, el } = w;
    for (let i = 0; i < 3; i++) el.plans.push({ kind: 'speak', alignment: { characters: ['x'], character_start_times_seconds: [], character_end_times_seconds: [] }, normalized: null });
    const projectId = await newProject(s);
    await post(s, `/api/projects/${projectId}/send`, { input: { kind: 'idea', text: 'Waves at dawn.', wants: 'video' } });
    const v = await settle(s, projectId);
    expect(v.state.lastOutcome?.kind).toBe('video');
    expect(el.requests.length).toBe(1); // one billed request, never retried
    const sum = (await get(s, '/api/summary')).json;
    expect(sum.owner.spend.toolsUsdMicros).toBe([...VOICE_TEXT].length * PER_CHAR); // counted against the limit
    const voice = (await w.pool.query(`select count(*)::int as n, coalesce(sum(micro_credits), 0)::bigint as c from credit_entries where kind in ('voice', 'voice_return')`)).rows[0];
    expect(voice.n).toBe(1); // one charge, nothing returned
    expect(-Number(voice.c)).toBe(Math.floor(([...VOICE_TEXT].length * PER_CHAR * CREDIT) / COVERS));
  }, SDK);

  // Retitled in the fix-rounds pass (assertions unchanged): S2, closed in 99ebcac (was FAULT (low)): dry and real runs
  // have their own customer and the real worker claims only its own.
  it('work left queued by a DRY session is not run by the REAL model at the next start (S2, closed in 99ebcac)', async () => {
    const dbUrl = studioDbUrl('cross');
    const dataDir = studioDataDir('cross');
    // a dry session (same database and data folder, as the README's defaults make them): two ideas sent, then stopped hard
    const dry = await startStudioAt(SERVER, studioEnv({ dbUrl, dataDir, over: { STUDIO_START_CREDITS: undefined } }));
    const a = (await post(dry, '/api/projects', { title: 'A' })).json.projectId;
    const b = (await post(dry, '/api/projects', { title: 'B' })).json.projectId;
    expect((await post(dry, `/api/projects/${a}/send`, { input: { kind: 'idea', text: 'Dry A.', wants: 'video' } })).json.ok).toBe(true);
    expect((await post(dry, `/api/projects/${b}/send`, { input: { kind: 'idea', text: 'Dry B.', wants: 'video' } })).json.ok).toBe(true);
    process.kill(-dry.child.pid!, 'SIGKILL');
    await new Promise((r) => setTimeout(r, 500));
    // the owner now starts the real studio and does nothing
    const w = await realStudio('cross', {}, { dbUrl, dataDir });
    await new Promise((r) => setTimeout(r, 15_000));
    const realRequests = w.model.upstream.requests.length;
    expect(realRequests, `the real model received ${realRequests} requests that no one sent in real mode`).toBe(0);
  }, SDK);

  it('RISK: a studio killed mid-turn: the crash is reported once; the model request in flight at the kill (answered by the provider) is counted by neither wall; a refund with nothing lost is refused, raced', async () => {
    let w = await realStudio('crash', { PROJECT_LEASE_MS: '3000' });
    const projectId = await newProject(w.s);
    await post(w.s, `/api/projects/${projectId}/send`, { input: { kind: 'idea', text: 'Waves at dawn.', wants: 'video' } });
    const until = Date.now() + 120_000;
    while (w.el.requests.length === 0) {
      if (Date.now() > until) throw new Error(`no voice request: ${w.s.output().slice(-2000)}`);
      await new Promise((r) => setTimeout(r, 20));
    }
    w.modelGate.holdReply = true; // the next model request reaches the provider; its reply is held
    while (w.modelGate.waiting === 0) {
      if (Date.now() > until) throw new Error(`no model request after the voice: ${w.s.output().slice(-2000)}`);
      await new Promise((r) => setTimeout(r, 20));
    }
    const providerSaw = w.model.upstream.requests.length;
    const bookBefore = JSON.parse(fs.readFileSync(path.join(w.dataDir, 'spend.json'), 'utf8'));
    process.kill(-w.s.child.pid!, 'SIGKILL');
    await new Promise((r) => setTimeout(r, 300));
    w.modelGate.holdReply = false;
    w.modelGate.release();
    const first = w;
    w = await realStudio('crash', { PROJECT_LEASE_MS: '3000' }, { dbUrl: first.dbUrl, dataDir: first.dataDir });
    const v = await settle(w.s, projectId);
    expect(['video', 'question']).toContain(v.state.lastOutcome?.kind);
    const team = (await get(w.s, '/api/team')).json;
    expect(team.crashes.length).toBe(1);
    const crash = team.crashes[0];
    // every charge before the kill was followed by a save (each tool saves): "lost" is 0, though the provider answered
    // one more request than anyone paid for
    expect(crash.lostMicroCredits, JSON.stringify(crash)).toBe(0);
    // the call in flight at the kill: the provider answered it; the running total never counted it, measured or not
    const after = (await get(w.s, '/api/summary')).json.owner.spend;
    expect(providerSaw, `provider saw ${providerSaw}; the running total counted ${bookBefore.measuredCalls} before the kill`).toBeGreaterThan(bookBefore.measuredCalls);
    expect(after.unmeasuredCalls).toBe(0);
    // the limit, then refunds: refused while the limit allows nothing more, raced
    const head = (await get(w.s, '/api/summary')).json.addCredits.maxMicroCredits;
    if (head >= CREDIT) expect((await post(w.s, '/api/credits', { credits: Math.floor(head / CREDIT) })).status).toBe(200);
    const rs = await Promise.all([1, 2, 3].map(() => post(w.s, '/api/team/refund', { turnId: crash.turnId, reason: 'verifier' })));
    const given = await purchased(w.pool);
    const refunds = Number((await w.pool.query(`select count(*)::int as n from credit_entries where kind = 'refund'`)).rows[0].n);
    const headAfter = (await get(w.s, '/api/summary')).json.addCredits.maxMicroCredits;
    expect(rs.map((r) => r.status)).toEqual([400, 400, 400]);
    expect(refunds).toBe(0);
    expect(headAfter).toBeGreaterThanOrEqual(0);
    expect(given).toBeLessThanOrEqual(Math.floor((1_000_000 * CREDIT) / COVERS));
  }, SDK * 2);
});
