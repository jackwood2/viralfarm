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
// Time limits (R-28 of docs/DECISIONS-REVIEW.md), as settings with stated defaults (readDbLimits): connecting and
// waiting for a free connection (pg's connectionTimeoutMillis), and statement, lock and idle-in-transaction limits set
// with `set local` in EVERY transaction, beside the role (a transaction pooler keeps nothing set for a session). A
// piece of work known to be slow sets its own longer limit inside its transaction (`set local statement_timeout = ...`).
//
// TLS (databaseTls): a remote database is reached over TLS with the server's certificate verified against the CA in
// DATABASE_CA_FILE, host name included (libpq's verify-full); a remote host without it is refused unless
// DATABASE_TLS_INSECURE=1 says, out loud, that it may go unchecked (local development only). A local host uses no TLS.
//
// tools/studio is exempt: a local test tool that refuses the remote database (tools/studio/db.ts).
import fs from 'node:fs';
import pg from 'pg';

export const SERVICE_ROLE = 'service_role';

export type Env = Record<string, string | undefined>;

/** The time limits every connection of the pool gets (readDbLimits). */
export interface DbLimits {
  /** DB_CONNECT_TIMEOUT_MS: connecting, and waiting for a free connection of the pool. */
  connectTimeoutMs: number;
  /** DB_STATEMENT_TIMEOUT_MS: one statement (Postgres' statement_timeout), set in every transaction. */
  statementTimeoutMs: number;
  /** DB_LOCK_TIMEOUT_MS: waiting for a lock (lock_timeout), set in every transaction. */
  lockTimeoutMs: number;
  /** DB_IDLE_IN_TRANSACTION_TIMEOUT_MS: a transaction left idle (idle_in_transaction_session_timeout), set in every transaction. */
  idleInTransactionTimeoutMs: number;
}

/**
 * The defaults, all PLACEHOLDERS (no measurement of our own load yet), chosen as R-28 of docs/DECISIONS-REVIEW.md
 * suggests: connect 5 s (a connection to the pooler in the same region takes well under a second; a stall shows within
 * seconds instead of never); statement 15 s (every statement of ours is a short read or write; a known slow sweep sets
 * its own); lock 10 s (under the statement limit, so a wait for a lock is reported as such); idle in transaction 60 s
 * (no transaction of ours waits on anything outside the database; the scheduler's lock transactions, which do, set
 * their own). To be set from real timings once the system runs (docs/DECISIONS-REVIEW.md R-28).
 */
export const DB_LIMIT_DEFAULTS: DbLimits = { connectTimeoutMs: 5_000, statementTimeoutMs: 15_000, lockTimeoutMs: 10_000, idleInTransactionTimeoutMs: 60_000 };

const LIMIT_SETTINGS: [keyof DbLimits, string][] = [
  ['connectTimeoutMs', 'DB_CONNECT_TIMEOUT_MS'],
  ['statementTimeoutMs', 'DB_STATEMENT_TIMEOUT_MS'],
  ['lockTimeoutMs', 'DB_LOCK_TIMEOUT_MS'],
  ['idleInTransactionTimeoutMs', 'DB_IDLE_IN_TRANSACTION_TIMEOUT_MS'],
];

/** The time limits from the settings (milliseconds, whole numbers of at least 1), each defaulting to DB_LIMIT_DEFAULTS. */
export function readDbLimits(env: Env = process.env): DbLimits {
  const out = { ...DB_LIMIT_DEFAULTS };
  for (const [key, name] of LIMIT_SETTINGS) {
    const v = env[name];
    if (v === undefined || v.trim() === '') continue;
    const n = Number(v.trim());
    if (!/^\d+$/.test(v.trim()) || !Number.isSafeInteger(n) || n < 1) throw new Error(`${name} must be a whole number of milliseconds, at least 1; got "${v}"`);
    out[key] = n;
  }
  return out;
}

