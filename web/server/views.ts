// What the creator's pages show, built from the back end's read functions for the creator signed in (REQ-PROD-73 to 77).
// Everything leaving here is chosen field by field: no provider cost, no margin, no rate, no storage key, no internal
// reason, no other creator's data (REQ-PROD-77). Credits are shown rounded down (lib/credits' formatCredits).
import { createHash } from 'node:crypto';
import {
  codeVersions, conversation, currentStep, projectState, remakeableVersions, ProjectsError,
  type ConversationItem, type ProjectState, type ProjectStatus,
} from '@backend/projects';
import { balance, balanceParts, formatCredits, projectReport, COST_KINDS, type CostKind } from '@backend/credits';
import { customerOf, planFor, readPacks, readPlan, readPlans } from '@backend/payments';
import { pool, DB_ROLE } from './db';
import { videoLinkFor } from './media';
import { paymentsEnv } from './payments';

const credits = (micro: number) => formatCredits(micro, 2);

export function statusLabel(status: ProjectStatus, stoppedByYou: boolean): string {
  switch (status) {
    case 'queued':
    case 'running':
      return 'Working';
    case 'awaiting_input':
      return stoppedByYou ? 'Stopped by you' : 'Waiting for you';
    case 'paused_no_credits':
      return 'Paused: out of credits';
    case 'failed':
      return 'Stopped by a fault';
  }
}

/** REQ-PROD-74: the creator stopped the last turn (lib/projects records it as `stopped`); the project waits for them. */
const stoppedByYou = (s: ProjectState) => s.status === 'awaiting_input' && s.lastOutcome?.kind === 'stopped';

export async function balanceView(creatorId: string) {
  const b = await balance(pool(), creatorId);
  return { balanceText: credits(b), inDeficit: b < 0 };
}

/**
 * The list of projects (REQ-PROD-73), polled by the page: ONE query (the projects with their latest kept video and the
 * outcome of their last ended turn, as lib/projects' projectState reads them), instead of one projectState per project
 * (about nine statements each). Measured with 200 projects: docs/handover/fix-web-payments.md.
 */
export async function projectsView(creatorId: string) {
  const { rows } = await pool().query(
    `select p.id, p.title, p.status, p.created_at,
            exists (select 1 from public.project_files f where f.project_id = p.id and f.kind = 'video' and f.deleted_at is null) as has_video,
            (select t.outcome from public.project_turns t
              where t.project_id = p.id and t.ended_at is not null and t.outcome not in ('crashed', 'handed_over')
              order by t.ended_at desc, t.started_at desc limit 1) as last_outcome
       from public.projects p
      where p.creator_id = $1 and p.deleted_at is null
      order by p.created_at desc, p.id`,
    [creatorId],
  );
  return {
    projects: rows.map((r) => ({
      id: r.id as string,
      title: r.title as string | null,
      createdAt: (r.created_at as Date).toISOString(),
      status: r.status as ProjectStatus,
      statusLabel: statusLabel(r.status as ProjectStatus, r.status === 'awaiting_input' && r.last_outcome === 'stopped'),
      hasVideo: r.has_video === true,
    })),
  };
}

/**
 * A stamp of everything the project's page shows, from ONE query on indexed columns (the project's row, its turns,
 * inputs, live references, code versions, stop requests, the conversation's record and the creator's credit entries):
 * when the page's `since` equals it, nothing it shows has changed and the page keeps what it has. The page asks for the
 * whole view now and then anyway (components/poll.ts), and whenever its video link is near its end.
 */
