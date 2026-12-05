// REQ-PROD-79: what the team's page shows about a creator, in one place, and the list of open alerts. The TEAM's code
// path (web/server/team/access.ts): it reads provider costs, refund givers, alerts and deleted projects, which no creator
// route may ever return. Every read here is called only after requireTeamPage / requireTeamChanging.
//
// Reads lib/credits' tables through its functions where they exist (balanceParts, projectReport, creatorReport) and the
// entries, projects, alerts and payment records directly (no read function for them exists in lib/credits, lib/ops or
// lib/payments; lib/ops is not changed here). Alerts are about a creator when their detail names the creator
// (`creatorId`, or `creator` in lib/payments' alerts) or one of the creator's projects (`projectId`).
import { balanceParts, creatorReport, projectReport, COST_KINDS, type CostKind } from '@backend/credits';
import { planFor } from '@backend/payments';
import { pool, DB_ROLE } from '../db';
import { emailOfUser, userIdByEmail } from './auth-admin';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Millionths as an exact decimal: 1234567 -> "1.234567" (credits, or dollars for a provider cost). */
export function exact(micro: number | string | bigint | null): string {
  if (micro === null || micro === undefined) return '';
  const n = BigInt(micro);
  const neg = n < 0n;
  const a = neg ? -n : n;
  const whole = a / 1_000_000n;
  const frac = (a % 1_000_000n).toString().padStart(6, '0');
  return `${neg ? '-' : ''}${whole}.${frac}`;
}

/** The creator a search names: a creator id, an Auth user id, or the email they sign in with. Null when none. */
export async function findCreator(q: string): Promise<{ creatorId: string } | null> {
  const v = q.trim();
  if (UUID.test(v)) {
    const r = await pool().query(`select id from public.creators where id = $1 or user_id = $1 limit 1`, [v.toLowerCase()]);
    return r.rows.length ? { creatorId: r.rows[0].id } : null;
  }
  if (!v.includes('@')) return null;
  const userId = await userIdByEmail(v);
  if (!userId) return null;
  const r = await pool().query(`select id from public.creators where user_id = $1`, [userId]);
  return r.rows.length ? { creatorId: r.rows[0].id } : null;
}

/** What an alert's detail says it cost the creator, in millionths of a credit: the lost work of a crash, else the charge. */
function alertCost(detail: Record<string, unknown>): number | null {
  for (const k of ['lostMicroCredits', 'microCredits', 'microCreditsStanding']) {
    const v = detail[k];
    if (typeof v === 'number' && Number.isFinite(v)) return v;
  }
  return null;
}

export interface TeamAlert {
  id: number;
  kind: string;
  createdAt: string;
  creatorId: string | null;
  projectId: string | null;
  costMicroCredits: number | null;
  detail: Record<string, unknown>;
  resolved: null | { by: string; at: string; refundEntryId: number | null; note: string | null };
}

const ALERT_COLUMNS = `a.id, a.kind, a.detail, a.created_at,
  r.resolved_by_email, r.resolved_by_user_id, r.resolved_at, r.refund_entry_id, r.note`;

function toAlert(r: Record<string, any>, creatorId: string | null): TeamAlert {
  const detail = (r.detail ?? {}) as Record<string, unknown>;
  return {
    id: Number(r.id),
    kind: r.kind,
    createdAt: (r.created_at as Date).toISOString(),
    creatorId,
    projectId: typeof detail.projectId === 'string' ? detail.projectId : null,
    costMicroCredits: alertCost(detail),
    detail,
    resolved: r.resolved_at
      ? { by: r.resolved_by_email ?? r.resolved_by_user_id, at: (r.resolved_at as Date).toISOString(), refundEntryId: r.refund_entry_id === null ? null : Number(r.refund_entry_id), note: r.note }
      : null,
  };
}

/** Every alert not yet dealt with, across all creators, newest first (at most `limit`), with the creator it is about. */
export async function openAlerts(limit = 200): Promise<TeamAlert[]> {
  const { rows } = await pool().query(
    `select ${ALERT_COLUMNS}, coalesce(c1.id, c2.id, p.creator_id) as about
       from public.alerts a
       left join public.alert_resolutions r on r.alert_id = a.id
       left join public.creators c1 on c1.id::text = a.detail->>'creatorId'
       left join public.creators c2 on c2.id::text = a.detail->>'creator'
       left join public.projects p on p.id::text = a.detail->>'projectId'
      where r.alert_id is null
      order by a.id desc
      limit $1`,
    [limit],
  );
  return rows.map((r) => toAlert(r, r.about ?? null));
}

/** The alerts about one creator, newest first, dealt with or not. */
export async function alertsAbout(creatorId: string): Promise<TeamAlert[]> {
  const { rows } = await pool().query(
    `select ${ALERT_COLUMNS}
       from public.alerts a
       left join public.alert_resolutions r on r.alert_id = a.id
      where a.detail->>'creatorId' = $1::text or a.detail->>'creator' = $1::text
         or a.detail->>'projectId' in (select id::text from public.projects where creator_id = $1::uuid)
      order by a.id desc`,
    [creatorId],
  );
  return rows.map((r) => toAlert(r, creatorId));
}

/** Whether an alert is about this creator (the same rule as alertsAbout). */
export async function alertIsAbout(db: { query: (s: string, p: unknown[]) => Promise<{ rows: any[] }> }, alertId: number, creatorId: string): Promise<boolean> {
  const { rows } = await db.query(
    `select 1 from public.alerts a where a.id = $1 and (a.detail->>'creatorId' = $2::text or a.detail->>'creator' = $2::text
        or a.detail->>'projectId' in (select id::text from public.projects where creator_id = $2::uuid))`,
    [alertId, creatorId],
  );
  return rows.length > 0;
}

