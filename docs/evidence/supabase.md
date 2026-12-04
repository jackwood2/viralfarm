# Supabase — roles, RLS, grants, connections, Auth, Storage, Cron, limits

Captured 2026-12-04 by the Source curator, for `REQ-TECH-09`, `10`, `11`, `30` and `REQ-PROD-38`–`41`,
and for faults 5 and 6 and "What could not be checked" in `docs/verification/ledger-2026-12-04.md`.

How it was read: Supabase's docs pages were fetched as Markdown (the same URL with `.md` added, which
Supabase serves for each docs page) and quoted from that text; other pages (pricing, GitHub, the
PostgreSQL and PostgREST manuals) were fetched as HTML and quoted from the page text. Every quote below
is copied, not paraphrased. All retrieved **2026-12-04**. The URLs given are the normal page URLs.

Short names for the sources used most:

| Name | URL |
|---|---|
| ROLES | https://supabase.com/docs/guides/database/postgres/roles |
| SUPERUSER | https://supabase.com/docs/guides/database/postgres/roles-superuser |
| RLS | https://supabase.com/docs/guides/database/postgres/row-level-security |
| SECURE-API | https://supabase.com/docs/guides/api/securing-your-api (the `hardening-data-api` URL serves the same page) |
| KEYS | https://supabase.com/docs/guides/api/api-keys |
| FUNCS | https://supabase.com/docs/guides/database/functions |
| ADVISORS | https://supabase.com/docs/guides/database/database-advisors |
| SCHEMAS | https://supabase.com/docs/guides/api/using-custom-schemas |
| CONNECT | https://supabase.com/docs/guides/database/connecting-to-postgres |
| POOLING | https://supabase.com/docs/guides/database/connecting-to-postgres/pooling-and-limits |
| CONN-MGMT | https://supabase.com/docs/guides/database/connection-management |
| COMPUTE | https://supabase.com/docs/guides/platform/compute-and-disk |
| TIMEOUTS | https://supabase.com/docs/guides/database/postgres/timeouts |
| DISC-45329 | https://github.com/orgs/supabase/discussions/45329 ("Breaking Change: Tables not exposed to Data and GraphQL API automatically", posted by a Supabase maintainer, Apr 28, 2026) |
| AUTH-FN | https://github.com/supabase/auth/blob/master/migrations/20220224000811_update_auth_functions.up.sql (Supabase Auth's own source; the last migration in that repo that defines `uid()`, checked against all 78 files in `migrations/`) |
| PGRST-TX | https://docs.postgrest.org/en/stable/references/transactions.html (PostgREST 16 docs) |
| PGRST-FN | https://docs.postgrest.org/en/stable/references/api/functions.html (PostgREST 16 docs) |
| PG-RLS | https://www.postgresql.org/docs/current/ddl-rowsecurity.html |
| PG-LOCK | https://www.postgresql.org/docs/current/explicit-locking.html |
| PG-ADMIN | https://www.postgresql.org/docs/current/functions-admin.html |
| PG-VIEW | https://www.postgresql.org/docs/current/sql-createview.html |
| PG-TRUNC | https://www.postgresql.org/docs/current/sql-truncate.html |
| MIGRATE | https://supabase.com/docs/guides/deployment/database-migrations |
| CLI-START | https://supabase.com/docs/guides/local-development/cli/getting-started |
| BRANCH | https://supabase.com/docs/guides/deployment/branching |
| CRON | https://supabase.com/docs/guides/cron |
| CRON-QS | https://supabase.com/docs/guides/cron/quickstart |
| PG-NET | https://supabase.com/docs/guides/database/extensions/pg_net |
| MAGIC | https://supabase.com/docs/guides/auth/auth-email-passwordless |
| RATE | https://supabase.com/docs/guides/auth/rate-limits |
| SMTP | https://supabase.com/docs/guides/auth/auth-smtp |
| JWT | https://supabase.com/docs/guides/auth/jwts and https://supabase.com/docs/guides/auth/jwt-fields |
| ST-ACCESS | https://supabase.com/docs/guides/storage/security/access-control |
| ST-BUCKETS | https://supabase.com/docs/guides/storage/buckets/fundamentals |
| ST-DOWNLOAD | https://supabase.com/docs/guides/storage/serving/downloads |
| ST-SIGNED-JS | https://supabase.com/docs/reference/javascript/file-buckets-createsignedurl |
| ST-LIMITS | https://supabase.com/docs/guides/storage/uploads/file-limits |
| PRICING | https://supabase.com/pricing |
| PAUSING | https://supabase.com/docs/guides/platform/project-pausing |
| FREE | https://supabase.com/docs/guides/platform/free-plan |
| DB-SIZE | https://supabase.com/docs/guides/platform/database-size |

## 1. Roles

