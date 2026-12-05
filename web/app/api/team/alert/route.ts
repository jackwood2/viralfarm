// POST /api/team/alert {creatorId, alertId, reason}: an alert about the creator marked as dealt with WITHOUT a refund,
// with the reason (REQ-PROD-79; a refund deals with an alert through /api/team/refund). Team only, as the other team routes.
import { errorResponse, json, readJson, BODY } from '@/server/http';
import { apiNotFound, teamForChange, teamMember } from '@/server/team/access';
import { teamResolveAlert } from '@/server/team/actions';

export const dynamic = 'force-dynamic';

export async function POST(req: Request): Promise<Response> {
  try {
    const who = await teamForChange(req);
    if (!who) return apiNotFound();
    const b = await readJson(req, BODY.message);
    const r = await teamResolveAlert(who, { creatorId: String(b.creatorId ?? ''), alertId: b.alertId, reason: b.reason });
    return json({ ok: true, ...r, message: 'Marked as dealt with.' });
  } catch (e) {
    return errorResponse(e, 'team_alert');
  }
}

async function other(): Promise<Response> {
  if (!(await teamMember())) return apiNotFound();
  return json({ error: 'Use POST.' }, 405, { allow: 'POST' });
}
export const GET = other;
export const PUT = other;
export const PATCH = other;
export const DELETE = other;
export const OPTIONS = other;
