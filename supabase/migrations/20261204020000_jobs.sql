-- Jobs (REQ-TECH-45 to 51; REQ-PROD-49, 50, 56; the wait for approval of REQ-PROD-19, 20).
-- The code that drives these tables is lib/jobs/. Design and sources: docs/research/job-queue-patterns.md.
-- Where that note and the requirement rows differ, the rows were built:
--   * the states are the six of REQ-TECH-45 ('done', not 'succeeded');
--   * the flow (manual or autopilot) and the kind (first generation or revision) are two columns,
--     not one 'flow' with a 'revision' value;
--   * a stage's reservation is NOT released when an attempt fails or a lease runs out: it stays open
--     across the stage's attempts (REQ-TECH-23) and goes only when the job ends (REQ-TECH-25, 26).
--   * no back-off delay between attempts (no row asks for one).
--
-- Three tables:
--   jobs          one row per job: who, what, the current stage and state, the lease and its fence.
--   job_stages    one row per worker stage the job has reached: where its saved result is.
--   job_attempts  one row per attempt at a stage: who claimed it with which fence, how it ended.
--                 At most 3 per stage, by a CHECK (REQ-PROD-50): a fourth cannot even be recorded.
--
-- The stages, in order (REQ-PROD-49): screen, timeline, approval (manual flow only; not a worker
-- stage, the job waits in 'waiting_approval'), scene_code, voice, render, check.

create table public.jobs (
  id uuid primary key default gen_random_uuid(),
  -- Ties broken in creation order, so "oldest first" (REQ-TECH-49) is a total order.
  seq bigint generated always as identity unique,
  creator_id uuid not null,
  channel_id uuid not null,
  -- No projects table exists yet; the project is an id the control plane gives.
  project_id uuid not null,
  kind text not null check (kind in ('first', 'revision')),
  -- A revision is a new job on the same project (REQ-PROD-54).
  revision_of uuid,
  -- Decides the cap it draws on (REQ-TECH-15): manual -> the channel's manual cap, autopilot -> its
  -- autopilot cap.
  flow text not null check (flow in ('manual', 'autopilot')),
  -- The stage the job is at. Null only once the job is done.
  stage text check (stage in ('screen', 'timeline', 'approval', 'scene_code', 'voice', 'render', 'check')),
  state text not null default 'queued'
    check (state in ('queued', 'running', 'waiting_approval', 'done', 'failed', 'refused')),
  -- The lease (REQ-TECH-46). fence goes up by one at every claim; every write a worker makes carries
  -- the fence it claimed with and is refused if it is no longer the job's (a stale worker's write).
  fence bigint not null default 0 check (fence >= 0),
  lease_holder text,
  lease_expires_at timestamptz,
  -- Set when the stage's worst-case reservation was refused for lack of budget: the job stays
  -- 'queued' (the six states of REQ-TECH-45 have no other place for it) and is not claimed again
  -- until unblocked (lib/jobs unblockJobs). Not a failed attempt.
  blocked_at timestamptz,
  blocked_shortfall_credits bigint check (blocked_shortfall_credits > 0),
  -- Why the job failed or was refused, for the creator to read (REQ-PROD-50, 52; REQ-TECH-51).
  end_reason text,
  -- REQ-PROD-20 / REQ-TECH-50: a discarded timeline ends the job as 'done' with only the timeline's
  -- spend kept. No 'discarded' state exists in REQ-TECH-45; this column says which 'done' it was.
  discarded_at timestamptz,
  -- Where the creator's approved (edited) timeline is saved (REQ-TECH-50, REQ-PROD-18).
  approved_timeline_ref text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),

  unique (id, project_id),
  foreign key (channel_id, creator_id) references public.channels (id, creator_id) on delete cascade,
  foreign key (revision_of, project_id) references public.jobs (id, project_id),
  check ((kind = 'revision') = (revision_of is not null)),
  check ((state = 'done') = (stage is null)),
  check (state <> 'waiting_approval' or stage = 'approval'),
  check (stage is distinct from 'approval' or state in ('waiting_approval', 'failed')),
  check (stage is distinct from 'approval' or flow = 'manual'),
  check (approved_timeline_ref is null or flow = 'manual'),
  check ((state = 'running') = (lease_holder is not null)),
  check ((state = 'running') = (lease_expires_at is not null)),
  check ((blocked_at is null) = (blocked_shortfall_credits is null)),
  check (blocked_at is null or state = 'queued'),
  check ((state in ('failed', 'refused')) = (end_reason is not null)),
  check (discarded_at is null or state = 'done')
);

create index jobs_claimable on public.jobs (created_at, seq) where state = 'queued' and blocked_at is null;
create index jobs_running_by_creator on public.jobs (creator_id) where state = 'running';
create index jobs_running_by_lease on public.jobs (lease_expires_at) where state = 'running';
create index jobs_by_creator on public.jobs (creator_id);

