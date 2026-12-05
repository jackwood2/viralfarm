-- Stopping a turn at the creator's request (REQ-PROD-74) and making an earlier version again (REQ-PROD-69, 75), used
-- by lib/projects. Changes three existing tables of 20261204070000_projects.sql, each in the narrowest way:
--
--   project_stop_requests   NEW. A creator's request to stop the turn that is running; the worker holding the project
--                           reads it while the turn runs and stops it. Append-only, team-only.
--   project_inputs          `kind` may also be 'remake' (payload {"version": n}): a version made again from its saved
--                           code by the render tool, with no message to the agent. Like a resume it is not screened
--                           (nothing the creator wrote) and wants nothing back from the agent.
--   project_turns           `runner_input_kind` may also be 'remake'; `outcome` may also be 'stopped' (the creator
--                           stopped the turn: not a fault, nothing raised, the project waits for the creator).
--   project_files           new column `render_request` (team-only, never granted to creators): what the render tool
--                           was asked to render for a video or a kept final (the film's entry, the voice's audio and
--                           word timings, the beats), so the version can be rendered again exactly.
--
-- The guards of 20261204070000_projects.sql hold unchanged (their triggers compare whole rows, so the new column is
-- fixed once written, as every other column of project_files).

-- ---------------------------------------------------------------------------------------------
-- Stop requests
-- ---------------------------------------------------------------------------------------------
create table public.project_stop_requests (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null references public.projects (id),
  -- The turn to stop: a request is for the turn that was running when it was made, never for a later one.
  turn_id uuid not null references public.project_turns (id),
  creator_id uuid not null references public.creators (id),
  requested_at timestamptz not null default now(),
  unique (turn_id)
);
create index project_stop_requests_by_project on public.project_stop_requests (project_id, requested_at);

create trigger project_stop_requests_no_change before update or delete on public.project_stop_requests
  for each row execute function projects_private.refuse_change();
create trigger project_stop_requests_no_truncate before truncate on public.project_stop_requests
  for each statement execute function projects_private.refuse_change();

-- ---------------------------------------------------------------------------------------------
-- A remake input, a remake turn, a stopped turn
-- ---------------------------------------------------------------------------------------------
alter table public.project_inputs drop constraint project_inputs_kind_check;
alter table public.project_inputs add constraint project_inputs_kind_check
  check (kind in ('idea', 'answer', 'notes', 'resume', 'remake'));
alter table public.project_inputs drop constraint project_inputs_shape;
alter table public.project_inputs add constraint project_inputs_shape check (coalesce(
  (kind in ('resume', 'remake')) = (wants is null)
  and (screening = 'refused') = (refusal_reason is not null)
  and (kind in ('resume', 'remake')) = (screening = 'not_needed')
  and (kind <> 'remake' or (jsonb_typeof(payload -> 'version') = 'number' and (payload ->> 'version')::numeric >= 1)), false));

alter table public.project_turns drop constraint project_turns_runner_input_kind_check;
alter table public.project_turns add constraint project_turns_runner_input_kind_check
  check (runner_input_kind in ('idea', 'answer', 'notes', 'resume', 'none', 'remake'));
alter table public.project_turns drop constraint project_turns_outcome_check;
alter table public.project_turns add constraint project_turns_outcome_check
  check (outcome in ('question', 'intermediate', 'video', 'out_of_credits', 'failed', 'crashed', 'stopped'));

-- ---------------------------------------------------------------------------------------------
-- What a video was rendered from
-- ---------------------------------------------------------------------------------------------
alter table public.project_files add column render_request jsonb
  check (render_request is null or (jsonb_typeof(render_request) = 'object' and octet_length(render_request::text) <= 65536));

-- ---------------------------------------------------------------------------------------------
-- Grants and row-level security, as in 20261204070000_projects.sql: every privilege taken from the API roles, then the
-- minimum granted back. No creator reads a stop request (the project's status says what happened); service_role reads
-- and adds them, never changes or deletes one. project_files' new column is not in the creators' column grant.
-- ---------------------------------------------------------------------------------------------
revoke all on table public.project_stop_requests from anon, authenticated, service_role;
alter table public.project_stop_requests enable row level security;
grant select, insert on public.project_stop_requests to service_role;