| # | Fact | Source | Exact words |
|---|---|---|---|
| 1.1 | `postgres` is the default admin role; it is not a superuser | ROLES; SUPERUSER | "The default Postgres role. This has admin privileges." / "Supabase provides the default `postgres` role to all instances deployed. Superuser access is not given as it allows destructive operations to be performed on the database." |
| 1.2 | `anon`: the API's role for a request with no signed-in user | ROLES | "For unauthenticated, public access. This is the role which the API (PostgREST) will use when a user *is not* signed in." |
| 1.3 | `authenticator`: PostgREST's login role, which switches into the role the JWT names | ROLES | "A special role for the API (PostgREST). It has very limited access, and is used to validate a JWT and then \"change into\" another role determined by the JWT verification." |
| 1.4 | `authenticated`: the API's role for a signed-in user | ROLES | "For \"authenticated access.\" This is the role which the API (PostgREST) will use when a user *is* signed in." |
| 1.5 | `service_role`: elevated, bypasses RLS | ROLES | "For elevated access. This role is used by the API (PostgREST) to bypass Row Level Security." |
| 1.6 | `service_role` has the `BYPASSRLS` attribute | KEYS | "Policies never apply to a secret key, because `service_role` has the `BYPASSRLS` attribute." and "It also has the [`BYPASSRLS` attribute] … so it skips every Row Level Security policy you attach." |
| 1.7 | `postgres` has `bypassrls` | RLS | "On Supabase the owner is `postgres`, which has `bypassrls`." |
| 1.8 | `supabase_admin` is internal; it is the role that grants the default privileges; it cannot be used through the API | ROLES; SECURE-API | "An internal role Supabase uses for administrative tasks, such as running upgrades and automations." / "The internal `supabase_admin` role grants them to `anon`, `authenticated`, and `service_role`, but it can't authenticate through the Data API." |
| 1.9 | Which role an API request runs as, by key | KEYS | Table: "Publishable key \| No [user token] \| `anon`"; "Publishable key \| Yes \| `authenticated`"; "Secret key \| Not applicable \| `service_role`". Also: "Every key resolves to a built-in [Postgres role] … and that role is what your Row Level Security policies match on." |
| 1.10 | A secret-key request that carries a user's token runs as that user, not as `service_role` | RLS | "A secret key bypasses RLS only when the request carries no user access token. If the request carries one, it runs under the RLS policies of that signed-in user, even when the client library was [initialized with a secret key]." |
| 1.11 | A direct database connection runs as the user in its connection string; the default is `postgres` | CONNECT | "The username differs by connection type. Direct connections and the dedicated pooler use `postgres`. Shared pooler connections use `postgres.[PROJECT-REF]`. If you connect as a custom role through the shared pooler, the username is `[ROLE].[PROJECT-REF]`." |
| 1.12 | So a server connecting with the database password connects as `postgres`, which bypasses RLS (1.7). It also owns what migrations create (row 4.9), and a table's owner bypasses RLS in plain Postgres | PG-RLS | "Superusers and roles with the BYPASSRLS attribute always bypass the row security system when accessing a table. Table owners normally bypass row security as well, though a table owner can choose to be subject to row security with ALTER TABLE ... FORCE ROW LEVEL SECURITY." |
| 1.13 | The legacy `anon` / `service_role` keys are being retired | KEYS | "Supabase is deprecating the `anon` and `service_role` keys in early 2027. Use the publishable (`sb_publishable_xxx`) and secret (`sb_secret_xxx`) keys instead." |
| 1.14 | Default statement timeouts per role | TIMEOUTS | "`anon`: 3s", "`authenticated`: 8s", "`service_role`: none (defaults to the `authenticator` role's 8s timeout if unset)", "`postgres`: none (capped by default global timeout to be 2min)" |

**Not found on the pages read:** whether `service_role` can log in directly with a password (that is,
whether a connection string can name `service_role`). The pages only show `postgres` and custom roles
as connection users.

## 2. `auth.uid()`

| # | Fact | Source | Exact words |
|---|---|---|---|
| 2.1 | It returns the requesting user's id | RLS | "Returns the ID of the user making the request." |
| 2.2 | Its definition: reads `request.jwt.claim.sub`, else the `sub` key of `request.jwt.claims` | AUTH-FN | `select coalesce( nullif(current_setting('request.jwt.claim.sub', true), ''), (nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'sub') )::uuid` (from `create or replace function {{ index .Options "Namespace" }}.uid() returns uuid language sql stable`) |
| 2.3 | Supabase's own source marks it deprecated, though the docs still recommend it | https://github.com/supabase/auth/blob/master/migrations/20220531120530_add_auth_jwt_function.up.sql | "comment on function {{ index .Options \"Namespace\" }}.uid() is 'Deprecated. Use auth.jwt() -> ''sub'' instead.';" — see Conflict C3 |
| 2.4 | PostgREST puts the JWT's claims into `request.jwt.claims` for the transaction | PGRST-TX | "-- value of the email claim in a jwt SELECT current_setting ( 'request.jwt.claims' , true ) :: json ->> 'email' ;" and "The role in request.jwt.claims defaults to the value of db-anon-role ." |
| 2.5 | After a transaction, PostgREST's settings become `''`, not NULL | PGRST-TX | "Settings don't become NULL after the transaction is committed, instead they're set to a an empty string '' ." |
| 2.6 | `current_setting(name, true)` returns NULL when the setting does not exist | PG-ADMIN | "If there is no such setting, current_setting throws an error unless missing_ok is supplied and is true (in which case NULL is returned)." |
| 2.7 | With no `sub`, it returns NULL; a policy comparing the column returns no rows | RLS | "`auth.uid()` returns `null` for any request whose JWT has no `sub` claim. That includes every `anon` request. For such a request, `auth.uid() = user_id` is never true, so a policy that compares the column alone returns no rows." |
| 2.8 | Supabase's own policy tests set the claim this way | RLS | "Switch role and identity with `set local role` and `set local request.jwt.claim.sub`." |
| 2.9 | Wrap it in `select` so it runs once per statement | RLS | "Wrapping the function causes an `initPlan` to be run by the Postgres optimizer, which allows it to \"cache\" the results per-statement, rather than calling the function on each row." |