-- A new job starts at the beginning: queued, at the screening stage, held by no one.
create function public.jobs_guard_insert() returns trigger
language plpgsql set search_path = '' as $$
begin
  if new.state <> 'queued' or new.stage is distinct from 'screen' or new.fence <> 0
     or new.lease_holder is not null or new.blocked_at is not null or new.discarded_at is not null
     or new.approved_timeline_ref is not null then
    raise exception 'a job is created queued, at the screen stage, unclaimed'
      using errcode = 'check_violation';
  end if;
  return new;
end;
$$;

create trigger jobs_guard_insert
  before insert on public.jobs
  for each row execute function public.jobs_guard_insert();

-- REQ-TECH-45: a state changes only along the allowed moves; the database refuses any other.
--   queued           -> running            a worker claims the stage
--   queued           -> failed             the stuck-reservation backstop (REQ-TECH-26)
--   running          -> queued             stage finished (next stage), attempt failed or lease ran out
--   running          -> waiting_approval   timeline finished, manual flow (REQ-TECH-50)
--   running          -> done               check finished
--   running          -> failed             third attempt ended (REQ-TECH-48), or the backstop
--   running          -> refused            the model refused (REQ-TECH-51)
--   waiting_approval -> queued             approved (REQ-TECH-50)
--   waiting_approval -> done               discarded (REQ-PROD-20)
--   waiting_approval -> failed             the backstop
-- done, failed and refused are end states: an ended job never changes again.
-- Also: who and what the job is never changes; the fence never goes down and goes up at each claim;
-- the stage only moves forward.
create function public.jobs_guard_update() returns trigger
language plpgsql set search_path = '' as $$
declare
  stage_order constant text[] := array['screen', 'timeline', 'approval', 'scene_code', 'voice', 'render', 'check'];
begin
  if old.state in ('done', 'failed', 'refused') then
    raise exception 'job % is %: an ended job never changes', old.id, old.state
      using errcode = 'check_violation';
  end if;
  if row (new.id, new.seq, new.creator_id, new.channel_id, new.project_id, new.kind, new.revision_of, new.flow, new.created_at)
     is distinct from
     row (old.id, old.seq, old.creator_id, old.channel_id, old.project_id, old.kind, old.revision_of, old.flow, old.created_at) then
    raise exception 'job %: who and what a job is never changes', old.id
      using errcode = 'check_violation';
  end if;
  if new.state is distinct from old.state and (old.state, new.state) not in (
       ('queued', 'running'), ('queued', 'failed'),
       ('running', 'queued'), ('running', 'waiting_approval'), ('running', 'done'),
       ('running', 'failed'), ('running', 'refused'),
       ('waiting_approval', 'queued'), ('waiting_approval', 'done'), ('waiting_approval', 'failed')) then
    raise exception 'job %: % -> % is not an allowed move', old.id, old.state, new.state
      using errcode = 'check_violation';
  end if;
  if new.fence < old.fence then
    raise exception 'job %: the fence never goes down', old.id using errcode = 'check_violation';
  end if;
  if new.state = 'running' and old.state <> 'running' and new.fence <> old.fence + 1 then
    raise exception 'job %: each claim takes the next fence', old.id using errcode = 'check_violation';
  end if;
  if new.state = 'running' and old.state = 'running'
     and (new.fence <> old.fence or new.lease_holder <> old.lease_holder) then
    raise exception 'job %: a running job cannot be claimed again', old.id using errcode = 'check_violation';
  end if;
  if new.stage is distinct from old.stage then
    if new.stage is null then
      if new.state <> 'done' then
        raise exception 'job %: only a done job has no stage', old.id using errcode = 'check_violation';
      end if;
    elsif array_position(stage_order, new.stage) <= array_position(stage_order, old.stage) then
      raise exception 'job %: the stage only moves forward (% -> %)', old.id, old.stage, new.stage
        using errcode = 'check_violation';
    end if;
  end if;
  new.updated_at := now();
  return new;
end;
$$;

create trigger jobs_guard_update
  before update on public.jobs
  for each row execute function public.jobs_guard_update();

-- ---------------------------------------------------------------------------------------------
-- Per-stage records (REQ-PROD-49, REQ-TECH-45): where each finished stage's saved result is.
-- A row is made when the stage is first claimed; once finished it never changes, so a finished
-- stage can be neither redone nor overwritten.
-- ---------------------------------------------------------------------------------------------
create table public.job_stages (
  job_id uuid not null references public.jobs (id) on delete cascade,
  stage text not null check (stage in ('screen', 'timeline', 'scene_code', 'voice', 'render', 'check')),
  first_claimed_at timestamptz not null,
  -- Where the stage's saved result is (a storage path), and which attempt made it.
  result_ref text check (result_ref <> ''),
  finished_attempt smallint check (finished_attempt between 1 and 3),
  finished_at timestamptz,
  -- What the finishing attempt's provider calls actually cost (millionths of a dollar).
  actual_cost_micros bigint check (actual_cost_micros >= 0),
  primary key (job_id, stage),
  check ((result_ref is null) = (finished_at is null)),
  check ((result_ref is null) = (finished_attempt is null)),
  check ((result_ref is null) = (actual_cost_micros is null))
);

