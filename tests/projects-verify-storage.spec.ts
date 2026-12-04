// Verifier's attacks on what is stored for a project (lib/projects, REQ-PROD-69, REQ-TECH-74):
//   1. what the agent's write_file accepts against what the control plane's copy-out keeps (the REAL Agent SDK runner
//      through the REAL gateway, scripted model): a file the agent was told was written, then missing next turn;
//   2. reference pictures: bytes, not pixels; a picture that is only a header;
//   3. one creator reading another's project, files, costs or record, under the three privilege set-ups.
import fs from 'node:fs';
import path from 'node:path';
import pg from 'pg';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { CreditsCharger, balance } from '../lib/credits';
import { createGateway, type Gateway } from '../lib/gateway';
import { addReference, createProject, sendInput, LocalDirProjectStore, PostgresSessionRecordStore, ProjectWorker, FfmpegMedia } from '../lib/projects';
import { createSdkRunner, StandInRenderer, StandInViewer, StandInVoice } from '../lib/runner';
import { startUpstream, type Upstream } from './helpers/gateway';
import { scriptModel, lastToolResults, type ModelRequest, type ScriptedModel } from './helpers/runner-upstream';
import { createLedgerTestDb, type LedgerTestDb } from './helpers/ledger-db';
import { creatorWithCredits, fakeMp4, standInFrames, standInShrinker, tempDir, ScriptedRunner, StandInScreener, PROJECT_ENV } from './helpers/projects-fakes';

const MODEL = 'claude-haiku-5-5';
let t: LedgerTestDb;
let root: string;
beforeAll(async () => {
  t = await createLedgerTestDb('vprr_storage', { poolSize: 10 });
  root = tempDir('vprr-storage');
}, 60_000);
afterAll(async () => {
  await t?.drop();
  if (root) fs.rmSync(root, { recursive: true, force: true });
});

describe('what the agent is told it wrote, against what is kept', () => {
  let up: Upstream;
  let gw: Gateway;
  let model: ScriptedModel;
  beforeAll(async () => {
    up = await startUpstream();
    model = scriptModel(up, MODEL);
    gw = createGateway({ upstreamBaseUrl: up.url, providerApiKey: 'sk-ant-verify-test-key', charger: new CreditsCharger(t.pool, { env: PROJECT_ENV }) });
    await gw.listen(0, '127.0.0.1');
  });
  afterAll(async () => { await gw?.close(); await up?.close(); });

  // Rewritten in the fix-rounds pass (was FAULT (medium) P2): since 99ebcac write_file refuses, with the reason, what the
  // copy-out would not keep, so what the agent is told was written is what the next turn has.
  it('film files the store would not keep (a .ts module, a non-ASCII name, a file over CODE_MAX_FILE_BYTES) are refused by write_file with the reason; what was answered "Wrote" is exactly what the next turn has (P2, closed in 99ebcac)', async () => {
    const env = { ...PROJECT_ENV };   // CODE_MAX_FILE_BYTES 4096 (a test value)
    const store = new LocalDirProjectStore(path.join(root, 'store-w'));
    const sessions = new PostgresSessionRecordStore(t.pool);
    fs.mkdirSync(path.join(root, 'scratch-w'), { recursive: true });
    const runner = createSdkRunner({
      gateway: gw, sessions,
      tools: { renderer: new StandInRenderer(), voice: new StandInVoice(), viewer: new StandInViewer(), balanceOf: (c) => balance(t.pool, c) },
      settings: { AGENT_MODEL: MODEL, LOW_CREDITS_THRESHOLD: '0', AGENT_MAX_TURNS: '20' }, scratchDir: path.join(root, 'scratch-w'), baseEnv: { PATH: process.env.PATH, LANG: 'C.UTF-8' },
    });
    const worker = new ProjectWorker({ pool: t.pool, store, runner, sessions, workRoot: path.join(root, 'work-w'), workerId: 'w', frames: standInFrames, env });
    const { creatorId } = await creatorWithCredits(t.pool, 200);
    const { projectId } = await createProject(t.pool, { creatorId });
    const screener = new StandInScreener(t.pool);
    await sendInput({ db: t.pool, store, screener, env }, { projectId, creatorId, input: { kind: 'idea', text: 'A clockwork fox', wants: 'intermediate' } });
    const files = { 'film/film.js': '// entry\nimport "./scene.ts";', 'film/scene.ts': 'export const fox = 1;', 'film/Renard-é.js': '// a French name', 'film/big.js': `// ${'x'.repeat(5000)}` };
    const replies: string[] = [];
    model.push(
      ...Object.entries(files).map(([p, content], i) => (i === 0 ? { tools: [{ name: 'write_file', input: { path: p, content } }] } : (req: ModelRequest) => { replies.push(lastToolResults(req)[0]?.text ?? ''); return { tools: [{ name: 'write_file', input: { path: p, content } }] }; })),
      (req) => { replies.push(lastToolResults(req)[0]?.text ?? ''); return { tools: [{ name: 'show_plan', input: { title: 'Fox', markdown: 'four files' } }] }; },
    );
    expect(await worker.runOnce()).toMatchObject({ outcome: 'intermediate' });
    console.log(`[verify] write_file replies: ${JSON.stringify(replies.map((r) => r.split('\n')[0]))}`);
    await sendInput({ db: t.pool, store, screener, env }, { projectId, creatorId, input: { kind: 'answer', text: 'Go on.', wants: 'intermediate' } });
    let listing = '';
    model.push(
      { tools: [{ name: 'list_files', input: {} }] },
      (req) => { listing = lastToolResults(req)[0]?.text ?? ''; return { tools: [{ name: 'show_plan', input: { title: 'Fox', markdown: 'next' } }] }; },
    );
    expect(await worker.runOnce()).toMatchObject({ outcome: 'intermediate' });
    await gw.settled();
    console.log(`[verify] next turn lists: ${JSON.stringify(listing)}`);
    expect(model.errors).toEqual([]);
    // The entry is written; the three the store would drop are refused at write time, saying why.
    expect(replies[0]).toMatch(/^Wrote /);
    expect(replies[1]).toMatch(/^Not written: film\/scene\.ts would not be kept: "\.ts" is not a kind of film file kept/);
    expect(replies[2]).toMatch(/^Not written: film\/Renard-é\.js would not be kept: "Renard-é\.js" is not a plain name/);
    expect(replies[3]).toMatch(/^Not written: film\/big\.js would not be kept: 5003 bytes, over the limit of 4096 per file/);
    expect(listing).toContain('film/film.js');
    for (const p of ['film/scene.ts', 'film/Renard-é.js', 'film/big.js']) expect(listing, p).not.toContain(p);
  }, 180_000);
});

