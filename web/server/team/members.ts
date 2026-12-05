// REQ-PROD-79: the list of people the team has named (TEAM_MEMBERS: Supabase user ids and/or sign-in emails, separated
// by commas or spaces; empty by default, so nobody), and whether verified claims name one of them. No import: the proxy
// (web/proxy.ts) and access.ts both use it.

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The named people, read from the setting each time it is asked (a change needs no new build). */
export function teamList(env: Record<string, string | undefined> = process.env): { ids: Set<string>; emails: Set<string> } {
  const ids = new Set<string>();
  const emails = new Set<string>();
  for (const raw of (env.TEAM_MEMBERS ?? '').split(/[\s,]+/)) {
    const v = raw.trim().toLowerCase();
    if (!v) continue;
    if (UUID.test(v)) ids.add(v);
    else if (/^[^\s@]+@[^\s@]+$/.test(v)) emails.add(v);
  }
  return { ids, emails };
}

/** Whether a verified session's user id and email are on the list. */
export function isTeam(userId: string | null | undefined, email: string | null | undefined, env: Record<string, string | undefined> = process.env): boolean {
  const { ids, emails } = teamList(env);
  if (!userId || (!ids.size && !emails.size)) return false;
  if (ids.has(userId.toLowerCase())) return true;
  const e = email?.trim().toLowerCase();
  return Boolean(e && emails.has(e));
}

/** The team's pages' public addresses: /team and below. */
export function isTeamPagePath(pathname: string): boolean {
  return /^\/team(\/|$)/.test(pathname);
}
