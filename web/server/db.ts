// The one database pool of the web server. Every connection runs `set role service_role` itself before it is used:
// Supabase's session pooler ignores a role given as a connection option (measured 2026-12-05,
// docs/research/supabase-first-apply-2026-12-05.md), so a pool that relied on it would run as `postgres`, the owner,
// which bypasses row-level security. If the role cannot be set the connection fails and is not used.
import pg from 'pg';
import { config } from './config';

export const DB_ROLE = 'service_role';

/** A pg Client that sets the role as part of connecting (pg-pool calls connect with a callback). */
class ServiceRoleClient extends pg.Client {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  connect(callback?: any): any {
    const done = super.connect().then(() => super.query(`set role ${DB_ROLE}`)).then(() => this);
    if (callback) {
      done.then((c) => callback(null, c), (e: Error) => callback(e));
      return undefined;
    }
    return done;
  }
}

function sslFor(url: string): pg.PoolConfig['ssl'] {
  const host = new URL(url).hostname;
  if (host === '127.0.0.1' || host === 'localhost' || host === '::1') return undefined;
  // Supabase's pooler is reached over TLS. Its certificate is not checked against Supabase's own CA here (as in
  // tests/supabase-remote.spec.ts): not done, see docs/handover/web-app.md.
  return { rejectUnauthorized: false };
}

export function pool(): pg.Pool {
  const g = globalThis as unknown as { __viralfarmPool?: pg.Pool };
  if (!g.__viralfarmPool) {
    const url = config().databaseUrl;
    const p = new pg.Pool({
      connectionString: url,
      ssl: sslFor(url),
      max: Number(process.env.WEB_DB_POOL_MAX ?? 8) || 8,
      Client: ServiceRoleClient as unknown as typeof pg.Client,
      idleTimeoutMillis: 30_000,
    });
    p.on('error', (e) => console.error(JSON.stringify({ event: 'web.db_error', error: e.message.slice(0, 200) })));
    g.__viralfarmPool = p;
  }
  return g.__viralfarmPool;
}
