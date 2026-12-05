// POST /api/team/refund {creatorId, credits, reason, alertId?, projectId?, token}: the team gives credits back
// (REQ-PROD-79, REQ-PROD-64). For people named in TEAM_MEMBERS only, checked from the verified session before anything
// else; anyone else gets exactly what an API address that does not exist answers (app/api/[...rest]), for every method.
// Then the origin check, then the body.
import { errorResponse, json, readJson, BODY } from '@/server/http';
import { apiNotFound, teamForChange, teamMember } from '@/server/team/access';
import { teamRefund } from '@/server/team/actions';

export const dynamic = 'force-dynamic';

export async function POST(req: Request): Promise<Response> {
  try {
    const who = await teamForChange(req);
    if (!who) return apiNotFound();
    const b = await readJson(req, BODY.message);
    const r = await teamRefund(who, {
      creatorId: String(b.creatorId ?? ''), credits: b.credits, reason: b.reason, alertId: b.alertId, projectId: b.projectId, token: b.token,
    });
    return json({ ok: true, ...r, message: r.duplicate ? 'That refund was already given.' : 'Given.' });
  } catch (e) {
    return errorResponse(e, 'team_refund');
  }
}

/** Any other method: as an address that does not exist for anyone not on the team; 405 for the team. */
async function other(): Promise<Response> {
  if (!(await teamMember())) return apiNotFound();
  return json({ error: 'Use POST.' }, 405, { allow: 'POST' });
}
export const GET = other;
export const PUT = other;
export const PATCH = other;
export const DELETE = other;
export const OPTIONS = other;