describe('reference pictures', () => {
  it('a "picture" that is a 1 x 1 PNG header then 20 MB of anything is refused, nothing stored (P3, closed in 99ebcac; was FAULT (low))', async () => {
    const { creatorId } = await creatorWithCredits(t.pool, 10);
    const { projectId } = await createProject(t.pool, { creatorId });
    const store = new LocalDirProjectStore(path.join(root, 'store-ref'));
    const head = Buffer.alloc(24);
    head.writeUInt32BE(0x89504e47, 0); head.writeUInt32BE(0x0d0a1a0a, 4); head.writeUInt32BE(13, 8); head.write('IHDR', 12, 'ascii');
    head.writeUInt32BE(1, 16); head.writeUInt32BE(1, 20);
    const junk = Buffer.concat([head, Buffer.alloc(20 * 1024 * 1024, 0x41), Buffer.from('<html><script>not a picture</script>')]);
    let stored: { referenceId: string } | null = null;
    let refused: unknown = null;
    try { stored = await addReference({ db: t.pool, store, shrinker: standInShrinker, env: PROJECT_ENV }, { projectId, creatorId, bytes: junk }); } catch (e) { refused = e; }
    const keys = await store.list(`projects/${projectId}/references`);
    const sizes = keys.map((k) => fs.statSync(path.join(store.root, ...k.split('/'))).size);
    console.log(`[verify] junk reference: stored ${stored ? 'yes' : 'no'} (${String((refused as Error)?.message ?? '')}); bytes kept ${sizes.join(',')}`);
    // A reference is a picture, reduced and small: what is not a decodable picture should be refused.
    expect(stored).toBeNull();
  }, 60_000);

  // Rewritten in the fix-rounds pass: 99ebcac refuses a picture declaring more than MAX_DECODE_PIXELS (50 million) before
  // ffmpeg is run (and runs ffmpeg with -max_pixels). Was RISK (759 MB of ffmpeg memory).
  it('a small PNG declaring a huge picture (12,000 x 12,000, a decompression bomb) is refused before ffmpeg runs: nothing decoded, nothing stored', async () => {
    // 12,000 x 12,000 RGBA of zeros: about 576 MB decoded, about 0.6 MB as a file
    const zlib = await import('node:zlib');
    const W = 12_000, H = 12_000;
    const row = Buffer.alloc(1 + W * 4);
    const deflate = zlib.createDeflate({ level: 9 });
    const chunks: Buffer[] = [];
    deflate.on('data', (c: Buffer) => chunks.push(c));
    const ended = new Promise((r) => deflate.on('end', r));
    for (let y = 0; y < H; y++) if (!deflate.write(row)) await new Promise((r) => deflate.once('drain', r));
    deflate.end();
    await ended;
    const idat = Buffer.concat(chunks);
    const crc = (await import('node:zlib')).crc32;
    const chunk = (type: string, data: Buffer) => {
      const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
      const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
      const c = Buffer.alloc(4); c.writeUInt32BE(crc(td) >>> 0);
      return Buffer.concat([len, td, c]);
    };
    const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(W, 0); ihdr.writeUInt32BE(H, 4); ihdr[8] = 8; ihdr[9] = 6;
    const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', idat), chunk('IEND', Buffer.alloc(0))]);
    // ffmpeg run through /usr/bin/time, to read its peak memory
    const wrap = path.join(root, 'ffmpeg-timed.sh');
    const memFile = path.join(root, 'ffmpeg-mem.txt');
    fs.writeFileSync(wrap, `#!/bin/sh\nexec /usr/bin/time -f %M -a -o ${JSON.stringify(memFile)} ffmpeg "$@"\n`, { mode: 0o755 });
    if (!fs.existsSync('/usr/bin/time')) { console.log('[verify] /usr/bin/time missing: bomb not measured'); return; }
    const { creatorId } = await creatorWithCredits(t.pool, 10);
    const { projectId } = await createProject(t.pool, { creatorId });
    const store = new LocalDirProjectStore(path.join(root, 'store-bomb'));
    const t0 = Date.now();
    const r = await addReference({ db: t.pool, store, shrinker: new FfmpegMedia(wrap), env: PROJECT_ENV, scratchDir: root }, { projectId, creatorId, bytes: png }).then((x) => `stored ${x.width}x${x.height}`, (e) => `refused: ${(e as Error).message.slice(0, 120)}`);
    const kb = fs.existsSync(memFile) ? Number(fs.readFileSync(memFile, 'utf8').trim().split('\n').pop()) : NaN;
    console.log(`[verify] bomb of ${png.length} bytes declaring ${W}x${H}: ${r}; ffmpeg peak memory ${Math.round(kb / 1024)} MB; ${Date.now() - t0} ms`);
    expect(png.length).toBeLessThan(2_000_000);
    expect(r).toMatch(/^refused: the picture declares 12000 x 12000 pixels/);
    expect(Number.isNaN(kb)).toBe(true);                 // ffmpeg never ran
    expect(await store.list(`projects/${projectId}/references`)).toEqual([]);
  }, 120_000);
});

