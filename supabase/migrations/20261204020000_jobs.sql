-- Jobs (REQ-TECH-45 to 51, 55; REQ-PROD-49, 50, 56; the wait for approval of REQ-PROD-19, 20).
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
-- The stages, in order (REQ-PROD-49), by kind and flow:
--   first, manual     screen, timeline, approval, scene_code, voice, render, check
--   first, autopilot  screen, timeline, scene_code, voice, render, check
--   revision          screen, scene_code, voice, render, check  (REQ-PROD-54: it starts from the
--                     revised job's saved results, its approved timeline among them; the revision
--                     text is screened like any idea, REQ-PROD-53)
-- 'approval' is not a worker stage: a manual job waits there in 'waiting_approval'.
--
-- The database enforces the moves, not only the code (REQ-TECH-45): a stage moves only to the next
-- one in its job's list, and only once the stage it leaves has its saved result (or, leaving the
-- approval, once the approved timeline is recorded); a job ends 'done' only after its check stage's
-- result, or as a discard (of a timeline awaiting approval, or of a job waiting for budget); a
-- stage's result is written only while the job is running that stage.
--
-- The trigger functions are in their own schema, jobs_private, as the ledger's are in
-- ledger_private: nothing a client can call.
--
-- What every connection is refused, the owner's included (triggers, so they hold for `postgres` on
-- Supabase, which owns these tables and bypasses grants): deleting or truncating any of the three
-- tables; changing an ended job, a finished stage record or an ended attempt. What these triggers do
-- NOT defend against: the owner disabling a trigger, replacing a trigger function, or dropping a
-- table (DDL is the owner's; the same holds for the ledger's guards), nor two server calls racing
-- with the same claim (the row lock and the fence decide which one counts).

create schema jobs_private;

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
  -- lease_holder is an opaque token ('lease-<fence>'), not the worker's name: the creator can read
  -- this row, and the worker's name is kept in job_attempts, which only the server reads.
  fence bigint not null default 0 check (fence >= 0),
  lease_holder text,
  lease_expires_at timestamptz,
  -- REQ-TECH-55: waiting for budget. Set when the stage's worst-case reservation was refused: the job
  -- stays 'queued' (no worker, no lease, no running slot, no attempt) and shows the shortfall, which
  -- stays shown until the job is claimed or ended. lib/jobs' wakeWaitingJobs (run by every claim and
  -- lease sweep) re-evaluates it against the cap's remaining budget in the current period: it clears
  -- the mark once blocked_requested_credits fits, lowers the shortfall when a raise or freed budget
  -- brings it closer, and re-dates it to the new period when a period turns. A claim also re-checks it
  -- with the caller's current worst case BUDGET_RECHECK_SECONDS after blocked_at. blocked_cap_credits
  -- is the cap when last evaluated. The creator can end it (discardWaitingJob).
  blocked_at timestamptz,
  blocked_shortfall_credits bigint check (blocked_shortfall_credits > 0),
  blocked_cap_credits bigint check (blocked_cap_credits >= 0),
  blocked_requested_credits bigint check (blocked_requested_credits > 0),
  blocked_period date,
  -- What the creator reads about a job that failed or was refused (REQ-PROD-50, 52; REQ-TECH-51).
  -- For a failure it is one of a fixed set of sentences (end_code says which), never a worker's raw
  -- error text (REQ-TECH-45); that detail is in job_attempts.error and alerts, server-side only. For a
  -- refusal it is the model's stated reason, which REQ-TECH-51 says the creator reads.
  end_code text check (end_code in ('attempts_exhausted', 'stuck', 'internal', 'refused')),
  end_reason text,
  -- REQ-PROD-20 / REQ-TECH-50, 55: a discard ends the job as 'done' with what was already charged kept.
  -- No 'discarded' state exists in REQ-TECH-45; this column says which 'done' it was.
  discarded_at timestamptz,
  -- Where the creator's approved (edited) timeline is saved (REQ-TECH-50, REQ-PROD-18).
  approved_timeline_ref text check (approved_timeline_ref <> ''),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),

  unique (id, project_id),
  -- No cascade: a job is never deleted (triggers below), so neither is a channel that has jobs.
  foreign key (channel_id, creator_id) references public.channels (id, creator_id),
  foreign key (revision_of, project_id) references public.jobs (id, project_id),
  check ((kind = 'revision') = (revision_of is not null)),
  check ((state = 'done') = (stage is null)),
  check (state <> 'waiting_approval' or stage = 'approval'),
  check (stage is distinct from 'approval' or state in ('waiting_approval', 'failed')),
  check (stage is distinct from 'approval' or (flow = 'manual' and kind = 'first')),
  check (stage is distinct from 'timeline' or kind = 'first'),
  check (approved_timeline_ref is null or (flow = 'manual' and kind = 'first')),
  check ((state = 'running') = (lease_holder is not null)),
  check ((state = 'running') = (lease_expires_at is not null)),
  check ((blocked_at is null) = (blocked_shortfall_credits is null)),
  check ((blocked_at is null) = (blocked_cap_credits is null)),
  check ((blocked_at is null) = (blocked_period is null)),
  check ((blocked_at is null) = (blocked_requested_credits is null)),
  check (blocked_period is null or extract(day from blocked_period) = 1),
  check (blocked_at is null or state = 'queued'),
  check ((state in ('failed', 'refused')) = (end_code is not null)),
  check ((end_code is null) = (end_reason is null)),
  check (state <> 'refused' or end_code = 'refused'),
  check (state <> 'failed' or end_code in ('attempts_exhausted', 'stuck', 'internal')),
  -- The failure sentences are fixed: nothing else can be stored for the creator to read.
  check (end_code is distinct from 'attempts_exhausted'
         or end_reason = 'This video could not be made after three tries. Nothing from it is charged to your budget.'),
  check (end_code is distinct from 'stuck'
         or end_reason = 'This video was stuck and has been stopped. Nothing from it is charged to your budget.'),
  check (end_code is distinct from 'internal'
         or end_reason = 'This video could not be finished because of a problem on our side. Nothing from it is charged to your budget.'),
  check (end_code is distinct from 'refused' or length(end_reason) between 1 and 2000),
  check (discarded_at is null or state = 'done')
);

