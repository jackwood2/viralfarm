// Reconciling a provider's own total with the cost log (proposed REQ-TECH-68). The caller fetches the provider's
// figure for a period (its usage or billing report; nothing here calls a provider) and passes it in.
//
// What the cost log can account for, for one provider and the period [from, to):
//   logged          the cost-log rows of that provider written in the period (every cost, charged or ViralFarm's)
//   unconfirmed     the part of `logged` counted at a call's worst case because its cost was never confirmed
//                   (REQ-TECH-67): the true cost of those calls is anywhere from 0 to that figure
//   not yet counted calls of that provider opened in the period that no cost-log row counts yet: a closed one at its
//                   cost (exact), an open one at its worst case (the truth anywhere from 0 to it)
// so the provider's total, if the log is right, lies between
//   min = logged - unconfirmed + closed-not-yet-counted        and        max = logged + not-yet-counted
// and it matches when it is within the tolerance of that range: the larger of a fixed amount and a share of the
// provider's total (OpsConfig, both PLACEHOLDERS). Outside it, an alert (`provider_total_mismatch`) carries every
// figure. A row's time is when it was written (a stage's row: when the stage was reported), a call's when it was
// opened, so a period's edges can hold a call the provider dates on the other side: that is what the tolerance and
// a period with quiet edges are for.
import type pg from 'pg';
import { raiseAlert } from '../ledger';
import { loadOpsConfig, type OpsConfig } from './config';

export interface ReconcileInput {
  /** As the cost log names it (cost_log.provider, provider_calls.provider). */
  provider: string;
  from: Date;
  to: Date;
  /** The provider's own total for the period, in millionths of a dollar. */
  providerTotalMicros: number;
  /** Override OpsConfig's tolerance for this call. */
  toleranceMicros?: number;
  tolerancePpm?: number;
  config?: OpsConfig;
}

export interface ReconcileResult {
  provider: string;
  from: Date;
  to: Date;
  providerTotalMicros: number;
  loggedMicros: number;
  unconfirmedMicros: number;
  notYetCountedMicros: number;
  /** Of notYetCounted, the calls still open (counted at their worst case). */
  notYetCountedOpenMicros: number;
  /** What the provider's total can be if the cost log is right. */
  expected: { minMicros: number; maxMicros: number };
  toleranceMicros: number;
  /** How far the provider's total is outside the expected range (0 inside it); negative when below. */
  differenceMicros: number;
  matches: boolean;
  /** An alert was written. */
  alerted: boolean;
}

const whole = (v: number, what: string) => {
  if (!Number.isSafeInteger(v) || v < 0) throw new RangeError(`${what} must be a whole, non-negative number, got ${v}`);
};
const n = (v: unknown): number => {
  const x = Number(v ?? 0);
  if (!Number.isSafeInteger(x)) throw new RangeError(`expected a whole number, got ${String(v)}`);
  return x;
};

export async function reconcileProviderTotals(db: pg.Pool | pg.PoolClient | pg.Client, input: ReconcileInput): Promise<ReconcileResult> {
  const config = input.config ?? loadOpsConfig();
  if (typeof input.provider !== 'string' || input.provider === '') throw new RangeError('reconcile a named provider');
  if (!(input.from instanceof Date) || !(input.to instanceof Date) || !(input.from < input.to)) throw new RangeError('a reconciliation period needs from < to');
  whole(input.providerTotalMicros, 'providerTotalMicros');
  const tolMicros = input.toleranceMicros ?? config.providerReconcileToleranceMicros;
  const tolPpm = input.tolerancePpm ?? config.providerReconcileTolerancePpm;
  whole(tolMicros, 'toleranceMicros');
  whole(tolPpm, 'tolerancePpm');

  const params = [input.provider, input.from, input.to];
  const logged = await db.query(
    `select coalesce(sum(g.cost_micros), 0)::text as logged,
            coalesce(sum((select coalesce(sum(l.counted_micros), 0) from public.cost_log_calls l where l.cost_log_id = g.id and l.unconfirmed)), 0)::text as unconfirmed
       from public.cost_log g
      where g.provider = $1 and g.created_at >= $2::timestamptz and g.created_at < $3::timestamptz`,
    params,
  );
  const pending = await db.query(
    `select coalesce(sum(coalesce(k.actual_micros, p.worst_case_micros)), 0)::text as micros,
            coalesce(sum(p.worst_case_micros) filter (where k.call_id is null), 0)::text as open
       from public.provider_calls p left join public.provider_call_closes k on k.call_id = p.call_id
      where p.provider = $1 and p.opened_at >= $2::timestamptz and p.opened_at < $3::timestamptz
        and not exists (select 1 from public.cost_log_calls l where l.call_id = p.call_id)`,
    params,
  );
  const loggedMicros = n(logged.rows[0].logged);
  // A row counts a call for no more than the row's cost: never let the unconfirmed part pass what was logged.
  const unconfirmedMicros = Math.min(n(logged.rows[0].unconfirmed), loggedMicros);
  const notYetCountedMicros = n(pending.rows[0].micros);
  const notYetCountedOpenMicros = n(pending.rows[0].open);
  const minMicros = loggedMicros - unconfirmedMicros + (notYetCountedMicros - notYetCountedOpenMicros);
  const maxMicros = loggedMicros + notYetCountedMicros;
  const toleranceMicros = Math.max(tolMicros, Number((BigInt(input.providerTotalMicros) * BigInt(tolPpm) + 999_999n) / 1_000_000n));
  const p = input.providerTotalMicros;
  const differenceMicros = p < minMicros ? p - minMicros : p > maxMicros ? p - maxMicros : 0;
  const matches = Math.abs(differenceMicros) <= toleranceMicros;
  let alerted = false;
  if (!matches) {
    await raiseAlert(db, {
      kind: 'provider_total_mismatch',
      detail: {
        provider: input.provider, from: input.from.toISOString(), to: input.to.toISOString(), providerTotalMicros: p,
        loggedMicros, unconfirmedMicros, notYetCountedMicros, notYetCountedOpenMicros, expectedMinMicros: minMicros,
        expectedMaxMicros: maxMicros, toleranceMicros, differenceMicros,
      },
    });
    alerted = true;
  }
  return {
    provider: input.provider, from: input.from, to: input.to, providerTotalMicros: p, loggedMicros, unconfirmedMicros, notYetCountedMicros,
    notYetCountedOpenMicros, expected: { minMicros, maxMicros }, toleranceMicros, differenceMicros, matches, alerted,
  };
}
