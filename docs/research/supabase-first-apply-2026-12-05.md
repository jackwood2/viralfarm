# The database scripts on a real Supabase project for the first time (2026-12-05)

Our own measurements, on the owner's new, empty Supabase project (free plan, PostgreSQL 17.12),
written `<project>` here. Before today `supabase/migrations/` had only ever run on plain Postgres 17
with `tests/sql/supabase-shim.sql` standing in for Supabase. Handover with the step-by-step state:
`docs/handover/supabase-first-apply.md`.

## Result

- **All 13 scripts applied, unchanged**, first in one transaction rolled back (no error), then for
  real in one transaction (committed). No script needed an edit; no grant, policy or guard was
  touched.
- The remote catalog equals a local database built from the same scripts: schemas and their grants,
  every relation's row-level security, owner and options, table, column, sequence and function
  grants for `anon`, `authenticated`, `service_role` and PUBLIC, every policy's full text,
  functions (SECURITY DEFINER, owner, settings, source), triggers, indexes, constraints, columns and
  views: **0 differences** (compared both against the local `current` default-privilege set-up and
  against one reproducing the defaults observed on the project).
- `tests/supabase-remote.spec.ts`: **8 of 8 passed** against the real project, through the real
  Data API with real user tokens and through SQL as the real roles; skipped (8 skipped) without
  `SUPABASE_REMOTE_TESTS=1`. It removed everything it made: afterwards 0 rows in all 29 tables, 0
  Auth users, 0 disabled triggers.

## What differs between the stand-in and real Supabase