create index jobs_claimable on public.jobs (created_at, seq) where state = 'queued';
create index jobs_running_by_creator on public.jobs (creator_id) where state = 'running';
create index jobs_running_by_lease on public.jobs (lease_expires_at) where state = 'running';
create index jobs_waiting_for_budget on public.jobs (channel_id) where blocked_at is not null;
create index jobs_by_creator on public.jobs (creator_id);

-- A new job starts at the beginning: queued, at the screen stage, held by no one.
create function jobs_private.jobs_guard_insert() returns trigger
language plpgsql set search_path = '' as $$
begin
  if new.state <> 'queued' or new.stage is distinct from 'screen' or new.fence <> 0
     or new.lease_holder is not null or new.blocked_at is not null or new.discarded_at is not null
     or new.approved_timeline_ref is not null or new.end_code is not null then
    raise exception 'a job is created queued, at the screen stage, unclaimed'
      using errcode = 'check_violation';
  end if;
  -- A revision keeps the flow of the job it revises (REQ-PROD-19 / 36): a manual video's revision
  -- starts from a timeline the creator approved; an autopilot video's stays on autopilot's cap and its
  -- no-approval exception. A manual revision of an autopilot video would generate, on the manual cap,
  -- from a timeline nobody approved.
  if new.kind = 'revision' and not exists (select 1 from public.jobs p where p.id = new.revision_of and p.flow = new.flow) then
    raise exception 'a revision keeps the flow of the job it revises'
      using errcode = 'check_violation';
  end if;
  return new;
end;
$$;

create trigger jobs_guard_insert
  before insert on public.jobs
  for each row execute function jobs_private.jobs_guard_insert();