On a direct connection with no JWT: no page says this in words. From 2.2, 2.5 and 2.6 together, both
settings are missing (NULL) or `''`, `nullif` turns `''` into NULL, so `auth.uid()` returns NULL. This is
a reading of the source, not a documented statement.

## 3. Default privileges in `public`

| # | Fact | Source | Exact words |
|---|---|---|---|
| 3.1 | On existing projects, new objects in `public` get these defaults | SECURE-API | "On existing projects, new objects in `public` receive the following default privileges:" Tables, `anon`, `authenticated`, `service_role`: "`select`, `insert`, `update`, `delete`, `truncate`, `references`, `trigger`, and `maintain` (Postgres 17 only)". Functions: "`execute`". Sequences: "`usage`, `select`, `update`". |
| 3.2 | The same, said on the RLS page, including `service_role` | RLS | "On existing projects, a new table in `public` starts with every privilege already granted to all three roles." Table row: "`service_role` \| Every privilege \| Full access. It bypasses RLS, so keep it server-side" |
| 3.3 | Policies do not take grants back | RLS | "Adding policies doesn't take those grants back. A table protected only by policies still hands `anon` an insert path if you never revoke the grant." |
| 3.4 | Turning off "Automatically expose new tables" still leaves some privileges | SECURE-API | "New tables keep `truncate`, `references`, `trigger`, and `maintain`, and new sequences keep `update`. The Data API doesn't use these privileges, but SQL that runs as `anon` or `authenticated` can, such as a database function." |
| 3.5 | Functions are executable by everyone through `PUBLIC` | SECURE-API | "New functions are callable by every role. Postgres grants `execute` to `PUBLIC` through a global default, and a revoke limited to one schema can't remove it." |
| 3.6 | Defaults differ by project; check them with a query | SECURE-API | "Default privileges differ between projects, depending on when the project was created and its Data API settings." (The page gives a query over `pg_default_acl` for role `postgres`, schema `public`.) |
| 3.7 | How to revoke the defaults | SECURE-API | `alter default privileges for role postgres in schema public revoke all on tables from anon, authenticated, service_role;` (and the same for `sequences` and `functions`), plus `alter default privileges for role postgres revoke execute on functions from public;` |
| 3.8 | A migration should carry its grants with its RLS | SECURE-API | "Bundle grants with your RLS setup in the same migration." |
| 3.9 | Dated change (announcement) | DISC-45329 | "New tables in the public schema will no longer be exposed to the Supabase Data API by default. Opt-in today, default for new projects on 2026-05-30, enforced on all projects on 2026-10-30." |
| 3.10 | What the old default was | DISC-45329 | "Previously, when you create a Supabase project with default settings, select , insert , update , and delete are granted to every table in the public schema to the anon , authenticated and service_role roles." |
| 3.11 | Existing tables keep their grants | DISC-45329 | "Existing tables are not affected in your project, they keep their current grants and stay reachable." A maintainer reply (Jul 20, 2026), to "Are existing tables on existing projects guaranteed to retain their current grants and will they never be silently revoked by the October 30 rollout?": "Both are correct." |
| 3.12 | The new default revokes only the API privileges | DISC-45329 | The statements given: "alter default privileges for role postgres in schema public revoke select , insert, update , delete on tables from anon, authenticated, service_role; alter default privileges for role postgres in schema public revoke usage, select on sequences from anon, authenticated, service_role;" described as "the same revoke statements the dashboard runs at project creation". |
| 3.13 | Direct connections are not affected by the change | DISC-45329 | "If your app reads and writes Postgres over a direct connection (via psql, ORM or an app server with a connection string), this change will not affect you." |
| 3.14 | What a migration must now do | DISC-45329 | "For new tables you want to expose via the Data API, make explicit grants part of your table-creation flow. Without an explicit GRANT , a role will not have access to the created table." |
| 3.15 | `TRUNCATE` is not subject to RLS, and skips `ON DELETE` triggers | PG-RLS; PG-TRUNC | "Operations that apply to the whole table, such as TRUNCATE and REFERENCES, are not subject to row security." / "TRUNCATE will not fire any ON DELETE triggers that might exist for the tables. But it will fire ON TRUNCATE triggers." |

**Must a migration REVOKE?** Yes, by the docs' own reasoning: on a project with the old defaults, every
new table hands all three roles every privilege (3.1, 3.2) and policies do not take them back (3.3).
On a project with the new default, `truncate`, `references`, `trigger`, `maintain` on tables and
`update` on sequences are still granted (3.4, 3.12). Which state a given project is in can only be
known by running the query in 3.6 on it.

## 4. Row-level security

