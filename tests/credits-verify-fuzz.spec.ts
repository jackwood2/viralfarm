// Verifier (docs/ORCHESTRATION.md, role 3), 2026-12-04: a seeded fuzz of lib/credits at READ COMMITTED (the
// default), every kind of write at once on a few creators from many connections, keys reused on purpose;
// then the invariants, each computed here from the entries independently of lib/credits:
//   - balance() is the sum of the entries; every call that reported a write wrote exactly one entry, every
//     refusal or key_reused wrote nothing; one entry per key; at most one return per voice charge;
//   - a creator who receives only upfront charges and additions never ends below zero;
//   - each project's and each creator's report equals its entries (REQ-TECH-77), and a creator's report is
//     the sum of their projects' reports;
//   - one grant and one turn per creator and month.
// Report: docs/verification/credits-gateway-2026-12-04.md.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type pg from 'pg';
import { createLedgerTestDb, seeded, newCreator, key, env, CREDIT, sumOfEntries, type LedgerTestDb } from './helpers/credits-db';
import {
  balance, charge, chargeUpfront, creatorReport, grantPlanCredits, projectReport, purchaseCredits, refund, returnCharge, rollover,
  type CostReport,
} from '../lib/credits';
import { randomUUID } from 'node:crypto';

const KINDS = ['model', 'voice', 'renderer', 'screening'] as const;

let t: LedgerTestDb;
beforeAll(async () => (t = await createLedgerTestDb('cverifyfuzz', { poolSize: 30 })));
afterAll(async () => t?.drop());

async function fromEntries(where: string, args: unknown[]) {
  const { rows } = await t.pool.query(`select * from credit_entries where ${where}`, args);
  const line = () => ({ providerCostUsdMicros: 0n, microCreditsDeducted: 0n, creditsValueUsdMicros: 0n });
  const byKind = Object.fromEntries(KINDS.map((k) => [k, line()])) as Record<(typeof KINDS)[number], ReturnType<typeof line>>;
  let refunded = 0n;
  for (const r of rows) {
    if (r.kind === 'refund') refunded += BigInt(r.micro_credits);
    const k = r.kind === 'voice_return' ? 'voice' : r.kind;
    if (!(KINDS as readonly string[]).includes(k)) continue;
    const deducted = -BigInt(r.micro_credits);
    const rate = BigInt(r.credits_per_usd);
    const abs = deducted < 0n ? -deducted : deducted;
    const mag = (2n * abs + rate) / (2n * rate); // half away from zero
    const l = byKind[k as (typeof KINDS)[number]];
    l.providerCostUsdMicros += BigInt(r.provider_cost_usd_micros);
    l.microCreditsDeducted += deducted;
    l.creditsValueUsdMicros += deducted < 0n ? -mag : mag;
  }
  return { byKind, refunded };
}

function expectEqual(report: CostReport, e: Awaited<ReturnType<typeof fromEntries>>, label: string) {
  for (const k of KINDS) {
    const l = e.byKind[k];
    expect(report.byKind[k], `${label} ${k}`).toEqual({
      providerCostUsdMicros: Number(l.providerCostUsdMicros),
      microCreditsDeducted: Number(l.microCreditsDeducted),
      creditsValueUsdMicros: Number(l.creditsValueUsdMicros),
      differenceUsdMicros: Number(l.creditsValueUsdMicros - l.providerCostUsdMicros),
    });
  }
  expect(report.refundedMicroCredits, label).toBe(Number(e.refunded));
}

type Op = { creator: number; act: string };

