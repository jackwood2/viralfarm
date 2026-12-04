-- Test-only: the default privileges of a Supabase project created with the 2026 change (new tables
-- not exposed to the Data API). The dashboard revokes only the API privileges from the legacy
-- defaults (docs/evidence/supabase.md, 3.12), so TRUNCATE, REFERENCES, TRIGGER, MAINTAIN on tables,
-- UPDATE on sequences and EXECUTE on functions stay granted (3.4, C2). Applied like the legacy file.
alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
alter default privileges in schema public grant all on sequences to anon, authenticated, service_role;
alter default privileges in schema public grant all on functions to anon, authenticated, service_role;
alter default privileges in schema public revoke select, insert, update, delete on tables from anon, authenticated, service_role;
alter default privileges in schema public revoke usage, select on sequences from anon, authenticated, service_role;
