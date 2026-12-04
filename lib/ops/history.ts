// The job history (REQ-TECH-62): every stage, attempt (its claim and its end), cost, reservation,
// ledger entry and alert of one job, and each approval, discard and wait for budget (from job_events,
// which a trigger on jobs writes), with the job's creation and end and each alert's delivery attempts,
// merged into one list in the order they happened. Built by ops_private.job_history (the
// ops migration), which only the database's owner can call: a creator's session can neither call it
// nor read the internal tables it reads. For the team only; it carries workers' raw error text.
//
// Order: by time, then, for rows written in one transaction (which share one now()), by the order the
// code writes them (the function's `rank`), then by row id.
import type pg from 'pg';

type Base<K extends string, F> = { at: Date; kind: K } & F;

export type HistoryEvent =
  | Base<'job_created', { creatorId: string; channelId: string; projectId: string; flow: string; jobKind: string; revisionOf: string | null }>
  | Base<'stage_started', { stage: string }>
  | Base<'reservation_opened', { reservationId: number; stage: string; credits: number; operationKey: string; periodStart: string }>
  | Base<'attempt_claimed', { attemptId: number; stage: string; attempt: number; fence: number; worker: string }>
  | Base<'cost', {
      costId: number; stage: string | null; attempt: number | null; provider: string; unit: string; unitsUsed: number;
      costMicros: number; borneBy: 'cap' | 'viralfarm';
      /** How much of costMicros was charged to the cap, and how much ViralFarm bore (REQ-TECH-24). */
      chargedMicros: number; viralfarmMicros: number;
      operationKey: string | null; callId: string | null;
    }>
  | Base<'approved', { approvedTimelineRef: string }>
  | Base<'discarded', { of: 'timeline' | 'waiting_for_budget'; stage: string }>
  | Base<'budget_wait_started' | 'budget_wait_changed', {
      stage: string; requestedCredits: number; shortfallCredits: number; capCredits: number; periodStart: string;
    }>
  | Base<'budget_wait_ended', { stage: string; how: 'claimed' | 'discarded' | 'failed' | 'fits' }>
  | Base<'ledger_entry', {
      entryId: number; entryKind: 'spend' | 'release'; stage: string; credits: number; providerCostMicros: number;
      periodStart: string; offsetsEntryId: number | null; reservationId: number | null; operationKey: string;
    }>
  | Base<'stage_finished', { stage: string; attempt: number; resultRef: string; actualCostMicros: number }>
  | Base<'attempt_ended', { attemptId: number; stage: string; attempt: number; outcome: string; error: string | null }>
  | Base<'reservation_closed', { reservationId: number; stage: string; state: 'settled' | 'released'; credits: number }>
  | Base<'job_ended', { state: 'done' | 'failed' | 'refused'; stage: string | null; endCode: string | null; discarded: boolean }>
  | Base<'alert', { alertId: number; alertKind: string; operationKey: string | null; detail: Record<string, unknown> }>
  | Base<'alert_delivery', { alertId: number; attempt: number; ok: boolean; httpStatus: number | null; error: string | null }>;

export type HistoryEventKind = HistoryEvent['kind'];

export interface JobHistory {
  jobId: string;
  /** False when no job has this id (events then hold only rows that name it, if any). */
  found: boolean;
  events: HistoryEvent[];
}

export async function jobHistory(db: pg.Pool | pg.PoolClient | pg.Client, jobId: string): Promise<JobHistory> {
  const r = await db.query(`select at, kind, fields from ops_private.job_history($1::uuid)`, [jobId]);
  const events = r.rows.map((row) => ({ at: row.at, kind: row.kind, ...row.fields }) as HistoryEvent);
  return { jobId, found: events.some((e) => e.kind === 'job_created'), events };
}