| Area | Local stand-in (`tests/sql/`) | Real project | Effect on our scripts |
|---|---|---|---|
| Role running the scripts | the test database's owner (a superuser locally) | `postgres`: not superuser; CREATEROLE, CREATEDB, BYPASSRLS; owns everything our scripts create; member of `anon`, `authenticated`, `service_role`, `authenticator` with ADMIN, INHERIT and SET | none: the scripts create no role, extension or object in `auth`, and need no superuser right |
| API roles | created NOINHERIT by the shim | NOLOGIN, INHERIT; `anon` has `statement_timeout=3s`, `authenticated` 8s, `authenticator` 8s plus `lock_timeout=8s`; `service_role` BYPASSRLS | none on the scripts; a creator's Data API query is cut at 8 s |
| `auth.uid()` | the shim's function | owned by `supabase_auth_admin`, SECURITY INVOKER, STABLE, EXECUTE to PUBLIC; **body identical** to the shim's (`request.jwt.claim.sub`, else `request.jwt.claims ->> 'sub'`) | none: every policy's `(select auth.uid())` works as tested |
| `auth`, `storage` schemas | `auth` with one function; no `storage` | both present, owned by `supabase_admin`; `postgres` may not create in `auth` | none: we reference only `auth.uid()`; `creators.user_id` has no foreign key to `auth.users` (deleting an Auth user leaves its creator row) |
| Default privileges in `public` (objects made by `postgres`) | `current` file: API roles get TRUNCATE, REFERENCES, TRIGGER, MAINTAIN on tables, UPDATE on sequences, EXECUTE on functions | the new, not-exposed set: API roles get TRUNCATE, REFERENCES, TRIGGER, MAINTAIN on tables only; **nothing on sequences; EXECUTE on functions only to `postgres` (PUBLIC's removed too)** | none: our scripts revoke all of it explicitly and put every function in a private schema. The local `current` file is more permissive than the real project on sequences and functions, so it is the harsher test |
| Extensions | none needed | pgcrypto, uuid-ossp, pg_stat_statements (in `extensions`), supabase_vault; pg_graphql available, not installed | none: we use only the built-in `gen_random_uuid()` |
| Data API | not present | exposes `public` and `graphql_public` only; any other schema answers 406 `PGRST106` | the private schemas and `supabase_migrations` are unreachable through it |
| Keys | — | the new kinds: a publishable key and a secret key. The secret key, sent as `apikey` and as the bearer, works for the Auth admin API and acts as `service_role` on the Data API | — |
| Connection | direct, plain | session pooler on port 5432 with TLS. **The pooler ignores a startup option such as `options=-c role=service_role`: the session stays `postgres`** | none on the scripts; matters for the back end (below) |
| Server settings seen | — | `max_connections` 60, `statement_timeout` 120 s for `postgres`, TimeZone UTC, READ COMMITTED | a back-end operation longer than 2 minutes is cancelled |

Two things the Data API does that the SQL tests could not show:

- On a table a creator reads through **column grants** (`credit_entries`, `projects`,
  `project_inputs`, `project_turns`, `project_code_versions`, `project_files`), `select=*` is refused
  (42501). A page must name its columns.
- A refusal is HTTP 401 for `anon`, 403 for a signed-in user, both with code `42501`.

## What was changed

- **No script.** `supabase/migrations/` and `tests/helpers/` are as they were.
- **Added** `tests/supabase-remote.spec.ts` (skipped unless `SUPABASE_REMOTE_TESTS=1`).
- **Bookkeeping convention chosen:** the Supabase CLI's own table,
  `supabase_migrations.schema_migrations (version, statements, name)`, one row per file (version =
  the file's timestamp prefix, name = the rest, `statements` = the whole file as one element), plus
  our own column `sha256` (of the file's bytes). The CLI adds its columns with `if not exists`, so a
  later `supabase db push` would see these 13 as applied. The schema is revoked from PUBLIC and the
  API roles. The repository had no convention before (the local helpers apply every file to a fresh
  database and record nothing).

## What exists in the remote project now

- Everything the 13 scripts create (versions 20261204010000 to 20261205010000): 29 tables and 2
  views in `public` (every table with row-level security on; 14 policies, all `SELECT` to
  `authenticated`), and the schemas `ledger_private`, `jobs_private`, `ops_private`,
  `credits_private`, `credits_read`, `projects_private`. No function in `public`; no SECURITY
  DEFINER function; every function owned by `postgres`.
- `supabase_migrations.schema_migrations` with 13 rows.
- No data rows, no Auth users, no buckets; Auth settings untouched.
- **Not applied:** `supabase/migrations/20261205020000_payments.sql`, which another agent added
  (untracked) after this apply. It puts a function in `public`; the local grant suites
  `ledger-verify-rls` and `jobs-verify2-grants` fail on it, and `tests/supabase-remote.spec.ts`
  would too (it asserts no function in `public`, and its list of what a creator may read would need
  the payments relations).

To wipe it (as `postgres`, one transaction): drop the six private schemas and
`supabase_migrations` with CASCADE, then every table and view in `public` (it was empty before).
The exact statement is in the handover. The triggers that refuse DELETE and TRUNCATE do not stop a
DROP. The project's own schemas (`auth`, `storage`, `realtime`, `vault`, `extensions`, `graphql`)
were not touched.

## The access tests (tests/supabase-remote.spec.ts)

Two throwaway Auth users (`vf-remote-test-<random>-a/b@example.com`, made confirmed through the
admin API, signed in with a password to get real tokens), each with a creator, a channel, a plan
grant, a model charge, a screened input, a project and a job, made through `lib/credits`,
`lib/projects` and `lib/jobs` on a pool that runs as `service_role`; A's second project is worked
through one turn with a video (the scripted runner of `tests/projects-db.spec.ts`).

| As | Through | Result |
|---|---|---|
| service_role (the back end) | SQL via the libraries | grant = `PLAN_MONTHLY_CREDITS`, charge = ceil(cost / covers), `balance()` = the sum of the entries, both projects listed back, a job created: passed |
| A, then B | Data API and SQL | for each of the 15 relations a creator may read, the rows returned are exactly that creator's (compared with what `postgres` finds for them; non-empty for 8 relations for both, plus 3 more for A), none of the other's; asking for the other's project, balance, entries or creator by id returns `[]`; the balance view equals `balance()`: passed |
| A | SQL | `credits_read.due_unexpired(<B>, now())` = 0 and B's entries invisible (the helper is SECURITY INVOKER): passed |
| A | Data API and SQL | the 16 money and internal relations (credit accounts, model calls, cost log, provider calls, alerts, job attempts and events, sessions, commands, ...) refused; every column without a grant refused one by one (including provider cost, both rates, the rollover cap, who refunded, the key, a turn's cost and credits, the lease token); `select=*` refused; 8 writes through the API and 7 in SQL (insert, update, delete, truncate) refused, and nothing changed: passed |
| anon | Data API and SQL | all 31 relations in `public` refused, an insert refused, a project asked for by id refused: passed |
| anon, A, the secret key | Data API | each of the 7 private schemas answers 406 `PGRST106`; `rpc/job_history` 404: passed |
| anon, A | SQL | no USAGE on any private schema (A has it on `credits_read` only, by design); no function in a private schema is SECURITY DEFINER or executable by `anon`; only the two `credits_read` helpers by `authenticated`; calling `ops_private.job_history` or a trigger function refused: passed |
| the secret key | Data API | reads A's entries with the provider cost; reads both creators' projects; DELETE on projects and entries refused; in SQL as `service_role` no delete, no truncate, no update of an entry: passed |

Empty during the test, so the own-rows check on them proves only that nothing else is visible:
`job_stages`, `cap_periods`, `reservations`, `ledger_entries`.

Cleanup: most of our tables refuse DELETE to every role, the owner included, by trigger. The test
removes its rows in one owner transaction that disables user triggers on the `public` tables,
deletes the test creators' rows children first, re-enables the triggers, checks that none is left
disabled, then commits; any failure rolls all of it back. Then it deletes the Auth users through the
admin API and checks nothing is left. A run that dies leaves `vf-remote-test-*` users; the next run
removes them and their rows first. (The first run left its rows behind on a reference cycle between
`projects` and `project_inputs`; the test was fixed and the second run swept them.)

Run it (loads only the `SUPABASE_*` lines of `.env`):

    (set -a; . <(grep '^SUPABASE_' .env); set +a; SUPABASE_REMOTE_TESTS=1 npx vitest run tests/supabase-remote.spec.ts)

It took 141 s, almost all of it network round trips.

## Local suites after this work

No script or helper changed. `tests/projects-db.spec.ts` 14/14 and `tests/req-tech-77.spec.ts`
15/15 passed. `tests/ledger-verify-rls.spec.ts` (1 of 8) and `tests/jobs-verify2-grants.spec.ts`
(3 tests) fail, on `public.payments_refuse_change` from the payments script added by another agent
after this apply. `npm run typecheck` fails only in that agent's `tests/helpers/payments.ts`.

## Not covered

- Storage: no bucket was created; no storage policy written or tested (`REQ-TECH-11`).
- Sign-in flows: the test users were made through the admin API and signed in with a password.
  Magic-link sign-in, its email, redirects and the custom SMTP sender were not tried; sign-up is
  open and email confirmation is required on the project as it stands.
- Backups and restore on the free plan; the pause after a week without activity.
- Connection limits: the session pooler's pool size and the transaction pooler (port 6543) were not
  measured or tried; the test used at most 7 connections.
- The old design's tables (budget ledger, jobs, ops, provider calls) are present because the scripts
  include them; their creator-readable tables were mostly empty during the test.
- Realtime publications, pg_graphql (not installed), the dashboard's security advisor, JWT expiry
  and refresh, and row-level-security performance under load.
- The payments script (above).

## What docs/DEPLOYMENT.md should say (proposed text, not applied)

In the parts table, the "Database and sign-in" row's state:

> SQL in `supabase/migrations/`; the 13 scripts up to `20261205010000` **applied to the Supabase
> project on 2026-12-05** (`docs/research/supabase-first-apply-2026-12-05.md`), recorded in
> `supabase_migrations.schema_migrations`; access tested as the real roles and through the Data API
> by `tests/supabase-remote.spec.ts`; sign-in not set up

A new section after "How code gets there":

> ## Applying a database script to Supabase
>
> 1. Run it locally first: the grant and row-level-security suites must pass.
> 2. On the project, as `postgres` through `SUPABASE_DB_URL` (TLS), apply the new files in name
>    order in one transaction, first rolled back, then committed, and add one row per file to
>    `supabase_migrations.schema_migrations` (version, name, the file as `statements`, `sha256`).
>    Never apply a file whose version is already there; never edit an applied file: write a new one.
> 3. Run `tests/supabase-remote.spec.ts` with `SUPABASE_REMOTE_TESTS=1`, loading only the
>    `SUPABASE_*` lines of `.env`. Update its lists when a script adds a relation a creator may read.
>
> What the server's code must know about the real project:
>
> - Through the pooler a connection is `postgres`, the owner, which bypasses row-level security; a
>   startup option such as `-c role=service_role` is **ignored** by the pooler. Code that must run as
>   `service_role` sets it itself: `set role service_role` once per session on the session pooler
>   (port 5432), or `set local role service_role` inside each transaction on the transaction pooler.
> - The project's default privileges give new functions in `public` no EXECUTE for any API role, and
>   new tables only TRUNCATE, REFERENCES, TRIGGER and MAINTAIN; the scripts revoke these anyway.
> - A page reading a table through column grants must name its columns: `select=*` is refused.
> - A creator's Data API request is cut at 8 seconds, `anon`'s at 3; the server's own statements at
>   120 seconds.
> - Deleting an Auth user does not delete its `creators` row (no foreign key to `auth.users`).

In "What blocks the next step", replace "No Supabase project or Vercel project exists yet" with:

> The Supabase project exists, with the database scripts applied; still to do there: magic-link
> sign-in with a custom SMTP sender, the private storage bucket and its policies. No Vercel project
> exists yet.