| # | Fact | Source | Exact words |
|---|---|---|---|
| 4.1 | "Own rows" policy | RLS | `create policy "Individuals can view their own todos." on todos for select to authenticated using ( (select auth.uid()) = user_id );` |
| 4.2 | RLS must be enabled per table; only Dashboard-made tables get it automatically | SECURE-API | "Tables created through the Supabase Dashboard have RLS enabled by default. Enable RLS explicitly for tables created in the SQL Editor or through another tool:" |
| 4.3 | RLS on with no policy: nothing visible | PG-RLS | "If no policy exists for the table, a default-deny policy is used, meaning that no rows are visible or can be modified." |
| 4.4 | Grants are checked before policies | KEYS | "Postgres evaluates table grants first, and only then applies Row Level Security. … A missing grant returns a permission error, including for `service_role`, whereas a policy that matches no rows returns an empty result." |
| 4.5 | Name the role in the policy | RLS | "A policy with no `to` clause applies to `public`, a role that every role is a member of, including `anon`." |
| 4.6 | Views bypass RLS unless `security_invoker` | RLS | "Views bypass RLS by default because they are usually created with the `postgres` user." / "In Postgres 15 and above, make a view obey the RLS policies of its underlying tables when invoked by `anon` and `authenticated` by setting `security_invoker = true`." |
| 4.7 | What `security_invoker` does | PG-VIEW | "If the view has the security_invoker property set to true, access to the underlying base relations is determined by the permissions of the user executing the query, rather than the view owner." |
| 4.8 | `SECURITY DEFINER` guidance | FUNCS; RLS | "Prefer `security invoker`, which is also the default. When you use `security definer`, you must set the `search_path`." / "Set `search_path = ''` on every `security definer` function and schema-qualify the names inside it." / "A `security definer` function in an exposed schema is callable over the Data API with the creator's privileges. Never create one in a schema listed under \"Exposed schemas\"" |
| 4.9 | Migration-created objects are owned by `postgres` | FUNCS | "A function created in the Dashboard or by a migration is owned by `postgres`, which bypasses Row Level Security. Any role can call it by default, including `anon`" |
| 4.10 | RLS does not apply to functions | SECURE-API | "RLS doesn't apply to functions, so grant `execute` only to the roles that need to call them. Review every `security definer` function carefully." |
| 4.11 | Security advisors: how to run them | ADVISORS | "CLI: [`supabase db advisors`]"; "MCP: `get_advisors` with `type` set to `security` or `performance`" |
| 4.12 | Advisors that bear on our migrations | ADVISORS | `0008_rls_enabled_no_policy` (INFO): "Row-Level Security is enabled but no policies exist, so no data can be read or written through the API." `0010_security_definer_view` (ERROR): "A view in the public schema runs with elevated privileges and ignores Row-Level Security". `0011_function_search_path_mutable` (WARN): "We recommend pinning functions' `search_path` to an empty string". `0003_auth_rls_initplan`, `0013_rls_disabled_in_public`, `0028`/`0029_..._security_definer_function_executable` are also listed. |
| 4.13 | The advisor flags tables affected by the grants change | DISC-45329 | "Between now and then, Security Advisor will flag affected tables" |

## 5. The Data API (PostgREST)

| # | Fact | Source | Exact words |
|---|---|---|---|
| 5.1 | `public` is exposed by default; other schemas must be added | SCHEMAS | "By default, your database has a `public` schema which is automatically exposed on data APIs." / "Go to [API settings] and add your custom schema to \"Exposed schemas\"." |
| 5.2 | Which functions are callable | PGRST-FN | "Every function in the exposed schema and accessible by the active database role is executable under the /rpc prefix." |
| 5.3 | Grants decide what the API can reach | SECURE-API | "A table isn't reachable through the Data API unless you have granted a role privileges on it." |
| 5.4 | Keep a table off the API | SECURE-API | "revoke all on table public.your_table from anon, authenticated, service_role;" and "Leave out `service_role` to keep server-side access with a secret key." |
| 5.5 | A dedicated schema keeps internals off the API | SECURE-API | "Objects in a schema such as `api` define the API surface. Internal tables and helper functions remain in schemas that aren't exposed." |
| 5.6 | The API can be turned off | SECURE-API | "With the Data API disabled, none of the auto-generated REST endpoints respond, regardless of grants or RLS." |
| 5.7 | Sequence `update` is not used by the API, but is usable from SQL run as those roles | SECURE-API | see 3.4 |

On `setval`: by 5.1 and 5.2, only functions in exposed schemas can be called; `setval` is a built-in
Postgres function, not in `public`. That `setval` lives in `pg_catalog` was **not quoted** from a page
read here; the conclusion that the HTTP API cannot call it is an inference.

## 6. Connections and pooling