export async function projectStamp(creatorId: string, projectId: string): Promise<string | null> {
  const { rows } = await pool().query(
    `select p.status, p.updated_at, p.title,
            (select max(e.seq) from public.project_session_entries e where e.project_id = p.id) as seq,
            (select count(*) || '/' || coalesce(max(coalesce(t.ended_at, t.started_at))::text, '') from public.project_turns t where t.project_id = p.id) as turns,
            (select count(*) || '/' || count(*) filter (where i.screening <> 'pending') from public.project_inputs i where i.project_id = p.id) as inputs,
            (select count(*) from public.project_files f where f.project_id = p.id and f.kind in ('reference', 'video') and f.deleted_at is null) as files,
            (select max(v.version) from public.project_code_versions v where v.project_id = p.id) as version,
            (select count(*) from public.project_stop_requests s where s.project_id = p.id) as stops,
            (select max(c.id) from public.credit_entries c where c.creator_id = p.creator_id) as credit
       from public.projects p where p.id = $1 and p.creator_id = $2 and p.deleted_at is null`,
    [projectId, creatorId],
  );
  if (!rows.length) return null;
  return createHash('sha256').update(JSON.stringify(rows[0])).digest('base64url').slice(0, 22);
}

/** The project's page data, or {unchanged: true} when the page's `since` is still the project's stamp. */
export async function projectPoll(creatorId: string, projectId: string, since: string | null) {
  const stamp = await projectStamp(creatorId, projectId);
  if (stamp === null) throw new ProjectsError('no such project for this creator', 'not_found');
  if (since && since === stamp) return { unchanged: true as const, stamp };
  return { ...(await projectView(creatorId, projectId)), stamp };
}

type CreatorLine = Extract<ConversationItem, { from: 'creator' }>;
type AgentLine = Extract<ConversationItem, { from: 'agent' }>;

function creatorLine(i: CreatorLine) {
  return {
    from: 'you' as const, at: i.at, kind: i.kind, wants: i.wants, text: i.text, version: i.version,
    references: i.referenceIds.length, marks: i.marks.length, screening: i.screening, refusal: i.refusal,
  };
}

function agentLine(i: AgentLine) {
  return {
    from: 'agent' as const, at: i.at, outcome: i.outcome, text: i.text, title: i.title, markdown: i.markdown, summary: i.summary,
    video: i.video ? { live: i.video.live } : null,
  };
}

export async function projectView(creatorId: string, projectId: string) {
  const db = pool();
  const s = await projectState(db, { projectId, creatorId }); // not_found for another creator's project
  const title = (await db.query(`select title from public.projects where id = $1 and creator_id = $2 and deleted_at is null`, [projectId, creatorId])).rows[0]?.title ?? null;
  const lines = (await conversation(db, { projectId, creatorId })).map((i) => (i.from === 'creator' ? creatorLine(i) : agentLine(i)));
  // REQ-PROD-75: an earlier version is offered to be made again only if it was once made into a video (its render request
  // is kept); lib/projects refuses the others.
  const remakeable = new Set(await remakeableVersions(db, { projectId, creatorId }));
  const versions = (await codeVersions(db, { projectId, creatorId })).map((v) => ({
    version: v.version, createdAt: v.createdAt, isLatestVideo: s.latestVideo?.codeVersion === v.version, remakeable: remakeable.has(v.version),
  }));
  const stopped = stoppedByYou(s);

  let fault: null | { message: string; teamTold: boolean; returnedText: string } = null;
  if (s.status === 'failed') {
    const last = (await db.query(
      `select ours from public.project_turns where project_id = $1 and ended_at is not null and outcome = 'failed' order by ended_at desc limit 1`,
      [projectId],
    )).rows[0];
    const report = await projectReport(db, projectId, { creatorId });
    fault = {
      message: s.lastOutcome?.kind === 'failed' ? s.lastOutcome.message : 'Something went wrong on our side. You can try again.',
      teamTold: last?.ours === true,
      returnedText: credits(report.refundedMicroCredits),
    };
  }
  const paused = s.status === 'paused_no_credits'
    ? { message: s.lastOutcome?.kind === 'paused_no_credits' ? s.lastOutcome.message : 'Your credit balance ran out, so the work is paused and saved.', balanceText: credits(s.balanceMicroCredits) }
    : null;

  const lastOutcome = s.lastOutcome && s.lastOutcome.kind !== 'paused_no_credits' && s.lastOutcome.kind !== 'failed' && s.lastOutcome.kind !== 'stopped' ? s.lastOutcome : null;
  return {
    project: { id: projectId, title },
    status: s.status,
    statusLabel: statusLabel(s.status, stopped),
    working: s.status === 'queued' || s.status === 'running',
    step: await currentStep(db, { projectId, creatorId }),
    stoppedByYou: stopped,
    lastOutcome,
    lastRefusal: s.lastRefusal ? { reason: s.lastRefusal.reason } : null,
    paused,
    fault,
    mayDo: s.mayDo,
    video: s.latestVideo
      ? { fileId: s.latestVideo.fileId, ...(await videoLinkFor(creatorId, projectId, s.latestVideo.fileId)), codeVersion: s.latestVideo.codeVersion }
      : null,
    // No picture is shown on the page: no link is signed (or counted) for one.
    references: s.references.map((r) => ({ id: r.id, width: r.width, height: r.height })),
    conversation: lines,
    versions,
    balanceText: credits(s.balanceMicroCredits),
  };
}

