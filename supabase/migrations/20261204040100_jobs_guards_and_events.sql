-- Jobs, after the phase-3 Verifier (docs/verification/ledger-jobs-ops-phase3-2026-12-04.md):
--
-- 1. F6 (REQ-TECH-45, 55): the "waiting for budget" mark is guarded. The discard of a job waiting for
--    budget is a defined move, and the database took "waiting" from the blocked_* columns, which nothing
--    checked: by hand, a job that never ran could be marked and then discarded 'done'. Now a mark can be
--    set (or set again, with a new time or a new amount asked for) only
--      - at a charged stage (not screen, not approval: screening is never reserved, REQ-PROD-53),
--      - when that stage has no reservation (a stage that holds budget, or whose budget was settled or
--        released, is not waiting for any),
--      - when those credits really do not fit what the job's cap has left in the mark's period
--        (cap - spent - reserved, read from the ledger's counters), and
--      - with a shortfall no larger than what they are short by.
--    (lib/jobs sets the mark under a savepoint: if budget freed by another transaction since the refused
--    reservation makes the mark wrong, it is refused and the job stays queued, tried again next claim.)
--    While a mark stays, only its shortfall, cap and period may change (lib/jobs' wakeWaitingJobs);
--    the credits asked for and the time it was set stay. Clearing it is always allowed.
--    What the database still cannot check: that the credits asked for are the stage's real worst case
--    (no worst-case figure is stored anywhere). A hand-made mark at a charged stage that asks for more
--    than the cap has left is accepted, and its job can then be discarded, as a real one can.
--
-- 2. REQ-TECH-48 (the Verifier's recorded risk): a job is 'running' only with an open attempt for its
--    current claim. A deferred constraint trigger checks it when the transaction commits (the claim moves
--    the job to running before it records the attempt, in one transaction): a job in 'running' must have
--    an attempt with its current fence, at its current stage, not ended. So attempts cannot be skipped by
--    putting a job to running directly in SQL.
--
-- 3. F3 (REQ-TECH-62 as amended: "each approval, discard and wait for budget"): the approval's time is
--    kept (jobs.approved_at), and every approval, discard and change of the wait-for-budget mark is written
--    to an append-only table, job_events, by a trigger on jobs, so it is recorded however the change was
--    made. The job history (next migration) reads it.
--
-- 4. F4 (REQ-TECH-47 as amended: a late worker's cost is written "at no more than the stage's worst-case
--    cost"): the worst case each charged stage reserved is kept, in millionths, on its stage record
--    (job_stages.worst_case_micros, written with the record at the stage's first claim and never changed),
--    so the bound is that figure exactly, not the reservation rounded up to whole credits. Screening
--    reserves nothing and has no worst case: null.
--
-- The guard functions are replaced whole (create or replace); everything they checked before they still
-- check.

alter table public.jobs add column approved_at timestamptz;
alter table public.jobs add constraint jobs_approved_at_with_timeline check (approved_at is null or approved_timeline_ref is not null);

create or replace function jobs_private.jobs_guard_update() returns trigger
language plpgsql set search_path = '' as $$
declare
  stage_order text[];
  old_pos int;
  new_pos int;
  remaining bigint;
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
  -- The approval's time is written by the approval only, and always with it (the database's clock if the
  -- writer gave none).
  if old.state = 'waiting_approval' and new.state = 'queued' and old.approved_at is null then
    if new.approved_at is null then
      new.approved_at := now();
    end if;
  elsif new.approved_at is distinct from old.approved_at then
    raise exception 'job %: approved_at is written only by the approval', old.id
      using errcode = 'check_violation';
  end if;
  if new.discarded_at is distinct from old.discarded_at and new.state <> 'done' then
    raise exception 'job %: discarded_at is set only by a discard', old.id using errcode = 'check_violation';
  end if;

  -- REQ-TECH-55: the wait-for-budget mark (see this migration's header).
  if new.blocked_at is not null then
    if old.blocked_at is null or new.blocked_at <> old.blocked_at
       or new.blocked_requested_credits <> old.blocked_requested_credits then
      if new.stage is null or new.stage in ('screen', 'approval') then
        raise exception 'job %: only a charged stage waits for budget (it is at %)', old.id, coalesce(new.stage, 'no stage')
          using errcode = 'check_violation';
      end if;
      if exists (select 1 from public.reservations r where r.job_id = old.id and r.stage = new.stage) then
        raise exception 'job %: the % stage already has its reservation, so it is not waiting for budget', old.id, new.stage
          using errcode = 'check_violation';
      end if;
      if new.blocked_shortfall_credits > new.blocked_requested_credits then
        raise exception 'job %: a shortfall cannot be more than the credits asked for', old.id
          using errcode = 'check_violation';
      end if;
      select greatest(0, c.cap_credits - coalesce(p.spent_credits + p.reserved_credits, 0)) into remaining
        from public.budget_caps c
        left join public.cap_periods p on p.cap_id = c.id and p.period_start = new.blocked_period
       where c.channel_id = old.channel_id and c.kind = old.flow;
      if remaining is null or new.blocked_requested_credits <= remaining then
        raise exception 'job %: % credits fit what its cap has left (%), so it is not waiting for budget', old.id, new.blocked_requested_credits, remaining
          using errcode = 'check_violation';
      end if;
      if new.blocked_shortfall_credits > new.blocked_requested_credits - remaining then
        raise exception 'job %: the shortfall shown (%) is more than the stage is short (%)', old.id, new.blocked_shortfall_credits, new.blocked_requested_credits - remaining
          using errcode = 'check_violation';
      end if;
    elsif new.blocked_shortfall_credits > new.blocked_requested_credits then
      raise exception 'job %: a shortfall cannot be more than the credits asked for', old.id
        using errcode = 'check_violation';
    end if;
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

-- ---------------------------------------------------------------------------------------------
-- 2. A running job has an open attempt for its claim (REQ-TECH-48), checked at commit.
-- ---------------------------------------------------------------------------------------------
create function jobs_private.jobs_running_has_attempt() returns trigger
language plpgsql set search_path = '' as $$
declare
  j record;
begin
  -- The job as it is at commit, not as this one change left it. Fired by a change to the job or to one
  -- of its attempts (ending the attempt while the job stays running is refused the same way).
  select id, state, fence, stage into j from public.jobs where id = new.job_id;
  if j.state = 'running' and not exists (
       select 1 from public.job_attempts a
        where a.job_id = j.id and a.fence = j.fence and a.stage = j.stage and a.outcome is null) then
    raise exception 'job %: running with no open attempt for its claim (fence %); attempts are counted when a stage is claimed', j.id, j.fence
      using errcode = 'check_violation';
  end if;
  return null;
end;
$$;

-- On jobs the row's own id is the job: a view of NEW with job_id is not available, so a small wrapper.
create function jobs_private.jobs_running_has_attempt_on_job() returns trigger
language plpgsql set search_path = '' as $$
declare
  j record;
begin
  select id, state, fence, stage into j from public.jobs where id = new.id;
  if j.state = 'running' and not exists (
       select 1 from public.job_attempts a
        where a.job_id = j.id and a.fence = j.fence and a.stage = j.stage and a.outcome is null) then
    raise exception 'job %: running with no open attempt for its claim (fence %); attempts are counted when a stage is claimed', j.id, j.fence
      using errcode = 'check_violation';
  end if;
  return null;
end;
$$;

create constraint trigger jobs_running_has_attempt
  after insert or update on public.jobs
  deferrable initially deferred
  for each row execute function jobs_private.jobs_running_has_attempt_on_job();

create constraint trigger job_attempts_running_job_keeps_one
  after update on public.job_attempts
  deferrable initially deferred
  for each row execute function jobs_private.jobs_running_has_attempt();

-- ---------------------------------------------------------------------------------------------
-- 3. Job events: approvals, discards and waits for budget (REQ-TECH-62, REQ-TECH-50, 55).
--   approved             the creator approved the timeline (at: approved_at)
--   discarded            the creator discarded the timeline or a job waiting for budget (at: discarded_at)
--   budget_wait_started  the mark was set: the stage's worst case did not fit (at: blocked_at)
--   budget_wait_changed  re-evaluated while still short: a new shortfall, cap or period, or a new refusal
--   budget_wait_ended    the mark was cleared: it fits now, the stage was claimed, or the job ended
-- Written only by the trigger on jobs (a direct insert is refused), never changed or deleted, by any
-- connection. Times are the job row's own where it has one, else the database's clock.
-- ---------------------------------------------------------------------------------------------
create table public.job_events (
  id bigint generated always as identity primary key,
  job_id uuid not null references public.jobs (id),
  at timestamptz not null,
  kind text not null check (kind in ('approved', 'discarded', 'budget_wait_started', 'budget_wait_changed', 'budget_wait_ended')),
  detail jsonb not null default '{}'::jsonb check (jsonb_typeof(detail) = 'object')
);

create index job_events_by_job on public.job_events (job_id, at, id);

create function jobs_private.job_events_guard_insert() returns trigger
language plpgsql set search_path = '' as $$
begin
  -- Depth 1 is a statement run directly; the trigger on jobs inserts at depth 2.
  if pg_trigger_depth() < 2 then
    raise exception 'job_events are written only by the trigger on jobs'
      using errcode = 'insufficient_privilege';
  end if;
  return new;
end;
$$;

create trigger job_events_guard_insert
  before insert on public.job_events
  for each row execute function jobs_private.job_events_guard_insert();

create trigger job_events_no_update_or_delete
  before update or delete on public.job_events
  for each row execute function jobs_private.refuse_delete_or_truncate();
create trigger job_events_no_truncate
  before truncate on public.job_events
  for each statement execute function jobs_private.refuse_delete_or_truncate();

-- Runs as whoever changed the job (no SECURITY DEFINER in jobs_private): service_role, which may update
-- jobs, is granted INSERT on job_events for it; job_events_guard_insert refuses any insert not made by
-- this trigger.
create function jobs_private.jobs_record_events() returns trigger
language plpgsql set search_path = '' as $$
begin
  if old.state = 'waiting_approval' and new.state = 'queued' then
    insert into public.job_events (job_id, at, kind, detail)
    values (new.id, coalesce(new.approved_at, now()), 'approved', jsonb_build_object('approvedTimelineRef', new.approved_timeline_ref));
  end if;
  if old.discarded_at is null and new.discarded_at is not null then
    insert into public.job_events (job_id, at, kind, detail)
    values (new.id, new.discarded_at, 'discarded', jsonb_build_object(
      'of', case when old.state = 'waiting_approval' then 'timeline' else 'waiting_for_budget' end,
      'stage', old.stage));
  end if;
  if old.blocked_at is not null and new.blocked_at is null then
    insert into public.job_events (job_id, at, kind, detail)
    values (new.id, now(), 'budget_wait_ended', jsonb_build_object(
      'stage', old.stage,
      'how', case new.state when 'running' then 'claimed' when 'done' then 'discarded' when 'failed' then 'failed' else 'fits' end));
  end if;
  if new.blocked_at is not null and old.blocked_at is null then
    insert into public.job_events (job_id, at, kind, detail)
    values (new.id, new.blocked_at, 'budget_wait_started', jsonb_build_object(
      'stage', new.stage, 'requestedCredits', new.blocked_requested_credits, 'shortfallCredits', new.blocked_shortfall_credits,
      'capCredits', new.blocked_cap_credits, 'periodStart', new.blocked_period::text));
  elsif new.blocked_at is not null and row (new.blocked_at, new.blocked_shortfall_credits, new.blocked_cap_credits, new.blocked_requested_credits, new.blocked_period)
        is distinct from row (old.blocked_at, old.blocked_shortfall_credits, old.blocked_cap_credits, old.blocked_requested_credits, old.blocked_period) then
    insert into public.job_events (job_id, at, kind, detail)
    values (new.id, greatest(new.blocked_at, now()), 'budget_wait_changed', jsonb_build_object(
      'stage', new.stage, 'requestedCredits', new.blocked_requested_credits, 'shortfallCredits', new.blocked_shortfall_credits,
      'capCredits', new.blocked_cap_credits, 'periodStart', new.blocked_period::text));
  end if;
  return null;
end;
$$;

create trigger jobs_record_events
  after update on public.jobs
  for each row execute function jobs_private.jobs_record_events();

-- Grants and row-level security, as for the other jobs tables: nothing for anon or authenticated (the
-- history is the team's); service_role reads, and inserts only through the trigger above.
revoke all on table public.job_events from anon, authenticated, service_role;
revoke all on sequence public.job_events_id_seq from anon, authenticated, service_role;
revoke all on all functions in schema jobs_private from public, anon, authenticated, service_role;
alter table public.job_events enable row level security;
grant select, insert on public.job_events to service_role;

-- ---------------------------------------------------------------------------------------------
-- 4. The stage's reserved worst case, kept for the late-cost bound (REQ-TECH-47).
-- ---------------------------------------------------------------------------------------------
alter table public.job_stages add column worst_case_micros bigint check (worst_case_micros > 0);
alter table public.job_stages add constraint job_stages_worst_case_charged_only check (stage <> 'screen' or worst_case_micros is null);

create or replace function jobs_private.job_stages_guard_update() returns trigger
language plpgsql set search_path = '' as $$
begin
  if old.finished_at is not null then
    raise exception 'stage % of job % is finished: its saved result never changes', old.stage, old.job_id
      using errcode = 'check_violation';
  end if;
  if row (new.job_id, new.stage, new.first_claimed_at, new.worst_case_micros)
     is distinct from row (old.job_id, old.stage, old.first_claimed_at, old.worst_case_micros) then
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

revoke all on all functions in schema jobs_private from public, anon, authenticated, service_role;
