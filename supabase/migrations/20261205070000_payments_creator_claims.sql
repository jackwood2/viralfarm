-- lib/payments: the per-creator guard for work that calls Stripe, as a row with an expiry instead of a lock held
-- through those calls (docs/verification/web-and-fixes-2026-12-05.md, B1 new fault 1: one creator's Subscribe presses
-- held pooled connections and an advisory lock through 4 to 14 Stripe calls and stalled every other creator).
--
--   payments_creator_claims   one row per creator who ever opened a payment page or had a notice about a second
--                             subscription. `holder` names the one piece of work (a plan or pack page being opened,
--                             or a notice settling duplicate subscriptions) allowed to talk to Stripe for that creator
--                             now, until `held_until`; it is taken and given back in short transactions, never held
--                             through a request to Stripe. A holder that died is replaced once `held_until` passes.
--                             `window_started_at` and `opens` count the payment pages opened in the current window
--                             (lib/payments' per-creator limit on how often a checkout may be opened).
--
-- Not applied to the remote project by the agent that wrote it: the owner applies it with the others.

create table public.payments_creator_claims (
  creator_id uuid primary key references public.creators (id) on delete cascade,
  holder uuid,
  held_until timestamptz,
  window_started_at timestamptz,
  opens integer not null default 0 check (opens >= 0),
  check ((holder is null) = (held_until is null))
);

comment on table public.payments_creator_claims is
  'lib/payments: who may talk to Stripe for a creator now (a claim with an expiry), and how many payment pages they opened in the current window.';

-- Team-only, like every payments table: row-level security on, no policy, and only the server's role has grants.
revoke all on table public.payments_creator_claims from public, anon, authenticated, service_role;
alter table public.payments_creator_claims enable row level security;
grant select, insert, update on public.payments_creator_claims to service_role;
