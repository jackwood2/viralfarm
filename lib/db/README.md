# lib/db — the back end's database pool

`servicePool(url, {max?, idleTimeoutMillis?, env?})`: the pool every back-end entry point uses (the web server's
`web/server/db.ts`, `tools/worker/run-worker.ts`, `tools/ops/run-scheduler.ts`). Every statement runs as
`service_role`, never as the login, and nothing is set for the whole connection:

- a statement on its own is sent as `begin; set local role service_role`, the statement, `commit` (pipelined: one
  round trip), and its result is given only after the commit succeeded;
- a `begin` the caller sends is followed by `set local role service_role`;
- savepoints pass through untouched.

Why: on Supabase the login through the pooler is `postgres`, the owner (the role connection option is ignored), and
a session-level `set role` leaks to other clients through the transaction pooler
(`docs/verification/day2-2026-12-05.md`, section 5). A login that cannot become `service_role` gets an error, never a
statement run as itself.

`tests/service-pool.spec.ts` proves it (role, no session setting, commit-time failures, errors, savepoints) and scans
the entry points so that no other pool or client is created there. `tools/studio` is exempt: a local test tool that
refuses the remote database (`tools/studio/db.ts`). `tools/wait-for-db.mjs` is a local `select 1`.

Not covered: cursors and streams (a pipelined client refuses them; none is used); `LISTEN` (needs a session; nothing
of the back end listens any more).

## Time limits (R-28 of `docs/DECISIONS-REVIEW.md`)

Settings, in milliseconds, read when the pool is made (`readDbLimits`; a malformed one throws, naming it). Every default
is a **placeholder**, chosen as R-28 suggests, to be set from real timings once the system runs:

| Setting | Default | Applied | Why this default |
|---|---|---|---|
| `DB_CONNECT_TIMEOUT_MS` | 5,000 | pg's `connectionTimeoutMillis`: connecting, and waiting for a free connection of the pool | a connection to the pooler in the same region takes well under a second; a database that accepts and never answers now fails in seconds instead of never |
| `DB_STATEMENT_TIMEOUT_MS` | 15,000 | `set local statement_timeout` in every transaction | every statement of ours is a short read or write |
| `DB_LOCK_TIMEOUT_MS` | 10,000 | `set local lock_timeout` in every transaction | under the statement limit, so a wait for a lock is reported as one (55P03) |
| `DB_IDLE_IN_TRANSACTION_TIMEOUT_MS` | 60,000 | `set local idle_in_transaction_session_timeout` in every transaction | no transaction of ours should wait on anything outside the database; the server ends one that does and frees its locks |

They are set per transaction, beside the role, because Supabase's transaction pooler keeps nothing set for a session
(and PostgreSQL advises against a server-wide `statement_timeout`). Work known to be slow sets its own limit inside
its transaction (`set local statement_timeout = ...`). lib/ops' scheduler and alert delivery hold a lock transaction
open while their work runs elsewhere: they lift the idle limit for that transaction alone. **Not checked:** that no
other transaction in lib/projects, lib/runner or the web app stays idle longer than 60 s while waiting on something
else (another agent's areas); a client-side limit for a server that answers the connection and then never answers a
query is not set (pg's `query_timeout` was not used with the pipelined client).

## TLS (R-28)

`databaseTls(url, env)`: a local host (127.0.0.1, localhost, ::1) uses no TLS (the test database). A remote host is
reached over TLS with the server's certificate **verified against `DATABASE_CA_FILE`**, host name included (as libpq's
`verify-full`). For Supabase that file is the project's CA certificate: "The certificate is available through the
dashboard under the SSL Configuration section" (Database Settings), and `verify-full` is "Recommended when SSL
enforcement is enabled" (supabase.com/docs/guides/platform/ssl-enforcement, read 2026-12-05; not yet in
`docs/evidence/`, which only the Source curator writes). Without it, a remote host is **refused** unless
`DATABASE_TLS_INSECURE=1` says, for local development only, that the certificate may go unchecked. The page's example
connects to the pooler's host with `verify-full`, but whether the pooler presents a certificate under that CA is not
stated there and was not tried against the real project here. Every deployment that uses this pool against Supabase
(the web app, the worker, the scheduler) must now set `DATABASE_CA_FILE`.

Tested: `tests/db-limits-tls.spec.ts` (each limit on the local Postgres; the certificate checks against a local
stand-in that answers Postgres' SSLRequest with a certificate made by openssl: the right CA accepted, another CA and
another host refused).
