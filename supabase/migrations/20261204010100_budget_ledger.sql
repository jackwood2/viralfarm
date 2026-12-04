-- The budget ledger: cap records, the per-month counters, reservations, ledger entries, the
-- internal cost log and alerts (REQ-TECH-15 to 29). Row-level security is in the next migration
-- (REQ-TECH-30). Design and sources: docs/research/ledger-patterns.md. Where that note and the
-- requirement rows differ, the rows were built (reservations belong to the job and stage and do
-- not expire on a worker's heartbeat: REQ-TECH-23, 26).
--
-- Money: credits are whole numbers in bigint; provider costs are whole millionths of a dollar in
-- bigint. No column here is a floating-point type (REQ-TECH-20).
-- Periods: a budget period is a calendar month in UTC, stored as the date of its first day
-- (REQ-PROD-42). The code computes it as date_trunc('month', <instant> at time zone 'UTC')::date,
-- never from the session's TimeZone (ledger-patterns.md, section 6).
--
-- The trigger functions live in their own schema, ledger_private, not in public: public is the schema
-- Supabase's Data API exposes and the one its default privileges cover (docs/evidence/supabase.md,
-- 3.1, 3.5, 4.8). The RLS migration takes every privilege on that schema and its functions away from
-- anon, authenticated and service_role. Triggers still fire: Postgres checks EXECUTE on a trigger
-- function when the trigger is created, not each time it fires.
--
-- Guards that must hold whoever connects are triggers, not grants: the server will most likely connect
-- as `postgres`, which owns these tables and so is not limited by grants or row-level security
-- (docs/evidence/supabase.md, 1.11, 1.12, A16). A table owner can still drop or disable a trigger; that
-- is a deliberate migration, not something application code does by accident.
create schema ledger_private;

-- ---------------------------------------------------------------------------------------------
-- Cap records (REQ-TECH-15). Exactly two per channel, one per kind, created with the channel.
-- ---------------------------------------------------------------------------------------------
create table public.budget_caps (
  id uuid primary key default gen_random_uuid(),
  creator_id uuid not null,
  channel_id uuid not null,
  kind text not null check (kind in ('manual', 'autopilot')),
  cap_credits bigint not null default 0 check (cap_credits >= 0),
  updated_at timestamptz not null default now(),
  unique (channel_id, kind),
  -- Target for the composite foreign keys below: a reservation or entry names a cap, and the
  -- creator and channel it carries must be that cap's.
  unique (id, creator_id, channel_id),
  foreign key (channel_id, creator_id) references public.channels (id, creator_id) on delete cascade
);

create index budget_caps_by_creator on public.budget_caps (creator_id);

-- Both cap records come into being with the channel, at 0 credits, so no code path can create a
-- channel with one cap or none. The manual cap is then set by the channel's creation (REQ-PROD-12)
-- through the allowance check (REQ-TECH-29); autopilot's stays 0 until set (REQ-TECH-15).
create function ledger_private.channels_create_cap_records() returns trigger
language plpgsql set search_path = '' as $$
begin
  insert into public.budget_caps (creator_id, channel_id, kind)
  values (new.creator_id, new.id, 'manual'), (new.creator_id, new.id, 'autopilot');
  return new;
end;
$$;

create trigger channels_create_cap_records
  after insert on public.channels
  for each row execute function ledger_private.channels_create_cap_records();

-- ---------------------------------------------------------------------------------------------
-- Per-cap, per-month counters. A running total kept for speed and for the atomic reserve: the
-- reserve is one conditional UPDATE on this row (ledger-patterns.md, 4b), so two reservations on
-- one cap can never both be granted from budget only one fits (REQ-TECH-19). The truth is still
-- the entries and the reservations: cap_period_total_mismatches (below) proves the two agree
-- (REQ-TECH-28). The cap itself is not copied here, because lowering a cap below what is already
-- spent is allowed (REQ-PROD-14), so "spent + reserved <= cap" cannot be a CHECK on this row.
-- ---------------------------------------------------------------------------------------------
create table public.cap_periods (
  cap_id uuid not null references public.budget_caps (id) on delete cascade,
  period_start date not null check (extract(day from period_start) = 1),
  spent_credits bigint not null default 0 check (spent_credits >= 0),
  reserved_credits bigint not null default 0 check (reserved_credits >= 0),
  primary key (cap_id, period_start)
);

-- ---------------------------------------------------------------------------------------------
-- Reservations (REQ-TECH-18). The "pending" kind of record: its state may move once, from open to
-- settled or released, and nothing else about it ever changes.
-- ---------------------------------------------------------------------------------------------
create table public.reservations (
  id bigint generated always as identity primary key,
  -- REQ-TECH-22: unique, so reserving twice with one key cannot make two reservations.
  operation_key text not null unique,
  cap_id uuid not null,
  creator_id uuid not null,
  channel_id uuid not null,
  period_start date not null,
  -- A job is referenced by id and stage name only: the jobs table is another migration's.
  job_id uuid,
  stage text,
  credits bigint not null check (credits > 0),
  state text not null default 'open' check (state in ('open', 'settled', 'released')),
  opened_at timestamptz not null default now(),
  closed_at timestamptz,
  check ((job_id is null) = (stage is null)),
  check ((state = 'open') = (closed_at is null)),
  foreign key (cap_id, creator_id, channel_id) references public.budget_caps (id, creator_id, channel_id),
  foreign key (cap_id, period_start) references public.cap_periods (cap_id, period_start)
);

