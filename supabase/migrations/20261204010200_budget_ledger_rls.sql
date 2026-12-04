-- REQ-TECH-30: only server-side code writes to the ledger, the reservations, the cap records or the
-- cost log. A request made with a creator's own session (Supabase's `authenticated` role, the user
-- in auth.uid()) cannot insert, change or delete a row in any of them, and reads only its own.
--
-- Written the way Supabase expects: auth.uid(), the anon / authenticated / service_role roles.
-- Plain Postgres has none of these; the tests create them with tests/sql/supabase-shim.sql before
-- applying the migrations. service_role has BYPASSRLS on Supabase, so policies are for the other
-- two roles; the grants below still limit what service_role may do (no UPDATE or DELETE on the
-- ledger, on top of the append-only triggers).

-- Supabase grants anon and authenticated everything on new tables in public by default; take that
-- away first, then give back only reads.
revoke all on public.creators, public.channels, public.budget_caps, public.cap_periods,
              public.reservations, public.ledger_entries, public.cost_log, public.alerts,
              public.cap_period_total_mismatches
  from anon, authenticated;

alter table public.creators       enable row level security;
alter table public.channels       enable row level security;
alter table public.budget_caps    enable row level security;
alter table public.cap_periods    enable row level security;
alter table public.reservations   enable row level security;
alter table public.ledger_entries enable row level security;
alter table public.cost_log       enable row level security;
alter table public.alerts         enable row level security;

-- A creator reads its own rows only. No policy and no grant exists for insert, update or delete
-- by anon or authenticated, so both the privilege check and row-level security refuse them.
grant select on public.creators, public.channels, public.budget_caps, public.cap_periods,
                public.reservations, public.ledger_entries
  to authenticated;

-- (select auth.uid()) rather than auth.uid(): Supabase's advice, so it is evaluated once per query.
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

-- cost_log and alerts: no policy for anon or authenticated at all. The cost log is what ViralFarm
-- pays its providers, including costs it bears itself (screening, failed attempts); it is internal,
-- not the creator's spend (that is ledger_entries). With RLS on and no policy, a creator reads none.

-- Server-side code. On Supabase it connects as service_role (or the postgres owner).
grant select, insert, update on public.creators, public.channels, public.budget_caps,
                                 public.cap_periods, public.reservations
  to service_role;
grant select, insert on public.ledger_entries, public.cost_log, public.alerts to service_role;
grant select on public.cap_period_total_mismatches to service_role;
grant usage, select on sequence public.reservations_id_seq, public.ledger_entries_id_seq,
                                public.cost_log_id_seq, public.alerts_id_seq
  to service_role;
