// Verifier's attacks on tools/studio's two spending walls (tools/studio/money.ts, server.ts), in --dry mode (no provider,
// no key) and on money.ts directly.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import pg from 'pg';
import { describe, it, expect, afterEach } from 'vitest';
import { SpendBook, SpendGuardCharger } from '../tools/studio/money';
import { readConfig } from '../tools/studio/config';
import type { Charger } from '../lib/gateway';
import { dropDb, settle, studioDataDir, studioDbUrl, studioEnv, type Studio } from './helpers/studio-server';
import { SERVER, startStudioAt } from './helpers/studio-verify';

const CREDIT = 1_000_000;
const COVERS = 500;
const SDK = 240_000;

let studios: Studio[] = [];
let cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  const t0 = Date.now();
  for (const s of studios) await s.stop().catch(() => {});
  if (process.env.VF_DEBUG) console.log('stopped', Date.now() - t0);
  for (const c of cleanup) await c().catch(() => {});
  if (process.env.VF_DEBUG) console.log('cleaned', Date.now() - t0);
  studios = [];
  cleanup = [];
}, 60_000);

async function world(label: string, over: Record<string, string | undefined> = {}) {
  const dbUrl = studioDbUrl(label);
  const dataDir = studioDataDir(label);
  const pool = new pg.Pool({ connectionString: dbUrl, max: 4 });
  pool.on('error', () => {});
  cleanup.push(async () => { await pool.end(); await dropDb(dbUrl); fs.rmSync(dataDir, { recursive: true, force: true }); });
  const start = async (more: Record<string, string | undefined> = {}) => {
    const s = await startStudioAt(SERVER, studioEnv({ dbUrl, dataDir, over: { ...over, ...more } }));
    studios.push(s);
    return s;
  };
  return { dbUrl, dataDir, pool, start };
}

const post = (s: Studio, p: string, json: unknown) => s.req('POST', p, { json });
const purchased = async (pool: pg.Pool) => Number((await pool.query(`select coalesce(sum(micro_credits), 0)::bigint as s from credit_entries where kind = 'purchase'`)).rows[0].s);
const providerCost = async (pool: pg.Pool) => Number((await pool.query(`select coalesce(sum(provider_cost_usd_micros), 0)::bigint as s from credit_entries where kind in ('model', 'screening', 'voice', 'renderer')`)).rows[0].s)
  - Number((await pool.query(`select coalesce(sum(provider_cost_usd_micros), 0)::bigint as s from credit_entries where kind = 'voice_return'`)).rows[0].s);

