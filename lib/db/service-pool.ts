// The one way a back-end process gets a database pool (the web server, tools/worker, tools/ops/run-scheduler.ts):
// every statement it runs runs as `service_role`, never as the login (on Supabase the login is `postgres`, the owner,
// which may delete and empty every table and switch the guard triggers off: docs/verification/day2-2026-12-05.md,
// section 5), and nothing is set for the whole connection, so nothing leaks to another client through a TRANSACTION
// pooler (a session-level `set role` was seen there by other clients, same report).
//
// How: the pool's clients run every statement inside a transaction whose role is set with `set local role`:
// - a statement outside a transaction is sent as `begin; set local role service_role`, the statement, `commit`, the
//   three written at once (the client is pipelined), and the caller gets the statement's result only once the commit
//   succeeded (a deferred constraint that fails at commit is the caller's error, not a silent loss);
// - a `begin` (or `start transaction`) the caller sends is followed by `set local role service_role`; its statements
//   then pass through until `commit`/`rollback`/`end`/`abort`;
// - savepoint statements pass through untouched (outside a transaction Postgres refuses them, as lib/credits'
//   atomically expects).
// If the role cannot be set (the login is not a member of service_role), the transaction is aborted and the caller's
// statement fails: it never runs as the login.
//
// tools/studio is exempt: a local test tool that refuses the remote database (tools/studio/db.ts).
import pg from 'pg';

export const SERVICE_ROLE = 'service_role';

const SET_ROLE = `set local role ${SERVICE_ROLE}`;
const TXN_START = /^(begin|start\s+transaction)\b/i;
const TXN_END = /^(commit|end|abort|rollback)\b(?!\s+(to|prepared)\b)/i;
const TXN_CONTROL = /^(savepoint|release|rollback\s+to|prepare\s+transaction|commit\s+prepared|rollback\s+prepared)\b/i;

/** The statement's text without the comments and spaces before it. */
function head(text: string): string {
  let s = text;
  for (;;) {
    const t = s.replace(/^\s+/, '');
    if (t.startsWith('--')) { const n = t.indexOf('\n'); s = n < 0 ? '' : t.slice(n + 1); continue; }
    if (t.startsWith('/*')) { const n = t.indexOf('*/'); s = n < 0 ? '' : t.slice(n + 2); continue; }
    return t;
  }
}

type Callback = (err: Error | null, res?: pg.QueryResult) => void;

/** A pg Client whose every statement runs under `set local role service_role` (above). Used only through servicePool. */
export class ServiceRoleClient extends pg.Client {
  private inTransaction = false;

  constructor(config?: string | pg.ClientConfig) {
    super(typeof config === 'string' ? { connectionString: config, pipeline: true } as pg.ClientConfig : { ...(config ?? {}), pipeline: true } as pg.ClientConfig);
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  query(config: any, values?: any, callback?: any): any {
    const sup = (c: unknown, v?: unknown, cb?: unknown) => (pg.Client.prototype.query as (...a: unknown[]) => unknown).call(this, c, v, cb);
    if (config && typeof config.submit === 'function') {
      // A cursor or a stream keeps a portal open: it cannot be wrapped, and a pipelined client refuses it anyway.
      return sup(config, values, callback);
    }
    const text: string = typeof config === 'string' ? config : typeof config?.text === 'string' ? config.text : '';
    const sql = head(text);
    if (TXN_START.test(sql)) {
      const r = sup(config, values, callback);
      // Written right behind the caller's begin. If it fails, the transaction is aborted and every statement the caller
      // sends in it fails: nothing runs as the login.
      (sup(SET_ROLE) as Promise<unknown>).catch(() => {});
      this.inTransaction = true;
      return r;
    }
    if (TXN_END.test(sql)) {
      this.inTransaction = false;
      return sup(config, values, callback);
    }
    if (this.inTransaction || TXN_CONTROL.test(sql)) return sup(config, values, callback);

    // A statement on its own: in a transaction of its own, with the role set, its result given only after the commit.
    let cb: Callback | undefined = callback;
    let vals = values;
    if (typeof vals === 'function') { cb = vals; vals = undefined; }
    const opened = sup(`begin; ${SET_ROLE}`) as Promise<unknown>;
    const ran = (vals === undefined ? sup(config) : sup(config, vals)) as Promise<pg.QueryResult>;
    const closed = sup('commit') as Promise<pg.QueryResult>;
    const done = Promise.allSettled([opened, ran, closed]).then(([o, r, c]) => {
      if (o.status === 'rejected') throw o.reason;
      if (r.status === 'rejected') throw r.reason;
      if (c.status === 'rejected') throw c.reason;
      if (c.value?.command !== 'COMMIT') throw new Error('the statement\'s transaction did not commit');
      return r.value;
    });
    if (cb) {
      done.then((res) => cb!(null, res), (e: Error) => cb!(e));
      return undefined;
    }
    return done;
  }
}

function sslFor(url: string): pg.ClientConfig['ssl'] {
  let host = '';
  try { host = new URL(url).hostname; } catch { /* not a URL: pg reports it */ }
  if (host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]' || host === '') return undefined;
  // Supabase's pooler is reached over TLS. Its certificate is not checked against Supabase's own CA here: not done
  // (docs/handover/web-app.md).
  return { rejectUnauthorized: false };
}

export interface ServicePoolOptions {
  max?: number;
  idleTimeoutMillis?: number;
}

/** The pool every back-end entry point uses: each statement runs as service_role, nothing set for the connection. */
export function servicePool(url: string, o: ServicePoolOptions = {}): pg.Pool {
  return new pg.Pool({
    connectionString: url,
    ssl: sslFor(url),
    max: o.max ?? 8,
    idleTimeoutMillis: o.idleTimeoutMillis ?? 30_000,
    Client: ServiceRoleClient as unknown as typeof pg.Client,
  });
}
