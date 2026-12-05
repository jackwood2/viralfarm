# Handover: first apply of supabase/migrations/ to the real Supabase project

Role: Implementer (docs/ORCHESTRATION.md, role 2). Started 2026-12-05.
Task: survey the owner's new, empty Supabase project (free plan, PostgreSQL 17), dry-run then apply
supabase/migrations/, verify grants/RLS remotely, test as real roles and through the Data API
(tests/supabase-remote.spec.ts, skipped unless SUPABASE_REMOTE_TESTS=1), re-run local suites, write
docs/research/supabase-first-apply-2026-12-05.md.

Secrets: the project's settings are in .env (SUPABASE_URL, SUPABASE_ANON_KEY,
SUPABASE_SERVICE_ROLE_KEY, SUPABASE_DB_URL). Only the SUPABASE_* lines are loaded, into one process,
with `node --env-file=<(grep '^SUPABASE_' .env) ...`. The project is written `<project>` everywhere.

## Status

- [x] 1. Read-only survey (findings below)
- [x] 2. Dry run in one transaction, rolled back: all 13 files applied with no error; 31 tables and
      views existed inside the transaction, 0 relations in `public` after the rollback. No script
      needed a change.
- [x] 3a. Real apply DONE (2026-12-05): one transaction, all 13 files, committed. Recorded in
      `supabase_migrations.schema_migrations` (the Supabase CLI's table: version, statements, name;
      plus our `sha256` column of the file's bytes; statements holds the whole file as one element).
- [x] 3b. Remote verification DONE: a catalog snapshot (schemas and their grants, every relation with
      RLS/force-RLS/owner/options, table, column, sequence and function grants for anon,
      authenticated, service_role and PUBLIC, policies with their full USING/WITH CHECK text,
      functions with SECURITY DEFINER/owner/config/source hash, triggers, indexes, constraints,
      columns, views, schema reach) of the remote equals, with 0 differences, a local database built
      from the shim + the scripts under tests/sql/supabase-default-privileges-current.sql, and also one
      built under the default privileges actually observed on the project. 29 tables and 2 views in
      public, every table
      with RLS on; 14 policies, all SELECT to authenticated; no SECURITY DEFINER function; every
      function owned by postgres; anon/authenticated reach no private schema (authenticated and
      service_role reach credits_read only, by design); API roles hold no TRUNCATE/REFERENCES/
      TRIGGER/MAINTAIN although the project's defaults would have given them (the scripts revoke).
      The comparison scripts were throwaway (scratch), not in the repo.
- [x] 4. DONE: tests/supabase-remote.spec.ts, 8 tests, all passed against the real project
      (141 s). Skipped (8 skipped) without SUPABASE_REMOTE_TESTS=1. Run with:
      `(set -a; . <(grep '^SUPABASE_' .env); set +a; SUPABASE_REMOTE_TESTS=1 npx vitest run tests/supabase-remote.spec.ts)`
      Facts found while probing: the auth admin API answers to the secret key; the SESSION POOLER
      IGNORES the startup option `-c role=service_role` (the connection stays `postgres`), so the
      test sets the role with `set role service_role` on each new connection.
      Cleanup: rows found by the test users' creator ids; ONE owner transaction disables user
      triggers on public tables, deletes, re-enables, checks none left disabled, commits; then the
      Auth users are deleted. Leftover users `vf-remote-test-*@example.com` from a run that died are
      swept at the start of the next run.
- [x] 5. Local suites: no migration or helper was changed by this task. projects-db 14/14 passed,
      req-tech-77 15/15 passed. ledger-verify-rls (1 of 8 failed) and jobs-verify2-grants (3 failed)
      now FAIL locally because ANOTHER agent added, at 01:39, after this apply, an untracked
      supabase/migrations/20261205020000_payments.sql that creates `public.payments_refuse_change()`
      in schema public (those tests forbid functions in public). `npm run typecheck` fails only in
      that agent's new tests/helpers/payments.ts (line 77, a Buffer passed as a fetch body).
      THE PAYMENTS SCRIPT IS NOT APPLIED REMOTELY: the remote holds the 13 scripts up to
      20261205010000. tests/supabase-remote.spec.ts asserts no function in public, and its list of
      readable relations would need payments_subscriptions / creator_plans once that is applied.
      Local comparison databases (vf_sbcmp_*) dropped.
- [x] 6. DONE: docs/research/supabase-first-apply-2026-12-05.md (differences, what exists, test
      results, what is not covered, proposed text for docs/DEPLOYMENT.md, not applied).

TASK COMPLETE (2026-12-05). Next, for whoever picks this up: when the payments script is to go to
the project, apply it the same way (dry run, then one transaction, one row in
supabase_migrations.schema_migrations) and extend tests/supabase-remote.spec.ts's READABLE /
NEVER_READABLE lists and its "no function in public" assertion first.

## Survey findings (step 1, read-only)

- PostgreSQL 17.12. Connected as `postgres` through the session pooler (port 5432, TLS).
- `postgres`: not superuser; CREATEROLE, CREATEDB, BYPASSRLS; member of anon, authenticated,
  service_role, authenticator WITH ADMIN, INHERIT, SET. `set local role authenticated` and
  `set local role service_role` work. May not create in schema `auth` (usage only).
- Roles: anon (statement_timeout 3s), authenticated (8s), service_role (BYPASSRLS), all NOLOGIN and
  INHERIT (the local shim makes them NOINHERIT; no effect, they are members of nothing relevant).
  authenticator: LOGIN, NOINHERIT, member of all three with SET.
- `auth.uid()`: owned by supabase_auth_admin, SECURITY INVOKER, STABLE, body identical to the shim's
  (request.jwt.claim.sub, else request.jwt.claims ->> 'sub'). EXECUTE granted to PUBLIC.
- Schemas present: auth, extensions, graphql, graphql_public, information_schema, pgbouncer, public
  (owner pg_database_owner, USAGE to PUBLIC and the API roles), realtime, storage, vault. `public` was
  empty (0 relations, 0 functions).
- Extensions installed: pgcrypto, uuid-ossp, pg_stat_statements (in `extensions`), supabase_vault,
  plpgsql. Our scripts use only the built-in gen_random_uuid(); they create no extension.
- Default privileges on `public` for objects created by `postgres` (the NEW, not-exposed set):
  tables: anon/authenticated/service_role get only TRUNCATE, REFERENCES, TRIGGER, MAINTAIN (no
  SELECT/INSERT/UPDATE/DELETE); sequences: nothing for API roles; functions: EXECUTE for postgres
  only (PUBLIC's EXECUTE removed too). This is stricter than tests/sql/supabase-default-privileges-
  current.sql on sequences (local leaves UPDATE) and on functions (local grants EXECUTE).
  Our scripts create no function in `public`, so the function difference does not bite.
- Data API exposes `public` and `graphql_public` only; private schemas answer PGRST106.
- Keys are the new kinds: publishable (sb_publishable_...) and secret (sb_secret_...).
- Auth: sign-up enabled, email confirmation required (mailer_autoconfirm false).
- Event triggers present (pgrst_ddl_watch etc.): harmless to our scripts.
- Settings: max_connections 60, statement_timeout 120s for postgres, TimeZone UTC, READ COMMITTED.

## What exists in the remote project now

- Everything supabase/migrations/ creates (13 files, versions 20261204010000 to 20261205010000):
  tables and views in `public`, and the schemas ledger_private, jobs_private, ops_private,
  credits_private, credits_read, projects_private.
- Schema `supabase_migrations` with table `schema_migrations` (13 rows), API roles revoked.
- No rows in any of our tables (test rows from step 4 are deleted by the test; check below).
  The first run of the remote test (01:35) left 2 test users and their rows behind (its cleanup hit
  the projects <-> project_inputs reference cycle, check `projects_shape`); fixed in the test, and
  the second run (01:37, all 8 passed) swept them. Checked afterwards from the remote: 0 rows in all
  29 tables, 0 Auth users, 0 disabled triggers, 13 rows in supabase_migrations.schema_migrations.

## How to undo

Run as `postgres` (SQL editor or psql on SUPABASE_DB_URL), in one transaction:

    drop schema ledger_private, jobs_private, ops_private, credits_private, credits_read,
                projects_private, supabase_migrations cascade;
    -- then every table and view our scripts made in public:
    do $$ declare r record; begin
      for r in select c.relname, c.relkind from pg_class c join pg_namespace n on n.oid = c.relnamespace
               where n.nspname = 'public' and c.relkind in ('r','v','p') loop
        execute format('drop %s if exists public.%I cascade',
                       case r.relkind when 'v' then 'view' else 'table' end, r.relname);
      end loop; end $$;

Tried on a local copy built from the same scripts: leaves 0 relations in public and none of the
seven schemas. `public` was empty before the apply, so dropping everything in it is exact. Some tables have
triggers refusing TRUNCATE/DELETE even to the owner; DROP is not refused by them. The project's own
schemas (auth, storage, realtime, vault, extensions, graphql) were not touched.

## Traps

- The session pooler ignores `options=-c role=...`: a pool meant to run as service_role silently
  runs as postgres (the owner, bypassing RLS). Use `set role` on each connection.
- Most of our tables refuse DELETE/TRUNCATE to every role, the owner included. Removing test rows
  needs the disable-triggers transaction in tests/supabase-remote.spec.ts (removeRows), and
  projects <-> project_inputs refer to each other: delete both in one statement.
- Only the SUPABASE_* lines of .env may be loaded; .env also holds other providers' keys.

- The scripts in this repo used to run only against tests/sql/supabase-shim.sql (stand-in roles and a
  stand-in auth.uid()). The real project has its own auth schema; the shim is never applied there.
