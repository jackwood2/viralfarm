// Chaos finding 5: the web server's own heartbeat (lib/ops' startHeartbeat, program `web`), started once per server
// process (web/instrumentation.ts), and what the health routes answer an outside monitor:
//   GET /api/health          this web server answers and reaches the database (for a load balancer or an uptime check);
//   GET /api/health/system   the same, AND the scheduler's heartbeat is fresh AND at least one worker's is: what only an
//                            outside monitor can see (the scheduler down means nobody raises alerts any more).
// Unauthenticated; each reveals nothing but ok / not ok and the build's id (no reason, no count, no name).
import fs from 'node:fs';
import path from 'node:path';
import { startHeartbeat, type Heartbeat } from '@backend/ops';
import { pool } from './db';

/** The build's id (Next's BUILD_ID of the folder being served), or "unknown". */
export function buildId(): string {
  const g = globalThis as unknown as { __vfBuildId?: string };
  if (g.__vfBuildId) return g.__vfBuildId;
  let id = process.env.VF_BUILD_ID?.trim() || '';
  if (!id) {
    const dist = process.env.VF_WEB_DIST_DIR?.trim() || '.next';
    try { id = fs.readFileSync(path.join(process.cwd(), dist, 'BUILD_ID'), 'utf8').trim(); } catch { id = 'unknown'; }
  }
  g.__vfBuildId = /^[A-Za-z0-9._-]{1,64}$/.test(id) ? id : 'unknown';
  return g.__vfBuildId;
}

/** HEARTBEAT_STALE_SECONDS, as lib/ops' watch reads it (default 20). */
function staleSeconds(): number {
  const n = Number(process.env.HEARTBEAT_STALE_SECONDS?.trim() || 20);
  return Number.isFinite(n) && n >= 2 ? n : 20;
}

async function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let t: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([p, new Promise<never>((_, reject) => { t = setTimeout(() => reject(new Error('timeout')), ms); })]);
  } finally { clearTimeout(t); }
}

/** ok: the database answered within 2 s; with `system`, also a fresh heartbeat of the scheduler and of a worker. */
export async function healthOk(system: boolean): Promise<boolean> {
  try {
    if (!system) {
      await withTimeout(pool().query('select 1'), 2000);
      return true;
    }
    const { rows } = await withTimeout(pool().query(
      `select program, count(*)::int as n from public.program_heartbeats
        where stopped_at is null and beat_at > now() - make_interval(secs => $1) and program in ('scheduler', 'worker')
        group by program`,
      [staleSeconds()],
    ), 2000);
    const n = (p: string) => rows.find((r) => r.program === p)?.n ?? 0;
    return n('scheduler') > 0 && n('worker') > 0;
  } catch {
    return false;
  }
}

/** Starts this server's heartbeat once (instrumentation's register()); a database that is away is retried each beat. */
export function startWebHeartbeat(): Heartbeat | null {
  const g = globalThis as unknown as { __vfWebHeartbeat?: Heartbeat | null };
  if (g.__vfWebHeartbeat !== undefined) return g.__vfWebHeartbeat;
  try {
    const beat = startHeartbeat(pool(), { program: 'web', log: (e) => console.error(JSON.stringify({ event: `web.${e.event}`, error: e.error })) });
    g.__vfWebHeartbeat = beat;
    // A normal stop marks the row stopped (no alert). Next's own handler ends the process; if it ends first, the watch
    // reports this copy as died (a false alarm on a deploy, never a missed one).
    const stop = () => { void beat.stop(true); };
    process.once('SIGTERM', stop);
    process.once('SIGINT', stop);
    return beat;
  } catch (e) {
    console.error(JSON.stringify({ event: 'web.heartbeat_not_started', error: String((e as Error)?.message ?? e).slice(0, 200) }));
    g.__vfWebHeartbeat = null;
    return null;
  }
}
