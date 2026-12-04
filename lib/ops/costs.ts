// The cost report (REQ-TECH-66): for one job, or for everything in a period, the provider cost of
// each stage, what was charged to a cap and what ViralFarm bore, in millionths of a dollar and in
// credits; for a period, also the average and the largest finished job, which is what
// PLAN_MONTHLY_CREDITS and FREE_TIER_CREDITS (REQ-MON-11) are to be set from.
//
// Sources and what each figure means:
//   providerCostMicros       every cost-log row (REQ-TECH-24): what the providers were paid
//   chargedToCapMicros       the cost log's charged_micros: what was charged to a creator's cap when written,
//                            never more than the reservation (REQ-TECH-21, 24)
//   borneByViralfarmMicros   the cost log's viralfarm_micros: screening, failed attempts, reruns, late
//                            workers, and the part of a charged call above its reservation
//   refundedMicros           charged, then taken back by a release entry when the job failed or was refused
//                            (REQ-TECH-25): for each release entry, what the offset spend's cost-log row
//                            charged (its charged_micros), so a refund never exceeds what was charged
//   netChargedMicros         chargedToCap - refunded: what creators' caps still carry
//   netBorneByViralfarmMicros  borneByViralfarm + refunded: what ViralFarm paid in the end
//   ledgerCredits            the ledger's own credits (spend entries, release entries, their sum). These can
//                            differ from the cost converted to credits: a spend entry never exceeds its
//                            reservation (REQ-TECH-21), and each entry is rounded up on its own.
// Credits for a cost figure are the figure converted once, rounded up (REQ-TECH-20), not a sum of
// rounded parts. A period takes the cost-log and ledger rows written in [from, to).
import type pg from 'pg';
import { creditsFromMicros, loadLedgerConfig, type LedgerConfig } from '../ledger';
import { STAGES } from '../jobs';

export interface CostFigures {
  calls: number;
  providerCostMicros: number;
  chargedToCapMicros: number;
  borneByViralfarmMicros: number;
  refundedMicros: number;
  netChargedMicros: number;
  netBorneByViralfarmMicros: number;
  credits: {
    providerCost: number;
    chargedToCap: number;
    borneByViralfarm: number;
    refunded: number;
    netCharged: number;
    netBorneByViralfarm: number;
  };
  ledgerCredits: { spent: number; released: number; net: number };
}

export interface StageCost extends CostFigures {
  /** Null for cost outside any job (a period report only, e.g. the caption call). */
  stage: string | null;
}

export interface FinishedJobsSummary {
  /** Jobs that ended 'done' (not discarded) in the period. */
  count: number;
  /** Each over the job's whole life, whenever its costs were written. */
  totalProviderCostMicros: number;
  averageProviderCostMicros: number | null;
  averageProviderCostCredits: number | null;
  largestProviderCost: { jobId: string; micros: number; credits: number } | null;
  totalNetChargedCredits: number;
  averageNetChargedCredits: number | null;
  largestNetChargedCredits: { jobId: string; credits: number } | null;
}

/**
 * Provider calls recorded in flight (REQ-TECH-67, proposed), as their own line. `unconfirmed`: calls the cost log
 * counts at their worst case because their cost was never confirmed (a worker died with the call open, or the reply
 * could not be read); they are inside the figures above. `notYetCounted`: calls no cost-log row counts yet (open, or
 * closed and waiting for their stage's report); they are NOT inside the figures above.
 */
export interface ProviderCallsLine {
  unconfirmed: { calls: number; micros: number; credits: number };
  notYetCounted: { calls: number; open: number; micros: number; credits: number };
}

export interface CostReport {
  scope: { jobId: string } | { from: Date; to: Date };
  stages: StageCost[];
  totals: CostFigures;
  providerCalls: ProviderCallsLine;
  /** Period reports only. Averages are rounded up to whole millionths / credits. */
  finishedJobs?: FinishedJobsSummary;
}