| # | Fact | Source | Exact words |
|---|---|---|---|
| 6.1 | Which string to use | CONNECT | "A serverless or edge function \| [Shared pooler, transaction mode] \| These environments open many short-lived connections." / "Migrations, `pg_dump`, backup and restore, or replication \| [Direct connection] \| These are single sessions and Postgres native commands." |
| 6.2 | Hosts, ports and IP versions | CONNECT | "Direct connection \| `db.[PROJECT-REF].supabase.co:5432` \| IPv6 \| IPv6 \| IPv4"; "Shared pooler, session mode \| `aws-[INDEX]-[REGION].pooler.supabase.com:5432` \| IPv4"; "Shared pooler, transaction mode \| `aws-[INDEX]-[REGION].pooler.supabase.com:6543` \| IPv4"; "Dedicated pooler, transaction mode \| `db.[PROJECT-REF].supabase.co:6543` \| - \| IPv6" (columns: Free, Pro and above, with IPv4 add-on) |
| 6.3 | Direct connections are IPv6 unless the paid add-on | CONNECT | "Direct connections are on IPv6, or on IPv4 if the project has the [IPv4 add-on]." / the add-on "is available on the Pro Plan and above" |
| 6.4 | What does not survive in transaction mode | CONNECT | "Transaction mode returns your connection to the pool after each transaction, so anything that depends on session state doesn't survive between transactions." / "**Session-level state** is lost between transactions. This covers `set` and `reset`, session-level advisory locks, `listen` and `notify`, and temporary tables." / "**Prepared statements** aren't supported by the shared pooler, so turn them off." / "**Query pipelining** isn't supported" |
| 6.5 | Session mode and direct support all of it | CONNECT | "Direct connections and session mode support all four, so none of this applies to either." |
| 6.6 | Transaction-scoped advisory locks are named apart from session ones | CONN-MGMT | "the exception is session-level advisory locks (`pg_advisory_lock`, not `pg_advisory_xact_lock`), which are held until explicitly unlocked or the session ends." |
| 6.7 | A transaction-level advisory lock ends with its transaction | PG-LOCK | "Transaction-level lock requests, on the other hand, behave more like regular lock requests: they are automatically released at the end of the transaction, and there is no explicit unlock operation." |
| 6.8 | `FOR UPDATE` row locks last until the transaction ends | PG-LOCK | "FOR UPDATE causes the rows retrieved by the SELECT statement to be locked as though for update. This prevents them from being locked, modified or deleted by other transactions until the current transaction ends." |
| 6.9 | Serverless client settings | CONNECT | "Set the pool to 1 connection." / "Turn off prepared statements, which the shared pooler doesn't support in [transaction mode]." / "Set SSL to `require`" |
| 6.10 | Connection limits, Free (Nano) and smallest paid (Micro) | COMPUTE | "Nano (Free Plan) \| 5 \| 5 \| 60 \| 200 \| 15" and "Micro \| 5 \| 5 \| 60 \| 200 \| 15" (columns: Max Replication Slots, Max WAL Senders, Database Max Connections, Connection Pooler Max Clients, Default Pool Size) |
| 6.11 | Supabase's own services share the connection total | POOLING | "Supabase services hold their own connections, including Auth, Storage, PostgREST, and the health checker, and those come out of the same total." |
| 6.12 | Session-level `statement_timeout` cannot be used in transaction mode | TIMEOUTS | "It cannot be used in the Dashboard, with the Supabase Client API, nor with [Supavisor] in Transaction mode (port 6543)." |

**`pg_advisory_xact_lock` and `SELECT … FOR UPDATE` through the transaction pooler:** no Supabase page
says in words that they work. Supported by inference: Supabase lists exactly four things transaction
mode breaks (6.4) and names only *session-level* advisory locks; the pooler keeps a connection for the
whole transaction (6.4); both lock kinds end with the transaction (6.7, 6.8). The code must run the lock
and the work in one explicit transaction on one client connection.

**A Vercel serverless function** should use the shared pooler in transaction mode (6.1), pool size 1,
prepared statements off (6.9). No Vercel-specific page was read.

## 7. Running migrations

| # | Fact | Source | Exact words |
|---|---|---|---|
| 7.1 | Migrations live in `supabase/migrations` | MIGRATE | "This creates a new migration file in supabase/migrations directory." |
| 7.2 | Apply to a hosted project | MIGRATE | "supabase login", "supabase link", "supabase db push --remote" |
| 7.3 | How push decides what to run | MIGRATE | "When you run `supabase db push --remote`, it compares your local `supabase/migrations` folder against that table and runs only the ones not yet applied, in order." (the table is `supabase_migrations.schema_migrations`) |
| 7.4 | Do not change the remote by hand | MIGRATE | "**The golden rule: never change the remote database directly.**" |
| 7.5 | Local stack | CLI-START | "Run `supabase init` to create a new local project." / "Run `supabase start` to launch the Supabase services." / "That stack runs in Docker containers, so you need a container runtime installed first." |
| 7.6 | Reset local from migrations | MIGRATE | `supabase db reset` |
| 7.7 | Branches | BRANCH | "Each branch is a separate environment with its own Supabase instance and API credentials." / "The database schema isn't cloned. A GitHub-connected branch builds it from the [migrations in your repository]." / "By default, new branches do not start with any data or storage objects from your base project." |
| 7.8 | Branching is a paid feature | PRICING | Free plan table: "Branching Not included in free"; FAQ: "You can also use Branching , available on the Pro Plan and above" |

## 8. Scheduled work (Supabase Cron, `pg_cron`)

