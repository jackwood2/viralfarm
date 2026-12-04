-- The minimum of creators and channels that the budget ledger (REQ-TECH-15 to 30) needs to exist.
--
-- Only what the ledger's rows point at is here: an id, the owner, and the one fact REQ-MON-11's
-- allowance check reads (whether the creator has an active plan). The account and channel
-- requirements (REQ-PROD-02, REQ-PROD-12 to 15, REQ-PROD-38) will extend these two tables with
-- their own migrations: the channel's name, niche and per-creator uniqueness, the link to Supabase
-- Auth's users, and so on. Do not read this file as the design of either table.

create table public.creators (
  id uuid primary key default gen_random_uuid(),
  -- The Supabase Auth user who owns this account, compared with auth.uid() by the row-level
  -- security policies (REQ-TECH-30). Not yet a foreign key: REQ-PROD-38's migration adds
  -- `references auth.users (id)`, which plain Postgres in the tests does not have.
  user_id uuid not null unique,
  -- REQ-MON-11: the allowance is PLAN_MONTHLY_CREDITS with an active plan, FREE_TIER_CREDITS
  -- without. REQ-MON-08 (the Stripe webhook) is what will set this; until then it stays false.
  has_active_plan boolean not null default false,
  created_at timestamptz not null default now()
);

create table public.channels (
  id uuid primary key default gen_random_uuid(),
  creator_id uuid not null references public.creators (id) on delete cascade,
  created_at timestamptz not null default now(),
  -- Lets the ledger's tables point at (channel, creator) together, so a row can never name a
  -- channel and a creator that do not belong to each other.
  unique (id, creator_id)
);

create index channels_by_creator on public.channels (creator_id);
