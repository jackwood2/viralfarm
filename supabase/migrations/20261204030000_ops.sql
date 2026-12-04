-- Watching the system (REQ-TECH-61 to 66). The code that uses this is lib/ops/.
--
-- Two tables and one schema of read-only helpers:
--   ops_task_runs            one row per run of a scheduled task (REQ-TECH-64): which task, which
--                            scheduler, when it started and finished, whether it succeeded or the
--                            error, and a short summary of counts. Written once, never rewritten.
--   alert_delivery_attempts  one row per attempt to deliver an alert to ALERT_WEBHOOK_URL
--                            (REQ-TECH-63). `alerts` refuses UPDATE for every connection, so whether
--                            an alert was delivered is not a column there: it is "has a successful
--                            attempt here". Append-only, so a delivery once recorded can never be
--                            undone, and a success can be recorded only with a 2xx status.
--   ops_private              the job history (REQ-TECH-62) and the delivery state of each alert, as a
--                            function and a view. Not an exposed schema, and nobody but the owner may
--                            use it, so a creator's session can neither call nor read them.
--
-- Times in these tables come from the caller (lib/ops passes its clock, which is the database's or
-- the scheduler's), so they are columns without a default.
--
-- Privileges follow 20261204010200_budget_ledger_rls.sql and 20261204020000_jobs.sql
-- (docs/evidence/supabase.md, 3.1 to 3.12): first every privilege is revoked from anon, authenticated
-- and service_role on everything created here (Supabase's default privileges may have granted some or
-- all of it), then the minimum is granted back. Nothing here is granted to anon or authenticated: no
-- creator reads how the system is run. Guards that must hold for every connection, the owner's
-- included, are triggers (the server connects as the owner, `postgres`, which bypasses grants).

create schema ops_private;

-- ---------------------------------------------------------------------------------------------
-- Scheduler heartbeats (REQ-TECH-64)
-- ---------------------------------------------------------------------------------------------
create table public.ops_task_runs (
  id bigint generated always as identity primary key,
  task text not null check (task ~ '^[a-z][a-z0-9_]{0,63}$'),
  -- Which scheduler process ran it: an opaque id it chose at start, not a host name.
  scheduler_id text not null check (scheduler_id ~ '^[A-Za-z0-9_.:-]{1,64}$'),
  started_at timestamptz not null,
  finished_at timestamptz not null,
  ok boolean not null,
  -- The error's name and a short, credential-checked message (lib/ops/scheduler.ts). Team-only.
  error text check (error is null or length(error) between 1 and 500),
  -- What the run did, as counts and flags only (no text): e.g. {"requeued": 2, "failed": 0}.
  summary jsonb not null default '{}'::jsonb check (jsonb_typeof(summary) = 'object'),
  check (finished_at >= started_at),
  check (ok = (error is null))
);

create index ops_task_runs_by_task on public.ops_task_runs (task, started_at desc);
create index ops_task_runs_ok_by_task on public.ops_task_runs (task, finished_at desc) where ok;

-- A heartbeat is a record of what happened: never rewritten. (Deleting old rows is allowed to the
-- owner, so the table can be pruned; no API role is granted DELETE.)
create function ops_private.refuse_rewrite() returns trigger
language plpgsql set search_path = '' as $$
begin
  raise exception '% on %.% refused: this table is a record of what happened and is never rewritten', tg_op, tg_table_schema, tg_table_name
    using errcode = 'insufficient_privilege';
end;
$$;

create trigger ops_task_runs_no_update
  before update on public.ops_task_runs
  for each row execute function ops_private.refuse_rewrite();

-- ---------------------------------------------------------------------------------------------
-- Alert delivery (REQ-TECH-63)
-- ---------------------------------------------------------------------------------------------
create table public.alert_delivery_attempts (
  id bigint generated always as identity primary key,
  -- Not a foreign key: a key referencing alerts would make `truncate alerts` fail with Postgres's
  -- own error before the alerts table's guard can refuse it. The insert trigger checks it instead
  -- (alerts rows are never deleted, so the check cannot go stale).
  alert_id bigint not null,
  attempt_no integer not null check (attempt_no >= 1),
  attempted_at timestamptz not null,
  ok boolean not null,
  -- The address's answer, if it answered.
  http_status integer check (http_status between 100 and 599),
  -- Why it failed, as a short code (timeout, network, http_503, redirect_302, ...), never the
  -- address's reply or an error's text: the reply could echo anything.
  error text check (error ~ '^[a-z][a-z0-9_]{0,63}$'),
  unique (alert_id, attempt_no),
  -- Delivered only on a success status from the address.
  check (not ok or (http_status between 200 and 299 and error is null)),
  check (ok or error is not null)
);

-- An alert is delivered at most once on record (a second delivery can happen, at least once, but is
-- not recorded twice).
create unique index alert_delivery_attempts_one_success on public.alert_delivery_attempts (alert_id) where ok;
create index alert_delivery_attempts_by_alert on public.alert_delivery_attempts (alert_id, attempt_no desc);

-- An attempt names a real alert, and none is recorded for an alert already delivered.
create function ops_private.alert_delivery_attempts_guard_insert() returns trigger
language plpgsql set search_path = '' as $$
begin
  if not exists (select 1 from public.alerts a where a.id = new.alert_id) then
    raise exception 'no alert %', new.alert_id using errcode = 'foreign_key_violation';
  end if;
  if exists (select 1 from public.alert_delivery_attempts d where d.alert_id = new.alert_id and d.ok) then
    raise exception 'alert % is already delivered', new.alert_id using errcode = 'unique_violation';
  end if;
  return new;
end;
$$;

create trigger alert_delivery_attempts_guard_insert
  before insert on public.alert_delivery_attempts
  for each row execute function ops_private.alert_delivery_attempts_guard_insert();

create trigger alert_delivery_attempts_no_update_or_delete
  before update or delete on public.alert_delivery_attempts
  for each row execute function ops_private.refuse_rewrite();
create trigger alert_delivery_attempts_no_truncate
  before truncate on public.alert_delivery_attempts
  for each statement execute function ops_private.refuse_rewrite();

-- Each alert with its delivery state.
create view ops_private.alert_delivery_state as
select a.id as alert_id,
       a.kind,
       a.job_id,
       a.created_at,
       s.attempted_at as delivered_at,
       coalesce(n.attempts, 0)::int as attempts,
       l.attempted_at as last_attempt_at,
       l.http_status as last_http_status,
       l.error as last_error
  from public.alerts a
  left join public.alert_delivery_attempts s on s.alert_id = a.id and s.ok
  left join lateral (select count(*) as attempts from public.alert_delivery_attempts d where d.alert_id = a.id) n on true
  left join lateral (select d.attempted_at, d.http_status, d.error from public.alert_delivery_attempts d
                      where d.alert_id = a.id order by d.attempt_no desc limit 1) l on true;

-- ---------------------------------------------------------------------------------------------
-- The job history (REQ-TECH-62): every stage, attempt, claim, cost, reservation, ledger entry and
-- alert of one job, as events. `rank` orders events written in one transaction (which share one
-- now()) in the order the code writes them; `seq` is the row's own id.
-- ---------------------------------------------------------------------------------------------
create function ops_private.job_history(p_job_id uuid)
returns table (at timestamptz, rank integer, seq bigint, kind text, fields jsonb)
language sql stable set search_path = '' as $$
  select j.created_at, 0, j.seq, 'job_created',
         jsonb_build_object('creatorId', j.creator_id, 'channelId', j.channel_id, 'projectId', j.project_id,
                            'flow', j.flow, 'jobKind', j.kind, 'revisionOf', j.revision_of)
    from public.jobs j where j.id = p_job_id
  union all
  select s.first_claimed_at, 1, 0, 'stage_started', jsonb_build_object('stage', s.stage)
    from public.job_stages s where s.job_id = p_job_id
  union all
  select r.opened_at, 2, r.id, 'reservation_opened',
         jsonb_build_object('reservationId', r.id, 'stage', r.stage, 'credits', r.credits,
                            'operationKey', r.operation_key, 'periodStart', r.period_start::text)
    from public.reservations r where r.job_id = p_job_id
  union all
  select a.claimed_at, 3, a.id, 'attempt_claimed',
         jsonb_build_object('attemptId', a.id, 'stage', a.stage, 'attempt', a.attempt_no, 'fence', a.fence, 'worker', a.worker)
    from public.job_attempts a where a.job_id = p_job_id
  union all
  select c.created_at, 4, c.id, 'cost',
         jsonb_build_object('costId', c.id, 'stage', c.stage, 'attempt', c.attempt, 'provider', c.provider, 'unit', c.unit,
                            'unitsUsed', c.units_used, 'costMicros', c.cost_micros, 'borneBy', c.borne_by,
                            'operationKey', c.operation_key, 'callId', c.call_id)
    from public.cost_log c where c.job_id = p_job_id
  union all
  select e.created_at, case when e.kind = 'spend' then 5 else 8 end, e.id, 'ledger_entry',
         jsonb_build_object('entryId', e.id, 'entryKind', e.kind, 'stage', e.stage, 'credits', e.credits,
                            'providerCostMicros', e.provider_cost_micros, 'periodStart', e.period_start::text,
                            'offsetsEntryId', e.offsets_entry_id, 'reservationId', e.reservation_id,
                            'operationKey', e.operation_key)
    from public.ledger_entries e where e.job_id = p_job_id
  union all
  select s.finished_at, 6, 0, 'stage_finished',
         jsonb_build_object('stage', s.stage, 'attempt', s.finished_attempt, 'resultRef', s.result_ref,
                            'actualCostMicros', s.actual_cost_micros)
    from public.job_stages s where s.job_id = p_job_id and s.finished_at is not null
  union all
  select a.ended_at, 7, a.id, 'attempt_ended',
         jsonb_build_object('attemptId', a.id, 'stage', a.stage, 'attempt', a.attempt_no, 'outcome', a.outcome, 'error', a.error)
    from public.job_attempts a where a.job_id = p_job_id and a.ended_at is not null
  union all
  select r.closed_at, 9, r.id, 'reservation_closed',
         jsonb_build_object('reservationId', r.id, 'stage', r.stage, 'state', r.state, 'credits', r.credits)
    from public.reservations r where r.job_id = p_job_id and r.closed_at is not null
  union all
  -- An ended job never changes again (jobs_guard_update), so updated_at is when it ended.
  select j.updated_at, 10, j.seq, 'job_ended',
         jsonb_build_object('state', j.state, 'stage', j.stage, 'endCode', j.end_code, 'discarded', j.discarded_at is not null)
    from public.jobs j where j.id = p_job_id and j.state in ('done', 'failed', 'refused')
  union all
  select a.created_at, 11, a.id, 'alert',
         jsonb_build_object('alertId', a.id, 'alertKind', a.kind, 'operationKey', a.operation_key, 'detail', a.detail)
    from public.alerts a where a.job_id = p_job_id
  union all
  select d.attempted_at, 12, d.id, 'alert_delivery',
         jsonb_build_object('alertId', d.alert_id, 'attempt', d.attempt_no, 'ok', d.ok, 'httpStatus', d.http_status, 'error', d.error)
    from public.alert_delivery_attempts d join public.alerts a on a.id = d.alert_id where a.job_id = p_job_id
  order by 1, 2, 3
$$;

-- ---------------------------------------------------------------------------------------------
-- Grants and row-level security
-- ---------------------------------------------------------------------------------------------
revoke all on table public.ops_task_runs, public.alert_delivery_attempts from anon, authenticated, service_role;
revoke all on sequence public.ops_task_runs_id_seq, public.alert_delivery_attempts_id_seq from anon, authenticated, service_role;
revoke all on table ops_private.alert_delivery_state from public, anon, authenticated, service_role;
-- EXECUTE on functions is also granted to PUBLIC by a global default (evidence 3.5).
revoke all on all functions in schema ops_private from public, anon, authenticated, service_role;
revoke all on schema ops_private from public, anon, authenticated, service_role;

-- Row-level security on, with no policy: if a grant ever slipped through, no row would be visible.
alter table public.ops_task_runs           enable row level security;
alter table public.alert_delivery_attempts enable row level security;

-- service_role, for server code that uses it (as for cost_log and alerts): read and append only.
grant select, insert on public.ops_task_runs, public.alert_delivery_attempts to service_role;
