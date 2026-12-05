// What the creator's pages show, built from the back end's read functions for the creator signed in (REQ-PROD-73 to 77).
// Everything leaving here is chosen field by field: no provider cost, no margin, no rate, no storage key, no internal
// reason, no other creator's data (REQ-PROD-77). Credits are shown rounded down (lib/credits' formatCredits).
import {
  codeVersions, conversation, currentStep, listProjects, projectState, remakeableVersions,
  type ConversationItem, type ProjectState, type ProjectStatus,
} from '@backend/projects';
import { balance, balanceParts, formatCredits, projectReport, COST_KINDS, type CostKind } from '@backend/credits';
import { customerOf, planFor, readPacks, readPlan } from '@backend/payments';
import { pool } from './db';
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

export async function projectsView(creatorId: string) {
  const db = pool();
  const list = await listProjects(db, { creatorId });
  const items = [];
  for (const p of list) {
    const s = await projectState(db, { projectId: p.id, creatorId });
    items.push({
      id: p.id,
      title: p.title,
      createdAt: p.createdAt,
      status: s.status,
      statusLabel: statusLabel(s.status, stoppedByYou(s)),
      hasVideo: s.latestVideo !== null,
    });
  }
  return { projects: items };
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
  const title = (await db.query(`select title from public.projects where id = $1 and creator_id = $2`, [projectId, creatorId])).rows[0]?.title ?? null;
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
  const plan = await planFor(db, creatorId);
  const now = Date.now();
  const bought = parts.purchases
    .filter((l) => !l.expired && l.remaining > 0 && l.expiresAt.getTime() > now)
    .map((l) => ({ boughtAt: l.boughtAt.toISOString(), expiresAt: l.expiresAt.toISOString(), leftText: credits(l.remaining), boughtText: credits(l.bought) }));
  const projects = await listProjects(db, { creatorId });
  const spending = [];
  for (const p of projects) {
    const r = await projectReport(db, p.id, { creatorId });
    const byKind = {} as Record<CostKind, string>;
    for (const k of COST_KINDS) byKind[k] = credits(r.byKind[k].microCreditsDeducted);
    spending.push({ id: p.id, title: p.title, byKind, totalText: credits(r.total.microCreditsDeducted), returnedText: credits(r.refundedMicroCredits) });
  }
  let packs: { key: string; creditsText: string; price: string }[] = [];
  let planPrice: string | null = null;
  try {
    const pl = readPlan(env);
    planPrice = money(pl.amountCents, pl.currency);
    packs = readPacks(env, pl).map((p) => ({ key: p.key, creditsText: formatCredits(p.credits * 1_000_000, 0), price: money(p.amountCents, p.currency) }));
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
    plan: { active: plan.active, status: plan.status, renewsAt: plan.renewsAt ? plan.renewsAt.toISOString() : null, cancelAtPeriodEnd: plan.cancelAtPeriodEnd },
    planPrice,
    packs,
    paymentsReady: planPrice !== null,
    canManage: (await customerOf(db, creatorId)) !== null,
    spending,
  };
}

function money(cents: number, currency: string): string {
  return `${(cents / 100).toFixed(2)} ${currency.toUpperCase()}`;
}
