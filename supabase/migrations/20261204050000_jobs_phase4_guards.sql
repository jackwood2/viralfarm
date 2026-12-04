-- Jobs, after the phase-4 Verifier (docs/verification/ledger-jobs-ops-agent-phase4-2026-12-04.md):
--
-- 1. G1 (REQ-TECH-45, 55): the wait-for-budget mark needs the refusal behind it on record. Before, the mark was
--    checked against the ledger's counters, but the credits asked for were the writer's own figure, so a hand-made
--    mark at a charged stage asking for more than the cap had left was accepted and its job could be discarded
--    'done'. Now every refused reservation that marks a job is recorded in job_budget_refusals (append-only, for
--    every connection), and a mark (a new one, or one set again with a new time or a new amount) is accepted only
--    with a refusal of exactly those credits, at that stage and period, recorded IN THE SAME TRANSACTION. The
--    refusal row is checked when written: the job is queued at that charged stage, the stage has no reservation,
--    and the credits really do not fit what the cap has left (read from the ledger's counters; the cap and what was
--    left are stored as the database computed them, not as the writer said).
--    What remains (stated plainly): the database still cannot know a stage's real worst case before it is claimed
--    (it is computed by lib/jobs' caller from config and the job). A connection allowed to write both rows (the
--    owner, or service_role) can still record a refusal of a figure of its choosing and mark the job in one
--    transaction. What it can no longer do is mark a job with a single UPDATE, or reuse a refusal made earlier;
--    and the refusal it writes stays in an append-only table nobody can change or delete.
--
-- 2. G2 (REQ-TECH-62's history): an event in job_events must say what the job's own row says. The insert guard took
--    "pg_trigger_depth() >= 2" to mean "written by the trigger on jobs", and any trigger at depth 1 qualified,
--    including one service_role can create on a temporary table. SECURITY DEFINER (the other way to make the trigger
--    the only writer) is refused by this repo's tests for every private schema, so the guard now checks content: an
--    event is accepted only if it is exactly the event the trigger on jobs writes for the job's current row:
--      approved             the job's approved_at and approved timeline; only once per job
--      discarded            the job's discarded_at, of a timeline or of a wait for budget (whichever the job was in);
--                           only once per job
--      budget_wait_started  the job's current mark, at its blocked_at, when no wait is open
--      budget_wait_changed  the job's current mark, at greatest(blocked_at, now()), while a wait is open, and only if
--                           it differs from the wait's latest event
--      budget_wait_ended    at now(), when the job has no mark and a wait is open, saying how it ended from the job's
--                           state
--    So an event can only repeat what the jobs row already records, at the time the trigger would give it, once.
--    What remains: a connection that can run its own trigger could write such an event a moment before the trigger
--    on jobs would (it would then be refused as a duplicate, and the job's change rolled back): no false fact, at
--    worst a refused change.
--
-- 3. G3 (REQ-TECH-47 as amended): screening keeps a worst case too. Screening is never reserved (REQ-PROD-53), but it
--    is an agent stage with ceilings (REQ-TECH-53), so lib/jobs now asks for its worst case at the first claim and
--    keeps it on the stage record like every other stage's; a late worker's screening cost is bounded by it. The
--    constraint that kept screen's worst case null is dropped.

-- ---------------------------------------------------------------------------------------------
-- 3. Screening's worst case.
-- ---------------------------------------------------------------------------------------------
alter table public.job_stages drop constraint job_stages_worst_case_charged_only;

-- ---------------------------------------------------------------------------------------------
-- 1. The refusal behind a wait for budget.
-- ---------------------------------------------------------------------------------------------
create table public.job_budget_refusals (
  id bigint generated always as identity primary key,
  job_id uuid not null references public.jobs (id),
  stage text not null,
  requested_credits bigint not null check (requested_credits > 0),
  -- As the database computed them when the row was written (the writer's values are replaced).
  cap_credits bigint not null default 0 check (cap_credits >= 0),
  remaining_credits bigint not null default 0 check (remaining_credits >= 0),
  period_start date not null check (extract(day from period_start) = 1),
  at timestamptz not null default now(),
  -- The writing transaction (txid_current()): a mark needs a refusal of its own transaction.
  xact bigint not null default 0
);

create index job_budget_refusals_by_job on public.job_budget_refusals (job_id, stage, xact);

create function jobs_private.job_budget_refusals_guard_insert() returns trigger
language plpgsql set search_path = '' as $$
declare
  j record;
  cap bigint;
  remaining bigint;
begin
  select state, stage, channel_id, flow into j from public.jobs where id = new.job_id;
  if not found then
    raise exception 'no job %', new.job_id using errcode = 'check_violation';
  end if;
  if j.state <> 'queued' or j.stage is distinct from new.stage then
    raise exception 'job %: a refusal is recorded only for a queued job at its current stage (it is % at %)', new.job_id, j.state, coalesce(j.stage, 'no stage')
      using errcode = 'check_violation';
  end if;
  if new.stage in ('screen', 'approval') then
    raise exception 'job %: only a charged stage is refused budget (it is at %)', new.job_id, new.stage
      using errcode = 'check_violation';
  end if;
  if exists (select 1 from public.reservations r where r.job_id = new.job_id and r.stage = new.stage) then
    raise exception 'job %: the % stage already has its reservation, so it was not refused', new.job_id, new.stage
      using errcode = 'check_violation';
  end if;
  select c.cap_credits, greatest(0, c.cap_credits - coalesce(p.spent_credits + p.reserved_credits, 0)) into cap, remaining
    from public.budget_caps c
    left join public.cap_periods p on p.cap_id = c.id and p.period_start = new.period_start
   where c.channel_id = j.channel_id and c.kind = j.flow;
  if remaining is null or new.requested_credits <= remaining then
    raise exception 'job %: % credits fit what its cap has left (%), so they were not refused', new.job_id, new.requested_credits, remaining
      using errcode = 'check_violation';
  end if;
  new.cap_credits := cap;
  new.remaining_credits := remaining;
  new.at := now();
  new.xact := txid_current();
  return new;
end;
$$;

create trigger job_budget_refusals_guard_insert
  before insert on public.job_budget_refusals
  for each row execute function jobs_private.job_budget_refusals_guard_insert();

create trigger job_budget_refusals_no_update_or_delete
  before update or delete on public.job_budget_refusals
  for each row execute function jobs_private.refuse_delete_or_truncate();
create trigger job_budget_refusals_no_truncate
  before truncate on public.job_budget_refusals
  for each statement execute function jobs_private.refuse_delete_or_truncate();

-- The mark needs its refusal. A separate BEFORE UPDATE trigger, so jobs_guard_update stays as it was; it fires
-- after it (triggers of one kind fire in name order: jobs_guard_update, then jobs_mark_needs_refusal).
create function jobs_private.jobs_mark_needs_refusal() returns trigger
language plpgsql set search_path = '' as $$
begin
  if new.blocked_at is not null
     and (old.blocked_at is null or new.blocked_at <> old.blocked_at
          or new.blocked_requested_credits <> old.blocked_requested_credits) then
    if not exists (select 1 from public.job_budget_refusals r
                    where r.job_id = old.id and r.stage = new.stage
                      and r.requested_credits = new.blocked_requested_credits
                      and r.period_start = new.blocked_period
                      and r.xact = txid_current()) then
      raise exception 'job %: a wait for budget is marked only with the refused reservation behind it (job_budget_refusals), recorded in the same transaction', old.id
        using errcode = 'check_violation';
    end if;
  end if;
  return new;
end;
$$;

create trigger jobs_mark_needs_refusal
  before update on public.jobs
  for each row execute function jobs_private.jobs_mark_needs_refusal();

-- ---------------------------------------------------------------------------------------------
-- 2. An event says what the job's row says.
-- ---------------------------------------------------------------------------------------------
create or replace function jobs_private.job_events_guard_insert() returns trigger
language plpgsql set search_path = '' as $$
declare
  j record;
  last_budget record;
  open_wait boolean;
  expected_at timestamptz;
  expected jsonb;
  mark jsonb;
begin
  -- Depth 1 is a statement run directly; the trigger on jobs inserts at depth 2.
  if pg_trigger_depth() < 2 then
    raise exception 'job_events are written only by the trigger on jobs'
      using errcode = 'insufficient_privilege';
  end if;
  select * into j from public.jobs where id = new.job_id;
  if not found then
    raise exception 'job_events: no job %', new.job_id using errcode = 'insufficient_privilege';
  end if;
  select e.kind, e.at, e.detail into last_budget from public.job_events e
   where e.job_id = new.job_id and e.kind in ('budget_wait_started', 'budget_wait_changed', 'budget_wait_ended')
   order by e.id desc limit 1;
  open_wait := found and last_budget.kind <> 'budget_wait_ended';
  mark := jsonb_build_object(
    'stage', j.stage, 'requestedCredits', j.blocked_requested_credits, 'shortfallCredits', j.blocked_shortfall_credits,
    'capCredits', j.blocked_cap_credits, 'periodStart', j.blocked_period::text);

  if new.kind = 'approved' then
    if j.approved_at is null or exists (select 1 from public.job_events e where e.job_id = new.job_id and e.kind = 'approved') then
      raise exception 'job_events: job % has no approval to record', new.job_id using errcode = 'insufficient_privilege';
    end if;
    expected_at := j.approved_at;
    expected := jsonb_build_object('approvedTimelineRef', j.approved_timeline_ref);
  elsif new.kind = 'discarded' then
    if j.discarded_at is null or exists (select 1 from public.job_events e where e.job_id = new.job_id and e.kind = 'discarded') then
      raise exception 'job_events: job % has no discard to record', new.job_id using errcode = 'insufficient_privilege';
    end if;
    expected_at := j.discarded_at;
    expected := case when open_wait
      then jsonb_build_object('of', 'waiting_for_budget', 'stage', last_budget.detail -> 'stage')
      else jsonb_build_object('of', 'timeline', 'stage', 'approval') end;
  elsif new.kind = 'budget_wait_started' then
    if j.blocked_at is null or open_wait then
      raise exception 'job_events: job % has no new wait for budget to record', new.job_id using errcode = 'insufficient_privilege';
    end if;
    expected_at := j.blocked_at;
    expected := mark;
  elsif new.kind = 'budget_wait_changed' then
    if j.blocked_at is null or not open_wait then
      raise exception 'job_events: job % has no wait for budget to change', new.job_id using errcode = 'insufficient_privilege';
    end if;
    expected_at := greatest(j.blocked_at, now());
    expected := mark;
    if last_budget.detail = expected and last_budget.at = expected_at then
      raise exception 'job_events: job %''s wait for budget has not changed', new.job_id using errcode = 'insufficient_privilege';
    end if;
  elsif new.kind = 'budget_wait_ended' then
    if j.blocked_at is not null or not open_wait then
      raise exception 'job_events: job % has no wait for budget that ended', new.job_id using errcode = 'insufficient_privilege';
    end if;
    expected_at := now();
    expected := jsonb_build_object('stage', last_budget.detail -> 'stage',
      'how', case j.state when 'running' then 'claimed' when 'done' then 'discarded' when 'failed' then 'failed' else 'fits' end);
  else
    raise exception 'job_events: unknown kind %', new.kind using errcode = 'insufficient_privilege';
  end if;

  if new.at is distinct from expected_at or new.detail is distinct from expected then
    raise exception 'job_events: a % event for job % must say what the job''s row says', new.kind, new.job_id
      using errcode = 'insufficient_privilege';
  end if;
  return new;
end;
$$;

-- Grants and row-level security, as for the other jobs tables: nothing for anon or authenticated; service_role reads
-- and appends (lib/jobs records a refusal when it marks a job).
revoke all on table public.job_budget_refusals from anon, authenticated, service_role;
revoke all on sequence public.job_budget_refusals_id_seq from anon, authenticated, service_role;
alter table public.job_budget_refusals enable row level security;
grant select, insert on public.job_budget_refusals to service_role;
revoke all on all functions in schema jobs_private from public, anon, authenticated, service_role;
