-- REQ-PROD-80 (decisions 98, 99, 108): a voice attempt whose outcome is unknown is charged, logged, and not repeated by
-- itself. lib/voice raises voice_unconfirmed when it SEES an attempt end without an answer (a dropped connection, its
-- time limit, a reset). This table covers the case it cannot see: our own process dying while a request to the voice
-- provider is in flight. The charge taken before the request (credit_entries, kind voice, key `charge_key`) then stands,
-- and nothing else would say so.
--
-- lib/voice/attempts.ts writes one row per charge BEFORE the charge is taken (so a death between the two leaves a row,
-- never a charge without one), in the state awaiting_answer, and settles it once when the tool knows how the charge
-- ended: answered (a voice came back: billed), returned (known not billed: the charge was given back), not_charged (the
-- balance did not cover it: nothing was taken), unconfirmed (the tool raised voice_unconfirmed itself), return_failed (the
-- charge should have been given back but was not: voice_charge_not_returned was raised). A row still
-- awaiting_answer after VOICE_UNCONFIRMED_AFTER_SECONDS is settled by lib/ops' scheduled task raise_voice_unconfirmed:
-- one voice_unconfirmed alert, in the same transaction as the row's settling, so exactly once (settled_by scheduler).
--
-- Team-only, like container_runs: no creator reads it. Conventions of 20261204060000_credits.sql.
create schema voice_attempts_private;

create table public.voice_attempts (
  id bigint generated always as identity primary key,
  creator_id uuid not null references public.creators (id),
  project_id uuid not null,
  turn_id text not null check (length(turn_id) between 1 and 200),
  -- The idempotency key of the charge (credit_entries.idempotency_key, kind voice) this attempt runs under.
  charge_key text not null unique check (length(charge_key) between 1 and 200),
  -- What the charge is for: the characters to speak and their provider price.
  characters integer not null check (characters > 0),
  provider_cost_usd_micros bigint not null check (provider_cost_usd_micros >= 0),
  state text not null default 'awaiting_answer'
    check (state in ('awaiting_answer', 'answered', 'returned', 'not_charged', 'unconfirmed', 'return_failed')),
  created_at timestamptz not null default now(),
  settled_at timestamptz,
  settled_by text check (settled_by in ('tool', 'scheduler')),
  constraint voice_attempts_settled_whole check ((state = 'awaiting_answer') = (settled_at is null and settled_by is null))
);
create index voice_attempts_awaiting on public.voice_attempts (created_at) where state = 'awaiting_answer';
create index voice_attempts_by_creator on public.voice_attempts (creator_id, created_at);

-- A record: what it was never changes; it is settled once (from awaiting_answer to another state); never deleted.
create function voice_attempts_private.guard() returns trigger
language plpgsql set search_path = '' as $$
begin
  if tg_op = 'UPDATE' and old.state = 'awaiting_answer' and new.state <> 'awaiting_answer'
     and row (new.id, new.creator_id, new.project_id, new.turn_id, new.charge_key, new.characters, new.provider_cost_usd_micros, new.created_at)
         is not distinct from
         row (old.id, old.creator_id, old.project_id, old.turn_id, old.charge_key, old.characters, old.provider_cost_usd_micros, old.created_at) then
    return new;
  end if;
  raise exception '% on public.voice_attempts refused: a voice attempt is written once and settled once', tg_op
    using errcode = 'insufficient_privilege';
end $$;

create trigger voice_attempts_guard before update or delete on public.voice_attempts
  for each row execute function voice_attempts_private.guard();
create function voice_attempts_private.refuse_truncate() returns trigger
language plpgsql set search_path = '' as $$
begin
  raise exception 'TRUNCATE on public.voice_attempts refused' using errcode = 'insufficient_privilege';
end $$;
create trigger voice_attempts_no_truncate before truncate on public.voice_attempts
  for each statement execute function voice_attempts_private.refuse_truncate();

-- Team-only: every privilege taken from the API roles, then the minimum given back to service_role (insert a row,
-- settle it once, read); anon and authenticated get nothing.
revoke all on table public.voice_attempts from anon, authenticated, service_role;
-- Its identity sequence too (a Supabase project's default privileges grant it to the API roles), as
-- 20261204060000_credits.sql does for credit_entries_id_seq: service_role's inserts need no privilege on it.
revoke all on sequence public.voice_attempts_id_seq from anon, authenticated, service_role;
alter table public.voice_attempts enable row level security;
grant select, insert, update on public.voice_attempts to service_role;
revoke all on all functions in schema voice_attempts_private from public, anon, authenticated, service_role;
revoke all on schema voice_attempts_private from public, anon, authenticated, service_role;
