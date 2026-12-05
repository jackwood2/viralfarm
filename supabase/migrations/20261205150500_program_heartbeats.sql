-- Chaos finding 5 (REQ-TECH-93: "the failure is visible to the team (an alert or a health reading) within a stated
-- time"): nobody was told when the web server died, when every worker was down, or when the model provider failed.
-- Each program (the web server, each worker, the scheduler) writes its heartbeat here every few seconds: which program,
-- which instance, when it started, when it last beat, how far its own clock is from the database's, what it is doing
-- (for a worker: turns running, and what its billing proxy saw of the model provider). A program that stops normally
-- marks its row stopped. The scheduler's watch_programs task (lib/ops/watch.ts) reads the rows and raises alerts:
-- program_down, program_died, clock_skew, queue_stalled, model_provider_failing, model_provider_slow.
--
-- Only service_role reads and writes (no creator or visitor: RLS on with no policy). Rows are kept a day after their
-- last beat (the watch deletes older ones).
create table public.program_heartbeats (
  program text not null check (program ~ '^[a-z][a-z0-9_-]{0,31}$'),
  instance text not null check (length(instance) between 1 and 200),
  started_at timestamptz not null,
  beat_at timestamptz not null default now(),
  -- the program's own clock minus the database's, at the beat, in milliseconds
  clock_skew_ms bigint,
  doing jsonb not null default '{}'::jsonb check (pg_column_size(doing) <= 8192),
  -- a normal stop (SIGTERM): no alert is raised for it
  stopped_at timestamptz,
  -- set when the watch raised program_died for this instance (once)
  died_reported_at timestamptz,
  primary key (program, instance)
);

create index program_heartbeats_by_beat on public.program_heartbeats (program, beat_at);

alter table public.program_heartbeats enable row level security;
revoke all on table public.program_heartbeats from anon, authenticated, service_role;
grant select, insert, update, delete on public.program_heartbeats to service_role;
