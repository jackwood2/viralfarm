// The one database pool of the web server: lib/db's servicePool, so every statement runs as service_role inside its
// own transaction (`set local role`), never as the login (on Supabase the pooler's login is `postgres`, the owner, and
// the role connection option is ignored: docs/research/supabase-first-apply-2026-12-05.md), and nothing is set for the
// whole connection (a session-level `set role` leaks through a transaction pooler). tests/service-pool.spec.ts checks
// that no other pool is made here.
import type pg from 'pg';
// A relative import (not @backend/*): tests/web-supabase-remote.spec.ts imports this file under the root's tsconfig.
import { servicePool, SERVICE_ROLE } from '../../lib/db';
import { config } from './config';

export const DB_ROLE = SERVICE_ROLE;

export function pool(): pg.Pool {
  const g = globalThis as unknown as { __viralfarmPool?: pg.Pool };
  if (!g.__viralfarmPool) {
    const p = servicePool(config().databaseUrl, { max: Number(process.env.WEB_DB_POOL_MAX ?? 8) || 8, idleTimeoutMillis: 30_000 });
    p.on('error', (e) => console.error(JSON.stringify({ event: 'web.db_error', error: e.message.slice(0, 200) })));
    g.__viralfarmPool = p;
  }
  return g.__viralfarmPool;
}