export type ProjectView = Awaited<ReturnType<typeof projectView>>;

export async function creditsView(creatorId: string) {
  const db = pool();
  const env = paymentsEnv();
  const parts = await balanceParts(db, creatorId);
  const plan = await planFor(db, creatorId, { dbRole: DB_ROLE });
  const now = Date.now();
  const bought = parts.purchases
    .filter((l) => !l.expired && l.remaining > 0 && l.expiresAt.getTime() > now)
    .map((l) => ({ boughtAt: l.boughtAt.toISOString(), expiresAt: l.expiresAt.toISOString(), leftText: credits(l.remaining), boughtText: credits(l.bought) }));
  const spending = await spendingByProject(creatorId);
  let packs: { key: string; creditsText: string; price: string }[] = [];
  let planPrice: string | null = null;
  // Decision 103 / REQ-MON-16: every plan on sale, cheapest first, for subscribing and for changing plan.
  let plans: { key: string; price: string; monthlyCreditsText: string; cents: number }[] = [];
  try {
    const all = readPlans(env);
    const pl = (plan.planKey ? all.find((x) => x.key === plan.planKey) : null) ?? readPlan(env);
    planPrice = money(pl.amountCents, pl.currency);
    plans = all.map((x) => ({ key: x.key, price: money(x.amountCents, x.currency), monthlyCreditsText: formatCredits(x.monthlyCredits * 1_000_000, 0), cents: x.amountCents }))
      .sort((a, b) => a.cents - b.cents);
    packs = readPacks(env, all).map((p) => ({ key: p.key, creditsText: formatCredits(p.credits * 1_000_000, 0), price: money(p.amountCents, p.currency) }));
  } catch {
    // Payments not set up on this server: the page says so.
  }
  const rollover = env.ROLLOVER_CAP_CREDITS?.trim();
  return {
    balanceText: credits(parts.balanceMicroCredits),
    planCreditsText: credits(parts.planMicroCredits),
    deficitText: parts.deficitMicroCredits > 0 ? credits(parts.deficitMicroCredits) : null,
    rolloverCapText: rollover && /^\d+$/.test(rollover) ? formatCredits(Number(rollover) * 1_000_000, 0) : null,
    bought,
    freeCreditsText: parts.freeMicroCredits > 0 ? credits(parts.freeMicroCredits) : null,
    plan: {
      active: plan.active, status: plan.status, renewsAt: plan.renewsAt ? plan.renewsAt.toISOString() : null, cancelAtPeriodEnd: plan.cancelAtPeriodEnd,
      // REQ-MON-16: the plan paid for now, and a downgrade waiting for the end of the paid month (planKey is then the
      // plan it changes to).
      key: plan.paidPlanKey ?? plan.planKey, changesTo: plan.paidPlanKey ? plan.planKey : null,
      changesAt: plan.changesAt ? plan.changesAt.toISOString() : null,
    },
    plans: plans.map(({ cents: _c, ...p }) => p),
    planPrice,
    packs,
    paymentsReady: planPrice !== null,
    canManage: (await customerOf(db, creatorId, { dbRole: DB_ROLE })) !== null,
    spending,
  };
}