const n = (v: unknown): number => {
  const x = Number(v ?? 0);
  if (!Number.isSafeInteger(x)) throw new RangeError(`expected a whole number, got ${String(v)}`);
  return x;
};
const ceilDiv = (a: number, b: number) => Number((BigInt(a) + BigInt(b) - 1n) / BigInt(b));

interface Raw {
  calls: number; total: number; cap: number; vf: number; refunded: number; spent: number; released: number;
}

function figures(r: Raw, cfg: LedgerConfig): CostFigures {
  const netCharged = r.cap - r.refunded;
  const netVf = r.vf + r.refunded;
  const c = (m: number) => creditsFromMicros(Math.max(0, m), cfg);
  return {
    calls: r.calls,
    providerCostMicros: r.total,
    chargedToCapMicros: r.cap,
    borneByViralfarmMicros: r.vf,
    refundedMicros: r.refunded,
    netChargedMicros: netCharged,
    netBorneByViralfarmMicros: netVf,
    credits: {
      providerCost: c(r.total), chargedToCap: c(r.cap), borneByViralfarm: c(r.vf), refunded: c(r.refunded),
      netCharged: c(netCharged), netBorneByViralfarm: c(netVf),
    },
    ledgerCredits: { spent: r.spent, released: r.released, net: r.spent - r.released },
  };
}

const stageOrder = (s: string | null) => (s === null ? 999 : ((STAGES as readonly string[]).indexOf(s) + 1 || 500));

