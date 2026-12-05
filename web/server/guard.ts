// Who may start, continue, re-make or buy (REQ-PROD-38 as amended by decision 115; REQ-PROD-79 as amended by decision
// 121). Every route that starts, continues or re-makes work, adds to a project, or buys calls requireCanWork after the
// session check; reading (pages, the project, the balance, stopping, deleting) stays allowed.
//
//   blocked      the latest action of creator_blocks is a block (lib/projects blockState): refused, with a plain note.
//                The database refuses a blocked creator's queueing and claiming anyway (the block's migration).
//   unconfirmed  the creator's email is not confirmed. What decides is Supabase Auth's own `email_confirmed_at` of the
//                session's user, asked of Auth with the session's own token (supabase.auth.getUser(): Auth checks the
//                token and answers the user's record, never the browser), recorded once on creators.email_confirmed_at
//                (lib/credits noteEmailConfirmed, which also gives the free allowance of REQ-MON-15 in the same
//                transaction). Once recorded it is never asked again. Refused with a plain note and a way to send the
//                confirmation again (/auth/resend; the page's AccountNote).
//
// With Supabase's "Confirm email" on (the project's setting, docs/research/supabase-first-apply-2026-12-05.md), an
// unconfirmed person cannot sign in at all; this is the back end's own check, for the cases that setting does not
// cover (the setting switched off or loosened, an identity whose email is not verified, an account made by the admin
// API) and so that no route relies on the sign-in page alone.
import { noteEmailConfirmed } from '@backend/credits';
import { isBlocked } from '@backend/projects';
import { pool } from './db';
import { supabaseServer } from './supabase';
import { HttpError } from './http';
import type { Creator } from './session';

export const NOT_CONFIRMED_MESSAGE =
  'Please confirm your email address before starting or continuing any work: follow the link in the email we sent you. You can ask for a new link on this page.';
export const BLOCKED_MESSAGE =
  'Your account has been paused by our team, so new work and payments are stopped. You can still see your projects and your balance. Please contact us.';

/** Creators seen confirmed by this process: a confirmation never goes back, so they are not asked about again. */
const confirmed = new Set<string>();
/** A creator found unconfirmed, for the pages' polling only: not asked of Auth again for this long. */
const unconfirmedAt = new Map<string, number>();
const RECHECK_MS = 20_000;

/** Whether the creator's email is confirmed, recording it (and the free allowance) the first time it is seen. */
export async function seeConfirmation(c: Creator, o: { fresh?: boolean } = {}): Promise<boolean> {
  if (confirmed.has(c.creatorId)) return true;
  const db = pool();
  const row = await db.query(`select email_confirmed_at from public.creators where id = $1`, [c.creatorId]);
  if (row.rows[0]?.email_confirmed_at) {
    confirmed.add(c.creatorId);
    return true;
  }
  if (!o.fresh && (unconfirmedAt.get(c.creatorId) ?? 0) > Date.now() - RECHECK_MS) return false;
  const supabase = await supabaseServer();
  const { data, error } = await supabase.auth.getUser();
  if (error || !data.user || data.user.id.toLowerCase() !== c.userId.toLowerCase() || !data.user.email_confirmed_at) {
    if (unconfirmedAt.size > 50_000) unconfirmedAt.clear();
    unconfirmedAt.set(c.creatorId, Date.now());
    return false;
  }
  await noteEmailConfirmed(db, { creatorId: c.creatorId, confirmedAt: new Date(data.user.email_confirmed_at) });
  unconfirmedAt.delete(c.creatorId);
  confirmed.add(c.creatorId);
  return true;
}

/** What the pages show about the account: whether its email is confirmed, whether it is blocked. */
export async function accountState(c: Creator): Promise<{ confirmed: boolean; blocked: boolean }> {
  const blocked = await isBlocked(pool(), c.creatorId);
  return { confirmed: await seeConfirmation(c), blocked };
}

/** For every route that starts, continues, re-makes or buys: refused (403, a plain note) unless the creator may. */
export async function requireCanWork(c: Creator): Promise<void> {
  if (await isBlocked(pool(), c.creatorId)) throw new HttpError(403, BLOCKED_MESSAGE, {}, { accountBlocked: true });
  if (!(await seeConfirmation(c, { fresh: true }))) throw new HttpError(403, NOT_CONFIRMED_MESSAGE, {}, { needsConfirmation: true, resend: '/auth/resend' });
}
