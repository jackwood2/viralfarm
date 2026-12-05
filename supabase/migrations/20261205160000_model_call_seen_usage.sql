-- REQ-PROD-58, REQ-TECH-70, decision 72 (ViralFarm absorbs no provider cost): a model call whose billing proxy died
-- while the reply was streaming is settled automatically from the usage the proxy had already seen.
--
-- Before this, such a call stayed `open` with no figure at all (the measurement was in the dead process) and was charged
-- only when a person ran settleModelCallByHand. Now:
--   proxy_instance  the billing proxy (the worker's heartbeat instance, public.program_heartbeats) that holds the call,
--                   written with the call when it is opened;
--   seen_usage      the usage the provider's stream had reported so far (the input side from `message_start`, the
--                   cumulative output count from each `message_delta`), as the gateway reads it (lib/gateway's
--                   ReportedUsage), written while the call is open, at most every few seconds; seen_at, when;
--   partial         the call was settled (charged_late) from seen_usage by the scheduler, its proxy being gone;
--   topup_entry_id, topup_cost_usd_micros
--                   the proxy came back after all (a frozen process, a spill file replayed) with the reply's full
--                   figure: the rest, beyond what was charged from seen_usage, charged once as its own entry
--                   (key model_call_rest:<call_id>).
-- The guard below is credits_private.credit_model_calls_guard of 20261204060000_credits.sql, with three more moves:
-- open -> open changing only seen_usage (and the provider's request id); open -> charged_late with partial, at the cost
-- of seen_usage; charged_late (partial) -> the same with the top-up, once. Everything else is as it was.

alter table public.credit_model_calls
  add column proxy_instance text check (length(proxy_instance) between 1 and 200),
  add column seen_usage jsonb check (pg_column_size(seen_usage) <= 4096),
  add column seen_at timestamptz,
  add column partial boolean not null default false,
  add column topup_entry_id bigint unique references public.credit_entries (id),
  add column topup_cost_usd_micros bigint check (topup_cost_usd_micros > 0),
  add constraint credit_model_calls_partial_shape check (
    (not partial or (outcome = 'charged_late' and seen_usage is not null))
    and ((topup_entry_id is null) = (topup_cost_usd_micros is null))
    and (topup_entry_id is null or partial)
  );

-- The scheduler's sweep looks for open calls by age; the existing partial index credit_model_calls_open serves it.

create or replace function credits_private.credit_model_calls_guard() returns trigger
language plpgsql set search_path = '' as $$
declare
  e public.credit_entries%rowtype;
  same_identity boolean;
begin
  if tg_op = 'INSERT' then
    if new.outcome <> 'open' then
      raise exception 'a model call is recorded open, then settled' using errcode = 'check_violation';
    end if;
    if new.seen_usage is not null or new.seen_at is not null or new.partial or new.topup_entry_id is not null then
      raise exception 'a model call is recorded with nothing seen yet' using errcode = 'check_violation';
    end if;
    new.opened_at := now();
    return new;
  end if;
  same_identity := row (new.call_id, new.creator_id, new.project_id, new.run_id, new.model, new.kind, new.opened_at, new.proxy_instance)
    is not distinct from row (old.call_id, old.creator_id, old.project_id, old.run_id, old.model, old.kind, old.opened_at, old.proxy_instance);
  if not same_identity then
    raise exception 'model call %: its identity cannot be changed', old.call_id using errcode = 'insufficient_privilege';
  end if;

  -- open -> open: the usage seen so far (and the provider's request id), nothing else.
  if old.outcome = 'open' and new.outcome = 'open' then
    if row (new.settled_at, new.cost_usd_micros, new.entry_id, new.usage, new.reason, new.settled_by, new.partial, new.topup_entry_id, new.topup_cost_usd_micros)
         is distinct from row (old.settled_at, old.cost_usd_micros, old.entry_id, old.usage, old.reason, old.settled_by, old.partial, old.topup_entry_id, old.topup_cost_usd_micros)
       or new.seen_usage is null then
      raise exception 'model call %: an open call may only have the usage seen so far recorded', old.call_id using errcode = 'insufficient_privilege';
    end if;
    new.seen_at := now();
    return new;
  end if;

  -- charged_late from seen usage -> the same, with the rest charged once (the proxy came back with the full figure).
  if old.outcome = 'charged_late' and old.partial and old.topup_entry_id is null and new.topup_entry_id is not null then
    if row (new.outcome, new.settled_at, new.cost_usd_micros, new.entry_id, new.settled_by, new.partial, new.seen_usage, new.seen_at)
         is distinct from row (old.outcome, old.settled_at, old.cost_usd_micros, old.entry_id, old.settled_by, old.partial, old.seen_usage, old.seen_at) then
      raise exception 'model call %: only the rest may be added to a call settled from seen usage', old.call_id using errcode = 'insufficient_privilege';
    end if;
    select * into e from public.credit_entries where id = new.topup_entry_id;
    if not found or e.kind <> new.kind or e.creator_id <> new.creator_id or e.project_id is distinct from new.project_id
       or e.idempotency_key <> 'model_call_rest:' || new.call_id::text
       or e.provider_cost_usd_micros is distinct from new.topup_cost_usd_micros then
      raise exception 'model call % cannot take entry % as its rest: it is not this call''s own rest charge at this cost', old.call_id, new.topup_entry_id
        using errcode = 'check_violation';
    end if;
    return new;
  end if;

  -- Settlements, as before; seen usage is kept as it was; `partial` only on open -> charged_late.
  if row (new.seen_usage, new.seen_at, new.topup_entry_id, new.topup_cost_usd_micros) is not distinct from row (old.seen_usage, old.seen_at, old.topup_entry_id, old.topup_cost_usd_micros)
     and ((old.outcome = 'open' and new.outcome not in ('open', 'charged_late') and not new.partial)
          or (old.outcome = 'open' and new.outcome = 'charged_late' and new.partial and old.seen_usage is not null
              and new.usage is not distinct from old.seen_usage)
          or (old.outcome = 'abandoned' and old.entry_id is null and new.outcome = 'charged_by_hand' and not new.partial)
          or (old.outcome = 'abandoned' and old.entry_id is null and new.outcome = 'charged_late' and not new.partial
              and old.cost_usd_micros is not null and new.cost_usd_micros = old.cost_usd_micros)) then
    -- The entry a settlement names must be this call's own charge, at the settled cost (risk e of
    -- docs/verification/credits-gateway-2-2026-12-04.md). entry_id is unique, so no other call can name it.
    if new.entry_id is not null then
      select * into e from public.credit_entries where id = new.entry_id;
      if not found or e.kind <> new.kind or e.creator_id <> new.creator_id or e.project_id is distinct from new.project_id
         or e.idempotency_key <> 'model_call:' || new.call_id::text
         or e.provider_cost_usd_micros is distinct from new.cost_usd_micros then
        raise exception 'model call % cannot be settled with entry %: it is not this call''s own model charge at this cost', old.call_id, new.entry_id
          using errcode = 'check_violation';
      end if;
    end if;
    new.settled_at := now();
    return new;
  end if;
  raise exception 'model call % is already settled (%), or its identity was changed', old.call_id, old.outcome
    using errcode = 'insufficient_privilege';
end;
$$;

revoke all on function credits_private.credit_model_calls_guard() from public, anon, authenticated, service_role;

-- One alert per call settled from seen usage, whoever settles it and however often the sweep runs.
create unique index alerts_one_partial_model_call_alert on public.alerts (operation_key) where kind = 'model_call_settled_partial';