-- REQ-TECH-23: a stage's reservation belongs to the job and stage, so there is one per stage.
create unique index reservations_one_per_job_stage on public.reservations (job_id, stage)
  where job_id is not null;
-- The backstop sweep (REQ-TECH-26) looks for old open reservations.
create index reservations_open_by_age on public.reservations (opened_at) where state = 'open';
create index reservations_open_by_cap on public.reservations (cap_id, period_start) where state = 'open';

create function ledger_private.reservations_guard_update() returns trigger
language plpgsql set search_path = '' as $$
begin
  if old.state <> 'open' then
    raise exception 'reservation % is already %; a closed reservation never changes', old.id, old.state
      using errcode = 'check_violation';
  end if;
  if new.state = 'open' then
    raise exception 'reservation %: the only change allowed is closing it (settled or released)', old.id
      using errcode = 'check_violation';
  end if;
  if row (new.id, new.operation_key, new.cap_id, new.creator_id, new.channel_id, new.period_start,
          new.job_id, new.stage, new.credits, new.opened_at)
     is distinct from
     row (old.id, old.operation_key, old.cap_id, old.creator_id, old.channel_id, old.period_start,
          old.job_id, old.stage, old.credits, old.opened_at) then
    raise exception 'reservation %: only its state and closed_at may change', old.id
      using errcode = 'check_violation';
  end if;
  return new;
end;
$$;

create trigger reservations_guard_update
  before update on public.reservations
  for each row execute function ledger_private.reservations_guard_update();

-- A reservation is history once closed and a hold on budget while open: deleting one would leave the
-- period counters disagreeing with the reservations (REQ-TECH-28). Nothing deletes reservations.
create function ledger_private.refuse_delete_or_truncate() returns trigger
language plpgsql set search_path = '' as $$
begin
  raise exception '% on %.% refused: this table keeps the ledger''s history and is never changed or emptied', tg_op, tg_table_schema, tg_table_name
    using errcode = 'insufficient_privilege';
end;
$$;

create trigger reservations_no_delete
  before delete on public.reservations
  for each row execute function ledger_private.refuse_delete_or_truncate();

create trigger reservations_no_truncate
  before truncate on public.reservations
  for each statement execute function ledger_private.refuse_delete_or_truncate();

-- ---------------------------------------------------------------------------------------------
-- Ledger entries (REQ-TECH-16, 17). Append-only: the database refuses UPDATE, DELETE and
-- TRUNCATE. Spend that must be taken back is taken back by a 'release' entry of the opposite sign
-- that names the entry it offsets.
-- ---------------------------------------------------------------------------------------------
create table public.ledger_entries (
  id bigint generated always as identity primary key,
  cap_id uuid not null,
  creator_id uuid not null,
  channel_id uuid not null,
  job_id uuid,
  stage text,
  operation_key text not null,
  kind text not null check (kind in ('spend', 'release')),
  credits bigint not null,
  -- What the provider actually charged, in millionths of a dollar. On a 'release' entry it is the
  -- negative of the offset entry's, so the ledger's column sums to what the creators were charged.
  provider_cost_micros bigint not null,
  period_start date not null check (extract(day from period_start) = 1),
  offsets_entry_id bigint references public.ledger_entries (id),
  reservation_id bigint references public.reservations (id),
  created_at timestamptz not null default now(),
  check ((job_id is null) = (stage is null)),
  check (
    (kind = 'spend' and credits >= 0 and provider_cost_micros >= 0
       and offsets_entry_id is null and reservation_id is not null)
    or
    (kind = 'release' and credits <= 0 and provider_cost_micros <= 0
       and offsets_entry_id is not null and reservation_id is null)
  ),
  foreign key (cap_id, creator_id, channel_id) references public.budget_caps (id, creator_id, channel_id),
  foreign key (cap_id, period_start) references public.cap_periods (cap_id, period_start)
);

-- REQ-TECH-22: an operation key is unique among spend entries, so one operation is charged once.
create unique index ledger_entries_one_spend_per_key on public.ledger_entries (operation_key)
  where kind = 'spend';
-- One spend per reservation, whatever key a caller passes.
create unique index ledger_entries_one_spend_per_reservation on public.ledger_entries (reservation_id)
  where kind = 'spend';
-- A spend entry is offset at most once, so a repeated refund cannot take back more than was spent.
create unique index ledger_entries_one_release_per_entry on public.ledger_entries (offsets_entry_id)
  where kind = 'release';
create index ledger_entries_by_cap_period on public.ledger_entries (cap_id, period_start);
create index ledger_entries_by_job on public.ledger_entries (job_id) where job_id is not null;

