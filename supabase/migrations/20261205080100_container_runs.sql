-- REQ-TECH-80: "A container is charged for its whole life, from start to destruction ... The cost the provider reports
-- for each container can be set beside what was charged for it (REQ-TECH-78)." One row per job container (a render's
-- or a command container), written by lib/host/records.ts for lib/render and lib/commands, beside the charges in
-- credit_entries.
--
-- Written so a crash loses at most the end time: the row is inserted when the container has started and before its
-- first block is charged; every block of it is charged under a key that begins with `charge_key_prefix`, so what was
-- charged for it can be summed from credit_entries whatever happened after; the end (when, how, whether the host
-- stopped it and why, the blocks and what they cost) is written once, by one UPDATE the guard below allows only while
-- the end is not yet written.
--
-- Team-only (it holds provider prices): no creator reads it. Conventions of 20261204060000_credits.sql.
create schema container_runs_private;

create table public.container_runs (
  -- Our id for the container: the render's id, or the command container's id (the keys of its blocks name it).
  id uuid primary key,
  creator_id uuid not null references public.creators (id),
  project_id uuid not null,
  turn_id text check (turn_id is null or length(turn_id) between 1 and 200),
  kind text not null check (kind in ('render', 'command')),
  -- The host's kind (lib/host: `docker-local`, `modal`) and its own id for the container (Docker's container id,
  -- Modal's Sandbox id: the key to the provider's own cost for it).
  host text not null check (length(host) between 1 and 64),
  host_id text not null check (length(host_id) between 1 and 200),
  charge_key_prefix text not null unique check (length(charge_key_prefix) between 3 and 150),
  -- When creation was asked, and when the host answered that it runs.
  requested_at timestamptz not null,
  started_at timestamptz not null,
  -- What it asked for (Modal bills the request: cores and memory are request and limit at once).
  cpus numeric(9, 3) not null check (cpus > 0),
  memory_mib integer not null check (memory_mib > 0),
  gpu text check (gpu is null or length(gpu) between 1 and 32),
  lifetime_seconds integer not null check (lifetime_seconds > 0),
  -- The price used: per second from the provider's rates (pico-dollars, rounded up), or null when a flat setting
  -- (RENDER_USD_MICROS_PER_SECOND, COMMAND_USD_MICROS_PER_SECOND) priced it; and the block.
  usd_picos_per_second bigint check (usd_picos_per_second is null or usd_picos_per_second >= 0),
  block_seconds integer not null check (block_seconds > 0),
  block_usd_micros bigint not null check (block_usd_micros >= 0),
  -- The end, written once.
  ended_at timestamptz,
  ended text check (ended is null or length(ended) between 1 and 200),
  stopped_by_host boolean,
  at_fault boolean,
  notes text check (notes is null or length(notes) <= 4000),
  blocks integer check (blocks is null or blocks >= 0),
  charged_micro_credits bigint check (charged_micro_credits is null or charged_micro_credits >= 0),
  charged_usd_micros bigint check (charged_usd_micros is null or charged_usd_micros >= 0),
  created_at timestamptz not null default now(),
  constraint container_runs_times check (started_at >= requested_at and (ended_at is null or ended_at >= started_at)),
  constraint container_runs_end_whole check (
    (ended_at is null and ended is null and stopped_by_host is null and blocks is null and charged_micro_credits is null and charged_usd_micros is null)
    or (ended_at is not null and ended is not null and stopped_by_host is not null and blocks is not null and charged_micro_credits is not null and charged_usd_micros is not null))
);
create index container_runs_by_creator on public.container_runs (creator_id, started_at);
create index container_runs_by_project on public.container_runs (project_id, started_at);
create index container_runs_by_host_id on public.container_runs (host, host_id);
create index container_runs_open on public.container_runs (started_at) where ended_at is null;

-- The row is a record: what it was never changes; its end is written once; it is never deleted.
create function container_runs_private.guard() returns trigger
language plpgsql set search_path = '' as $$
begin
  if tg_op = 'UPDATE' and old.ended_at is null and new.ended_at is not null
     and row (new.id, new.creator_id, new.project_id, new.turn_id, new.kind, new.host, new.host_id, new.charge_key_prefix,
              new.requested_at, new.started_at, new.cpus, new.memory_mib, new.gpu, new.lifetime_seconds,
              new.usd_picos_per_second, new.block_seconds, new.block_usd_micros, new.created_at)
         is not distinct from
         row (old.id, old.creator_id, old.project_id, old.turn_id, old.kind, old.host, old.host_id, old.charge_key_prefix,
              old.requested_at, old.started_at, old.cpus, old.memory_mib, old.gpu, old.lifetime_seconds,
              old.usd_picos_per_second, old.block_seconds, old.block_usd_micros, old.created_at) then
    return new;
  end if;
  raise exception '% on public.container_runs refused: a container''s record is written once, and its end once', tg_op
    using errcode = 'insufficient_privilege';
end $$;

create trigger container_runs_guard before update or delete on public.container_runs
  for each row execute function container_runs_private.guard();
create function container_runs_private.refuse_truncate() returns trigger
language plpgsql set search_path = '' as $$
begin
  raise exception 'TRUNCATE on public.container_runs refused' using errcode = 'insufficient_privilege';
end $$;
create trigger container_runs_no_truncate before truncate on public.container_runs
  for each statement execute function container_runs_private.refuse_truncate();

-- Team-only: every privilege taken from the API roles, then the minimum given back to service_role (insert a row,
-- write its end once, read); anon and authenticated get nothing.
revoke all on table public.container_runs from anon, authenticated, service_role;
alter table public.container_runs enable row level security;
grant select, insert, update on public.container_runs to service_role;
revoke all on all functions in schema container_runs_private from public, anon, authenticated, service_role;
revoke all on schema container_runs_private from public, anon, authenticated, service_role;
