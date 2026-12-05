// GET /api/health/system (chaos finding 5): as /api/health, and also "not ok" unless the scheduler and at least one
// worker have a fresh heartbeat. What an outside monitor must watch to see the scheduler down (nobody inside raises
// alerts then): tools/ops/README.md. Unauthenticated; nothing but ok / not ok and the build's id.
import { buildId, healthOk, startWebHeartbeat } from '@/server/health';

export const dynamic = 'force-dynamic';

export async function GET(): Promise<Response> {
  startWebHeartbeat();
  const ok = await healthOk(true);
  return new Response(JSON.stringify({ ok, build: buildId() }), { status: ok ? 200 : 503, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
}
