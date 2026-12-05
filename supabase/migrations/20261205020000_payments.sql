-- Payments through Stripe (lib/payments; docs/DECISIONS-PENDING.md 92; REQ-MON-02, 06, 07, 08, 12, 13).
--
-- What is here:
--   payments_customers      creator <-> Stripe customer, one each way.
--   payments_checkouts      every hosted payment page we opened: whose, what for, at what price. The webhook grants
--                           only for a page we opened, and reads what was bought from here and from our own settings,
--                           never from what the notice says about itself.
--   payments_subscriptions  the plan as Stripe last told us, refreshed from Stripe's API on every notice about it.
--   payments_events         every Stripe notice handled, by its id: a notice delivered again does nothing twice.
--   payments_grants         every credit grant a payment caused, unique by the payment (an invoice, or a one-off
--                           payment): written in the same transaction as the credits and the notice's record.
--   creator_plans           (view) what a creator may read about their own plan: status and renewal date.
--
-- Team-only: row-level security is on for every table and no API role but service_role has a grant on them. A creator
-- reads only the view's row of their own, without any Stripe id.

create table public.payments_customers (
  creator_id uuid primary key references public.creators (id),
  stripe_customer_id text not null unique check (stripe_customer_id like 'cus_%'),
  created_at timestamptz not null default now()
);

create table public.payments_checkouts (
  stripe_session_id text primary key check (stripe_session_id like 'cs_%'),
  creator_id uuid not null references public.creators (id),
  stripe_customer_id text not null references public.payments_customers (stripe_customer_id),
  kind text not null check (kind in ('plan', 'pack')),
  -- A pack's key in our settings (CREDIT_PACKS); null for the plan.
  pack_key text,
  price_id text not null,
  amount_cents bigint not null check (amount_cents > 0),
  currency text not null check (currency ~ '^[a-z]{3}$'),
  -- A pack: the number of credits our settings gave that pack when the page was opened.
  credits bigint check (credits is null or credits > 0),
  -- Whether the creator had an active plan when the page was opened (REQ-MON-13: a pack is sold only on a plan).
  had_paid_plan boolean not null,
  created_at timestamptz not null default now(),
  check ((kind = 'pack') = (pack_key is not null and credits is not null))
);
create index payments_checkouts_by_creator on public.payments_checkouts (creator_id);

create table public.payments_subscriptions (
  stripe_subscription_id text primary key check (stripe_subscription_id like 'sub_%'),
  creator_id uuid not null references public.creators (id),
  stripe_customer_id text not null references public.payments_customers (stripe_customer_id),
  -- Stripe's status: incomplete, incomplete_expired, trialing, active, past_due, canceled, unpaid, paused.
  status text not null,
  price_id text,
  current_period_end timestamptz,
  cancel_at_period_end boolean not null default false,
  canceled_at timestamptz,
  -- When our copy was fetched from Stripe's API. A copy fetched earlier never overwrites one fetched later, so two
  -- notices handled at once leave the later state.
  fetched_at timestamptz not null,
  created_at timestamptz not null default now()
);
create index payments_subscriptions_by_creator on public.payments_subscriptions (creator_id);

create table public.payments_events (
  event_id text primary key check (event_id like 'evt_%'),
  type text not null,
  livemode boolean not null,
  -- What handling it did: granted, awaiting_payment, recorded, alerted, ignored, refused_livemode, ... (lib/payments).
  outcome text not null,
  creator_id uuid references public.creators (id),
  detail jsonb not null default '{}'::jsonb,
  handled_at timestamptz not null default now()
);

create table public.payments_grants (
  id bigint generated always as identity primary key,
  kind text not null check (kind in ('plan_month', 'pack')),
  creator_id uuid not null references public.creators (id),
  -- The payment that caused it: an invoice id (in_...) for a plan month, a payment id (pi_...) for a pack.
  source_id text not null unique,
  -- Checked at commit: the event's own record is written last, in the same transaction as the grant.
  event_id text not null references public.payments_events (event_id) deferrable initially deferred,
  billing_month text check (billing_month is null or billing_month ~ '^\d{4}-(0[1-9]|1[0-2])$'),
  credit_entry_id bigint not null references public.credit_entries (id),
  created_at timestamptz not null default now(),
  check ((kind = 'plan_month') = (billing_month is not null))
);
-- One plan month per creator, whatever invoice paid it (a second subscription's invoice for a month already started is
-- raised to the team, not granted: lib/payments).
create unique index payments_grants_one_plan_month on public.payments_grants (creator_id, billing_month) where kind = 'plan_month';

-- The record of what was handled and granted is append-only, like the credit entries. The trigger function lives in a
-- private schema closed to every API role (the credits and projects migrations' convention): nothing in `public` is a
-- function, and no API role may execute it or use the schema.
create schema payments_private;

create function payments_private.refuse_change() returns trigger
language plpgsql as $$
begin
  raise exception 'payments_events and payments_grants are append-only (%)', tg_op using errcode = 'insufficient_privilege';
end;
$$;
create trigger payments_events_append_only before update or delete on public.payments_events
  for each row execute function payments_private.refuse_change();
create trigger payments_events_no_truncate before truncate on public.payments_events
  for each statement execute function payments_private.refuse_change();
create trigger payments_grants_append_only before update or delete on public.payments_grants
  for each row execute function payments_private.refuse_change();
create trigger payments_grants_no_truncate before truncate on public.payments_grants
  for each statement execute function payments_private.refuse_change();

-- What a creator may read about their plan, for a future page: no Stripe id. security_invoker, so the reader's own
-- grants and row-level security apply.
create view public.creator_plans with (security_invoker = true) as
select s.creator_id,
       s.status,
       s.current_period_end as renews_at,
       s.cancel_at_period_end
  from public.payments_subscriptions s;

-- ---------------------------------------------------------------------------------------------
-- Grants and row-level security, as in the credits migration: take everything from the API roles (a Supabase
-- project's default privileges may grant some on new objects), then grant back the minimum.
-- ---------------------------------------------------------------------------------------------
revoke all on table public.payments_customers, public.payments_checkouts, public.payments_subscriptions,
                    public.payments_events, public.payments_grants, public.creator_plans
  from anon, authenticated, service_role;
revoke all on sequence public.payments_grants_id_seq from anon, authenticated, service_role;
revoke all on all functions in schema payments_private from public, anon, authenticated, service_role;
revoke all on schema payments_private from public, anon, authenticated, service_role;

alter table public.payments_customers     enable row level security;
alter table public.payments_checkouts     enable row level security;
alter table public.payments_subscriptions enable row level security;
alter table public.payments_events        enable row level security;
alter table public.payments_grants        enable row level security;

-- A creator: their own plan's status, renewal date and whether it ends at the period's end. Column grants, so the
-- Stripe ids, the customer and the times of our copies stay unreadable.
grant select (creator_id, status, current_period_end, cancel_at_period_end) on public.payments_subscriptions to authenticated;
create policy payments_subscriptions_read_own on public.payments_subscriptions
  for select to authenticated
  using (creator_id in (select id from public.creators where user_id = (select auth.uid())));
grant select on public.creator_plans to authenticated;

-- The server (service_role): what lib/payments does. Events and grants: read and append only.
grant select, insert on public.payments_customers to service_role;
grant select, insert on public.payments_checkouts to service_role;
grant select, insert, update on public.payments_subscriptions to service_role;
grant select, insert on public.payments_events to service_role;
grant select, insert on public.payments_grants to service_role;
grant select on public.creator_plans to service_role;
