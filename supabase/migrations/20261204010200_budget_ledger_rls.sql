-- REQ-TECH-30: only server-side code writes to the ledger, the reservations, the cap records or the
-- cost log. A request made with a creator's own session (Supabase's `authenticated` role, the user
-- in auth.uid()) cannot insert, change or delete a row in any of them, and reads only its own.
--
-- Written the way Supabase expects: auth.uid(), the anon / authenticated / service_role roles
-- (docs/evidence/supabase.md, sections 1 and 2). Plain Postgres has none of these; the tests create
-- them with tests/sql/supabase-shim.sql before applying the migrations.
--
-- Grants. What a new object in `public` is granted by default differs between Supabase projects
-- (docs/evidence/supabase.md, 3.1 to 3.6, C1, C2): on older projects anon, authenticated and
-- service_role get every privilege on tables and sequences and EXECUTE on functions; on newer ones
-- they still keep TRUNCATE, REFERENCES, TRIGGER, MAINTAIN on tables and UPDATE on sequences. So this
-- migration first revokes everything from all three roles on every object the ledger migrations
-- create, then grants back the minimum. The result is the same under either default.
--
-- Who these grants limit. They limit the Data API's roles. They do not limit `postgres`, the role a
-- server connecting with the database password uses: it owns these tables and bypasses grants and
-- row-level security (evidence 1.11, 1.12, A16). The guarantees that must hold for every connection
-- (the ledger, cost log and alerts are append-only; reservations are never deleted; none of these
-- tables is truncated) are therefore triggers, in the previous migration.

-- 1. Take everything away.
revoke all on table public.creators, public.channels, public.budget_caps, public.cap_periods,
                    public.reservations, public.ledger_entries, public.cost_log, public.alerts,
                    public.cap_period_total_mismatches
  from anon, authenticated, service_role;

revoke all on sequence public.reservations_id_seq, public.ledger_entries_id_seq,
                       public.cost_log_id_seq, public.alerts_id_seq
  from anon, authenticated, service_role;

-- EXECUTE on functions is also granted to PUBLIC by a global default (evidence 3.5).
revoke all on all functions in schema ledger_private from public, anon, authenticated, service_role;
revoke all on schema ledger_private from public, anon, authenticated, service_role;

-- 2. Row-level security on every table.
alter table public.creators       enable row level security;
alter table public.channels       enable row level security;
alter table public.budget_caps    enable row level security;
alter table public.cap_periods    enable row level security;
alter table public.reservations   enable row level security;
alter table public.ledger_entries enable row level security;
alter table public.cost_log       enable row level security;
alter table public.alerts         enable row level security;

-- 3. A creator reads its own rows only. No policy and no grant exists for insert, update or delete
-- by anon or authenticated, so both the privilege check and row-level security refuse them.
grant select on public.creators, public.channels, public.budget_caps, public.cap_periods,
                public.reservations, public.ledger_entries
  to authenticated;

-- (select auth.uid()) rather than auth.uid(): Supabase's advice, so it is evaluated once per
-- statement (evidence 2.9).
create policy creators_read_own on public.creators
  for select to authenticated
  using (user_id = (select auth.uid()));

create policy channels_read_own on public.channels
  for select to authenticated
  using (creator_id in (select id from public.creators where user_id = (select auth.uid())));

create policy budget_caps_read_own on public.budget_caps
  for select to authenticated
  using (creator_id in (select id from public.creators where user_id = (select auth.uid())));

create policy cap_periods_read_own on public.cap_periods
  for select to authenticated
  using (cap_id in (select c.id from public.budget_caps c
                      join public.creators cr on cr.id = c.creator_id
                     where cr.user_id = (select auth.uid())));

create policy reservations_read_own on public.reservations
  for select to authenticated
  using (creator_id in (select id from public.creators where user_id = (select auth.uid())));

create policy ledger_entries_read_own on public.ledger_entries
  for select to authenticated
  using (creator_id in (select id from public.creators where user_id = (select auth.uid())));

-- cost_log and alerts: no policy and no grant for anon or authenticated. The cost log is what
-- ViralFarm pays its providers, including costs it bears itself (screening, failed attempts); it is
-- internal, not the creator's spend (that is ledger_entries).

-- 4. service_role, for server code that uses it (the Data API with a secret key, evidence 1.9).
-- It needs no sequence privilege: an identity column's next value is taken without one. No DELETE,
-- TRUNCATE, REFERENCES or TRIGGER anywhere, and no UPDATE on the append-only tables.
grant select, insert, update on public.creators, public.channels, public.budget_caps,
                                 public.cap_periods, public.reservations
  to service_role;
grant select, insert on public.ledger_entries, public.cost_log, public.alerts to service_role;
grant select on public.cap_period_total_mismatches to service_role;