create function ledger_private.ledger_entries_refuse_change() returns trigger
language plpgsql set search_path = '' as $$
begin
  raise exception 'ledger_entries is append-only: % refused; take spend back with a new release entry', tg_op
    using errcode = 'insufficient_privilege';
end;
$$;

create trigger ledger_entries_no_update_or_delete
  before update or delete on public.ledger_entries
  for each row execute function ledger_private.ledger_entries_refuse_change();

create trigger ledger_entries_no_truncate
  before truncate on public.ledger_entries
  for each statement execute function ledger_private.ledger_entries_refuse_change();

-- A release entry must exactly mirror the spend entry it offsets: same cap, creator, channel,
-- job, stage and period, and the opposite credits and cost. A CHECK cannot read another row, so a
-- trigger does it.
create function ledger_private.ledger_entries_check_release() returns trigger
language plpgsql set search_path = '' as $$
declare
  s public.ledger_entries%rowtype;
begin
  if new.kind <> 'release' then
    return new;
  end if;
  select * into s from public.ledger_entries where id = new.offsets_entry_id;
  if not found or s.kind <> 'spend' then
    raise exception 'a release entry must offset a spend entry (got %)', new.offsets_entry_id
      using errcode = 'check_violation';
  end if;
  if row (new.cap_id, new.creator_id, new.channel_id, new.job_id, new.stage, new.period_start,
          new.credits, new.provider_cost_micros)
     is distinct from
     row (s.cap_id, s.creator_id, s.channel_id, s.job_id, s.stage, s.period_start,
          -s.credits, -s.provider_cost_micros) then
    raise exception 'release entry does not mirror spend entry %', s.id
      using errcode = 'check_violation';
  end if;
  return new;
end;
$$;

create trigger ledger_entries_check_release
  before insert on public.ledger_entries
  for each row execute function ledger_private.ledger_entries_check_release();

-- ---------------------------------------------------------------------------------------------
-- The internal cost log (REQ-TECH-24): every provider call's actual cost, whoever bears it.
-- Screening, failed attempts and reruns appear only here. Never read by a cap check.
-- ---------------------------------------------------------------------------------------------
create table public.cost_log (
  id bigint generated always as identity primary key,
  job_id uuid,
  stage text,
  attempt integer check (attempt >= 1),
  operation_key text,
  provider text not null check (provider <> ''),
  unit text not null check (unit <> ''),
  units_used bigint not null check (units_used >= 0),
  cost_micros bigint not null check (cost_micros >= 0),
  borne_by text not null check (borne_by in ('cap', 'viralfarm')),
  -- The caller's identity for one provider call (an attempt number, a request id). With it, the same
  -- call reported twice is logged once, and a different call on the same operation is logged again:
  -- that is how a repeated settle is told from a second real run (REQ-TECH-22 with REQ-TECH-24).
  call_id text check (call_id <> ''),
  created_at timestamptz not null default now()
);

create index cost_log_by_job on public.cost_log (job_id) where job_id is not null;
create unique index cost_log_one_row_per_call on public.cost_log (operation_key, call_id) nulls not distinct
  where call_id is not null;

-- ---------------------------------------------------------------------------------------------
-- Alerts for the team (REQ-TECH-21, 26). How the team is told about a row is not decided.
-- ---------------------------------------------------------------------------------------------
create table public.alerts (
  id bigint generated always as identity primary key,
  kind text not null check (kind <> ''),
  job_id uuid,
  operation_key text,
  detail jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

-- The cost log and the alerts are records of what happened: append-only, like the ledger.
create trigger cost_log_no_update_or_delete
  before update or delete on public.cost_log
  for each row execute function ledger_private.refuse_delete_or_truncate();
create trigger cost_log_no_truncate
  before truncate on public.cost_log
  for each statement execute function ledger_private.refuse_delete_or_truncate();
create trigger alerts_no_update_or_delete
  before update or delete on public.alerts
  for each row execute function ledger_private.refuse_delete_or_truncate();
create trigger alerts_no_truncate
  before truncate on public.alerts
  for each statement execute function ledger_private.refuse_delete_or_truncate();

-- ---------------------------------------------------------------------------------------------
-- REQ-TECH-28: rows where a stored counter differs from what the entries and open reservations
-- add up to. Must always be empty. security_invoker so a reader's own permissions apply.
-- ---------------------------------------------------------------------------------------------
create view public.cap_period_total_mismatches with (security_invoker = true) as
select p.cap_id,
       p.period_start,
       p.spent_credits,
       coalesce(e.total, 0)::bigint as entries_credits,
       p.reserved_credits,
       coalesce(r.total, 0)::bigint as open_reserved_credits
  from public.cap_periods p
  left join (select cap_id, period_start, sum(credits) as total
               from public.ledger_entries group by cap_id, period_start) e
         using (cap_id, period_start)
  left join (select cap_id, period_start, sum(credits) as total
               from public.reservations where state = 'open' group by cap_id, period_start) r
         using (cap_id, period_start)
 where p.spent_credits <> coalesce(e.total, 0)
    or p.reserved_credits <> coalesce(r.total, 0);
