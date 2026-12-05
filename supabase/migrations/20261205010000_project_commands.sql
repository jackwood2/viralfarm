-- REQ-TECH-79: the record of every command the agent ran in a turn's command container (lib/commands, written by
-- lib/projects' worker while it holds the project): what was run (cut to 4096 bytes), when, how long it took and how
-- it ended. Team-only, like a turn's costs: no creator reads it (a command can hold anything the agent wrote).
create table public.project_commands (
  id bigint generated always as identity primary key,
  project_id uuid not null references public.projects (id),
  turn_id uuid not null references public.project_turns (id),
  -- The session's own id for the container the command ran in (a new one after an idle stop).
  container text not null check (container <> '' and length(container) <= 64),
  seq int not null check (seq >= 1),
  command text not null check (octet_length(command) <= 4096),
  started_at timestamptz not null,
  duration_ms bigint not null check (duration_ms >= 0),
  ended text not null check (ended in ('exit', 'timeout', 'credits', 'stopped', 'error')),
  exit_code int,
  output_bytes bigint not null check (output_bytes >= 0),
  output_truncated boolean not null,
  created_at timestamptz not null default now(),
  unique (turn_id, seq)
);
create index project_commands_project on public.project_commands (project_id, created_at);

-- As 20261204070000_projects.sql: every privilege taken from the API roles, then the minimum granted back.
revoke all on table public.project_commands from anon, authenticated, service_role;
revoke all on sequence public.project_commands_id_seq from anon, authenticated, service_role;
alter table public.project_commands enable row level security;
grant select, insert on public.project_commands to service_role;