| # | Fact | Source | Exact words |
|---|---|---|---|
| 8.1 | What it is | CRON | "Supabase Cron is a Postgres Module that simplifies scheduling recurring Cron Jobs and monitoring Job runs inside Postgres." / "Under the hood, Supabase Cron uses the [`pg_cron`] Postgres database extension" |
| 8.2 | Interval range | CRON | "can run anywhere from every second to once a year depending on your use case." |
| 8.3 | Sub-minute syntax and its version floor | CRON-QS | "You can use \[1-59] seconds (e.g. `30 seconds`) as the cron syntax to schedule sub-minute Jobs." / "You can input seconds for your Job schedule interval as long as you're on Postgres version 15.1.1.61 or later." |
| 8.4 | Call a SQL function | CRON-QS | `select cron.schedule('call-db-function', '*/5 * * * *', 'SELECT hello_world()');` |
| 8.5 | Call an HTTP endpoint (needs `pg_net`) | CRON-QS | `select cron.schedule('invoke-function-every-half-minute', '30 seconds', $$ select net.http_post( url:='https://project-ref.supabase.co/functions/v1/function-name', … ) as request_id; $$ );` and "This requires the [`pg_net` extension] to be enabled." |
| 8.6 | `pg_net` is asynchronous | PG-NET | "[pg_net] enables Postgres to make asynchronous HTTP/HTTPS requests in SQL." |
| 8.7 | Guidance on load | CRON | "For best performance, we recommend no more than 8 Jobs run concurrently. Each Job should run no more than 10 minutes." |
| 8.8 | Enabling it | https://supabase.com/docs/guides/cron/install | `create extension pg_cron with schema pg_catalog;` |
| 8.9 | Same name overwrites | CRON-QS | "Attempting to create a second Job with the same name (and case) will overwrite the first Job." |
| 8.10 | The run log is never cleaned up on its own | CRON-QS | "`cron.job_run_details` grows with every Job run and is never cleaned up automatically, even after a Job is unscheduled." |

**Not found on the pages read:** whether Cron is on every plan. The Cron docs name no plan limit; the
pricing page lists Cron only in its menu, not in the plan tables. See Conflict C4 on precision.

## 9. Auth magic links

| # | Fact | Source | Exact words |
|---|---|---|---|
| 9.1 | Single use | MAGIC | "Magic links work only with email addresses, and each link works only once." |
| 9.2 | Default rate and expiry | MAGIC | "By default, a user can request a magic link only once every 60 seconds, and each link expires after 1 hour." |
| 9.3 | First sign-in creates the account | MAGIC | "If the user hasn't signed up, the call signs them up by default. To prevent this, set the `shouldCreateUser` option to `false`." |
| 9.4 | Requesting one | MAGIC | `supabase.auth.signInWithOtp({ … })` |
| 9.5 | Verifying (PKCE / server flow) | MAGIC | Template link `{{ .SiteURL }}/auth/confirm?token_hash={{ .TokenHash }}&type=email`, then "At the `/auth/confirm` endpoint, exchange the hash for the session:" `supabase.auth.verifyOtp({ token_hash: 'hash', type: 'email', })` |
| 9.6 | Redirects must be allow-listed | MAGIC | "Only these URLs are allowed as redirect destinations after the user clicks a magic link." |
| 9.7 | Changing expiry | MAGIC | "Avoid an expiry longer than 86,400 seconds (one day)." / "Changing **Email OTP expiration** also changes how long magic links and other email links stay valid" |
| 9.8 | Expired-link errors | MAGIC | "If users see an expired-token error, see [OTP verification failures]" (KB article titled "otp-verification-failures-token-has-expired-or-otp_expired-errors"; not read) |
| 9.9 | Built-in mail: **2 per hour, project-wide** | RATE; SMTP | "2 emails per hour with the built-in email provider. You can configure this limit when you use custom SMTP or the Send Email hook." (Limited by: "Project") / "Currently this value is set to 2 messages per hour." |
| 9.10 | Built-in mail: **only to the project's team members** | SMTP | "Unless you configure a custom SMTP server for your project, Supabase Auth will refuse to deliver messages to addresses that are not part of the project's team." … "All other addresses will fail with the error message *Email address not authorized.*" |
| 9.11 | Built-in mail is not for production | SMTP | "This server imposes a few important restrictions and is not meant for production use." / "No SLA guarantee on message delivery or uptime for the default SMTP service." |
| 9.12 | Custom SMTP: what is needed | SMTP | "These include: the SMTP server host, port, user and password. You will also need to choose a default From address" |
| 9.13 | Custom SMTP: starting limit | SMTP | "To protect the reputation of your newly set up service a low rate-limit of 30 messages per hour is imposed. To adjust this to an acceptable value for your use case head to the [Rate Limits configuration page]." |
| 9.14 | Custom SMTP is on the free plan | PRICING | "Custom SMTP server Included in free" |
| 9.15 | Other Auth limits | RATE | `/auth/v1/otp`, limited by User: "Defaults to a 60 seconds window before a new request is allowed for the same user." `/auth/v1/verify`, by IP: "Defaults to 30 requests per 5 minutes, with bursts up to 30 requests." |

**For the demo day:** with the built-in mail, a customer who is not a member of the Supabase
organisation cannot receive a magic link at all (9.10), and the whole project can send 2 emails an
hour (9.9). `REQ-PROD-38` on the day needs custom SMTP set up beforehand.

**Not found on the pages read:** the exact error code or message Auth returns for an expired or
already-used link (the KB page in 9.8 was not read).

## 10. Storage

