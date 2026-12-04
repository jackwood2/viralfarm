// Verifier, fix-rounds pass (2026-12-04, docs/verification/fix-rounds-2026-12-04.md): tools/studio after 99ebcac.
// The running total is now the larger of spend.json and the database's record (tools/studio/money.ts SpendLimit); a dry
// and a real session have their own customer (tools/studio/db.ts). Attacked here: lowering the record by editing the
// file, and what a real session can see, use or be given after a dry one on the same database and data folder. The real
// start is the studio's own, with fake keys and tests/helpers/studio-verify-redirect.mjs pointing both providers at a
// closed port: no request is made in real mode here, and none could reach a provider.
import fs from 'node:fs';
import path from 'node:path';
import pg from 'pg';
import { describe, it, expect, afterEach } from 'vitest';
import { dropDb, FAKE_ANTHROPIC_KEY, FAKE_ELEVENLABS_KEY, settle, studioDataDir, studioDbUrl, studioEnv, type Studio } from './helpers/studio-server';
import { SERVER, startStudioAt } from './helpers/studio-verify';

const CREDIT = 1_000_000;
const COVERS = 500;
const SDK = 240_000;
const PRELOAD = path.join(path.dirname(SERVER), '..', '..', 'tests', 'helpers', 'studio-verify-redirect.mjs');

let studios: Studio[] = [];
let cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const s of studios) await s.stop().catch(() => {});
  for (const c of cleanup) await c().catch(() => {});
  studios = [];
  cleanup = [];
}, 60_000);

function world(label: string) {
  const dbUrl = studioDbUrl(label);
  const dataDir = studioDataDir(label);
  const pool = new pg.Pool({ connectionString: dbUrl, max: 4 });
  pool.on('error', () => {});
  cleanup.push(async () => { await pool.end(); await dropDb(dbUrl); fs.rmSync(dataDir, { recursive: true, force: true }); });
  const dry = async (over: Record<string, string | undefined> = {}) => {
    const s = await startStudioAt(SERVER, studioEnv({ dbUrl, dataDir, over }));
    studios.push(s);
    return s;
  };
  const real = async (over: Record<string, string | undefined> = {}) => {
    const s = await startStudioAt(SERVER, studioEnv({ dbUrl, dataDir, over: {
      STUDIO_START_CREDITS: undefined,
      VOICE_MODEL: 'm', VOICE_ID: 'v', VOICE_USD_MICROS_PER_CHARACTER: '100', VOICE_RETRIES: '0', VOICE_MAX_CHARACTERS: '1000',
      NODE_OPTIONS: `--import=${PRELOAD}`, VF_VERIFY_ANTHROPIC_URL: 'http://127.0.0.1:9', VF_VERIFY_ELEVENLABS_URL: 'http://127.0.0.1:9',
      ...over,
    } }), ['--port', '0']);
    studios.push(s);
    expect(s.output()).toContain('REAL (spends money)');
    return s;
  };
  return { dbUrl, dataDir, pool, dry, real };
}

const post = (s: Studio, p: string, json: unknown) => s.req('POST', p, { json });
const get = async (s: Studio, p: string) => (await s.req('GET', p)).json;
const dbSpend = async (pool: pg.Pool) => Number((await pool.query(
  `select coalesce(sum(provider_cost_usd_micros), 0)::bigint as s from credit_entries where kind in ('model', 'screening', 'voice', 'renderer', 'voice_return')`)).rows[0].s);

