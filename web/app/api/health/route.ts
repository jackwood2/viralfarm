// GET /api/health (chaos finding 5): for an outside monitor or a load balancer. Unauthenticated (web/proxy.ts lets it
// through); answers 200 {ok: true, build} when this web server reaches the database, else 503 {ok: false, build}.
// Nothing else is revealed. web/server/health.ts.
import { buildId, healthOk, startWebHeartbeat } from '@/server/health';

export const dynamic = 'force-dynamic';

export async function GET(): Promise<Response> {
  startWebHeartbeat();
  const ok = await healthOk(false);
  return new Response(JSON.stringify({ ok, build: buildId() }), { status: ok ? 200 : 503, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
}
