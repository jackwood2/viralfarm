// Verifier (docs/ORCHESTRATION.md, role 3), third pass, 2026-12-04: lib/credits/buckets.ts (c503753), the derivation
// of plan credits, purchase lots and a deficit from the entries in order, fuzzed against the Verifier's own model
// (tests/helpers/credits-model.ts). Pure: no database. Report: docs/verification/credits-gateway-3-2026-12-04.md.
import { describe, it, expect } from 'vitest';
import { deriveBuckets } from '../lib/credits';
import { seeded } from './helpers/credits-db';
import { CreditModel, addMonthsUTC } from './helpers/credits-model';

type Row = Parameters<typeof deriveBuckets>[0][number];
const CREDIT = 1_000_000;

/** One random history: rows for deriveBuckets, and the model's state after each row. */
function history(seed: number, steps: number, months: number) {
  const rnd = seeded(seed);
  const pick = <T>(xs: T[]): T => xs[Math.floor(rnd() * xs.length)];
  const amount = () => pick([0, 1, 999_999, CREDIT, 7 * CREDIT, Math.floor(rnd() * 5_000) * CREDIT + Math.floor(rnd() * CREDIT), 20_000 * CREDIT]);
  const starts = [Date.UTC(2026, 0, 31, 23, 59, 59), Date.UTC(2028, 1, 29, 10), Date.UTC(2027, 1, 28, 23, 59, 59, 999), Date.UTC(2026, 11, 31, 23, 59, 59), Date.UTC(2026, 0, 1) + Math.floor(rnd() * 3 * 365 * 86400_000)];
  let now = pick(starts);
  const m = new CreditModel(months);
  const rows: Row[] = [];
  const states: { plan: bigint; deficit: bigint; lots: { id: number; left: bigint; closed: boolean }[] }[] = [];
  const voices: { id: number; amt: number; returned: boolean }[] = [];
  let id = 0;
  const push = (r: Omit<Row, 'id' | 'createdAt' | 'billingMonth' | 'returnsEntryId' | 'expiresEntryId' | 'rolloverCap' | 'expiresAt'> & Partial<Row>) => {
    const row: Row = { id: ++id, createdAt: new Date(now), billingMonth: null, returnsEntryId: null, expiresEntryId: null, rolloverCap: null, expiresAt: null, ...r } as Row;
    rows.push(row);
    return row;
  };
  const snap = () => states.push({ plan: m.plan, deficit: m.deficit, lots: m.lots.map((l) => ({ id: l.id, left: l.left, closed: l.closed })) });
  const expireDue = () => {
    for (const lot of m.due(new Date(now))) {
      push({ kind: 'purchase_expiry', microCredits: -Number(lot.left), expiresEntryId: lot.id });
      m.expire(lot.id);
      snap();
    }
  };
  for (let s = 0; s < steps; s++) {
    // time moves: not at all, a millisecond, seconds, hours, days, a month, a year, or to a lot's expiry edge
    const open = m.lots.filter((l) => !l.closed);
    const r = rnd();
    if (r < 0.1 && open.length) {
      const edge = pick(open).expiresAt + pick([-1, 0, 1]);
      if (edge >= now) now = edge;
    } else now += pick([0, 1, 1000 * Math.floor(rnd() * 60), 3600_000 * Math.floor(rnd() * 24), 86400_000 * Math.floor(rnd() * 31), 86400_000 * 30, 86400_000 * 365]);
    const op = pick(['grant', 'grant', 'refund', 'purchase', 'purchase', 'model', 'model', 'model', 'screening', 'voice', 'renderer', 'return', 'turn', 'turn', 'expire', 'lateCharge']);
    const at = new Date(now);
    switch (op) {
      case 'grant': { const a = amount(); push({ kind: 'plan_grant', microCredits: a, billingMonth: '2026-12' }); m.grant(BigInt(a)); break; }
      case 'refund': { const a = Math.max(1, amount()); push({ kind: 'refund', microCredits: a }); m.refund(BigInt(a)); break; }
      case 'purchase': {
        const a = Math.max(1, amount());
        const row = push({ kind: 'purchase', microCredits: a, expiresAt: addMonthsUTC(at, months) });
        m.purchase(row.id, BigInt(a), at);
        break;
      }
      case 'model': case 'screening': case 'renderer': case 'voice': case 'lateCharge': {
        const a = op === 'lateCharge' ? amount() * 3 : amount();
        const kind = op === 'lateCharge' ? 'model' : op;
        const row = push({ kind, microCredits: -a });
        m.charge(row.id, BigInt(a), at, kind === 'voice');
        if (kind === 'voice') voices.push({ id: row.id, amt: a, returned: false });
        break;
      }
      case 'return': {
        const v = voices.find((x) => !x.returned && rnd() < 0.7);
        if (!v) { s--; continue; }
        v.returned = true;
        push({ kind: 'voice_return', microCredits: v.amt, returnsEntryId: v.id });
        m.voiceReturn(v.id, BigInt(v.amt), at);
        break;
      }
      case 'turn': {
        // as lib/credits' turn does: due purchases expired first, then plan credits above the cap
        expireDue();
        const cap = pick([0, 1, CREDIT, 5_000 * CREDIT, 20_000 * CREDIT]);
        const x = m.turnAmount(BigInt(cap));
        push({ kind: 'rollover_expiry', microCredits: -Number(x), billingMonth: '2026-12', rolloverCap: cap });
        m.turn(x);
        break;
      }
      case 'expire': expireDue(); continue;
    }
    snap();
  }
  return { rows, states };
}