create function public.job_stages_guard_update() returns trigger
language plpgsql set search_path = '' as $$
begin
  if old.finished_at is not null then
    raise exception 'stage % of job % is finished: its saved result never changes', old.stage, old.job_id
      using errcode = 'check_violation';
  end if;
  if row (new.job_id, new.stage, new.first_claimed_at) is distinct from row (old.job_id, old.stage, old.first_claimed_at) then
    raise exception 'stage % of job %: only finishing it may change it', old.stage, old.job_id
      using errcode = 'check_violation';
  end if;
  return new;
end;
$$;

create trigger job_stages_guard_update
  before update on public.job_stages
  for each row execute function public.job_stages_guard_update();

-- ---------------------------------------------------------------------------------------------
-- Attempts (REQ-TECH-48, REQ-PROD-50). Counted when the stage is claimed. attempt_no is 1, 2 or 3:
-- the CHECK and the unique key together make a fourth attempt at a stage impossible to record.
-- ---------------------------------------------------------------------------------------------
create table public.job_attempts (
  id bigint generated always as identity primary key,
  job_id uuid not null references public.jobs (id) on delete cascade,
  stage text not null,
  attempt_no smallint not null check (attempt_no between 1 and 3),
  fence bigint not null,
  worker text not null check (worker <> ''),
  claimed_at timestamptz not null,
  ended_at timestamptz,
  -- How the attempt ended. Null while it runs.
  --   finished       the stage was finished (REQ-TECH-47)
  --   failed         the worker reported a failure
  --   lease_expired  the lease ran out (REQ-TECH-46, 48)
  --   refused        the model refused (REQ-TECH-51)
  --   abandoned      the job was ended under it by the stuck-reservation backstop (REQ-TECH-26)
  outcome text check (outcome in ('finished', 'failed', 'lease_expired', 'refused', 'abandoned')),
  error text,
  unique (job_id, stage, attempt_no),
  unique (job_id, fence),
  foreign key (job_id, stage) references public.job_stages (job_id, stage),
  check ((outcome is null) = (ended_at is null))
);

-- One attempt runs at a time per job (REQ-TECH-46: two workers never hold the same job).
create unique index job_attempts_one_open_per_job on public.job_attempts (job_id) where outcome is null;

create function public.job_attempts_guard_update() returns trigger
language plpgsql set search_path = '' as $$
begin
  if old.outcome is not null then
    raise exception 'attempt % is over (%): it never changes', old.id, old.outcome
      using errcode = 'check_violation';
  end if;
  if row (new.id, new.job_id, new.stage, new.attempt_no, new.fence, new.worker, new.claimed_at)
     is distinct from
     row (old.id, old.job_id, old.stage, old.attempt_no, old.fence, old.worker, old.claimed_at) then
    raise exception 'attempt %: only how it ended may be written', old.id
      using errcode = 'check_violation';
  end if;
  return new;
end;
$$;

create trigger job_attempts_guard_update
  before update on public.job_attempts
  for each row execute function public.job_attempts_guard_update();

-- ---------------------------------------------------------------------------------------------
-- Row-level security, in the ledger's form (20261204010200_budget_ledger_rls.sql): a creator's own
-- session reads its own jobs and their stage records and writes nothing; job_attempts (worker
-- names, raw error text) is internal, like cost_log. Server-side code writes.
-- ---------------------------------------------------------------------------------------------
revoke all on public.jobs, public.job_stages, public.job_attempts from anon, authenticated;

alter table public.jobs         enable row level security;
alter table public.job_stages   enable row level security;
alter table public.job_attempts enable row level security;

grant select on public.jobs, public.job_stages to authenticated;

create policy jobs_read_own on public.jobs
  for select to authenticated
  using (creator_id in (select id from public.creators where user_id = (select auth.uid())));

create policy job_stages_read_own on public.job_stages
  for select to authenticated
  using (job_id in (select j.id from public.jobs j
                      join public.creators cr on cr.id = j.creator_id
                     where cr.user_id = (select auth.uid())));

grant select, insert, update on public.jobs, public.job_stages, public.job_attempts to service_role;
grant usage, select on sequence public.jobs_seq_seq, public.job_attempts_id_seq to service_role;
