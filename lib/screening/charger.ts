// The gateway's Charger for a host that runs both the agent and the screener through ONE gateway (REQ-PROD-58, 68).
//
// The screener's call is measured by the gateway like any other; what differs is the entry it becomes. lib/credits'
// CreditsCharger records every call as kind `model`, so this charger sends the runs of the agent to it unchanged and
// handles screening runs itself: a run whose id starts `screening:` (the screener issues `screening:<inputId>:<try>`)
// is recorded open in project_screening_calls BEFORE the request is forwarded, and on close charged with lib/credits'
// charge(kind 'screening', idempotency key `screening_call:<callId>`), naming the project. A cost the price table
// could not price exactly is charged as a floor and raised; an abandoned call is raised (screening_call_abandoned).
import { atomically, charge, type Env } from '../credits';
import type { Charger, CloseCall, MeasuredCall } from '../gateway';

type Pool = Parameters<typeof atomically>[0];

export const SCREENING_RUN_PREFIX = 'screening:';
export const isScreeningRun = (runId: string): boolean => typeof runId === 'string' && runId.startsWith(SCREENING_RUN_PREFIX);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const clip = (s: string | null | undefined, n: number) => (s == null ? null : String(s).slice(0, n));

/** The screening run of an input's try: `screening:<inputId>:<try>`. */
export function screeningRunId(inputId: string, attempt: number): string {
  return `${SCREENING_RUN_PREFIX}${inputId}:${attempt}`;
}

export class ScreeningCharger implements Charger {
  /** Calls opened here as screening calls (a closeCall for any other goes to the inner charger). */
  private readonly mine = new Set<string>();

  constructor(
    private readonly pool: Pool,
    /** The agent's charger: lib/credits' CreditsCharger. */
    private readonly inner: Charger,
    private readonly opts: { env?: Env } = {},
  ) {}

  canSpend(creatorId: string): Promise<boolean> {
    return this.inner.canSpend(creatorId);
  }

  async openCall(c: { callId: string; creatorId: string; projectId: string; runId: string; model: string }): Promise<void> {
    if (!isScreeningRun(c.runId)) return this.inner.openCall(c);
    const inputId = c.runId.slice(SCREENING_RUN_PREFIX.length).split(':')[0];
    if (!UUID.test(inputId)) throw new Error(`a screening run names its input: ${c.runId.slice(0, 80)}`);
    await this.pool.query(
      `insert into public.project_screening_calls (call_id, creator_id, project_id, input_id, run_id, model) values ($1, $2, $3, $4, $5, $6)`,
      [c.callId, c.creatorId, c.projectId, inputId, c.runId, c.model],
    );
    this.mine.add(c.callId);
  }

  /** The gateway closes or abandons only calls it opened, in this process: the set is the whole answer. */
  private async isMine(callId: string): Promise<boolean> {
    return this.mine.has(callId);
  }

  async closeCall(c: CloseCall): Promise<void> {
    if (!(await this.isMine(c.callId))) return this.inner.closeCall(c);
    const cost = c.costUsdMicros;
    if (!Number.isSafeInteger(cost) || cost < 0) throw new Error(`costUsdMicros must be a whole number of at least 0; got ${String(cost)}`);
    const outcome = c.confirmed ? 'charged' : 'charged_floor';
    const reason = c.confirmed ? null : clip(c.unpricedReason || 'not priced exactly', 4000);
    await atomically(this.pool, async (tx) => {
      const row = (await tx.query(`select * from public.project_screening_calls where call_id = $1 for update`, [c.callId])).rows[0];
      if (row.outcome !== 'open') {
        if (row.outcome === outcome && Number(row.cost_usd_micros) === cost) return; // the same settlement, replayed
        throw new Error(`screening call ${c.callId} is already settled (${row.outcome})`);
      }
      let entryId: number | null = null;
      if (cost > 0) {
        const w = await charge(tx, { creatorId: row.creator_id, projectId: row.project_id, kind: 'screening', providerCostUsdMicros: cost, idempotencyKey: `screening_call:${c.callId}` }, { env: this.opts.env });
        entryId = w.entry.id;
      }
      await tx.query(
        `update public.project_screening_calls set outcome = $2, cost_usd_micros = $3, entry_id = $4, provider_request_id = $5, reason = $6, settled_at = now() where call_id = $1`,
        [c.callId, outcome, cost, entryId, clip(c.providerRequestId, 200), reason],
      );
      if (!c.confirmed) {
        await tx.query(`insert into public.alerts (kind, detail) values ('screening_call_floor', $1::jsonb)`, [JSON.stringify({ callId: c.callId, creatorId: row.creator_id, projectId: row.project_id, inputId: row.input_id, costUsdMicros: cost, entryId, reason })]);
      }
    });
    this.mine.delete(c.callId);
  }

  async abandonCall(c: { callId: string; reason: string; measured?: MeasuredCall }): Promise<void> {
    if (!(await this.isMine(c.callId))) return this.inner.abandonCall(c);
    const m = c.measured;
    const cost = m && Number.isSafeInteger(m.costUsdMicros) && m.costUsdMicros >= 0 ? m.costUsdMicros : null;
    await atomically(this.pool, async (tx) => {
      const row = (await tx.query(`select * from public.project_screening_calls where call_id = $1 for update`, [c.callId])).rows[0];
      if (row.outcome !== 'open') return;
      const reason = clip(c.reason || 'abandoned', 4000);
      await tx.query(
        `update public.project_screening_calls set outcome = 'abandoned', cost_usd_micros = $2, provider_request_id = $3, reason = $4, settled_at = now() where call_id = $1`,
        [c.callId, cost, clip(m?.providerRequestId ?? null, 200), reason],
      );
      await tx.query(`insert into public.alerts (kind, detail) values ('screening_call_abandoned', $1::jsonb)`, [JSON.stringify({ callId: c.callId, creatorId: row.creator_id, projectId: row.project_id, inputId: row.input_id, reason, measuredCostUsdMicros: cost })]);
    });
    this.mine.delete(c.callId);
  }
}