/**
 * What each project used, in credits only (REQ-PROD-76, 77), from ONE query: the credits deducted by kind (a voice
 * return counts under voice, as lib/credits' projectReport counts it) and the credits given back, for the creator's
 * entries of each of their projects. The provider's cost is not even read here. Deleted projects (REQ-PROD-78) are not
 * listed one by one: what they used is one line, "Deleted projects", so the table still accounts for every charge.
 */
async function spendingByProject(creatorId: string) {
  const { rows } = await pool().query(
    `select case when p.deleted_at is null then p.id::text else 'deleted' end as id,
            case when p.deleted_at is null then p.title else 'Deleted projects' end as title,
            sum(coalesce(p.model, 0))::bigint as model, sum(coalesce(p.voice, 0))::bigint as voice,
            sum(coalesce(p.renderer, 0))::bigint as renderer, sum(coalesce(p.screening, 0))::bigint as screening,
            sum(coalesce(p.refunded, 0))::bigint as refunded, max(p.created_at) as created_at
       from (select p.id, p.title, p.deleted_at, p.created_at,
                    e.model, e.voice, e.renderer, e.screening, e.refunded
               from public.projects p
       left join (
         select project_id,
                sum(-micro_credits) filter (where kind = 'model') as model,
                sum(-micro_credits) filter (where kind in ('voice', 'voice_return')) as voice,
                sum(-micro_credits) filter (where kind = 'renderer') as renderer,
                sum(-micro_credits) filter (where kind = 'screening') as screening,
                sum(micro_credits) filter (where kind = 'refund') as refunded
           from public.credit_entries
          where creator_id = $1 and project_id is not null
            and kind in ('model', 'voice', 'voice_return', 'renderer', 'screening', 'refund')
          group by project_id
       ) e on e.project_id = p.id
      where p.creator_id = $1) p
      group by 1, 2
      order by (case when max(p.deleted_at) is null then 0 else 1 end), max(p.created_at) desc, 1`,
    [creatorId],
  );
  return rows.map((r) => {
    const by = { model: Number(r.model), voice: Number(r.voice), renderer: Number(r.renderer), screening: Number(r.screening) } as Record<CostKind, number>;
    const byKind = {} as Record<CostKind, string>;
    for (const k of COST_KINDS) byKind[k] = credits(by[k]);
    return {
      id: r.id as string, title: r.title as string | null, byKind,
      totalText: credits(COST_KINDS.reduce((a, k) => a + by[k], 0)), returnedText: credits(Number(r.refunded)),
    };
  });
}

/** The credits page's stamp: the creator's credit entries, plan and projects, from one query. */
async function creditsStamp(creatorId: string): Promise<string> {
  const { rows } = await pool().query(
    `select (select max(c.id) from public.credit_entries c where c.creator_id = $1) as credit,
            (select max(s.fetched_at) from public.payments_subscriptions s where s.creator_id = $1) as plan,
            (select count(*) || '/' || coalesce(max(p.updated_at)::text, '') from public.projects p where p.creator_id = $1) as projects,
            (select count(*) from public.payments_customers m where m.creator_id = $1) as customer`,
    [creatorId],
  );
  return createHash('sha256').update(JSON.stringify(rows[0])).digest('base64url').slice(0, 22);
}

/** The credits page's figures, or {unchanged: true} when the page's `since` is still their stamp. */
export async function creditsPoll(creatorId: string, since: string | null) {
  const stamp = await creditsStamp(creatorId);
  if (since && since === stamp) return { unchanged: true as const, stamp };
  return { ...(await creditsView(creatorId)), stamp };
}

function money(cents: number, currency: string): string {
  return `${(cents / 100).toFixed(2)} ${currency.toUpperCase()}`;
}