-- REQ-TECH-45: a state changes only along the allowed moves, each under its condition; the database
-- refuses any other.
--   queued           -> running            a worker claims the stage
--   queued           -> failed             the stuck-reservation backstop (REQ-TECH-26)
--   queued           -> done               the creator ends a job waiting for budget (REQ-TECH-55)
--   running          -> queued             stage finished (next stage), attempt failed or lease ran out
--   running          -> waiting_approval   timeline finished, manual flow (REQ-TECH-50)
--   running          -> done               check finished
--   running          -> failed             third attempt ended (REQ-TECH-48), or the backstop
--   running          -> refused            the model refused (REQ-TECH-51)
--   waiting_approval -> queued             approved (REQ-TECH-50)
--   waiting_approval -> done               discarded (REQ-PROD-20)
--   waiting_approval -> failed             the backstop
-- done, failed and refused are end states: an ended job never changes again.
create function jobs_private.jobs_guard_update() returns trigger
language plpgsql set search_path = '' as $$
declare
  stage_order text[];
  old_pos int;
  new_pos int;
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
       ('queued', 'running'), ('queued', 'failed'), ('queued', 'done'),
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
  if new.approved_timeline_ref is distinct from old.approved_timeline_ref
     and not (old.state = 'waiting_approval' and new.state = 'queued' and old.approved_timeline_ref is null) then
    raise exception 'job %: the approved timeline is recorded only by the approval', old.id
      using errcode = 'check_violation';
  end if;
  if new.discarded_at is distinct from old.discarded_at and new.state <> 'done' then
    raise exception 'job %: discarded_at is set only by a discard', old.id using errcode = 'check_violation';
  end if;

  -- A failure or refusal keeps the stage it happened at.
  if new.state in ('failed', 'refused') and new.stage is distinct from old.stage then
    raise exception 'job %: a job that fails or is refused keeps its stage', old.id using errcode = 'check_violation';
  end if;

  -- Ending 'done': after the check stage's result, or as a discard.
  if new.state = 'done' then
    if new.discarded_at is not null then
      if not (old.state = 'waiting_approval' or (old.state = 'queued' and old.blocked_at is not null)) then
        raise exception 'job %: only a timeline awaiting approval or a job waiting for budget can be discarded', old.id
          using errcode = 'check_violation';
      end if;
    elsif not (old.state = 'running' and old.stage = 'check'
               and exists (select 1 from public.job_stages s
                            where s.job_id = old.id and s.stage = 'check' and s.finished_at is not null)) then
      raise exception 'job %: done only once the check stage has its saved result', old.id
        using errcode = 'check_violation';
    end if;
  elsif new.stage is distinct from old.stage then
    -- A stage moves only to the next stage of this job's list, and only when the one it leaves is
    -- finished (its saved result recorded) or, leaving the approval, the approved timeline is.
    stage_order := case
      when old.kind = 'revision' then array['screen', 'scene_code', 'voice', 'render', 'check']
      when old.flow = 'manual' then array['screen', 'timeline', 'approval', 'scene_code', 'voice', 'render', 'check']
      else array['screen', 'timeline', 'scene_code', 'voice', 'render', 'check'] end;
    old_pos := array_position(stage_order, old.stage);
    new_pos := array_position(stage_order, new.stage);
    if new.stage is null or old_pos is null or new_pos is distinct from old_pos + 1 then
      raise exception 'job %: % -> % is not the next stage', old.id, old.stage, new.stage
        using errcode = 'check_violation';
    end if;
    if old.stage = 'approval' then
      if new.approved_timeline_ref is null then
        raise exception 'job %: the approval is passed only with the approved timeline recorded', old.id
          using errcode = 'check_violation';
      end if;
    elsif old.state <> 'running' or not exists (select 1 from public.job_stages s
                        where s.job_id = old.id and s.stage = old.stage and s.finished_at is not null) then
      raise exception 'job %: the % stage has no saved result, so the job cannot move on', old.id, old.stage
        using errcode = 'check_violation';
    end if;
    if (new.stage = 'approval') <> (new.state = 'waiting_approval') then
      raise exception 'job %: a manual job waits for approval after its timeline', old.id
        using errcode = 'check_violation';
    end if;
  end if;
  new.updated_at := now();
  return new;
end;
$$;

create trigger jobs_guard_update
  before update on public.jobs
  for each row execute function jobs_private.jobs_guard_update();

