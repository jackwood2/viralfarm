-- Test-only: the default privileges an older Supabase project gives new objects in `public`
-- (docs/evidence/supabase.md, 3.1, 3.2, 3.10): every table privilege, USAGE/SELECT/UPDATE on
-- sequences and EXECUTE on functions, to anon, authenticated and service_role. Applied after
-- supabase-shim.sql and before the migrations, by the role that runs the migrations (on Supabase,
-- `postgres`; here, the test database's owner), so the migrations' objects get these grants as they
-- would on such a project.
alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
alter default privileges in schema public grant all on sequences to anon, authenticated, service_role;
alter default privileges in schema public grant all on functions to anon, authenticated, service_role;