export interface TeamEntry {
  id: number;
  at: string;
  kind: string;
  projectId: string | null;
  microCredits: number;
  /** The provider's cost of a charge (millionths of a dollar), beside it. Null for an entry that is not a charge. */
  providerCostUsdMicros: number | null;
  creditCoversUsdMicros: number | null;
  creditsPerUsd: number | null;
  billingMonth: string | null;
  refundBy: string | null;
  refundReason: string | null;
  /** The running balance after this entry (the plain sum; a purchase past its expiry shows when its expiry entry is written). */
  runningMicroCredits: number;
}

export async function creatorOverview(creatorId: string) {
  const db = pool();
  const c = (await db.query(`select id, user_id, created_at from public.creators where id = $1`, [creatorId])).rows[0];
  if (!c) return null;
  const parts = await balanceParts(db, creatorId);
  const entries = (await db.query(
    `select id, created_at, kind, project_id, micro_credits, provider_cost_usd_micros, credit_covers_usd_micros, credits_per_usd,
            billing_month, refund_by, refund_reason,
            sum(micro_credits) over (order by id) as running
       from public.credit_entries where creator_id = $1 order by id`,
    [creatorId],
  )).rows.map((r): TeamEntry => ({
    id: Number(r.id), at: (r.created_at as Date).toISOString(), kind: r.kind, projectId: r.project_id,
    microCredits: Number(r.micro_credits),
    providerCostUsdMicros: r.provider_cost_usd_micros === null ? null : Number(r.provider_cost_usd_micros),
    creditCoversUsdMicros: r.credit_covers_usd_micros === null ? null : Number(r.credit_covers_usd_micros),
    creditsPerUsd: r.credits_per_usd === null ? null : Number(r.credits_per_usd),
    billingMonth: r.billing_month, refundBy: r.refund_by, refundReason: r.refund_reason, runningMicroCredits: Number(r.running),
  }));
  const projectRows = (await db.query(
    `select p.id, p.title, p.status, p.created_at, p.deleted_at, p.deleted_by, p.content_removed_at,
            (select count(*)::int from public.project_turns t where t.project_id = p.id and t.outcome = 'crashed') as crashes
       from public.projects p where p.creator_id = $1 order by p.created_at desc, p.id`,
    [creatorId],
  )).rows;
  const projects = [];
  for (const p of projectRows) {
    const report = await projectReport(db, p.id, { creatorId });
    projects.push({
      id: p.id as string, title: p.title as string | null, status: p.status as string, createdAt: (p.created_at as Date).toISOString(),
      deleted: p.deleted_at ? { at: (p.deleted_at as Date).toISOString(), by: p.deleted_by as string, contentRemovedAt: p.content_removed_at ? (p.content_removed_at as Date).toISOString() : null } : null,
      crashes: p.crashes as number,
      byKind: Object.fromEntries(COST_KINDS.map((k) => [k, { microCredits: report.byKind[k].microCreditsDeducted, providerCostUsdMicros: report.byKind[k].providerCostUsdMicros }])) as Record<CostKind, { microCredits: number; providerCostUsdMicros: number }>,
      total: { microCredits: report.total.microCreditsDeducted, providerCostUsdMicros: report.total.providerCostUsdMicros, differenceUsdMicros: report.total.differenceUsdMicros },
      refundedMicroCredits: report.refundedMicroCredits,
    });
  }
  const totals = await creatorReport(db, creatorId);
  const plan = await planFor(db, creatorId, { dbRole: DB_ROLE });
  const subscriptions = (await db.query(
    `select status, current_period_end, cancel_at_period_end, canceled_at, created_at from public.payments_subscriptions where creator_id = $1 order by created_at desc`,
    [creatorId],
  )).rows.map((s) => ({
    status: s.status as string, periodEnd: s.current_period_end ? (s.current_period_end as Date).toISOString() : null,
    cancelAtPeriodEnd: s.cancel_at_period_end === true, canceledAt: s.canceled_at ? (s.canceled_at as Date).toISOString() : null, createdAt: (s.created_at as Date).toISOString(),
  }));
  const payments = (await db.query(
    `select type, outcome, handled_at from public.payments_events where creator_id = $1 order by handled_at desc limit 100`,
    [creatorId],
  )).rows.map((e) => ({ type: e.type as string, outcome: e.outcome as string, at: (e.handled_at as Date).toISOString() }));
  const grants = (await db.query(
    `select kind, billing_month, created_at, credit_entry_id from public.payments_grants where creator_id = $1 order by created_at desc`,
    [creatorId],
  )).rows.map((g) => ({ kind: g.kind as string, billingMonth: g.billing_month as string | null, at: (g.created_at as Date).toISOString(), entryId: Number(g.credit_entry_id) }));
  const customer = (await db.query(`select 1 from public.payments_customers where creator_id = $1`, [creatorId])).rows.length > 0;
  return {
    creator: { id: c.id as string, userId: c.user_id as string, createdAt: (c.created_at as Date).toISOString(), email: await emailOfUser(c.user_id).catch(() => null) },
    balance: parts,
    entries,
    projects,
    totals,
    alerts: await alertsAbout(creatorId),
    plan: { ...plan, renewsAt: plan.renewsAt ? new Date(plan.renewsAt).toISOString() : null, subscriptions, payments, grants, customer },
  };
}

export type CreatorOverview = NonNullable<Awaited<ReturnType<typeof creatorOverview>>>;