describe('one creator reading another creator\'s project', () => {
  const SETUPS = ['plain', 'legacy', 'current'] as const;
  const dbs = {} as Record<(typeof SETUPS)[number], LedgerTestDb>;
  beforeAll(async () => {
    for (const s of SETUPS) dbs[s] = await createLedgerTestDb(`vprrrls${s}`, s === 'plain' ? {} : { supabaseDefaults: s });
  }, 120_000);
  afterAll(async () => { for (const s of SETUPS) await dbs[s]?.drop(); });

  for (const setup of SETUPS) {
    it(`[${setup}] creator B, and anon, see none of creator A's project rows, files, inputs, turns, versions, costs, screening calls or record`, async () => {
      const db = dbs[setup];
      const { creatorId, projectId } = await (async () => {
        const a = await creatorWithCredits(db.pool, 100);
        const store = new LocalDirProjectStore(path.join(root, `rls-${setup}`));
        const sessions = new PostgresSessionRecordStore(db.pool);
        const runner = new ScriptedRunner(db.pool, sessions).then(async (c) => {
          c.write('film/film.js', 'f');
          await c.record({ type: 'assistant', text: 'secret instructions' });
          await c.modelCall(4_000);
          await c.save('s');
          await c.render('o.mp4', fakeMp4('v'));
          return { kind: 'video', mp4Path: 'o.mp4', summary: 's' };
        });
        const { projectId } = await createProject(db.pool, { creatorId: a.creatorId });
        await sendInput({ db: db.pool, store, screener: new StandInScreener(db.pool), env: PROJECT_ENV }, { projectId, creatorId: a.creatorId, input: { kind: 'idea', text: 'x', wants: 'video' } });
        const worker = new ProjectWorker({ pool: db.pool, store, runner, sessions, workRoot: path.join(root, `rls-work-${setup}`), workerId: 'w', frames: standInFrames, env: PROJECT_ENV });
        expect(await worker.runOnce()).toMatchObject({ outcome: 'video' });
        return { creatorId: a.creatorId, projectId };
      })();
      const B = await creatorWithCredits(db.pool, 1);
      const tables = ['projects', 'project_inputs', 'project_turns', 'project_code_versions', 'project_files', 'project_sessions', 'project_session_entries', 'project_screening_calls', 'credit_entries', 'credit_model_calls'];
      const leaks: string[] = [];
      for (const [role, user] of [['authenticated', B.userId], ['anon', null]] as const) {
        for (const table of tables) {
          const c = await db.connect();
          try {
            await c.query('begin');
            if (user) await c.query(`select set_config('request.jwt.claim.sub', $1, true)`, [user]);
            await c.query(`set local role ${role}`);
            const col = table === 'projects' ? 'id' : 'project_id';
            const exists = await c.query(`select 1 from information_schema.columns where table_schema = 'public' and table_name = $1 and column_name = $2`, [table, col]);
            if (!exists.rows.length) { await c.query('rollback'); continue; }
            await c.query('savepoint s');
            try {
              const r = await c.query(`select count(*)::int as n from public.${table} where ${col} = $1`, [projectId]);
              if (r.rows[0].n > 0) leaks.push(`${role}:${table}:${r.rows[0].n}`);
            } catch (e) {
              if ((e as { code?: string }).code !== '42501') leaks.push(`${role}:${table}:error ${(e as Error).message}`);
            }
            await c.query('rollback');
          } finally { await c.end(); }
        }
      }
      void creatorId;
      expect(leaks).toEqual([]);
    }, 120_000);
  }
});