/** What every transaction of the pool starts with: the role, then the limits (whole numbers, checked above). */
function transactionStart(l: DbLimits): string {
  return `set local role ${SERVICE_ROLE}; set local statement_timeout = ${l.statementTimeoutMs}; set local lock_timeout = ${l.lockTimeoutMs}; ` +
    `set local idle_in_transaction_session_timeout = ${l.idleInTransactionTimeoutMs}`;
}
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
  private readonly start: string;

  constructor(config?: string | (pg.ClientConfig & { dbLimits?: DbLimits })) {
    super(typeof config === 'string' ? { connectionString: config, pipeline: true } as pg.ClientConfig : { ...(config ?? {}), pipeline: true } as pg.ClientConfig);
    this.start = transactionStart((typeof config === 'object' && config?.dbLimits) || DB_LIMIT_DEFAULTS);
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
      (sup(this.start) as Promise<unknown>).catch(() => {});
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
    const opened = sup(`begin; ${this.start}`) as Promise<unknown>;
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

const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]', '']);

/**
 * The TLS settings for a database URL (R-28 of docs/DECISIONS-REVIEW.md):
 * - a local host (127.0.0.1, localhost, ::1): none (the local test database speaks plain TCP);
 * - DATABASE_CA_FILE set: the server's certificate is verified against that CA, host name included (Node checks the
 *   name against the certificate, as libpq's verify-full does). For Supabase it is the project's CA certificate,
 *   downloaded from the dashboard: "The certificate is available through the dashboard under the SSL Configuration
 *   section" of the Database Settings; libpq's verify-full is "Recommended when SSL enforcement is enabled"
 *   (supabase.com/docs/guides/platform/ssl-enforcement, read 2026-12-05). The page's verify-full example connects to
 *   the pooler's host; whether the pooler presents a certificate under the same CA is not stated there and was not
 *   checked against the real project here;
 * - DATABASE_TLS_INSECURE=1: TLS without checking the certificate, for local development against a remote database;
 * - otherwise a remote host is refused: nothing is sent to a server whose certificate was not checked.
 */
export function databaseTls(url: string, env: Env = process.env): pg.ClientConfig['ssl'] {
  let host = '';
  try { host = new URL(url).hostname; } catch { /* not a URL: pg reports it */ }
  if (LOCAL_HOSTS.has(host)) return undefined;
  const caFile = env.DATABASE_CA_FILE?.trim();
  if (caFile) {
    let ca: string;
    try { ca = fs.readFileSync(caFile, 'utf8'); } catch (e) { throw new Error(`DATABASE_CA_FILE could not be read (${(e as NodeJS.ErrnoException).code ?? 'error'})`); }
    if (!ca.includes('BEGIN CERTIFICATE')) throw new Error('DATABASE_CA_FILE is not a PEM certificate');
    return { ca, rejectUnauthorized: true };
  }
  if (env.DATABASE_TLS_INSECURE?.trim() === '1') return { rejectUnauthorized: false };
  throw new Error(
    `refusing to connect to ${host} without checking its TLS certificate: set DATABASE_CA_FILE to the database's CA ` +
      `certificate (Supabase: Database Settings, SSL Configuration), or DATABASE_TLS_INSECURE=1 for local development only`,
  );
}

export interface ServicePoolOptions {
  max?: number;
  idleTimeoutMillis?: number;
  /** Where DB_* limits and DATABASE_CA_FILE / DATABASE_TLS_INSECURE are read from; process.env by default. */
  env?: Env;
}

/**
 * The pool every back-end entry point uses: each statement runs as service_role with the time limits set in its
 * transaction, nothing set for the connection; TLS checked for a remote host. Throws (before connecting) on a malformed
 * limit or a remote host whose certificate cannot be checked.
 */
export function servicePool(url: string, o: ServicePoolOptions = {}): pg.Pool {
  const env = o.env ?? process.env;
  const dbLimits = readDbLimits(env);
  return new pg.Pool({
    connectionString: url,
    ssl: databaseTls(url, env),
    max: o.max ?? 8,
    idleTimeoutMillis: o.idleTimeoutMillis ?? 30_000,
    connectionTimeoutMillis: dbLimits.connectTimeoutMs,
    Client: ServiceRoleClient as unknown as typeof pg.Client,
    dbLimits,
  } as pg.PoolConfig);
}