describe('credits: seeded concurrent fuzz', () => {
  for (const seed of [11, 22, 33]) {
    it(`seed ${seed}: 240 writes at once from 24 connections on 4 creators; every invariant holds`, async () => {
      const rnd = seeded(seed);
      const pick = <T,>(xs: readonly T[]) => xs[Math.floor(rnd() * xs.length)];
      const creators = await Promise.all([0, 1, 2, 3].map(() => newCreator(t.pool)));
      const upfrontOnly = 3; // creator 3 gets no after-the-fact charge: it must never end below zero
      const projects = creators.map(() => [randomUUID(), randomUUID(), randomUUID()]);
      for (const c of creators) await purchaseCredits(t.pool, { creatorId: c.creatorId, microCredits: 40 * CREDIT, hasPaidPlan: true, verified: true, idempotencyKey: key() });
      const sharedKeys = Array.from({ length: 12 }, () => key('shared'));
      const voiceIds: number[][] = creators.map(() => []);
      const writes: { ok: boolean; id?: number; dup?: boolean; creator: number }[] = [];
      const months = ['2026-10', '2026-11', '2026-12'];

      const clients: pg.Client[] = await Promise.all(Array.from({ length: 24 }, () => t.connect()));
      const ops: Op[] = Array.from({ length: 240 }, () => ({ creator: Math.floor(rnd() * 4), act: pick(['charge', 'charge', 'upfront', 'upfront', 'upfront', 'buy', 'grant', 'turn', 'refund', 'return']) }));
      const params = ops.map((o) => ({
        cost: pick([0, 1, 7, 499, 500, 501, 1_234, 3_000, 9_999]),
        covers: pick(['500', '3', '499', '1000003']),
        rate: pick(['1000', '3', '1250', '7']),
        proj: pick(projects[o.creator]),
        key: rnd() < 0.15 ? pick(sharedKeys) : key(),
        month: pick(months),
        paid: rnd() < 0.7,
      }));
      try {
        let next = 0;
        await Promise.all(clients.map(async (c) => {
          while (next < ops.length) {
            const i = next++;
            const o = ops[i];
            const p = params[i];
            const creatorId = creators[o.creator].creatorId;
            const e = { env: env({ CREDIT_COVERS_USD_MICROS: p.covers, CREDITS_PER_USD: p.rate }) };
            const act = o.creator === upfrontOnly && o.act === 'charge' ? 'upfront' : o.act;
            try {
              if (act === 'charge') {
                const w = await charge(c, { creatorId, projectId: p.proj, kind: rnd() < 0.5 ? 'model' : 'screening', providerCostUsdMicros: p.cost, idempotencyKey: p.key }, e);
                writes.push({ ok: true, id: w.entry.id, dup: w.duplicate, creator: o.creator });
              } else if (act === 'upfront') {
                const w = await chargeUpfront(c, { creatorId, projectId: p.proj, kind: rnd() < 0.5 ? 'voice' : 'renderer', providerCostUsdMicros: p.cost, idempotencyKey: p.key }, e);
                if (w.ok) {
                  writes.push({ ok: true, id: w.entry.id, dup: w.duplicate, creator: o.creator });
                  if (w.entry.kind === 'voice' && !w.duplicate) voiceIds[o.creator].push(w.entry.id);
                } else writes.push({ ok: false, creator: o.creator });
              } else if (act === 'buy') {
                const w = await purchaseCredits(c, { creatorId, microCredits: 1 + Math.floor(rnd() * 5 * CREDIT), hasPaidPlan: p.paid, verified: true, idempotencyKey: p.key });
                writes.push(w.ok ? { ok: true, id: w.entry.id, dup: w.duplicate, creator: o.creator } : { ok: false, creator: o.creator });
              } else if (act === 'grant') {
                const w = await grantPlanCredits(c, { creatorId, billingMonth: p.month, hasPaidPlan: p.paid }, { env: env({ PLAN_MONTHLY_CREDITS: '30', FREE_TIER_CREDITS: '5' }) });
                writes.push({ ok: true, id: w.entry.id, dup: w.duplicate, creator: o.creator });
              } else if (act === 'turn') {
                const w = await rollover(c, { creatorId, billingMonth: p.month, hasPaidPlan: p.paid }, { env: env({ ROLLOVER_CAP_CREDITS: '20' }) });
                writes.push({ ok: true, id: w.entry.id, dup: w.duplicate, creator: o.creator });
              } else if (act === 'refund') {
                const w = await refund(c, { creatorId, projectId: rnd() < 0.5 ? p.proj : null, microCredits: 1 + Math.floor(rnd() * CREDIT), givenBy: 'team', reason: 'fuzz', idempotencyKey: p.key });
                writes.push({ ok: true, id: w.entry.id, dup: w.duplicate, creator: o.creator });
              } else if (act === 'return') {
                const ids = voiceIds[o.creator];
                if (!ids.length) continue;
                const w = await returnCharge(c, { entryId: pick(ids) });
                writes.push({ ok: true, id: w.entry.id, dup: w.duplicate, creator: o.creator });
              }
            } catch (err) {
              const code = (err as { code?: string }).code;
              // Refused, as documented: a shared key reused for something else; a month turned after the next grant.
              if (code === 'key_reused' || code === 'out_of_order') { writes.push({ ok: false, creator: o.creator }); continue; }
              throw err;
            }
          }
        }));
      } finally {
        await Promise.all(clients.map((c) => c.end()));
      }

      const ids = creators.map((c) => c.creatorId);
      // Every write reported as new is one entry; every duplicate names an entry reported as new by someone.
      const fresh = writes.filter((w) => w.ok && !w.dup).map((w) => w.id!);
      expect(new Set(fresh).size).toBe(fresh.length);
      const { rows: all } = await t.pool.query(`select id, creator_id, kind, idempotency_key, returns_entry_id, billing_month from credit_entries where creator_id = any($1::uuid[])`, [ids]);
      // 4 setup purchases are not in `writes`.
      expect(all.length).toBe(fresh.length + 4);
      for (const w of writes) if (w.ok && w.dup) expect(fresh).toContain(w.id);
      // Keys unique, at most one return per voice charge, one grant and one turn per creator and month.
      expect(new Set(all.map((r) => r.idempotency_key)).size).toBe(all.length);
      const returns = all.filter((r) => r.kind === 'voice_return').map((r) => String(r.returns_entry_id));
      expect(new Set(returns).size).toBe(returns.length);
      // The fuzz reached the paths it is meant to: replays, refusals, returns, grants and turns.
      expect(writes.some((w) => w.dup), 'a replay').toBe(true);
      expect(writes.some((w) => !w.ok), 'a refusal').toBe(true);
      expect(returns.length, 'a voice return').toBeGreaterThan(0);
      expect(all.some((r) => r.kind === 'rollover_expiry') && all.some((r) => r.kind === 'plan_grant'), 'a grant and a turn').toBe(true);
      for (const kind of ['plan_grant', 'rollover_expiry']) {
        const ks = all.filter((r) => r.kind === kind).map((r) => `${r.creator_id}:${r.billing_month}`);
        expect(new Set(ks).size, kind).toBe(ks.length);
      }

      for (let i = 0; i < 4; i++) {
        const b = await balance(t.pool, ids[i]);
        expect(b).toBe(await sumOfEntries(t.pool, ids[i]));
        if (i === upfrontOnly) expect(b, 'upfront-only creator').toBeGreaterThanOrEqual(0);
        const own = await creatorReport(t.pool, ids[i]);
        expectEqual(own, await fromEntries('creator_id = $1', [ids[i]]), `creator ${i}`);
        const parts = await Promise.all(projects[i].map((p) => projectReport(t.pool, p, { creatorId: ids[i] })));
        for (const [j, p] of projects[i].entries()) expectEqual(parts[j], await fromEntries('project_id = $1 and creator_id = $2', [p, ids[i]]), `creator ${i} project ${j}`);
        for (const k of KINDS) {
          for (const f of ['providerCostUsdMicros', 'microCreditsDeducted', 'creditsValueUsdMicros', 'differenceUsdMicros'] as const) {
            expect(own.byKind[k][f], `${k}.${f}`).toBe(parts.reduce((s, r) => s + r.byKind[k][f], 0));
          }
        }
      }
    });
  }
});