-- ---------------------------------------------------------------------------------------------
-- Per-stage records (REQ-PROD-49, REQ-TECH-45): where each finished stage's saved result is.
-- A row is made, unfinished, when the stage is first claimed, and only for the stage the job is
-- running; it is finished only while the job is running that stage; once finished it never changes,
-- so a finished stage can be neither redone nor overwritten.
-- ---------------------------------------------------------------------------------------------
create table public.job_stages (
  job_id uuid not null references public.jobs (id),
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

create function jobs_private.job_stages_guard_insert() returns trigger
language plpgsql set search_path = '' as $$
begin
  if new.result_ref is not null or new.finished_at is not null then
    raise exception 'stage % of job %: a stage record starts unfinished', new.stage, new.job_id
      using errcode = 'check_violation';
  end if;
  if not exists (select 1 from public.jobs j where j.id = new.job_id and j.state = 'running' and j.stage = new.stage) then
    raise exception 'stage % of job %: only the stage the job is running gets a record', new.stage, new.job_id
      using errcode = 'check_violation';
  end if;
  return new;
end;
$$;

create trigger job_stages_guard_insert
  before insert on public.job_stages
  for each row execute function jobs_private.job_stages_guard_insert();

create function jobs_private.job_stages_guard_update() returns trigger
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
  if not exists (select 1 from public.jobs j where j.id = old.job_id and j.state = 'running' and j.stage = old.stage) then
    raise exception 'stage % of job %: a stage is finished only while the job is running it', old.stage, old.job_id
      using errcode = 'check_violation';
  end if;
  return new;
end;
$$;

create trigger job_stages_guard_update
  before update on public.job_stages
  for each row execute function jobs_private.job_stages_guard_update();

-- ---------------------------------------------------------------------------------------------
-- Attempts (REQ-TECH-48, REQ-PROD-50). Counted when the stage is claimed. attempt_no is 1, 2 or 3:
-- the CHECK and the unique key together make a fourth attempt at a stage impossible to record.
-- Internal: the worker's name and its raw error text are here and nowhere a creator can read.
-- ---------------------------------------------------------------------------------------------
create table public.job_attempts (
  id bigint generated always as identity primary key,
  job_id uuid not null references public.jobs (id),
  stage text not null,
  attempt_no smallint not null check (attempt_no between 1 and 3),
  fence bigint not null,
  worker text not null check (worker <> ''),
  -- An unguessable token handed out with the claim (the fence is a small counter). A worker write
  -- that carries a token is refused unless it matches; see lib/jobs.
  claim_token uuid not null default gen_random_uuid() unique,
  claimed_at timestamptz not null,
  ended_at timestamptz,
  -- How the attempt ended. Null while it runs.
  --   finished       the stage was finished (REQ-TECH-47)
  --   failed         the worker reported a failure, or its result could not be accepted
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

create function jobs_private.job_attempts_guard_update() returns trigger
language plpgsql set search_path = '' as $$
begin
  if old.outcome is not null then
    raise exception 'attempt % is over (%): it never changes', old.id, old.outcome
      using errcode = 'check_violation';
  end if;
  if row (new.id, new.job_id, new.stage, new.attempt_no, new.fence, new.worker, new.claim_token, new.claimed_at)
     is distinct from
     row (old.id, old.job_id, old.stage, old.attempt_no, old.fence, old.worker, old.claim_token, old.claimed_at) then
    raise exception 'attempt %: only how it ended may be written', old.id
      using errcode = 'check_violation';
  end if;
  return new;
end;
$$;

create trigger job_attempts_guard_update
  before update on public.job_attempts
  for each row execute function jobs_private.job_attempts_guard_update();

-- ---------------------------------------------------------------------------------------------
-- Nothing is ever deleted or truncated: a job's record, its stage results and its attempts are the
-- history the attempt limit (REQ-PROD-50) and resume (REQ-PROD-49) rest on. Refused for every
-- connection, the owner's included.
-- ---------------------------------------------------------------------------------------------
create function jobs_private.refuse_delete_or_truncate() returns trigger
language plpgsql set search_path = '' as $$
begin
  raise exception '%: % refused; job records are never deleted', tg_table_name, tg_op
    using errcode = 'insufficient_privilege';
end;
$$;

create trigger jobs_no_delete before delete on public.jobs
  for each row execute function jobs_private.refuse_delete_or_truncate();
create trigger jobs_no_truncate before truncate on public.jobs
  for each statement execute function jobs_private.refuse_delete_or_truncate();
create trigger job_stages_no_delete before delete on public.job_stages
  for each row execute function jobs_private.refuse_delete_or_truncate();
create trigger job_stages_no_truncate before truncate on public.job_stages
  for each statement execute function jobs_private.refuse_delete_or_truncate();
create trigger job_attempts_no_delete before delete on public.job_attempts
  for each row execute function jobs_private.refuse_delete_or_truncate();
create trigger job_attempts_no_truncate before truncate on public.job_attempts
  for each statement execute function jobs_private.refuse_delete_or_truncate();

-- ---------------------------------------------------------------------------------------------
-- Grants and row-level security, in the ledger's form (20261204010200_budget_ledger_rls.sql,
-- docs/evidence/supabase.md 3.1 to 3.12): first take everything away from anon, authenticated and
-- service_role on every object this migration creates (Supabase's default privileges grant some or
-- all of it at creation), then grant back the minimum. A creator's own session reads its own jobs
-- and their stage records and writes nothing; job_attempts (worker names, raw error text, claim
-- tokens) is internal, like cost_log. service_role gets no DELETE, TRUNCATE, REFERENCES or TRIGGER,
-- and no sequence privilege (an identity column's next value needs none).
-- ---------------------------------------------------------------------------------------------
revoke all on table public.jobs, public.job_stages, public.job_attempts from anon, authenticated, service_role;
revoke all on sequence public.jobs_seq_seq, public.job_attempts_id_seq from anon, authenticated, service_role;
revoke all on all functions in schema jobs_private from public, anon, authenticated, service_role;
revoke all on schema jobs_private from public, anon, authenticated, service_role;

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
