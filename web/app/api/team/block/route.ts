// POST /api/team/block {creatorId, action: "block" | "unblock", reason}: REQ-PROD-79 as amended (decision 121). For people
// named in TEAM_MEMBERS only (anyone else: the same JSON 404 as an address that does not exist), then the origin check.
import { errorResponse, json, readJson, BODY } from '@/server/http';
import { apiNotFound, teamForChange, teamMember } from '@/server/team/access';
import { teamBlock } from '@/server/team/actions';

export const dynamic = 'force-dynamic';

export async function POST(req: Request): Promise<Response> {
  try {
    const who = await teamForChange(req);
    if (!who) return apiNotFound();
    const b = await readJson(req, BODY.message);
    const r = await teamBlock(who, { creatorId: String(b.creatorId ?? ''), action: b.action, reason: b.reason });
    const message = !r.changed
      ? (b.action === 'block' ? 'The account was already blocked.' : 'The account was not blocked.')
      : b.action === 'block' ? `Blocked. Work taken off the queue: ${r.unqueued}; running work being stopped: ${r.stopping}.` : 'Unblocked.';
    return json({ ok: true, ...r, message });
  } catch (e) {
    return errorResponse(e, 'team_block');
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
