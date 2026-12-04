-- Test-only stand-in for the parts of Supabase the migrations rely on, so they apply to plain
-- Postgres 17. Never applied to Supabase, which has all of this already. Apply it before
-- supabase/migrations/.
--
-- What it provides: the anon, authenticated and service_role roles (service_role bypasses row-level
-- security, as on Supabase), and auth.uid(), which reads the signed-in user's id from the request's
-- JWT claims the way Supabase's own function does. A test plays a creator's session with
--   set role authenticated; select set_config('request.jwt.claim.sub', '<user uuid>', true);

-- Roles are shared by every database in the cluster, so create them only once.
do $$
begin
  if not exists (select from pg_roles where rolname = 'anon') then
    create role anon nologin noinherit;
  end if;
  if not exists (select from pg_roles where rolname = 'authenticated') then
    create role authenticated nologin noinherit;
  end if;
  if not exists (select from pg_roles where rolname = 'service_role') then
    create role service_role nologin noinherit bypassrls;
  end if;
end;
$$;

create schema if not exists auth;

create or replace function auth.uid() returns uuid
language sql stable as $$
  select coalesce(
    nullif(current_setting('request.jwt.claim.sub', true), ''),
    (nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'sub')
  )::uuid
$$;

grant usage on schema auth to anon, authenticated, service_role;
grant execute on function auth.uid() to anon, authenticated, service_role;
grant usage on schema public to anon, authenticated, service_role;
