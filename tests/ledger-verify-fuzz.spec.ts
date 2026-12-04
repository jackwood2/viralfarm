// Verifier's attack (docs/verification/ledger-2026-12-04.md): thousands of reserves, settles, releases,
// job endings, cap changes and sweeps racing on several caps of several creators, in a seeded random
// order, on real concurrent connections. After every batch the ledger's invariants are checked
// straight from the tables. Not a requirement's own test; extra coverage for REQ-TECH-15 to 29.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomUUID } from 'node:crypto';
import { createLedgerTestDb, makeCreator, ledgerTestConfig, seeded, allAtOnce, usd, type LedgerTestDb } from './helpers/ledger-db';
import {
  reserve, settle, release, endJob, setCap, sweepStaleReservations, getSpendVsCap, checkStoredTotals, LedgerError, type CapKind,
} from '../lib/ledger';

let t: LedgerTestDb;
beforeAll(async () => (t = await createLedgerTestDb('vfuzz', { poolSize: 40 })));
afterAll(async () => t?.drop());

const cfg = ledgerTestConfig({ planMonthlyCredits: 1_000_000_000, freeTierCredits: 1_000_000_000, reservationMaxAgeSeconds: 3600, operationTimeoutSeconds: 300 });
const KINDS: CapKind[] = ['manual', 'autopilot'];

interface Op { key: string; channelId: string; kind: CapKind; jobId?: string; stage?: string; credits: number }

async function invariants(opsByKey: Map<string, Op>, maxCapEver: Map<string, number>, lowerable: Set<string>, channels: string[]) {
  // REQ-TECH-28: stored totals equal the sums.
  expect(await checkStoredTotals(t.pool)).toEqual([]);

  // Spent + reserved never above the highest cap the cap has had; never above the current cap unless it was lowered.
  for (const ch of channels) {
    const s = await getSpendVsCap(t.pool, { channelId: ch });
    for (const kind of KINDS) {
      const k = `${ch}|${kind}`;
      const used = s[kind].spentCredits + s[kind].reservedCredits;
      expect(s[kind].spentCredits, k).toBeGreaterThanOrEqual(0);
      expect(used, k).toBeLessThanOrEqual(maxCapEver.get(k)!);
      if (!lowerable.has(k)) expect(used, k + ' (never lowered)').toBeLessThanOrEqual(s[kind].capCredits);
    }
  }

  // Every spend entry has a settled reservation with the same key, cap and period, and is at most what was reserved.
  const orphan = await t.pool.query(`
    select e.id from ledger_entries e left join reservations r on r.id = e.reservation_id
     where e.kind = 'spend' and (r.id is null or r.state <> 'settled' or r.operation_key <> e.operation_key
           or r.cap_id <> e.cap_id or r.period_start <> e.period_start or e.credits > r.credits)`);
  expect(orphan.rows, 'spend entries without a matching settled reservation').toEqual([]);

  // At most one spend per key; every settled reservation has exactly one spend; every open/released one none.
  const perKey = await t.pool.query(`select operation_key from ledger_entries where kind = 'spend' group by 1 having count(*) > 1`);
  expect(perKey.rows).toEqual([]);
  const mism = await t.pool.query(`
    select r.operation_key, r.state, count(e.id) as n from reservations r
      left join ledger_entries e on e.reservation_id = r.id and e.kind = 'spend'
     group by r.id having (r.state = 'settled') <> (count(e.id) = 1) or count(e.id) > 1`);
  expect(mism.rows).toEqual([]);

  // Every release mirrors exactly one spend, and a spend is offset at most once.
  const rel = await t.pool.query(`
    select r.id from ledger_entries r left join ledger_entries s on s.id = r.offsets_entry_id
     where r.kind = 'release' and (s.id is null or s.kind <> 'spend' or s.credits + r.credits <> 0
           or s.provider_cost_micros + r.provider_cost_micros <> 0 or s.cap_id <> r.cap_id or s.period_start <> r.period_start)`);
  expect(rel.rows).toEqual([]);
  const twice = await t.pool.query(`select offsets_entry_id from ledger_entries where kind = 'release' group by 1 having count(*) > 1`);
  expect(twice.rows).toEqual([]);

  // Nothing ever crosses from one cap to the other: each reservation is on the cap kind its caller asked for.
  const { rows } = await t.pool.query(`select r.operation_key, c.kind, c.channel_id from reservations r join budget_caps c on c.id = r.cap_id`);
  for (const r of rows) {
    const op = opsByKey.get(r.operation_key);
    if (!op) continue; // made outside the fuzz loop
    expect(`${r.channel_id}|${r.kind}`).toBe(`${op.channelId}|${op.kind}`);
  }
}

