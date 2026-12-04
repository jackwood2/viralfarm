-- Video projects (v1.4-proposed: REQ-PROD-63 to 69, REQ-TECH-74 to 77), used by lib/projects. Additive:
-- creates its own tables, schema and functions and changes no existing object. Beside the old jobs tables
-- (jobs, job_stages, job_attempts), which it does not touch.
--
-- A project is an open loop (REQ-PROD-65): the creator sends an input (project_inputs), a worker runs one
-- turn of the agent (project_turns), the turn stops with an outcome. One agent conversation per project
-- (REQ-PROD-66), whose record is kept here (project_sessions, project_session_entries; REQ-TECH-76).
-- What is kept of a project's files (REQ-PROD-69): every version of the video's code
-- (project_code_versions, whose files are content-addressed objects listed in project_files), the latest
-- video file only, the voice audio, the reference pictures. The objects themselves are in object storage
-- (lib/projects/store.ts); project_files says which exist and which are to be removed.
--
-- Units: money in millionths of a dollar, credits in millionths of a credit, both bigint.
--
-- Guards that must hold for whoever connects are triggers and indexes (the server most likely connects as
-- the tables' owner, which grants and row-level security do not limit):
--   one turn running per project          unique index project_turns_one_open
--   the latest video only                 unique index project_files_one_live_video
--   a turn's outcome is written once      trigger project_turns_guard
--   code versions, inputs, the conversation record: append-only (an input's `delivered` may only become true)
--   nothing is deleted or truncated       triggers, the owner included
-- A creator (Supabase `authenticated`) reads only their own projects, and never a provider cost, a credit
-- watermark, a worker's internal reason or the conversation record. Only service_role writes.

create schema projects_private;

-- ---------------------------------------------------------------------------------------------
-- Projects
-- ---------------------------------------------------------------------------------------------
create table public.projects (
  id uuid primary key default gen_random_uuid(),
  creator_id uuid not null references public.creators (id),
  title text check (length(title) <= 200),
  status text not null default 'awaiting_input'
    check (status in ('awaiting_input', 'queued', 'running', 'paused_no_credits', 'failed')),
  -- The creator input the current work is for (queued, running, paused, failed). Foreign key added below.
  work_input_id uuid,
  -- The project's conversation: the session id the agent's last turn ended in (REQ-PROD-66).
  session_id text check (length(session_id) <= 200),
  -- Claims. fence goes up by one at each claim; every write a worker makes carries its fence and token.
  fence bigint not null default 0 check (fence >= 0),
  lease_holder text check (length(lease_holder) <= 200),
  lease_token uuid,
  lease_expires_at timestamptz,
  queued_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint projects_shape check (coalesce(case status
    when 'running' then work_input_id is not null and lease_token is not null and lease_expires_at is not null and lease_holder is not null
    when 'queued' then work_input_id is not null and lease_token is null and queued_at is not null
    when 'paused_no_credits' then work_input_id is not null and lease_token is null
    when 'failed' then work_input_id is not null and lease_token is null
    when 'awaiting_input' then lease_token is null
  end, false))
);

create index projects_by_creator on public.projects (creator_id);
create index projects_claimable on public.projects (queued_at) where status in ('queued', 'running');

-- ---------------------------------------------------------------------------------------------
-- What the creator sends (REQ-PROD-65, 67, 68)
-- ---------------------------------------------------------------------------------------------
create table public.project_inputs (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null references public.projects (id),
  creator_id uuid not null references public.creators (id),
  kind text not null check (kind in ('idea', 'answer', 'notes', 'resume')),
  -- REQ-PROD-66: what the creator wants back; null for a resume.
  wants text check (wants in ('video', 'intermediate')),
  -- The input as the creator made it (the runner contract's CreatorInput, marks with their pictures).
  payload jsonb not null,
  -- REQ-PROD-68. not_needed: a resume carries nothing to screen.
  screening text not null check (screening in ('allowed', 'refused', 'failed', 'not_needed')),
  refusal_reason text check (length(refusal_reason) <= 2000),
  -- The live video the marks refer to (REQ-PROD-67).
  marks_video_id uuid,
  -- True once the input has reached the agent's conversation (a later turn then resumes rather than resends).
  delivered boolean not null default false,
  created_at timestamptz not null default now(),
  constraint project_inputs_shape check (coalesce(
    (kind = 'resume') = (wants is null)
    and (screening = 'refused') = (refusal_reason is not null)
    and (kind = 'resume') = (screening = 'not_needed'), false))
);

create index project_inputs_by_project on public.project_inputs (project_id, created_at);

alter table public.projects
  add constraint projects_work_input_fk foreign key (work_input_id) references public.project_inputs (id);

-- ---------------------------------------------------------------------------------------------
-- Turns: each run of the agent, its outcome and what it cost (REQ-PROD-64, REQ-TECH-75, 77)
-- ---------------------------------------------------------------------------------------------
create table public.project_turns (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null references public.projects (id),
  creator_id uuid not null references public.creators (id),
  input_id uuid not null references public.project_inputs (id),
  fence bigint not null,
  worker text not null check (worker <> '' and length(worker) <= 200),
  -- What the runner was given: the input's kind as sent (a resume after a pause or a crash) and the
  -- session (null: a new conversation).
  runner_input_kind text not null check (runner_input_kind in ('idea', 'answer', 'notes', 'resume', 'none')),
  session_id_in text check (length(session_id_in) <= 200),
  session_id_out text check (length(session_id_out) <= 200),
  fresh_after_loss boolean not null default false,
  started_at timestamptz not null default now(),
  -- Watermarks taken when the turn began: the highest credit entry id, the highest conversation-record seq.
  -- The turn's cost is what the project's entries above the first mark add up to (REQ-PROD-64).
  credit_mark bigint not null check (credit_mark >= 0),
  session_mark bigint not null check (session_mark >= 0),
  save_points int not null default 0 check (save_points >= 0),
  last_save_at timestamptz,
  last_save_credit_mark bigint,
  ended_at timestamptz,
  outcome text check (outcome in ('question', 'intermediate', 'video', 'out_of_credits', 'failed', 'crashed')),
  -- What the creator is shown (the question, the plan, the video's summary, a failure's creator-facing text).
  outcome_detail jsonb,
  ours boolean,
  -- Team-only (no creator grant): the worker's reason and the costs.
  internal_reason text check (length(internal_reason) <= 4000),
  cost_usd_micros bigint check (cost_usd_micros >= 0),
  micro_credits bigint,
  lost_cost_usd_micros bigint check (lost_cost_usd_micros >= 0),
  lost_micro_credits bigint,
  constraint project_turns_shape check (coalesce(
    (ended_at is null) = (outcome is null)
    and (ended_at is null) = (cost_usd_micros is null)
    and (outcome is not distinct from 'crashed') = (lost_cost_usd_micros is not null)
    and (outcome is distinct from 'failed' or ours is not null), false))
);

-- REQ-TECH-75: one turn running per project, whoever writes.
create unique index project_turns_one_open on public.project_turns (project_id) where ended_at is null;
create index project_turns_by_project on public.project_turns (project_id, started_at);
create index project_turns_crashed on public.project_turns (ended_at) where outcome = 'crashed';

-- ---------------------------------------------------------------------------------------------
-- Versions of the video's code (REQ-PROD-69, REQ-TECH-74): every one kept.
-- manifest: [{ "path", "sha256", "bytes", "role": "code" | "voice" }], objects in project_files.
-- ---------------------------------------------------------------------------------------------
create table public.project_code_versions (
  project_id uuid not null references public.projects (id),
  version int not null check (version >= 1),
  turn_id uuid references public.project_turns (id),
  label text check (length(label) <= 200),
  manifest jsonb not null check (jsonb_typeof(manifest) = 'array'),
  file_count int not null check (file_count >= 0),
  total_bytes bigint not null check (total_bytes >= 0),
  created_at timestamptz not null default now(),
  primary key (project_id, version)
);

-- ---------------------------------------------------------------------------------------------
-- Stored objects (REQ-PROD-69). deleted_at: no longer kept, its object to be removed; purged_at: removed.
-- ---------------------------------------------------------------------------------------------
create table public.project_files (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null references public.projects (id),
  kind text not null check (kind in ('video', 'reference', 'code_blob', 'voice_blob')),
  storage_key text not null unique check (storage_key <> '' and length(storage_key) <= 500),
  sha256 text not null check (sha256 ~ '^[0-9a-f]{64}$'),
  bytes bigint not null check (bytes >= 0),
  -- A reference picture: its stored size and the size it arrived at.
  width int check (width >= 1),
  height int check (height >= 1),
  original_width int,
  original_height int,
  -- A video: the code version it was made from, and the turn.
  code_version int,
  turn_id uuid references public.project_turns (id),
  created_at timestamptz not null default now(),
  deleted_at timestamptz,
  purged_at timestamptz,
  constraint project_files_shape check (coalesce(
    (purged_at is null or deleted_at is not null)
    and (kind <> 'reference' or (width is not null and height is not null))
    and (kind not in ('code_blob', 'voice_blob') or deleted_at is null), false))
);

-- REQ-PROD-69: the latest video file only. A second live video for a project is refused, whoever writes;
-- the earlier one must be marked deleted in the same transaction as the new one is recorded.
create unique index project_files_one_live_video on public.project_files (project_id) where kind = 'video' and deleted_at is null;
-- Code and voice objects are content-addressed: one row per project and content.
create unique index project_files_one_blob on public.project_files (project_id, kind, sha256) where kind in ('code_blob', 'voice_blob');
create index project_files_by_project on public.project_files (project_id, kind) where deleted_at is null;
create index project_files_to_purge on public.project_files (deleted_at) where deleted_at is not null and purged_at is null;

-- ---------------------------------------------------------------------------------------------
-- The conversation's record (REQ-TECH-76): what backs the Agent SDK's SessionStore.
-- incomplete: a write of the record failed, so a resume from it may be missing entries.
-- ---------------------------------------------------------------------------------------------
create table public.project_sessions (
  project_id uuid not null references public.projects (id),
  session_id text not null check (session_id <> '' and length(session_id) <= 200),
  incomplete boolean not null default false,
  write_failures int not null default 0 check (write_failures >= 0),
  created_at timestamptz not null default now(),
  primary key (project_id, session_id)
);

create table public.project_session_entries (
  seq bigint generated always as identity primary key,
  project_id uuid not null,
  session_id text not null,
  -- The SDK's entry.uuid, when it has one: an entry written twice is kept once.
  entry_uuid text check (length(entry_uuid) <= 200),
  entry jsonb not null,
  created_at timestamptz not null default now(),
  foreign key (project_id, session_id) references public.project_sessions (project_id, session_id)
);

create unique index project_session_entries_once on public.project_session_entries (project_id, session_id, entry_uuid) where entry_uuid is not null;
create index project_session_entries_by_session on public.project_session_entries (project_id, session_id, seq);

-- ---------------------------------------------------------------------------------------------
-- Guards
-- ---------------------------------------------------------------------------------------------
create function projects_private.refuse_change() returns trigger
language plpgsql set search_path = '' as $$
begin
  raise exception '% on %.% refused', tg_op, tg_table_schema, tg_table_name
    using errcode = 'insufficient_privilege';
end;
$$;

-- projects: who it belongs to and when it was made never change; the fence never goes down.
create function projects_private.projects_guard_update() returns trigger
language plpgsql set search_path = '' as $$
begin
  if new.id <> old.id or new.creator_id <> old.creator_id or new.created_at <> old.created_at or new.fence < old.fence then
    raise exception 'a project''s identity, owner and creation time are fixed, and its fence never goes down'
      using errcode = 'insufficient_privilege';
  end if;
  new.updated_at := now();
  return new;
end;
$$;

create trigger projects_guard_update before update on public.projects
  for each row execute function projects_private.projects_guard_update();

-- project_inputs: append-only, except that `delivered` may become true once.
create function projects_private.project_inputs_guard_update() returns trigger
language plpgsql set search_path = '' as $$
begin
  if old.delivered = false and new.delivered = true
     and (to_jsonb(new) - 'delivered') = (to_jsonb(old) - 'delivered') then
    return new;
  end if;
  raise exception 'a project input is not changed once written (only delivered may become true)'
    using errcode = 'insufficient_privilege';
end;
$$;

create trigger project_inputs_guard_update before update on public.project_inputs
  for each row execute function projects_private.project_inputs_guard_update();

-- project_turns: while open, only its save points and closing it may change; once closed, nothing.
create function projects_private.project_turns_guard() returns trigger
language plpgsql set search_path = '' as $$
begin
  if tg_op = 'INSERT' then
    if new.ended_at is not null and new.outcome <> 'out_of_credits' then
      raise exception 'a turn is recorded open, then closed (only a turn paused before it ran is written closed)'
        using errcode = 'check_violation';
    end if;
    new.started_at := now();
    return new;
  end if;
  if old.ended_at is not null then
    raise exception 'turn % is closed (%); it does not change', old.id, old.outcome using errcode = 'insufficient_privilege';
  end if;
  if row (new.id, new.project_id, new.creator_id, new.input_id, new.fence, new.worker, new.runner_input_kind,
          new.session_id_in, new.started_at, new.credit_mark, new.session_mark)
     is distinct from
     row (old.id, old.project_id, old.creator_id, old.input_id, old.fence, old.worker, old.runner_input_kind,
          old.session_id_in, old.started_at, old.credit_mark, old.session_mark) then
    raise exception 'a turn''s identity and watermarks are fixed' using errcode = 'insufficient_privilege';
  end if;
  -- A turn whose conversation the runner could not resume goes on in a new one (REQ-TECH-75): fresh_after_loss
  -- may be set, once, never cleared.
  if old.fresh_after_loss and not new.fresh_after_loss then
    raise exception 'a turn that went on in a new conversation stays marked so' using errcode = 'insufficient_privilege';
  end if;
  if new.save_points < old.save_points then
    raise exception 'save points only go up' using errcode = 'insufficient_privilege';
  end if;
  if new.ended_at is not null then new.ended_at := now(); end if;
  return new;
end;
$$;

create trigger project_turns_guard before insert or update on public.project_turns
  for each row execute function projects_private.project_turns_guard();

-- project_code_versions: append-only, numbered 1, 2, 3 ... per project with no gap.
create function projects_private.project_code_versions_guard_insert() returns trigger
language plpgsql set search_path = '' as $$
declare
  last int;
begin
  -- Serialize versions of one project on its row.
  perform 1 from public.projects where id = new.project_id for update;
  select coalesce(max(version), 0) into last from public.project_code_versions where project_id = new.project_id;
  if new.version <> last + 1 then
    raise exception 'code version % of project % must be %', new.version, new.project_id, last + 1
      using errcode = 'check_violation';
  end if;
  new.created_at := now();
  return new;
end;
$$;

create trigger project_code_versions_guard_insert before insert on public.project_code_versions
  for each row execute function projects_private.project_code_versions_guard_insert();

-- project_files: only deleted_at, then purged_at, may be set, once each; nothing else changes.
create function projects_private.project_files_guard_update() returns trigger
language plpgsql set search_path = '' as $$
begin
  if (to_jsonb(new) - 'deleted_at' - 'purged_at') = (to_jsonb(old) - 'deleted_at' - 'purged_at')
     and (old.deleted_at is null or new.deleted_at = old.deleted_at)
     and (old.purged_at is null or new.purged_at = old.purged_at)
     and new.deleted_at is not null then
    return new;
  end if;
  raise exception 'a stored file''s record changes only to mark it deleted, then purged'
    using errcode = 'insufficient_privilege';
end;
$$;

create trigger project_files_guard_update before update on public.project_files
  for each row execute function projects_private.project_files_guard_update();

-- project_sessions: may only be marked incomplete and count its failed writes.
create function projects_private.project_sessions_guard_update() returns trigger
language plpgsql set search_path = '' as $$
begin
  if new.project_id = old.project_id and new.session_id = old.session_id and new.created_at = old.created_at
     and (new.incomplete or not old.incomplete) and new.write_failures >= old.write_failures then
    return new;
  end if;
  raise exception 'a conversation record is only marked incomplete' using errcode = 'insufficient_privilege';
end;
$$;

create trigger project_sessions_guard_update before update on public.project_sessions
  for each row execute function projects_private.project_sessions_guard_update();

-- Append-only and never deleted, the owner included.
create trigger project_code_versions_no_change before update or delete on public.project_code_versions
  for each row execute function projects_private.refuse_change();
create trigger project_session_entries_no_change before update or delete on public.project_session_entries
  for each row execute function projects_private.refuse_change();
create trigger projects_no_delete before delete on public.projects
  for each row execute function projects_private.refuse_change();
create trigger project_inputs_no_delete before delete on public.project_inputs
  for each row execute function projects_private.refuse_change();
create trigger project_turns_no_delete before delete on public.project_turns
  for each row execute function projects_private.refuse_change();
create trigger project_files_no_delete before delete on public.project_files
  for each row execute function projects_private.refuse_change();
create trigger project_sessions_no_delete before delete on public.project_sessions
  for each row execute function projects_private.refuse_change();
create trigger projects_no_truncate before truncate on public.projects
  for each statement execute function projects_private.refuse_change();
create trigger project_inputs_no_truncate before truncate on public.project_inputs
  for each statement execute function projects_private.refuse_change();
create trigger project_turns_no_truncate before truncate on public.project_turns
  for each statement execute function projects_private.refuse_change();
create trigger project_code_versions_no_truncate before truncate on public.project_code_versions
  for each statement execute function projects_private.refuse_change();
create trigger project_files_no_truncate before truncate on public.project_files
  for each statement execute function projects_private.refuse_change();
create trigger project_sessions_no_truncate before truncate on public.project_sessions
  for each statement execute function projects_private.refuse_change();
create trigger project_session_entries_no_truncate before truncate on public.project_session_entries
  for each statement execute function projects_private.refuse_change();

-- ---------------------------------------------------------------------------------------------
-- Grants and row-level security, as in 20261204060000_credits.sql: take every privilege from the API
-- roles (a Supabase project's default privileges grant some or all of them on new objects), then grant
-- back the minimum.
-- ---------------------------------------------------------------------------------------------
revoke all on table public.projects, public.project_inputs, public.project_turns, public.project_code_versions,
  public.project_files, public.project_sessions, public.project_session_entries
  from anon, authenticated, service_role;
revoke all on sequence public.project_session_entries_seq_seq from anon, authenticated, service_role;
revoke all on all functions in schema projects_private from public, anon, authenticated, service_role;
revoke all on schema projects_private from public, anon, authenticated, service_role;

alter table public.projects enable row level security;
alter table public.project_inputs enable row level security;
alter table public.project_turns enable row level security;
alter table public.project_code_versions enable row level security;
alter table public.project_files enable row level security;
alter table public.project_sessions enable row level security;
alter table public.project_session_entries enable row level security;

-- A creator reads their own projects. Not the lease's token or holder (a worker's).
grant select (id, creator_id, title, status, work_input_id, created_at, updated_at) on public.projects to authenticated;
create policy projects_read_own on public.projects for select to authenticated
  using (creator_id in (select id from public.creators where user_id = (select auth.uid())));

grant select (id, project_id, creator_id, kind, wants, payload, screening, refusal_reason, created_at)
  on public.project_inputs to authenticated;
create policy project_inputs_read_own on public.project_inputs for select to authenticated
  using (creator_id in (select id from public.creators where user_id = (select auth.uid())));

-- Turns: what the creator was shown, never a cost, a watermark or the internal reason.
grant select (id, project_id, creator_id, input_id, started_at, ended_at, outcome, outcome_detail)
  on public.project_turns to authenticated;
create policy project_turns_read_own on public.project_turns for select to authenticated
  using (creator_id in (select id from public.creators where user_id = (select auth.uid())));

grant select (project_id, version, label, manifest, file_count, total_bytes, created_at)
  on public.project_code_versions to authenticated;
create policy project_code_versions_read_own on public.project_code_versions for select to authenticated
  using (project_id in (select p.id from public.projects p join public.creators c on c.id = p.creator_id
                         where c.user_id = (select auth.uid())));

grant select (id, project_id, kind, storage_key, bytes, width, height, code_version, created_at, deleted_at)
  on public.project_files to authenticated;
create policy project_files_read_own on public.project_files for select to authenticated
  using (project_id in (select p.id from public.projects p join public.creators c on c.id = p.creator_id
                         where c.user_id = (select auth.uid())));

-- The conversation record holds the agent's instructions and tool results: no creator reads it.

-- service_role: read, add, and the updates the triggers above allow. No DELETE, TRUNCATE, REFERENCES, TRIGGER.
grant select, insert, update on public.projects, public.project_inputs, public.project_turns, public.project_files,
  public.project_sessions to service_role;
grant select, insert on public.project_code_versions, public.project_session_entries to service_role;

-- ---------------------------------------------------------------------------------------------
-- REQ-PROD-68: the screening calls. The screener's one model request goes through the gateway like any
-- other; its run is a screening run, so its cost is charged to the creator as a `screening` entry
-- naming the project (lib/screening's charger). Recorded open BEFORE the request is forwarded, like
-- credit_model_calls, so a crash between the provider's reply and the charge leaves a row to settle.
create table public.project_screening_calls (
  call_id uuid primary key,
  creator_id uuid not null references public.creators (id),
  project_id uuid not null references public.projects (id),
  input_id uuid not null,
  run_id text not null check (run_id <> '' and length(run_id) <= 200),
  model text not null check (model <> '' and length(model) <= 200),
  opened_at timestamptz not null default now(),
  outcome text not null default 'open' check (outcome in ('open', 'charged', 'charged_floor', 'abandoned')),
  cost_usd_micros bigint check (cost_usd_micros >= 0),
  entry_id bigint unique references public.credit_entries (id),
  provider_request_id text check (length(provider_request_id) <= 200),
  reason text check (length(reason) <= 4000),
  settled_at timestamptz,
  constraint project_screening_calls_shape check (coalesce(
    (outcome = 'open') = (settled_at is null)
    and (outcome in ('charged', 'charged_floor') or entry_id is null), false))
);
create index project_screening_calls_open on public.project_screening_calls (opened_at) where outcome = 'open';
create index project_screening_calls_by_input on public.project_screening_calls (input_id);

-- Settled once; never deleted.
create function projects_private.project_screening_calls_guard() returns trigger
language plpgsql set search_path = '' as $$
begin
  if tg_op = 'DELETE' then
    raise exception 'screening calls are records; they are not deleted' using errcode = 'insufficient_privilege';
  end if;
  if old.outcome <> 'open' then
    raise exception 'screening call % is settled (%); it does not change', old.call_id, old.outcome using errcode = 'insufficient_privilege';
  end if;
  if row (new.call_id, new.creator_id, new.project_id, new.input_id, new.run_id, new.model, new.opened_at)
     is distinct from row (old.call_id, old.creator_id, old.project_id, old.input_id, old.run_id, old.model, old.opened_at) then
    raise exception 'a screening call''s identity is fixed' using errcode = 'insufficient_privilege';
  end if;
  return new;
end;
$$;
create trigger project_screening_calls_guard before update or delete on public.project_screening_calls
  for each row execute function projects_private.project_screening_calls_guard();
create trigger project_screening_calls_no_truncate before truncate on public.project_screening_calls
  for each statement execute function projects_private.refuse_change();

-- Team-only: no creator reads it.
revoke all on table public.project_screening_calls from anon, authenticated, service_role;
revoke all on function projects_private.project_screening_calls_guard() from public, anon, authenticated, service_role;
alter table public.project_screening_calls enable row level security;
grant select, insert, update on public.project_screening_calls to service_role;
