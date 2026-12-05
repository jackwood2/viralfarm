-- REQ-PROD-38 as amended (decision 115), REQ-MON-15 (decisions 113, 120), REQ-MON-16 (decision 106). Additive: nothing
-- is dropped but two CHECK constraints, each re-created with the old list plus the new kinds, and one function replaced
-- by a version that keeps every earlier rule and adds the free credits.
--
--   creators.email_confirmed_at   when the server first saw the creator's email confirmed by Supabase Auth (the user's
--                                 `email_confirmed_at`). Set once; never changed or cleared afterwards (trigger).
--   credit_entries                two new kinds:
--                                   free_allowance  the first accounts' free allowance (REQ-MON-15): one per creator
--                                                   (unique index), positive, no project, no month. Spent after plan
--                                                   credits and before bought ones; never trimmed, never expired
--                                                   (lib/credits/buckets.ts and credits_read.due_unexpired below).
--                                   plan_change     an upgrade's grant (REQ-MON-16): the new plan's monthly credits as
--                                                   plan credits, with no billing month (one upgrade per paid invoice,
--                                                   keyed by it), so no month's turn is run or skipped by it.
--   free_allowance_grants         who received the free allowance, in order (seq 1, 2, ...): at most one row per creator,
--                                 the order unique. Team-only, append-only. The count is kept exact by lib/credits
--                                 (grantFreeAllowance takes one transaction-level advisory lock before counting; and the
--                                 unique seq refuses two grants in the same place should a writer skip it).
--   payments_grants               a new kind `plan_change` (an upgrade's paid invoice) and the column price_id: the
--                                 Stripe price a plan grant was paid at, so the plan paid for is known without asking
--                                 Stripe (REQ-MON-16: a downgrade waits for the end of the month already paid for).

create schema accounts_private;

-- ---------------------------------------------------------------------------------------------
-- The confirmation, as the server saw it
-- ---------------------------------------------------------------------------------------------
alter table public.creators add column email_confirmed_at timestamptz;

create function accounts_private.creators_confirmation_fixed() returns trigger
language plpgsql set search_path = '' as $$
begin
  if old.email_confirmed_at is not null and new.email_confirmed_at is distinct from old.email_confirmed_at then
    raise exception 'a creator''s email confirmation is fixed once recorded' using errcode = 'insufficient_privilege';
  end if;
  return new;
end;
$$;
create trigger creators_confirmation_fixed before update on public.creators
  for each row execute function accounts_private.creators_confirmation_fixed();

-- ---------------------------------------------------------------------------------------------
-- The two new kinds of credit entry
-- ---------------------------------------------------------------------------------------------
alter table public.credit_entries drop constraint credit_entries_kind_check;
alter table public.credit_entries add constraint credit_entries_kind_check check (kind in (
  'model', 'screening', 'voice', 'renderer', 'voice_return', 'refund', 'plan_grant', 'purchase', 'rollover_expiry',
  'purchase_expiry', 'free_allowance', 'plan_change'));

alter table public.credit_entries drop constraint credit_entries_shape;
alter table public.credit_entries add constraint credit_entries_shape check (coalesce(case
    when kind in ('model', 'screening', 'voice', 'renderer') then
      project_id is not null
      and provider_cost_usd_micros >= 0
      and credit_covers_usd_micros is not null and credits_per_usd is not null
      and -micro_credits = div(provider_cost_usd_micros::numeric * 1000000 + credit_covers_usd_micros - 1,
                               credit_covers_usd_micros)
      and billing_month is null and returns_entry_id is null and refund_by is null and refund_reason is null
      and expires_entry_id is null and rollover_cap_micro_credits is null and expires_after_months is null
    when kind = 'voice_return' then
      project_id is not null and micro_credits >= 0 and provider_cost_usd_micros <= 0
      and credit_covers_usd_micros is not null and credits_per_usd is not null
      and returns_entry_id is not null
      and billing_month is null and refund_by is null and refund_reason is null
      and expires_entry_id is null and rollover_cap_micro_credits is null and expires_after_months is null
    when kind = 'refund' then
      micro_credits > 0
      and length(btrim(refund_by)) > 0 and length(btrim(refund_reason)) > 0
      and provider_cost_usd_micros is null and credit_covers_usd_micros is null and credits_per_usd is null
      and billing_month is null and returns_entry_id is null
      and expires_entry_id is null and rollover_cap_micro_credits is null and expires_after_months is null
    when kind = 'plan_grant' then
      project_id is null and micro_credits >= 0 and billing_month is not null
      and provider_cost_usd_micros is null and credit_covers_usd_micros is null and credits_per_usd is null
      and returns_entry_id is null and refund_by is null and refund_reason is null
      and expires_entry_id is null and rollover_cap_micro_credits is null and expires_after_months is null
    when kind = 'purchase' then
      project_id is null and micro_credits > 0 and billing_month is null
      and provider_cost_usd_micros is null and credit_covers_usd_micros is null and credits_per_usd is null
      and returns_entry_id is null and refund_by is null and refund_reason is null
      and expires_entry_id is null and rollover_cap_micro_credits is null
    when kind = 'rollover_expiry' then
      project_id is null and micro_credits <= 0 and billing_month is not null
      and provider_cost_usd_micros is null and credit_covers_usd_micros is null and credits_per_usd is null
      and returns_entry_id is null and refund_by is null and refund_reason is null
      and expires_entry_id is null and rollover_cap_micro_credits is not null and expires_after_months is null
    when kind = 'purchase_expiry' then
      project_id is null and micro_credits <= 0 and expires_entry_id is not null
      and provider_cost_usd_micros is null and credit_covers_usd_micros is null and credits_per_usd is null
      and billing_month is null and returns_entry_id is null and refund_by is null and refund_reason is null
      and rollover_cap_micro_credits is null and expires_after_months is null
    when kind = 'free_allowance' then
      project_id is null and micro_credits > 0 and billing_month is null
      and provider_cost_usd_micros is null and credit_covers_usd_micros is null and credits_per_usd is null
      and returns_entry_id is null and refund_by is null and refund_reason is null
      and expires_entry_id is null and rollover_cap_micro_credits is null and expires_after_months is null
    when kind = 'plan_change' then
      project_id is null and micro_credits >= 0 and billing_month is null
      and provider_cost_usd_micros is null and credit_covers_usd_micros is null and credits_per_usd is null
      and returns_entry_id is null and refund_by is null and refund_reason is null
      and expires_entry_id is null and rollover_cap_micro_credits is null and expires_after_months is null
  end, false));

-- REQ-MON-15: at most one free allowance per account, whatever key a writer uses.
create unique index credit_entries_one_free_allowance on public.credit_entries (creator_id) where kind = 'free_allowance';

-- ---------------------------------------------------------------------------------------------
-- Who received the free allowance
-- ---------------------------------------------------------------------------------------------
create table public.free_allowance_grants (
  seq integer primary key check (seq >= 1),
  creator_id uuid not null unique references public.creators (id),
  credit_entry_id bigint not null unique references public.credit_entries (id),
  micro_credits bigint not null check (micro_credits > 0),
  granted_at timestamptz not null default now()
);

create function accounts_private.refuse_change() returns trigger
language plpgsql set search_path = '' as $$
begin
  raise exception '% on %.% refused: the record is append-only', tg_op, tg_table_schema, tg_table_name using errcode = 'insufficient_privilege';
end;
$$;
create trigger free_allowance_grants_no_change before update or delete on public.free_allowance_grants
  for each row execute function accounts_private.refuse_change();
create trigger free_allowance_grants_no_truncate before truncate on public.free_allowance_grants
  for each statement execute function accounts_private.refuse_change();

-- ---------------------------------------------------------------------------------------------
-- The free credits in the balance a creator's client reads (credit_balances): the port of lib/credits/buckets.ts
-- derive(), replaced with the free bucket. Every earlier rule is kept; added: a plan_change arrives as plan credits; a
-- free_allowance arrives as free credits; a charge draws plan credits, then free credits, then the oldest purchase; a
-- voice_return goes back to its purchase lots, then to the free credits its charge drew, then to plan credits; a
-- rollover_expiry draws plan credits, then (only if written by hand above them) purchases, never free credits.
-- ---------------------------------------------------------------------------------------------
create or replace function credits_read.due_unexpired(p_creator uuid, p_at timestamptz) returns bigint
language plpgsql stable set search_path = '' as $$
declare
  r record;
  plan bigint := 0;
  free bigint := 0;
  deficit bigint := 0;
  lot_id bigint[] := '{}';
  lot_exp timestamptz[] := '{}';
  lot_rem bigint[] := '{}';
  lot_done boolean[] := '{}';
  d_entry bigint[] := '{}';
  d_lot integer[] := '{}';
  d_amt bigint[] := '{}';
  f_entry bigint[] := '{}';
  f_amt bigint[] := '{}';
  nlots integer := 0;
  a bigint;
  x bigint;
  t bigint;
  rest bigint;
  i integer;
  total bigint := 0;
begin
  if not exists (select 1 from public.credit_entries p
                  where p.creator_id = p_creator and p.kind = 'purchase'
                    and credits_read.purchase_expires_at(p.created_at, coalesce(p.expires_after_months, 12)) <= p_at
                    and not exists (select 1 from public.credit_entries e where e.expires_entry_id = p.id)) then
    return 0;
  end if;
  for r in select e.id, e.kind, e.micro_credits, e.created_at, e.returns_entry_id, e.expires_entry_id, e.expires_after_months
             from public.credit_entries e where e.creator_id = p_creator order by e.id loop
    a := r.micro_credits;
    if r.kind in ('plan_grant', 'refund', 'plan_change') then
      t := least(deficit, a); deficit := deficit - t; plan := plan + (a - t);
    elsif r.kind = 'free_allowance' then
      t := least(deficit, a); deficit := deficit - t; free := free + (a - t);
    elsif r.kind = 'purchase' then
      t := least(deficit, a); deficit := deficit - t;
      nlots := nlots + 1;
      lot_id[nlots] := r.id;
      lot_exp[nlots] := credits_read.purchase_expires_at(r.created_at, coalesce(r.expires_after_months, 12));
      lot_rem[nlots] := a - t;
      lot_done[nlots] := false;
    elsif r.kind = 'voice_return' then
      t := least(deficit, a); deficit := deficit - t; rest := a - t;
      for i in 1 .. coalesce(array_length(d_entry, 1), 0) loop
        exit when rest = 0;
        continue when d_entry[i] <> r.returns_entry_id or lot_done[d_lot[i]] or lot_exp[d_lot[i]] <= r.created_at;
        t := least(d_amt[i], rest);
        lot_rem[d_lot[i]] := lot_rem[d_lot[i]] + t;
        rest := rest - t;
      end loop;
      i := array_position(f_entry, r.returns_entry_id);
      if i is not null then
        t := least(f_amt[i], rest); free := free + t; rest := rest - t;
      end if;
      plan := plan + rest;
    elsif r.kind = 'purchase_expiry' then
      x := -a;
      i := array_position(lot_id, r.expires_entry_id);
      if i is null then
        deficit := deficit + x;
      else
        t := least(lot_rem[i], x); lot_rem[i] := lot_rem[i] - t; deficit := deficit + (x - t); lot_done[i] := true;
      end if;
    elsif r.kind in ('rollover_expiry', 'model', 'screening', 'voice', 'renderer') then
      x := -a;
      t := least(plan, x); plan := plan - t; x := x - t;
      if r.kind <> 'rollover_expiry' then
        t := least(free, x); free := free - t; x := x - t;
        if r.kind = 'voice' then
          f_entry := f_entry || r.id; f_amt := f_amt || t;
        end if;
      end if;
      for i in 1 .. nlots loop
        exit when x = 0;
        continue when lot_done[i] or lot_rem[i] = 0 or lot_exp[i] <= r.created_at;
        t := least(lot_rem[i], x);
        lot_rem[i] := lot_rem[i] - t;
        x := x - t;
        if r.kind = 'voice' then
          d_entry := d_entry || r.id; d_lot := d_lot || i; d_amt := d_amt || t;
        end if;
      end loop;
      deficit := deficit + x;
    end if;
  end loop;
  for i in 1 .. nlots loop
    if not lot_done[i] and lot_exp[i] <= p_at then total := total + lot_rem[i]; end if;
  end loop;
  return total;
end;
$$;
-- create or replace keeps the function's grants (execute to authenticated and service_role, from the credits migration).

-- ---------------------------------------------------------------------------------------------
-- payments_grants: an upgrade's paid invoice, and the price each plan grant was paid at
-- ---------------------------------------------------------------------------------------------
alter table public.payments_grants drop constraint payments_grants_kind_check;
alter table public.payments_grants add constraint payments_grants_kind_check check (kind in ('plan_month', 'pack', 'plan_change'));
alter table public.payments_grants add column price_id text check (price_id is null or price_id ~ '^price_[A-Za-z0-9_]{1,200}$');

-- ---------------------------------------------------------------------------------------------
-- Grants: as the earlier migrations, everything taken from the API roles, then the minimum given back.
-- ---------------------------------------------------------------------------------------------
revoke all on table public.free_allowance_grants from anon, authenticated, service_role;
revoke all on all functions in schema accounts_private from public, anon, authenticated, service_role;
revoke all on schema accounts_private from public, anon, authenticated, service_role;
alter table public.free_allowance_grants enable row level security;
grant select, insert on public.free_allowance_grants to service_role;