| # | Fact | Source | Exact words |
|---|---|---|---|
| 10.1 | Buckets are private by default | ST-BUCKETS | "When a bucket is set to **Private**, all operations are subject to access control via [RLS policies] … Buckets are private by default." |
| 10.2 | Ways to download from a private bucket | ST-BUCKETS | "Use the [download method] by providing an authorization header containing your user's JWT." / "Create a signed URL with the [`createSignedUrl` method] that can be accessed for a limited time." |
| 10.3 | Signed URL lifetime is set by the caller, in seconds | ST-SIGNED-JS | "expiresIn (Required) The number of seconds until the signed URL expires. For example, `60` for a URL which is valid for one minute." |
| 10.4 | Signed URLs cannot be revoked one by one | ST-DOWNLOAD | "You can't revoke individual signed URLs. To invalidate a specific one, delete, move, or rename the underlying object." |
| 10.5 | Policies live on `storage.objects`; no policy means no upload | ST-ACCESS | "By default Storage does not allow any uploads to buckets without RLS policies. You selectively allow certain operations by creating RLS policies on the `storage.objects` table." |
| 10.6 | Signed URLs skip the policy check at use | ST-ACCESS | "Storage skips the policy check in two cases: … and a download or upload through a signed URL, because Storage checked the policies when it created the URL." |
| 10.7 | Per-user policy example | ST-ACCESS | `create policy "Individual user Access" … using ( (select auth.jwt()->>'sub') = owner_id );` and a per-folder insert policy using `(storage.foldername(name))[1]` |
| 10.8 | Server upload with the service key bypasses RLS | ST-ACCESS | "If you exclusively use Storage from trusted clients, such as your own servers, and need to bypass the RLS policies, you can use the `service key` in the `Authorization` header. Service keys entirely bypass RLS policies, granting you unrestricted access to all Storage APIs." |
| 10.9 | File size limit per plan | ST-LIMITS | "For Free projects, the limit can't exceed 50 MB. On the Pro Plan and up, you can set this value to up to 500 GB." Table: "Free \| 50 MB", "Pro \| 500 GB" |

**Not found on the pages read:** a maximum signed-URL lifetime.

## 11. Plans and limits

| # | Fact | Source | Exact words |
|---|---|---|---|
| 11.1 | Free plan | PRICING | "Free projects are paused after 1 week of inactivity. Limit of 2 active projects." … "50,000 monthly active users 500 MB database size Shared CPU • 500 MB RAM 5 GB egress 5 GB cached egress 1 GB file storage Community support" |
| 11.2 | Pro plan | PRICING | "From $ 25 / month" … "First project included. Additional from $10/mo." … "100,000 monthly active users then $0.00325 per MAU 8 GB disk size per project then $0.125 per GB 250 GB egress then $0.09 per GB 250 GB cached egress then $0.03 per GB 100 GB file storage then $0.0213 per GB" |
| 11.3 | Pro spend cap | PRICING | "Spend caps are on by default on the Pro Plan." |
| 11.4 | Free project count | FREE | "You are granted two free projects. The project limit applies across all organizations where you are an Owner or Administrator." / "Paused projects do not count towards your free project limit." |
| 11.5 | Pausing | PAUSING | "Supabase pauses Free Plan projects that show low activity over a 7-day period to save server resources." / "Projects under a paid plan cannot be paused and are not subject to automatic pausing for inactivity." |
| 11.6 | The 500 MB quota is a billing quota, not a stop | DB-SIZE | "Read-only mode depends on *disk usage*. The 500 MB *database size* quota does not trigger it." |
| 11.7 | Compute | COMPUTE | "Nano (free plan) and Micro (paid plans)" |

## Conflicts and doubts

| # | What | Detail |
|---|---|---|
| C1 | **Is the grants change in force?** | DISC-45329 says the new default was "enforced on all projects on 2026-10-30". SECURE-API, read today (after that date), still says "On existing projects, new objects in `public` receive the following default privileges" (the full set) and "Supabase is changing the platform default". Both agree existing *tables* keep their grants. Which defaults a given project has now is not settled by the pages; run the query in 3.6 on the real project. |
| C2 | **What the new default removes** | DISC-45329's revoke statements remove only `select, insert, update, delete` (tables) and `usage, select` (sequences). SECURE-API says `truncate`, `references`, `trigger`, `maintain` and sequence `update` stay. These agree, but they mean `service_role` (and `anon`/`authenticated`, unless revoked) keep `TRUNCATE` even on new-style projects. |
| C3 | **`auth.uid()` deprecated?** | Supabase Auth's source comments it "Deprecated. Use auth.jwt() -> 'sub' instead." The current docs recommend `(select auth.uid())` throughout and give no deprecation. The function still exists in the source. |
| C4 | **Cron precision** | CRON: "every second"; CRON-QS: "[1-59] seconds" on Postgres 15.1.1.61 or later. PG-NET's page says pg_cron schedules calls "with up to a minute precision". |
| C5 | Which `auth.uid()` a hosted project has | The definition quoted is from the Auth server's migrations. That a hosted project's `auth.uid()` is exactly this body was not checked on a project. |

## What the code in this repo assumes, and whether the evidence supports it

From `supabase/migrations/*.sql` (chiefly `20261204010200_budget_ledger_rls.sql`, the RLS block of
`20261204020000_jobs.sql`, and the view in `20261204010100_budget_ledger.sql`), `tests/sql/supabase-shim.sql`
and `lib/` (locks). No code was changed.