describe('verify: random concurrent operations keep every ledger invariant', () => {
  for (const [seed, scale] of [[4_12_2026, 1], [77, 10], [2026, 40]] as const)
  it(`3,000 operations in 60 batches of 50 at once, 3 creators x 2 channels x 2 caps (seed ${seed}, caps x${scale})`, async () => {
    const rnd = seeded(seed);
    const pick = <T,>(xs: T[]) => xs[Math.floor(rnd() * xs.length)];
    const creators = [];
    for (let i = 0; i < 3; i++) creators.push(await makeCreator(t.pool, { channels: 2, activePlan: true }));
    const channels = creators.flatMap((c) => c.channelIds);
    const maxCapEver = new Map<string, number>();
    const lowerable = new Set<string>(); // only creator 0's caps are ever lowered
    for (const ch of channels) {
      for (const kind of KINDS) {
        const v = (50 + Math.floor(rnd() * 250)) * scale;
        expect((await setCap(t.pool, { channelId: ch, kind, credits: v }, cfg)).ok).toBe(true);
        maxCapEver.set(`${ch}|${kind}`, v);
        if (creators[0].channelIds.includes(ch)) lowerable.add(`${ch}|${kind}`);
      }
    }

    const opsByKey = new Map<string, Op>();
    const keys: string[] = [];
    const jobs: { jobId: string; channelId: string; kind: CapKind; n: number }[] = [];
    const unexpected: string[] = [];
    let deadlocks = 0;
    let total = 0;
    const twoHoursAgo = () => new Date(Date.now() - 2 * 3600 * 1000);

    for (let batch = 0; batch < 60; batch++) {
      const plan: (() => Promise<unknown>)[] = [];
      const raisedThisBatch = new Set<string>();
      for (let i = 0; i < 50; i++) {
        const roll = rnd();
        if (roll < 0.2) {
          const ch = pick(channels), kind = pick(KINDS), key = 'op-' + randomUUID(), cost = 1 + Math.floor(rnd() * usd(60));
          plan.push(async () => {
            const r = await reserve(t.pool, { channelId: ch, capKind: kind, worstCaseCostMicros: cost, operationKey: key }, cfg);
            if (r.granted) { opsByKey.set(key, { key, channelId: ch, kind, credits: r.reservation.credits }); keys.push(key); }
          });
        } else if (roll < 0.42) {
          let job = rnd() < 0.4 && jobs.length ? pick(jobs) : undefined;
          if (!job) { job = { jobId: randomUUID(), channelId: pick(channels), kind: pick(KINDS), n: 0 }; jobs.push(job); }
          const j = job, stage = 'stage' + j.n++, cost = 1 + Math.floor(rnd() * usd(60)), old = rnd() < 0.15;
          plan.push(async () => {
            const r = await reserve(t.pool, { channelId: j.channelId, capKind: j.kind, worstCaseCostMicros: cost, jobId: j.jobId, stage, ...(old ? { at: twoHoursAgo() } : {}) }, cfg);
            if (r.granted) {
              const key = r.reservation.operationKey;
              opsByKey.set(key, { key, channelId: j.channelId, kind: j.kind, jobId: j.jobId, stage, credits: r.reservation.credits });
              keys.push(key);
            }
          });
        } else if (roll < 0.47 && keys.length) {
          const op = opsByKey.get(pick(keys))!;
          plan.push(async () => {
            const r = await reserve(t.pool, { channelId: op.channelId, capKind: op.kind, worstCaseCostMicros: 1, ...(op.jobId ? { jobId: op.jobId, stage: op.stage } : { operationKey: op.key }) }, cfg);
            expect(r.granted && r.replay).toBe(true);
          });
        } else if (roll < 0.65 && keys.length) {
          const key = pick(keys), frac = rnd() * 1.5;
          plan.push(async () => {
            const op = opsByKey.get(key)!;
            await settle(t.pool, { operationKey: key, actualCostMicros: Math.floor(op.credits * frac * 10_000), costLog: { provider: 'p', unit: 'u', unitsUsed: 1 } }, cfg);
          });
        } else if (roll < 0.73 && keys.length) {
          const key = pick(keys);
          plan.push(() => release(t.pool, { operationKey: key }));
        } else if (roll < 0.83 && jobs.length) {
          const j = pick(jobs), st = pick(['done', 'failed', 'refused'] as const);
          plan.push(() => endJob(t.pool, { jobId: j.jobId, endState: st }));
        } else if (roll < 0.93) {
          const ch = pick(channels), kind = pick(KINDS), k = `${ch}|${kind}`;
          const v = lowerable.has(k) ? Math.floor(rnd() * 300 * scale) : (300 + batch * 20 + Math.floor(rnd() * 20)) * scale;
          if (!lowerable.has(k)) {
            if (raisedThisBatch.has(k)) continue; // one raise per cap per batch, so concurrent raises cannot lower it
            raisedThisBatch.add(k);
          }
          plan.push(async () => {
            maxCapEver.set(k, Math.max(maxCapEver.get(k)!, v));
            await setCap(t.pool, { channelId: ch, kind, credits: v }, cfg);
          });
        } else if (roll < 0.97) {
          plan.push(() => sweepStaleReservations(t.pool, {}, cfg));
        } else {
          const ch = pick(channels);
          plan.push(() => getSpendVsCap(t.pool, { channelId: ch }));
        }
      }
      total += plan.length;
      await allAtOnce(plan.length, async (i, ready) => {
        await ready;
        try {
          await plan[i]();
        } catch (e) {
          const code = (e as { code?: string }).code;
          if (code === '40P01') deadlocks++;
          else if (!(e instanceof LedgerError)) unexpected.push(`${code ?? ''} ${(e as Error).message}`);
        }
      });
      await invariants(opsByKey, maxCapEver, lowerable, channels);
    }
    expect(deadlocks, 'deadlocks').toBe(0);
    expect(unexpected, 'unexpected errors').toEqual([]);
    expect(total).toBeGreaterThan(2500);
    const n = await t.pool.query(`select (select count(*) from reservations)::int as r, (select count(*) from ledger_entries)::int as e`);
    const st = await t.pool.query(`select (select string_agg(state || '=' || n, ' ') from (select state, count(*) n from reservations group by 1) x) as res,
      (select string_agg(kind || '=' || n, ' ') from (select kind, count(*) n from ledger_entries group by 1) y) as ent,
      (select count(*) from alerts)::int as alerts, (select count(*) from cost_log)::int as costlog`);
    console.log('fuzz totals', total, st.rows[0], { deadlocks, unexpected: unexpected.length });
    expect(n.rows[0].r).toBeGreaterThan(500);
    expect(n.rows[0].e).toBeGreaterThan(200);
  });
});