describe('studio-verify5: the running total cannot be lowered from the data folder', () => {
  it('spend.json edited down to zero (every field) after spending: the next start still counts what the database records, and add credits offers no more than the rest of the limit buys; a file emptied to {} stops the start', async () => {
    const w = world('v5edit');
    let s = await w.dry({ STUDIO_SPEND_LIMIT_USD: '0.03', STUDIO_START_CREDITS: undefined });
    const p = (await post(s, '/api/projects', { title: 'x' })).json.projectId;
    await post(s, `/api/projects/${p}/send`, { input: { kind: 'idea', text: 'EXPENSIVE waves.', wants: 'video' } });
    await settle(s, p);
    const spent = await dbSpend(w.pool);
    expect(spent).toBeGreaterThan(0);
    await s.stop();
    const file = path.join(w.dataDir, 'spend.json');
    const t = JSON.parse(fs.readFileSync(file, 'utf8'));
    for (const edit of [{ ...t, modelUsdMicros: 0, measuredCalls: 0, unmeasuredCalls: 0, unmeasuredUsdMicros: 0, toolsUsdMicros: 0 }]) {
      fs.writeFileSync(file, JSON.stringify(edit));
      s = await w.dry({ STUDIO_SPEND_LIMIT_USD: '0.03', STUDIO_START_CREDITS: undefined });
      const sum = await get(s, '/api/summary');
      expect(sum.owner.spend.totalUsdMicros).toBeGreaterThanOrEqual(spent);
      expect(sum.owner.spend.source).toBe('database');
      const room = Math.max(0, Math.floor(((30_000 - spent) * CREDIT) / COVERS) - Math.max(0, sum.balanceMicroCredits));
      expect(sum.addCredits.maxMicroCredits).toBeLessThanOrEqual(room);
      expect((await post(s, '/api/credits', { credits: Math.floor(room / CREDIT) + 1 })).status).toBe(400);
      await s.stop();
    }
    fs.writeFileSync(file, '{}');
    await expect(w.dry({ STUDIO_SPEND_LIMIT_USD: '0.03', STUDIO_START_CREDITS: undefined })).rejects.toThrow(/damaged/);
  }, SDK);
});

describe('studio-verify5: a dry session and a real one on the same database and data folder', () => {
  it('the real session has its own customer: the dry customer\'s credits and projects are not its own (not listed, not readable, nothing can be sent to them), and the dry session\'s stand-in spending counts against the real limit (stricter)', async () => {
    const w = world('v5iso');
    const dry = await w.dry({ STUDIO_SPEND_LIMIT_USD: '1' });
    const dp = (await post(dry, '/api/projects', { title: 'dry' })).json.projectId;
    await post(dry, `/api/projects/${dp}/send`, { input: { kind: 'idea', text: 'Waves at dawn.', wants: 'video' } });
    const v = await settle(dry, dp);
    expect(v.state.lastOutcome?.kind).toBe('video');
    const drySum = await get(dry, '/api/summary');
    const dryCustomer = drySum.customerId as string;
    await dry.stop();
    const spentByDry = await dbSpend(w.pool);
    expect(spentByDry).toBeGreaterThan(0);

    const real = await w.real({ STUDIO_SPEND_LIMIT_USD: '1' });
    const sum = await get(real, '/api/summary');
    expect(sum.mode).toBe('real');
    expect(sum.customerId).not.toBe(dryCustomer);
    expect(sum.projects.map((x: { id: string }) => x.id)).not.toContain(dp);
    expect(sum.owner.spend.totalUsdMicros).toBeGreaterThanOrEqual(spentByDry);
    // the real customer's balance is what the real start gave: the limit less everything recorded as spent
    expect(sum.balanceMicroCredits).toBe(Math.floor(((1_000_000 - sum.owner.spend.totalUsdMicros) * CREDIT) / COVERS));
    expect(sum.addCredits.maxMicroCredits).toBe(0);
    expect((await real.req('GET', `/api/projects/${dp}`)).status).toBe(404);
    const sent = await post(real, `/api/projects/${dp}/send`, { input: { kind: 'notes', text: 'make it real', wants: 'video' } });
    expect([403, 404]).toContain(sent.status);
    // and the dry customer was given nothing by the real start
    const given = (await w.pool.query(`select creator_id, coalesce(sum(micro_credits), 0)::bigint as c from credit_entries where kind = 'purchase' group by creator_id`)).rows;
    const byCreator = Object.fromEntries(given.map((r) => [r.creator_id, Number(r.c)]));
    expect(Object.keys(byCreator).sort()).toEqual([dryCustomer, sum.customerId].sort());
    // nothing the real session answered or printed holds a key
    const all = [real.output(), ...real.replies].join('\n');
    for (const k of [FAKE_ANTHROPIC_KEY, FAKE_ELEVENLABS_KEY]) expect(all.includes(k)).toBe(false);
  }, SDK);
});
