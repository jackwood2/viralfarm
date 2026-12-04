-- The credit balance (v1.4-proposed: REQ-PROD-57 to 64, REQ-MON-12 to 14, REQ-TECH-77), used by
-- lib/credits. Built beside the old reservation ledger (budget_caps, reservations, ledger_entries,
-- cost_log), which this migration does not touch and lib/credits does not read.
--
-- One balance per creator, kept as an append-only table of entries; the balance IS the sum of a
-- creator's entries (no stored total that could drift from it).
--
-- Units. Every amount is a whole number in bigint; no column is a floating-point or numeric type:
--   micro_credits              millionths of a credit, signed: negative takes from the balance,
--                              positive adds to it (REQ-PROD-59: exact, no rounding to whole credits)
--   provider_cost_usd_micros   millionths of a dollar the provider was paid (charges), or minus that
--                              (a voice_return); null for an entry that is not a provider cost
--   credit_covers_usd_micros   CREDIT_COVERS_USD_MICROS when the entry was made: the provider cost one
--                              credit covers, in millionths of a dollar (REQ-PROD-60)
--   credits_per_usd            CREDITS_PER_USD when the entry was made: what a credit sells for, as
--                              credits per dollar (REQ-MON-12). Kept so a margin report never depends
--                              on today's settings (REQ-TECH-77)
--
-- The kinds are a closed list:
--   charges (take from the balance; each names its project, records cost and both rates):
--     model, screening   charged after the reply is read; never refused for lack of balance
--     voice, renderer    charged before the step starts; refused unless the balance covers them
--   voice_return     a voice charge given back after every try failed: one per voice charge, its
--                    exact mirror (same project and rates, opposite credits and cost)
--   refund           credits given back by the team, recording who and why (REQ-PROD-64)
--   plan_grant       the month's PLAN_MONTHLY_CREDITS or FREE_TIER_CREDITS; one per creator and month
--   purchase         extra credits bought (REQ-MON-13)
--   rollover_expiry  credits that do not carry over at the month's turn (REQ-MON-14); one per creator
--                    and month, of zero credits when nothing expires, so the month is marked as turned
--
-- Concurrency. Every insert takes a row lock on the creator's credit_accounts row first (the trigger
-- below creates the row the first time). So inserts for one creator are serialized, and a check made
-- under that lock (does the balance cover this voice call?) cannot be overtaken by another insert.
-- The trigger makes the cover check itself, so it holds for every writer, not only lib/credits.
--
-- Guards that must hold for whoever connects are triggers, as in the earlier migrations: the server
-- most likely connects as the tables' owner, which grants and row-level security do not limit.
-- Row-level security and grants for the Data API's roles are at the end of this file.

create schema credits_private;

-- ---------------------------------------------------------------------------------------------
-- The lock row, one per creator. Holds nothing but the creator's id.
-- ---------------------------------------------------------------------------------------------
create table public.credit_accounts (
  creator_id uuid primary key references public.creators (id),
  created_at timestamptz not null default now()
);