describe('tools/studio: the spending walls (Verifier)', () => {
  it('add credits raced at the limit: one request takes the headroom, the others are refused; nothing given passes the limit', async () => {
    const w = await world('race');
    const s = await w.start();
    const limitCredits = (1_000_000 * CREDIT) / COVERS; // STUDIO_SPEND_LIMIT_USD = 1
    const head = (await s.req('GET', '/api/summary')).json.addCredits.maxMicroCredits;
    expect(head).toBe(limitCredits - 40 * CREDIT);
    const whole = head / CREDIT;
    const rs = await Promise.all([whole, whole, Math.floor(whole / 2), Math.floor(whole / 2), 1, 1].map((c) => post(s, '/api/credits', { credits: c })));
    const ok = rs.filter((r) => r.status === 200).length;
    expect(ok).toBeGreaterThanOrEqual(1);
    expect(await purchased(w.pool)).toBeLessThanOrEqual(limitCredits);
    expect((await s.req('GET', '/api/summary')).json.addCredits.maxMicroCredits).toBe(limitCredits - (await purchased(w.pool)));
    // values that are not a whole positive number of credits
    for (const c of [0, -5, 1.5, '10', 1e300, Number.MAX_SAFE_INTEGER, null]) expect((await post(s, '/api/credits', { credits: c })).status).toBe(400);
  }, 120_000);

  // Retitled in the fix-rounds pass (assertions unchanged): S3, closed in 99ebcac (was FAULT (low)).
  it('with spend.json gone (the data folder cleaned, as `git clean -X` or `rm -rf tmp` would), a restart still counts what the database records as spent: the limit holds and add credits offers nothing (S3, closed in 99ebcac)', async () => {
    const w = await world('forget', { STUDIO_SPEND_LIMIT_USD: '0.03', STUDIO_START_CREDITS: undefined });
    let s = await w.start();
    const p = (await post(s, '/api/projects', { title: 'x' })).json.projectId;
    await post(s, `/api/projects/${p}/send`, { input: { kind: 'idea', text: 'EXPENSIVE waves.', wants: 'video' } });
    const v = await settle(s, p);
    expect(v.state.status).toBe('paused_no_credits');
    const before = (await s.req('GET', '/api/summary')).json;
    expect(before.owner.spend.reached).toBe(true);
    expect(before.addCredits.maxMicroCredits).toBe(0);
    const spentInDb = await providerCost(w.pool);
    expect(spentInDb).toBeGreaterThan(30_000);
    await s.stop();
    fs.rmSync(path.join(w.dataDir, 'spend.json'));
    s = await w.start();
    const after = (await s.req('GET', '/api/summary')).json;
    expect(after.owner.spend.totalUsdMicros, `the database records $${spentInDb / 1e6} spent; the studio now counts $${after.owner.spend.totalUsdMicros / 1e6}`).toBeGreaterThanOrEqual(spentInDb);
    expect(after.addCredits.maxMicroCredits).toBe(0);
  }, SDK);

  it('RISK: a spend.json edited by hand (any non-negative whole numbers) is believed; a damaged one stops the start', async () => {
    const w = await world('edit');
    let s = await w.start();
    await s.stop();
    const file = path.join(w.dataDir, 'spend.json');
    const t = JSON.parse(fs.readFileSync(file, 'utf8'));
    fs.writeFileSync(file, JSON.stringify({ ...t, modelUsdMicros: 999_999 }));
    s = await w.start();
    expect((await s.req('GET', '/api/summary')).json.owner.spend.totalUsdMicros).toBe(999_999);
    await s.stop();
    fs.writeFileSync(file, JSON.stringify({ ...t, modelUsdMicros: -1 }));
    await expect(w.start()).rejects.toThrow(/damaged/);
    fs.writeFileSync(file, '{not json');
    await expect(w.start()).rejects.toThrow(/exited/);
  }, 180_000);

  it('RISK: two studios on one data folder (two starts on two ports) each keep their own running total and overwrite the file: one\'s spending is lost', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-studio-book-'));
    try {
      const file = path.join(dir, 'spend.json');
      const a = new SpendBook(file, 1_000_000);
      const b = new SpendBook(file, 1_000_000);
      a.addModel('call-a', 400_000);
      b.addModel('call-b', 300_000);
      expect(new SpendBook(file, 1_000_000).total()).toBe(300_000); // $0.40 of the $0.70 spent is forgotten
      // and neither process sees the other's spending against the limit
      a.addModel('call-a2', 650_000);
      expect(a.reached()).toBe(true);
      expect(b.reached()).toBe(false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('RISK: requests sent together just under the limit all pass the running-total wall (each is a "request already sent"): the limit is passed by all of them, not by one', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-studio-book-'));
    try {
      const book = new SpendBook(path.join(dir, 'spend.json'), 1_000_000);
      book.addModel('earlier', 999_999);
      const inner: Charger = { canSpend: async () => true, openCall: async () => {}, closeCall: async () => {}, abandonCall: async () => {} } as unknown as Charger;
      const guard = new SpendGuardCharger(inner, book, 10_000, () => {});
      const allowed = await Promise.all(Array.from({ length: 10 }, () => guard.canSpend('c')));
      expect(allowed.every(Boolean)).toBe(true);
      for (let i = 0; i < 10; i++) await guard.closeCall({ callId: `c${i}`, costUsdMicros: 50_000 } as never);
      expect(book.total()).toBe(999_999 + 500_000); // 50% over a $1 limit, from ten screening-sized requests
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  // Rewritten in the fix-rounds pass: was a RISK; 99ebcac makes AGENT_MAX_OUTPUT_TOKENS required for a real start.
  it('a real start is refused without AGENT_MAX_OUTPUT_TOKENS, the one setting that bounds how far the last request passes the limit, naming it', () => {
    const source = studioEnv({ dbUrl: 'postgres://x@127.0.0.1:1/never_made', dataDir: '/nonexistent', over: {
      VOICE_MODEL: 'm', VOICE_ID: 'v', VOICE_USD_MICROS_PER_CHARACTER: '1', VOICE_RETRIES: '0', VOICE_MAX_CHARACTERS: '100', AGENT_MAX_OUTPUT_TOKENS: undefined,
    } });
    expect(() => readConfig(['--port', '0'], source)).toThrow(/not set[^\n]*AGENT_MAX_OUTPUT_TOKENS/);
    // with it set the same source starts (the dry run does not need it)
    expect(readConfig(['--port', '0'], { ...source, AGENT_MAX_OUTPUT_TOKENS: '8000' }).runnerSettings.AGENT_MAX_OUTPUT_TOKENS).toBe('8000');
    expect(readConfig(['--dry', '--port', '0'], source).dry).toBe(true);
  });
});