export async function costReport(
  db: pg.Pool | pg.PoolClient | pg.Client,
  scope: { jobId: string } | { from: Date; to: Date },
  ledgerConfig: LedgerConfig = loadLedgerConfig(),
): Promise<CostReport> {
  const byJob = 'jobId' in scope;
  if (!byJob && !(scope.from < scope.to)) throw new RangeError('a cost report period needs from < to');
  // $1/$2: the job, or the period. Each source filtered the same way.
  const where = byJob ? `job_id = $1::uuid` : `created_at >= $1::timestamptz and created_at < $2::timestamptz`;
  const whereE = byJob ? `e.job_id = $1::uuid` : `e.created_at >= $1::timestamptz and e.created_at < $2::timestamptz`;
  const params: unknown[] = byJob ? [scope.jobId] : [scope.from, scope.to];
  const rows = await db.query(
    `with c as (
       select stage, coalesce(stage, '') as k, count(*) as calls, sum(cost_micros) as total,
              coalesce(sum(charged_micros), 0) as cap,
              coalesce(sum(viralfarm_micros), 0) as vf
         from public.cost_log where ${where} group by stage),
     l as (
       select e.stage, coalesce(e.stage, '') as k,
              coalesce(sum((select coalesce(sum(c.charged_micros), 0) from public.ledger_entries s
                              join public.cost_log c on c.operation_key = s.operation_key and c.borne_by = 'cap'
                             where s.id = e.offsets_entry_id)) filter (where e.kind = 'release'), 0) as refunded,
              coalesce(sum(e.credits) filter (where e.kind = 'spend'), 0) as spent,
              coalesce(-sum(e.credits) filter (where e.kind = 'release'), 0) as released
         from public.ledger_entries e where ${whereE} group by e.stage)
     select coalesce(c.stage, l.stage) as stage,
            coalesce(c.calls, 0)::text as calls, coalesce(c.total, 0)::text as total, coalesce(c.cap, 0)::text as cap,
            coalesce(c.vf, 0)::text as vf, coalesce(l.refunded, 0)::text as refunded,
            coalesce(l.spent, 0)::text as spent, coalesce(l.released, 0)::text as released
       from c full join l on c.k = l.k`,
    params,
  );
  const raws = rows.rows.map((r) => ({
    stage: r.stage as string | null,
    raw: { calls: n(r.calls), total: n(r.total), cap: n(r.cap), vf: n(r.vf), refunded: n(r.refunded), spent: n(r.spent), released: n(r.released) },
  }));
  raws.sort((a, b) => stageOrder(a.stage) - stageOrder(b.stage));
  const sum: Raw = { calls: 0, total: 0, cap: 0, vf: 0, refunded: 0, spent: 0, released: 0 };
  for (const { raw } of raws) for (const k of Object.keys(sum) as (keyof Raw)[]) sum[k] += raw[k];

  const whereG = byJob ? `g.job_id = $1::uuid` : `g.created_at >= $1::timestamptz and g.created_at < $2::timestamptz`;
  const whereP = byJob ? `p.job_id = $1::uuid` : `p.opened_at >= $1::timestamptz and p.opened_at < $2::timestamptz`;
  const un = await db.query(
    `select count(*)::int as calls, coalesce(sum(l.counted_micros), 0)::text as micros
       from public.cost_log_calls l join public.cost_log g on g.id = l.cost_log_id where l.unconfirmed and ${whereG}`,
    params,
  );
  const nyc = await db.query(
    `select count(*)::int as calls, count(*) filter (where k.call_id is null)::int as open,
            coalesce(sum(coalesce(k.actual_micros, p.worst_case_micros)), 0)::text as micros
       from public.provider_calls p left join public.provider_call_closes k on k.call_id = p.call_id
      where ${whereP} and not exists (select 1 from public.cost_log_calls l where l.call_id = p.call_id)`,
    params,
  );
  const unMicros = n(un.rows[0].micros);
  const nycMicros = n(nyc.rows[0].micros);
  const report: CostReport = {
    scope,
    stages: raws.map(({ stage, raw }) => ({ stage, ...figures(raw, ledgerConfig) })),
    totals: figures(sum, ledgerConfig),
    providerCalls: {
      unconfirmed: { calls: un.rows[0].calls, micros: unMicros, credits: creditsFromMicros(unMicros, ledgerConfig) },
      notYetCounted: { calls: nyc.rows[0].calls, open: nyc.rows[0].open, micros: nycMicros, credits: creditsFromMicros(nycMicros, ledgerConfig) },
    },
  };

  if (!byJob) {
    const fj = await db.query(
      `select j.id,
              (select coalesce(sum(c.cost_micros), 0) from public.cost_log c where c.job_id = j.id)::text as micros,
              (select coalesce(sum(e.credits), 0) from public.ledger_entries e where e.job_id = j.id)::text as credits
         from public.jobs j
        where j.state = 'done' and j.discarded_at is null and j.updated_at >= $1::timestamptz and j.updated_at < $2::timestamptz
        order by j.updated_at, j.seq`,
      params,
    );
    const jobs = fj.rows.map((r) => ({ jobId: r.id as string, micros: n(r.micros), credits: n(r.credits) }));
    const count = jobs.length;
    const totalMicros = jobs.reduce((a, j) => a + j.micros, 0);
    const totalCredits = jobs.reduce((a, j) => a + j.credits, 0);
    const bigM = jobs.reduce<(typeof jobs)[number] | null>((a, j) => (a === null || j.micros > a.micros ? j : a), null);
    const bigC = jobs.reduce<(typeof jobs)[number] | null>((a, j) => (a === null || j.credits > a.credits ? j : a), null);
    const avgMicros = count ? ceilDiv(totalMicros, count) : null;
    report.finishedJobs = {
      count,
      totalProviderCostMicros: totalMicros,
      averageProviderCostMicros: avgMicros,
      averageProviderCostCredits: avgMicros === null ? null : creditsFromMicros(avgMicros, ledgerConfig),
      largestProviderCost: bigM ? { jobId: bigM.jobId, micros: bigM.micros, credits: creditsFromMicros(bigM.micros, ledgerConfig) } : null,
      totalNetChargedCredits: totalCredits,
      averageNetChargedCredits: count ? ceilDiv(Math.max(0, totalCredits), count) : null,
      largestNetChargedCredits: bigC ? { jobId: bigC.jobId, credits: bigC.credits } : null,
    };
  }
  return report;
}