-- ---------------------------------------------------------------------------------------------
-- Entries.
-- ---------------------------------------------------------------------------------------------
create table public.credit_entries (
  id bigint generated always as identity primary key,
  creator_id uuid not null references public.creators (id),
  -- REQ-TECH-77: every entry names its project. Null only for an entry that has none: a grant, a
  -- purchase, an expiry, or a refund the team gives for no one project. No projects table exists yet,
  -- so this is not a foreign key.
  project_id uuid,
  kind text not null check (kind in ('model', 'screening', 'voice', 'renderer', 'voice_return',
                                     'refund', 'plan_grant', 'purchase', 'rollover_expiry')),
  micro_credits bigint not null,
  provider_cost_usd_micros bigint,
  credit_covers_usd_micros bigint check (credit_covers_usd_micros > 0),
  credits_per_usd bigint check (credits_per_usd > 0),
  idempotency_key text not null unique check (idempotency_key <> '' and length(idempotency_key) <= 200),
  -- The billing month a grant or an expiry belongs to, as YYYY-MM.
  billing_month text check (billing_month ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'),
  -- A voice_return names the voice charge it gives back; unique, so one return per charge.
  returns_entry_id bigint unique references public.credit_entries (id),
  refund_by text check (length(refund_by) <= 200),
  refund_reason text check (length(refund_reason) <= 2000),
  created_at timestamptz not null default now(),

  -- The shape of each kind. Wrapped in coalesce: a CHECK whose expression is null passes, and a
  -- comparison with a null column is null.
  constraint credit_entries_shape check (coalesce(case
    when kind in ('model', 'screening', 'voice', 'renderer') then
      project_id is not null
      and provider_cost_usd_micros >= 0
      and credit_covers_usd_micros is not null and credits_per_usd is not null
      -- REQ-PROD-60: the credits are the cost converted at the rate recorded, rounded up to the
      -- millionth of a credit: ceil(cost * 1,000,000 / rate), in exact integer arithmetic.
      and -micro_credits = div(provider_cost_usd_micros::numeric * 1000000 + credit_covers_usd_micros - 1,
                               credit_covers_usd_micros)
      and billing_month is null and returns_entry_id is null and refund_by is null and refund_reason is null
    when kind = 'voice_return' then
      project_id is not null and micro_credits >= 0 and provider_cost_usd_micros <= 0
      and credit_covers_usd_micros is not null and credits_per_usd is not null
      and returns_entry_id is not null
      and billing_month is null and refund_by is null and refund_reason is null
    when kind = 'refund' then
      micro_credits > 0
      and length(btrim(refund_by)) > 0 and length(btrim(refund_reason)) > 0
      and provider_cost_usd_micros is null and credit_covers_usd_micros is null and credits_per_usd is null
      and billing_month is null and returns_entry_id is null
    when kind = 'plan_grant' then
      project_id is null and micro_credits >= 0 and billing_month is not null
      and provider_cost_usd_micros is null and credit_covers_usd_micros is null and credits_per_usd is null
      and returns_entry_id is null and refund_by is null and refund_reason is null
    when kind = 'purchase' then
      project_id is null and micro_credits > 0 and billing_month is null
      and provider_cost_usd_micros is null and credit_covers_usd_micros is null and credits_per_usd is null
      and returns_entry_id is null and refund_by is null and refund_reason is null
    when kind = 'rollover_expiry' then
      project_id is null and micro_credits <= 0 and billing_month is not null
      and provider_cost_usd_micros is null and credit_covers_usd_micros is null and credits_per_usd is null
      and returns_entry_id is null and refund_by is null and refund_reason is null
  end, false))
);

create index credit_entries_by_creator on public.credit_entries (creator_id);
create index credit_entries_by_project on public.credit_entries (project_id) where project_id is not null;
-- One grant and one turn of the month per creator and month, whatever key a writer uses.
create unique index credit_entries_one_grant_a_month on public.credit_entries (creator_id, billing_month) where kind = 'plan_grant';
create unique index credit_entries_one_rollover_a_month on public.credit_entries (creator_id, billing_month) where kind = 'rollover_expiry';

-- Before each insert: take the creator's lock; check the cover of an upfront charge; check that a
-- voice_return mirrors its charge. Not SECURITY DEFINER (as no trigger function in the earlier
-- migrations is): it runs as the writer, so service_role is granted what taking the lock needs on
-- credit_accounts (below), and that table's own triggers refuse any change to its rows.
create function credits_private.credit_entries_guard_insert() returns trigger
language plpgsql set search_path = '' as $$
declare
  bal bigint;
  orig public.credit_entries%rowtype;
begin
  new.created_at := now();

  insert into public.credit_accounts (creator_id) values (new.creator_id) on conflict do nothing;
  perform 1 from public.credit_accounts where creator_id = new.creator_id for update;

  -- REQ-PROD-62: a step priced beforehand is not started unless the balance covers it. Under the lock
  -- just taken, and in a new snapshot, so every earlier committed entry of this creator is counted.
  if new.kind in ('voice', 'renderer') then
    select coalesce(sum(micro_credits), 0) into bal from public.credit_entries where creator_id = new.creator_id;
    if bal + new.micro_credits < 0 then
      raise exception 'balance of % millionths of a credit does not cover % for %', bal, -new.micro_credits, new.kind
        using errcode = 'check_violation', detail = 'balance_does_not_cover';
    end if;
  end if;

  if new.kind = 'voice_return' then
    select * into orig from public.credit_entries where id = new.returns_entry_id;
    if not found or orig.kind <> 'voice' then
      raise exception 'a voice_return must name a voice charge (got %)', new.returns_entry_id
        using errcode = 'check_violation';
    end if;
    if row (new.creator_id, new.project_id, new.micro_credits, new.provider_cost_usd_micros,
            new.credit_covers_usd_micros, new.credits_per_usd)
       is distinct from
       row (orig.creator_id, orig.project_id, -orig.micro_credits, -orig.provider_cost_usd_micros,
            orig.credit_covers_usd_micros, orig.credits_per_usd) then
      raise exception 'voice_return does not mirror voice charge %', orig.id
        using errcode = 'check_violation';
    end if;
  end if;

  return new;
end;
$$;

create trigger credit_entries_guard_insert
  before insert on public.credit_entries
  for each row execute function credits_private.credit_entries_guard_insert();

-- Append-only, for every connection, the owner included.
create function credits_private.refuse_change() returns trigger
language plpgsql set search_path = '' as $$
begin
  raise exception '% on %.% refused: credit entries are append-only; correct one with a new entry', tg_op, tg_table_schema, tg_table_name
    using errcode = 'insufficient_privilege';
end;
$$;

create trigger credit_entries_no_update_or_delete
  before update or delete on public.credit_entries
  for each row execute function credits_private.refuse_change();
create trigger credit_entries_no_truncate
  before truncate on public.credit_entries
  for each statement execute function credits_private.refuse_change();

-- The lock rows hold nothing to change; a row lock (SELECT ... FOR UPDATE) fires no trigger.
create trigger credit_accounts_no_update_or_delete
  before update or delete on public.credit_accounts
  for each row execute function credits_private.refuse_change();
create trigger credit_accounts_no_truncate
  before truncate on public.credit_accounts
  for each statement execute function credits_private.refuse_change();

-- Each creator's balance, as the sum of their entries. security_invoker, so a reader's own
-- permissions and row-level security apply.
create view public.credit_balances with (security_invoker = true) as
select creator_id, sum(micro_credits)::bigint as micro_credits
  from public.credit_entries
 group by creator_id;

-- ---------------------------------------------------------------------------------------------
-- Grants and row-level security, in the style of 20261204010200_budget_ledger_rls.sql: first take
-- every privilege from anon, authenticated and service_role (a Supabase project's default privileges
-- grant some or all of them on new objects, docs/evidence/supabase.md 3.1 to 3.12), then grant back
-- the minimum.
-- ---------------------------------------------------------------------------------------------
revoke all on table public.credit_entries, public.credit_accounts, public.credit_balances
  from anon, authenticated, service_role;
revoke all on sequence public.credit_entries_id_seq from anon, authenticated, service_role;
revoke all on all functions in schema credits_private from public, anon, authenticated, service_role;
revoke all on schema credits_private from public, anon, authenticated, service_role;

alter table public.credit_entries  enable row level security;
alter table public.credit_accounts enable row level security;

-- A creator reads their own entries' credits, by COLUMN grant: not the provider cost, not either rate
-- (from which the margin could be worked out), not who in the team gave a refund, not the key. So a
-- creator's `select *` is refused; they name the columns below. No policy or grant exists for insert,
-- update or delete by anon or authenticated.
grant select (id, creator_id, project_id, kind, micro_credits, billing_month, returns_entry_id,
              refund_reason, created_at)
  on public.credit_entries to authenticated;

create policy credit_entries_read_own on public.credit_entries
  for select to authenticated
  using (creator_id in (select id from public.creators where user_id = (select auth.uid())));

grant select on public.credit_balances to authenticated;

-- service_role, for server code that uses the Data API with a secret key: read and append only. No
-- UPDATE, DELETE, TRUNCATE, REFERENCES or TRIGGER on the entries. On credit_accounts, what the insert
-- trigger needs when service_role writes an entry: INSERT (the first lock row) and UPDATE, which
-- Postgres requires for SELECT ... FOR UPDATE; an actual UPDATE is refused by the trigger above.
grant select, insert on public.credit_entries to service_role;
grant select on public.credit_balances to service_role;
grant select, insert, update on public.credit_accounts to service_role;