| # | Assumption (where) | Verdict | Evidence |
|---|---|---|---|
| A1 | Roles `anon`, `authenticated`, `service_role` exist (migrations, shim) | supported | 1.2, 1.4, 1.5 |
| A2 | A creator's session runs as `authenticated`; a signed-out one as `anon` (RLS migration header) | supported | 1.2, 1.4, 1.9 |
| A3 | `service_role` has `BYPASSRLS`, so policies are written only for the other two (RLS migration comment; shim `create role service_role … bypassrls`) | supported | 1.5, 1.6 |
| A4 | `auth.uid()` reads `request.jwt.claim.sub`, else `request.jwt.claims ->> 'sub'` (shim) | supported | 2.2 — the shim's body matches Supabase Auth's source exactly; see C3, C5 |
| A5 | Tests can play a creator with `set role authenticated` + `set_config('request.jwt.claim.sub', …)` (shim) | supported | 2.8 |
| A6 | `auth.uid()` is NULL with no JWT, so policies give nothing (implicit in "reads only its own") | supported (by reading the source) | 2.2, 2.5, 2.6, 2.7 |
| A7 | `(select auth.uid())` is "Supabase's advice, so it is evaluated once per query" (RLS migration) | supported | 2.9 |
| A8 | "Supabase grants anon and authenticated everything on new tables in public by default; take that away first" (RLS migration) | supported, with a dated caveat | 3.1, 3.2 for projects with the old defaults; on new-style projects only part is granted (3.4, 3.12, C1). `revoke all … from anon, authenticated` is correct in both cases. |
| A9 | "the grants below still limit what service_role may do (no UPDATE or DELETE on the ledger…)" (RLS migration comment) | **contradicted** | 3.1, 3.2: on old-default projects `service_role` already holds every table privilege, and the migration never revokes from `service_role`, so a `grant` adds nothing. Even on new-style projects `service_role` keeps `truncate`, `references`, `trigger`, `maintain` (3.4, C2). `TRUNCATE` skips RLS and `ON DELETE` triggers (3.15); only `ledger_entries` has a `before truncate` trigger. This matches Verifier fault 5. |
| A10 | Sequences need no revoke from `anon`/`authenticated` (no `revoke` on sequences in either migration) | **contradicted** | 3.1: new sequences give `usage, select, update` to all three roles; 3.4: `update` stays even with the new default. This matches fault 5's sequence finding. |
| A11 | Severity of A10 is limited because the HTTP API cannot call `setval` (fault 5) | supported, by inference | 5.1, 5.2; and 3.4: "The Data API doesn't use these privileges, but SQL that runs as `anon` or `authenticated` can, such as a database function." `setval`'s schema not quoted (section 5 note). |
| A12 | Functions in `public` (the trigger functions) are harmless with the default `PUBLIC` execute | not found | 3.5 confirms everyone can execute them. None is `security definer` (4.8, 4.10 are about definer functions). Whether a trigger-returning function can be called through `/rpc` was not found on the pages read. |
| A13 | `search_path = ''` on functions (all migrations) | supported | 4.8; advisor `0011` (4.12) |
| A14 | RLS on with no policy means a creator reads none of `cost_log`, `alerts`, `job_attempts` (migrations) | supported | 4.3; the advisor will list these as `0008_rls_enabled_no_policy` (INFO), which is intended |
| A15 | `security_invoker = true` makes `cap_period_total_mismatches` obey the reader's permissions; needs Postgres 15+ (ledger migration; ledger section 7) | supported | 4.6, 4.7; advisor `0010` checks for the opposite. The Postgres version of the project that will be used was not checked. |
| A16 | Server code "connects as service_role (or the postgres owner)" (RLS migration comment) | partly supported | A direct or pooled connection string uses `postgres` (1.11), which has `bypassrls` (1.7) and owns the tables (4.9, 1.12), so **none of the `service_role` grants limit it**. `service_role` is what the HTTP API uses with a secret key (1.9). Whether a connection string can name `service_role`: not found. |
| A17 | `pg_advisory_xact_lock` and `select … for update` work through Supavisor in transaction mode (`lib/ledger`, `lib/jobs`; ledger section 7) | supported, by inference | 6.4, 6.6, 6.7, 6.8; no page states it in words |
| A18 | The migrations apply with `supabase db push` and need no extension (ledger section 7) | supported for the method (7.2, 7.3); the "no extension" claim was not checked against a project | |
| A19 | `creators.user_id` will be compared with `auth.uid()` and could reference `auth.users (id)` (creators migration comment) | supported | 2.1; `references auth.users` appears in Supabase's own RLS example (RLS: "buyer_id uuid not null references auth.users") |

**For the Implementer** (not done here): A9 and A10 mean the RLS migrations, on Supabase, should also
`revoke all … from service_role` before granting, and revoke sequence privileges from `anon` and
`authenticated`, for the comments to be true. And since the server will likely connect as `postgres`
(A16), the append-only guarantees rest on the triggers, not on grants.

## What was not checked

- Nothing was run against a Supabase project. Every verdict above is from documents.
- Supabase's PostgREST version (PostgREST's own docs read were version 16).
- The `otp_expired` KB article; any Vercel-specific Supabase page; the Supavisor docs site.
- Whether Cron is available on the free plan.
- The Postgres version a new project gets today.
