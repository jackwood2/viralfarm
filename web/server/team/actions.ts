// REQ-PROD-79: what a person on the team does on the team's page, each recorded (team_actions: who, what, about whom,
// when, and the details), and the refund: lib/credits' refund entry (REQ-PROD-64: its own entry on the balance, with who
// gave it and why), optionally tied to an alert, which is then marked dealt with, by whom (alert_resolutions), in the
// same transaction. supabase/migrations/20261205110300_team_actions.sql.
import { atomically, refund } from '@backend/credits';
import { pool } from '../db';
import { HttpError } from '../http';
import type { TeamMember } from './access';
import { alertIsAbout } from './read';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
type Q = { query: (s: string, p?: unknown[]) => Promise<{ rows: any[] }> };

/** One record of what a person on the team did (viewing included). */
export async function recordAction(
  db: Q,
  who: TeamMember,
  action: string,
  about: { creatorId?: string | null; alertId?: number | null; detail?: Record<string, unknown> } = {},
): Promise<void> {
  await db.query(
    `insert into public.team_actions (actor_user_id, actor_email, action, creator_id, alert_id, detail) values ($1, $2, $3, $4, $5, $6::jsonb)`,
    [who.userId, who.email, action, about.creatorId ?? null, about.alertId ?? null, JSON.stringify(about.detail ?? {})],
  );
}

/** The most one refund may give, in whole credits (a typing slip should not be able to give millions). */
export const TEAM_REFUND_MAX_CREDITS = 1_000_000;

/** "12", "0.5", "3.000001" credits -> millionths of a credit; anything else (or 0, or over the most) is refused. */
export function creditsToMicro(text: unknown): number {
  const s = typeof text === 'string' ? text.trim() : '';
  const m = /^(\d{1,7})(?:\.(\d{1,6}))?$/.exec(s);
  if (!m) throw new HttpError(400, 'Give the credits as a number, with at most six decimals.');
  const micro = Number(m[1]) * 1_000_000 + Number((m[2] ?? '').padEnd(6, '0'));
  if (micro <= 0) throw new HttpError(400, 'Give more than zero credits.');
  if (micro > TEAM_REFUND_MAX_CREDITS * 1_000_000) throw new HttpError(400, `At most ${TEAM_REFUND_MAX_CREDITS} credits in one refund.`);
  return micro;
}

export interface TeamRefundInput {
  creatorId: string;
  credits: unknown;
  reason: unknown;
  alertId?: unknown;
  projectId?: unknown;
  /** A fresh id the page made when it was drawn: the same form sent twice gives one refund. */
  token: unknown;
}

/**
 * Gives credits back to a creator, with a reason: one `refund` entry (lib/credits' refund, keyed by the form's token, so
 * sending the same form twice gives once), and, when an alert about this creator is named, that alert marked dealt with
 * by this person, and the action recorded. All in one transaction: an alert already dealt with refuses the whole refund.
 */
export async function teamRefund(who: TeamMember, input: TeamRefundInput): Promise<{ entryId: number; microCredits: number; duplicate: boolean; alertId: number | null }> {
  if (!UUID.test(input.creatorId)) throw new HttpError(404, 'Not found.');
  if (typeof input.token !== 'string' || !UUID.test(input.token)) throw new HttpError(400, 'Reload the page and try again.');
  const microCredits = creditsToMicro(input.credits);
  const reason = typeof input.reason === 'string' ? input.reason.trim() : '';
  if (reason.length < 3 || reason.length > 2000) throw new HttpError(400, 'Say why, in a few words (at most 2000 characters).');
  const alertId = input.alertId === undefined || input.alertId === null || input.alertId === '' ? null : Number(input.alertId);
  if (alertId !== null && (!Number.isSafeInteger(alertId) || alertId < 1)) throw new HttpError(400, 'Not an alert.');
  const projectId = typeof input.projectId === 'string' && input.projectId ? input.projectId : null;
  if (projectId !== null && !UUID.test(projectId)) throw new HttpError(400, 'Not a project.');
  const givenBy = `team: ${who.email ?? who.userId}`.slice(0, 200);

  return atomically(pool(), async (tx) => {
    const c = await tx.query(`select 1 from public.creators where id = $1`, [input.creatorId]);
    if (!c.rows.length) throw new HttpError(404, 'Not found.');
    if (projectId) {
      const p = await tx.query(`select 1 from public.projects where id = $1 and creator_id = $2`, [projectId, input.creatorId]);
      if (!p.rows.length) throw new HttpError(400, 'That project is not this creator\'s.');
    }
    if (alertId !== null && !(await alertIsAbout(tx, alertId, input.creatorId))) throw new HttpError(400, 'That alert is not about this creator.');
    const w = await refund(tx, {
      creatorId: input.creatorId, projectId: projectId ?? undefined, microCredits, givenBy, reason, idempotencyKey: `team_refund:${input.token}`,
    });
    if (w.duplicate) return { entryId: w.entry.id, microCredits: w.entry.microCredits, duplicate: true, alertId };
    if (alertId !== null) {
      const done = await tx.query(`select 1 from public.alert_resolutions where alert_id = $1`, [alertId]);
      if (done.rows.length) throw new HttpError(409, 'That alert was already dealt with. Nothing was given.');
      await tx.query(
        `insert into public.alert_resolutions (alert_id, resolved_by_user_id, resolved_by_email, refund_entry_id, note) values ($1, $2, $3, $4, $5)`,
        [alertId, who.userId, who.email, w.entry.id, reason],
      );
    }
    await recordAction(tx, who, 'refund', {
      creatorId: input.creatorId, alertId,
      detail: { entryId: w.entry.id, microCredits, reason, projectId, alertResolved: alertId !== null },
    });
    return { entryId: w.entry.id, microCredits, duplicate: false, alertId };
  });
}
