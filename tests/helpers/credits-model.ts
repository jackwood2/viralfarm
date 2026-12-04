// Verifier's independent model of REQ-MON-14 as amended (DECISIONS-PENDING 82, 84), REQ-MON-13 and REQ-PROD-62:
// which credits a balance holds. Written from the rows and lib/credits/README.md's stated rules, not from
// lib/credits/buckets.ts; BigInt throughout; months added on the UTC calendar (a day past the target month's end is
// clamped to its last day, as Postgres does for timestamptz + interval in a UTC session).
//   arriving credits fill a deficit first; grants and refunds are plan credits; a purchase starts its own lot;
//   a voice return goes back to the lots its charge drew from (if still usable) and then to plan credits;
//   a charge takes plan credits, then the oldest lot usable at its time (not expired by an entry, and its time
//   before the lot's expiry instant), then becomes a deficit;
//   the month's turn removes plan credits above the cap, nothing else; a purchase expiry removes what is left of its lot.
export function addMonthsUTC(d: Date, months: number): Date {
  const y = d.getUTCFullYear();
  const m = d.getUTCMonth() + months;
  const ty = y + Math.floor(m / 12);
  const tm = ((m % 12) + 12) % 12;
  const last = new Date(Date.UTC(ty, tm + 1, 0)).getUTCDate();
  const day = Math.min(d.getUTCDate(), last);
  return new Date(Date.UTC(ty, tm, day, d.getUTCHours(), d.getUTCMinutes(), d.getUTCSeconds(), d.getUTCMilliseconds()));
}

export interface ModelLot { id: number; bought: bigint; left: bigint; expiresAt: number; closed: boolean }

export class CreditModel {
  plan = 0n;
  deficit = 0n;
  lots: ModelLot[] = [];
  private voiceDraws = new Map<number, { lot: ModelLot; amt: bigint }[]>();
  constructor(readonly boughtMonths: number) {}

  private arrive(a: bigint): bigint {
    const paid = a < this.deficit ? a : this.deficit;
    this.deficit -= paid;
    return a - paid;
  }
  usable(lot: ModelLot, at: number): boolean {
    return !lot.closed && at < lot.expiresAt;
  }
  balance(): bigint {
    return this.plan + this.lots.reduce((t, l) => t + l.left, 0n) - this.deficit;
  }
  grant(a: bigint) { this.plan += this.arrive(a); }
  refund(a: bigint) { this.plan += this.arrive(a); }
  purchase(id: number, a: bigint, at: Date) {
    this.lots.push({ id, bought: a, left: this.arrive(a), expiresAt: addMonthsUTC(at, this.boughtMonths).getTime(), closed: false });
  }
  /** a > 0: credits taken. Returns the lot draws (for a voice charge's return). */
  charge(id: number, a: bigint, at: Date, voice: boolean) {
    let need = a;
    const fromPlan = need < this.plan ? need : this.plan;
    this.plan -= fromPlan;
    need -= fromPlan;
    const draws: { lot: ModelLot; amt: bigint }[] = [];
    for (const lot of this.lots) {
      if (need === 0n) break;
      if (!this.usable(lot, at.getTime()) || lot.left === 0n) continue;
      const t = need < lot.left ? need : lot.left;
      lot.left -= t;
      need -= t;
      draws.push({ lot, amt: t });
    }
    this.deficit += need;
    if (voice) this.voiceDraws.set(id, draws);
  }
  voiceReturn(voiceId: number, a: bigint, at: Date) {
    let rest = this.arrive(a);
    for (const d of this.voiceDraws.get(voiceId) ?? []) {
      if (rest === 0n) break;
      if (!this.usable(d.lot, at.getTime())) continue;
      const t = rest < d.amt ? rest : d.amt;
      d.lot.left += t;
      rest -= t;
    }
    this.plan += rest;
  }
  /** What the month's turn at this cap removes (plan credits above it). */
  turnAmount(cap: bigint): bigint { return this.plan > cap ? this.plan - cap : 0n; }
  turn(amount: bigint) {
    if (amount > this.plan) throw new Error(`model: a turn of ${amount} above the plan credits ${this.plan}`);
    this.plan -= amount;
  }
  /** Lots due at `at` and not yet closed. */
  due(at: Date): ModelLot[] { return this.lots.filter((l) => !l.closed && l.expiresAt <= at.getTime()); }
  expire(lotId: number) {
    const lot = this.lots.find((l) => l.id === lotId);
    if (!lot || lot.closed) throw new Error(`model: no open lot ${lotId}`);
    lot.left = 0n;
    lot.closed = true;
  }
}
