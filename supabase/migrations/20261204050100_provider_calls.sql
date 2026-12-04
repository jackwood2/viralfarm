-- Provider calls in flight (proposed REQ-TECH-67): a provider's cost must survive a worker that dies mid-stage.
--
-- Until now a stage's provider costs reached the cost log once, when the worker reported the stage finished, failed
-- or refused: a worker killed mid-stage left nothing, though its calls had been sent and billed. Now each paid call
-- is recorded BEFORE it is sent and again when its reply is read, so the database knows of every call a worker made,
-- whatever happens to the worker:
--
--   provider_calls        one row per paid call, written before the call is sent (lib/ledger openProviderCall): who
--                         is called, for which job, stage and attempt (or which operation outside a job), and the
--                         call's worst case in millionths of a dollar. A call for a job is accepted only while that
--                         attempt is open (a worker that has lost its claim cannot start a paid call), and it takes
--                         a share lock on the attempt so the attempt cannot end while the call is being recorded.
--   provider_call_closes  one row per call, when its reply is read (closeProviderCall): the actual cost, the units,
--                         the provider's request id, and whether the cost is confirmed (a reply whose usage could
--                         not be read, a failed send, a call stopped in flight: recorded at the worst case,
--                         unconfirmed).
--   cost_log_calls        which cost-log row counts each call (the de-duplication): a call is counted by exactly one
--                         row (call_id is the key). The stage's own row (finishStage's settle, failAttempt's,
--                         reportRefusal's) covers the calls of its attempt; a dead attempt's calls get a row each
--                         (expireLeases, the sweep). The database fills in what was counted for the call (its actual
--                         cost if closed, else its worst case) and whether that is unconfirmed (open, or closed
--                         unconfirmed): a call left open is counted at its worst case and flagged.
--
-- The cost log stays what it was (every provider cost, REQ-TECH-24); these tables say which calls each row includes.
-- All three are append-only for every connection, with row-level security and only SELECT and INSERT for
-- service_role, like the cost log (the trigger functions are in ledger_private; no API role executes them).

create table public.provider_calls (
  id bigint generated always as identity primary key,
  call_id text not null unique check (call_id <> '' and length(call_id) <= 200),
  job_id uuid,
  stage text,
  attempt integer check (attempt >= 1),
  operation_key text check (operation_key <> ''),
  provider text not null check (provider <> ''),
  unit text not null check (unit <> ''),
  worst_case_micros bigint not null check (worst_case_micros > 0),
  opened_at timestamptz not null default now(),
  check ((job_id is null) = (stage is null) and (job_id is null) = (attempt is null)),
  check (job_id is not null or operation_key is not null)
);

create index provider_calls_by_attempt on public.provider_calls (job_id, stage, attempt) where job_id is not null;
create index provider_calls_by_key on public.provider_calls (operation_key) where job_id is null;
create index provider_calls_by_time on public.provider_calls (opened_at);

create table public.provider_call_closes (
  id bigint generated always as identity primary key,
  call_id text not null unique references public.provider_calls (call_id),
  actual_micros bigint not null check (actual_micros >= 0),
  units_used bigint not null check (units_used >= 0),
  confirmed boolean not null,
  provider_request_id text check (provider_request_id <> '' and length(provider_request_id) <= 200),
  closed_at timestamptz not null default now()
);

create table public.cost_log_calls (
  call_id text primary key references public.provider_calls (call_id),
  -- The cost-log row that counts the call. Checked by the insert guard below rather than by a foreign key: a foreign
  -- key onto cost_log would change how the owner's TRUNCATE and DROP of cost_log are refused (the earlier migrations'
  -- guarantees and their tests are about cost_log alone), and cost_log never loses a row anyway (append-only).
  cost_log_id bigint not null,
  counted_micros bigint not null default 0 check (counted_micros >= 0),
  unconfirmed boolean not null default true,
  covered_at timestamptz not null default now()
);

create index cost_log_calls_by_row on public.cost_log_calls (cost_log_id);

-- A call for a job: only while its attempt is open, and the attempt is held (FOR SHARE) until this transaction ends,
-- so an attempt that ends (lease expiry, the sweep) either sees the call or refuses it, never misses it.
create function ledger_private.provider_calls_guard_insert() returns trigger
language plpgsql set search_path = '' as $$
begin
  if new.job_id is not null then
    perform 1 from public.job_attempts a
      where a.job_id = new.job_id and a.stage = new.stage and a.attempt_no = new.attempt and a.outcome is null
      for share;
    if not found then
      raise exception 'job %: attempt % at % is not open; a paid call is recorded only for an attempt that holds its claim', new.job_id, new.attempt, new.stage
        using errcode = 'check_violation', detail = 'attempt_not_open';
    end if;
  end if;
  new.opened_at := now();
  return new;