const shape = (b: ReturnType<typeof deriveBuckets>) => ({
  plan: BigInt(b.plan), deficit: BigInt(b.deficit), lots: b.lots.map((l) => ({ id: l.purchaseEntryId, left: BigInt(l.remaining), closed: l.expired })),
});

describe('buckets.ts against an independent model (REQ-MON-14 as amended, REQ-MON-13, REQ-PROD-62)', () => {
  it('2,000 random histories, prefix by prefix: plan credits, each lot and the deficit agree with the model; the parts add up to the entries', () => {
    let checked = 0;
    for (let seed = 1; seed <= 2_000; seed++) {
      const months = [1, 12, 12, 13, 24][seed % 5];
      const { rows, states } = history(seed, 60, months);
      for (let i = 1; i <= rows.length; i++) {
        const got = shape(deriveBuckets(rows.slice(0, i)));
        expect(got, `seed ${seed}, after row ${i} (${rows[i - 1].kind})`).toEqual(states[i - 1]);
        const sum = rows.slice(0, i).reduce((t, r) => t + BigInt(r.microCredits), 0n);
        expect(got.plan + got.lots.reduce((t, l) => t + l.left, 0n) - got.deficit).toBe(sum);
        checked++;
      }
    }
    expect(checked).toBeGreaterThan(100_000);
  });

  it('properties over the same histories: a turn never touches a lot; a lot is never drawn at or after its expiry instant nor after its expiry entry, never expired twice, never above what was bought; a deficit only with no plan credits', () => {
    for (let seed = 1; seed <= 1_000; seed++) {
      const { rows } = history(seed * 7919, 80, [1, 12, 24][seed % 3]);
      let prev = shape(deriveBuckets([]));
      const expired = new Set<number>();
      for (let i = 1; i <= rows.length; i++) {
        const r = rows[i - 1];
        const cur = shape(deriveBuckets(rows.slice(0, i)));
        const ctx = `seed ${seed * 7919}, row ${i} ${r.kind}`;
        expect(cur.plan >= 0n && cur.deficit >= 0n, ctx).toBe(true);
        if (cur.deficit > 0n) expect(cur.plan, ctx).toBe(0n);
        const before = new Map(prev.lots.map((l) => [l.id, l]));
        for (const l of cur.lots) {
          const p = before.get(l.id);
          const bought = rows.find((x) => x.id === l.id)!;
          expect(l.left >= 0n && l.left <= BigInt(bought.microCredits), ctx).toBe(true);
          if (!p) continue;
          if (r.kind === 'rollover_expiry' || r.kind === 'plan_grant' || r.kind === 'refund' || r.kind === 'purchase') expect(l.left >= p.left, ctx).toBe(true);
          if (l.left < p.left && r.kind !== 'purchase_expiry') {
            // drawn by a charge: the lot was usable at the charge's time
            expect(r.createdAt.getTime() < bought.expiresAt!.getTime() && !p.closed, ctx).toBe(true);
          }
          if (r.kind === 'purchase_expiry' && r.expiresEntryId === l.id) {
            expect(expired.has(l.id), ctx).toBe(false);
            expired.add(l.id);
            expect(l.left, ctx).toBe(0n);
          } else if (p.closed) expect(l.left, ctx).toBe(0n);
        }
        prev = cur;
      }
    }
  });

  it('the UTC calendar the model uses: month ends, a leap day, the last second of a month', () => {
    const iso = (s: string, n: number) => addMonthsUTC(new Date(s), n).toISOString();
    expect(iso('2026-01-31T23:59:59.000Z', 1)).toBe('2026-02-28T23:59:59.000Z');
    expect(iso('2028-02-29T10:00:00.000Z', 12)).toBe('2029-02-28T10:00:00.000Z');
    expect(iso('2027-02-28T23:59:59.999Z', 12)).toBe('2028-02-28T23:59:59.999Z');
    expect(iso('2026-12-31T23:59:59.000Z', 12)).toBe('2027-12-31T23:59:59.000Z');
    expect(iso('2026-03-31T00:00:00.000Z', 11)).toBe('2027-02-28T00:00:00.000Z');
  });
});