void pg;

describe('limits under concurrency and storage tampering', () => {
  it('REFERENCE_MAX_COUNT holds when eight uploads race for the last place', async () => {
    const { creatorId } = await creatorWithCredits(t.pool, 10);
    const { projectId } = await createProject(t.pool, { creatorId });
    const store = new LocalDirProjectStore(path.join(root, 'store-race'));
    const { solidPng } = await import('./helpers/projects-fakes');
    const deps = { db: t.pool, store, shrinker: standInShrinker, env: PROJECT_ENV };   // REFERENCE_MAX_COUNT 3
    await addReference(deps, { projectId, creatorId, bytes: solidPng(10, 10) });
    await addReference(deps, { projectId, creatorId, bytes: solidPng(10, 10) });
    const r = await Promise.allSettled(Array.from({ length: 8 }, () => addReference(deps, { projectId, creatorId, bytes: solidPng(10, 10) })));
    const rows = (await t.pool.query(`select count(*)::int as n from project_files where project_id = $1 and kind = 'reference'`, [projectId])).rows[0].n;
    expect(r.filter((x) => x.status === 'fulfilled')).toHaveLength(1);
    expect(rows).toBe(3);
    expect(await store.list(`projects/${projectId}/references`)).toHaveLength(3);
  }, 60_000);

  it('a stored code object changed in storage is not restored into the next turn (the version\'s hash is checked)', async () => {
    const { creatorId } = await creatorWithCredits(t.pool, 10);
    const { projectId } = await createProject(t.pool, { creatorId });
    const store = new LocalDirProjectStore(path.join(root, 'store-tamper'));
    const sessions = new PostgresSessionRecordStore(t.pool);
    const screener = new StandInScreener(t.pool);
    const seen: string[] = [];
    const runner = new ScriptedRunner(t.pool, sessions).then((c) => { c.write('film/film.js', 'original'); return { kind: 'question', text: 'q' }; })
      .then((c) => { seen.push(fs.readFileSync(path.join(c.input.workspaceDir, 'film/film.js'), 'utf8')); return { kind: 'question', text: 'q2' }; });
    const worker = new ProjectWorker({ pool: t.pool, store, runner, sessions, workRoot: path.join(root, 'work-tamper'), workerId: 't', frames: standInFrames, env: PROJECT_ENV });
    await sendInput({ db: t.pool, store, screener, env: PROJECT_ENV }, { projectId, creatorId, input: { kind: 'idea', text: 'x', wants: 'video' } });
    expect(await worker.runOnce()).toMatchObject({ outcome: 'question' });
    const [key] = await store.list(`projects/${projectId}/code`);
    fs.writeFileSync(path.join(store.root, ...key.split('/')), 'TAMPERED');
    await sendInput({ db: t.pool, store, screener, env: PROJECT_ENV }, { projectId, creatorId, input: { kind: 'answer', text: 'y', wants: 'video' } });
    const r = await worker.runOnce();
    expect(seen).toEqual([]);                       // the runner never saw the tampered file
    expect(r).toMatchObject({ outcome: 'failed' });
  }, 60_000);
});