end;
$$;

create trigger provider_calls_guard_insert
  before insert on public.provider_calls
  for each row execute function ledger_private.provider_calls_guard_insert();

-- An unconfirmed close is counted at the call's worst case, whatever the writer said.
create function ledger_private.provider_call_closes_guard_insert() returns trigger
language plpgsql set search_path = '' as $$
declare
  worst bigint;
begin
  select worst_case_micros into worst from public.provider_calls where call_id = new.call_id;
  if not new.confirmed then
    new.actual_micros := worst;
  end if;
  new.closed_at := now();
  return new;
end;
$$;

create trigger provider_call_closes_guard_insert
  before insert on public.provider_call_closes
  for each row execute function ledger_private.provider_call_closes_guard_insert();

-- What a cost-log row counted for a call is the database's figure: the actual cost if the call was closed (flagged
-- if closed unconfirmed), else its worst case, flagged. The row must be about the call's job.
create function ledger_private.cost_log_calls_guard_insert() returns trigger
language plpgsql set search_path = '' as $$
declare
  call record;
  closed record;
  row_job uuid;
begin
  select job_id, worst_case_micros into call from public.provider_calls where call_id = new.call_id;
  if not found then
    raise exception 'no provider call %', new.call_id using errcode = 'foreign_key_violation';
  end if;
  select job_id into row_job from public.cost_log where id = new.cost_log_id;
  if not found then
    raise exception 'no cost-log row %', new.cost_log_id using errcode = 'foreign_key_violation';
  end if;
  if call.job_id is not null and row_job is distinct from call.job_id then
    raise exception 'provider call % is job %''s; cost-log row % is not', new.call_id, call.job_id, new.cost_log_id
      using errcode = 'check_violation';
  end if;
  select actual_micros, confirmed into closed from public.provider_call_closes where call_id = new.call_id;
  if found then
    new.counted_micros := closed.actual_micros;
    new.unconfirmed := not closed.confirmed;
  else
    new.counted_micros := call.worst_case_micros;
    new.unconfirmed := true;
  end if;
  new.covered_at := now();
  return new;
end;
$$;

create trigger cost_log_calls_guard_insert
  before insert on public.cost_log_calls
  for each row execute function ledger_private.cost_log_calls_guard_insert();

-- Append-only, for every connection.
create trigger provider_calls_no_update_or_delete
  before update or delete on public.provider_calls
  for each row execute function ledger_private.refuse_delete_or_truncate();
create trigger provider_calls_no_truncate
  before truncate on public.provider_calls
  for each statement execute function ledger_private.refuse_delete_or_truncate();
create trigger provider_call_closes_no_update_or_delete
  before update or delete on public.provider_call_closes
  for each row execute function ledger_private.refuse_delete_or_truncate();
create trigger provider_call_closes_no_truncate
  before truncate on public.provider_call_closes
  for each statement execute function ledger_private.refuse_delete_or_truncate();
create trigger cost_log_calls_no_update_or_delete
  before update or delete on public.cost_log_calls
  for each row execute function ledger_private.refuse_delete_or_truncate();
create trigger cost_log_calls_no_truncate
  before truncate on public.cost_log_calls
  for each statement execute function ledger_private.refuse_delete_or_truncate();

-- Grants: as the cost log's (20261204010200_budget_ledger_rls.sql). Everything taken from the API roles under either
-- Supabase default, then service_role given SELECT and INSERT; anon and authenticated nothing (internal, like the
-- cost log).
revoke all on table public.provider_calls, public.provider_call_closes, public.cost_log_calls from anon, authenticated, service_role;
revoke all on sequence public.provider_calls_id_seq, public.provider_call_closes_id_seq from anon, authenticated, service_role;
revoke all on all functions in schema ledger_private from public, anon, authenticated, service_role;
alter table public.provider_calls       enable row level security;
alter table public.provider_call_closes enable row level security;
alter table public.cost_log_calls       enable row level security;
grant select, insert on public.provider_calls, public.provider_call_closes, public.cost_log_calls to service_role;
