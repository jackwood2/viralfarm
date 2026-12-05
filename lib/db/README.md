# lib/db — the back end's database pool

`servicePool(url, {max?, idleTimeoutMillis?})`: the pool every back-end entry point uses (the web server's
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
