// REQ-PROD-79: who may open the team's page. ONLY people the team has named in the setting TEAM_MEMBERS: a list of
// Supabase user ids and/or sign-in emails, separated by commas or spaces; empty by default, so nobody has access. Checked
// on the server, from the verified session (server/session.ts' signedInUser: the access token's signature is checked), on
// EVERY team page and route. Anyone else (a creator, a visitor) gets exactly what an address that does not exist gives:
// not found, never a hint that the page exists: for them the proxy (web/proxy.ts) rewrites nothing and /team/... is an
// address no page has (the pages are built at app/vfteam/ and served at /team/... to the team alone), and the team's
// routes answer exactly as app/api/[...rest] answers an address that does not exist.
//
// An email entry matches the `email` claim of the verified session. Supabase confirms an address before it signs anyone
// in with it (email confirmation is on: docs/research/supabase-first-apply-2026-12-05.md) and Google's addresses come
// verified, but a user id cannot be changed by its holder at all: prefer ids.
//
// This folder (web/server/team/) is the team's code path. Only app/vfteam/** and app/api/team/** import it; no creator
// route does (tests/req-prod-79.spec.ts checks the imports), so no creator route can return the team's fields.
import { notFound } from 'next/navigation';
import { signedInUser } from '../session';
import { assertSameOrigin, json } from '../http';
import { isTeam } from './members';

export interface TeamMember {
  userId: string;
  email: string | null;
}

export { teamList } from './members';

/** The person signed in, if they are on the team; null for a creator, a visitor, or anyone when the list is empty. */
export async function teamMember(): Promise<TeamMember | null> {
  const u = await signedInUser();
  if (!u || !isTeam(u.userId, u.email)) return null;
  return { userId: u.userId, email: u.email?.trim().toLowerCase() ?? null };
}

/** For a team page: the person, or Next's not-found page (the same as for an address that does not exist). */
export async function requireTeamPage(): Promise<TeamMember> {
  const m = await teamMember();
  if (!m) notFound();
  return m;
}

/** What every API address that does not exist answers (app/api/[...rest]/route.ts), and the team's routes to anyone else. */
export function apiNotFound(): Response {
  return json({ error: 'Not found.' }, 404);
}

/**
 * For a team route that changes something: the person, or null when they are not on the team (the caller answers
 * apiNotFound()); for the team, the origin check (a request that did not come from our own pages is refused).
 */
export async function teamForChange(req: Request): Promise<TeamMember | null> {
  const m = await teamMember();
  if (!m) return null;
  assertSameOrigin(req);
  return m;
}
