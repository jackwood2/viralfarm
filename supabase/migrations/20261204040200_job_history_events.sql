-- The job history (REQ-TECH-62, amended after the phase-3 Verifier's F3): "each approval, discard and wait
-- for budget" as well as every stage, attempt, claim, cost, reservation, ledger entry and alert. Replaces
-- ops_private.job_history (same signature, so its privileges stay: the owner only).
--
-- New events, from public.job_events (written by the trigger on jobs, 20261204040100):
--   approved, discarded, budget_wait_started, budget_wait_changed, budget_wait_ended
-- and each cost event now carries how much was charged to the cap and how much ViralFarm bore
-- (cost_log.charged_micros, viralfarm_micros; REQ-TECH-24).
--
-- `rank` orders events written in one transaction (which share one now()) in the order the code writes
-- them; the ranks are spaced by ten so later events can be put between.
create or replace function ops_private.job_history(p_job_id uuid)
returns table (at timestamptz, rank integer, seq bigint, kind text, fields jsonb)
language sql stable set search_path = '' as $$
  select j.created_at, 0, j.seq, 'job_created',
         jsonb_build_object('creatorId', j.creator_id, 'channelId', j.channel_id, 'projectId', j.project_id,
                            'flow', j.flow, 'jobKind', j.kind, 'revisionOf', j.revision_of)
    from public.jobs j where j.id = p_job_id
  union all
  -- Approvals, discards and waits for budget. A wait ends (claimed) before the stage it waited for starts;
  -- a discard comes before what it releases and the job's end.
  select ev.at,
         case ev.kind when 'budget_wait_ended' then 5 when 'approved' then 6 when 'discarded' then 75
                      when 'budget_wait_started' then 95 else 96 end,
         ev.id, ev.kind, ev.detail
    from public.job_events ev where ev.job_id = p_job_id
  union all
  select s.first_claimed_at, 10, 0, 'stage_started', jsonb_build_object('stage', s.stage)
    from public.job_stages s where s.job_id = p_job_id
  union all
  select r.opened_at, 20, r.id, 'reservation_opened',
         jsonb_build_object('reservationId', r.id, 'stage', r.stage, 'credits', r.credits,
                            'operationKey', r.operation_key, 'periodStart', r.period_start::text)
    from public.reservations r where r.job_id = p_job_id
  union all
  select a.claimed_at, 30, a.id, 'attempt_claimed',
         jsonb_build_object('attemptId', a.id, 'stage', a.stage, 'attempt', a.attempt_no, 'fence', a.fence, 'worker', a.worker)
    from public.job_attempts a where a.job_id = p_job_id
  union all
  select c.created_at, 40, c.id, 'cost',
         jsonb_build_object('costId', c.id, 'stage', c.stage, 'attempt', c.attempt, 'provider', c.provider, 'unit', c.unit,
                            'unitsUsed', c.units_used, 'costMicros', c.cost_micros, 'borneBy', c.borne_by,
                            'chargedMicros', c.charged_micros, 'viralfarmMicros', c.viralfarm_micros,
                            'operationKey', c.operation_key, 'callId', c.call_id)
    from public.cost_log c where c.job_id = p_job_id
  union all
  select e.created_at, case when e.kind = 'spend' then 50 else 80 end, e.id, 'ledger_entry',
         jsonb_build_object('entryId', e.id, 'entryKind', e.kind, 'stage', e.stage, 'credits', e.credits,
                            'providerCostMicros', e.provider_cost_micros, 'periodStart', e.period_start::text,
                            'offsetsEntryId', e.offsets_entry_id, 'reservationId', e.reservation_id,
                            'operationKey', e.operation_key)
    from public.ledger_entries e where e.job_id = p_job_id
  union all
  select s.finished_at, 60, 0, 'stage_finished',
         jsonb_build_object('stage', s.stage, 'attempt', s.finished_attempt, 'resultRef', s.result_ref,
                            'actualCostMicros', s.actual_cost_micros)
    from public.job_stages s where s.job_id = p_job_id and s.finished_at is not null
  union all
  select a.ended_at, 70, a.id, 'attempt_ended',
         jsonb_build_object('attemptId', a.id, 'stage', a.stage, 'attempt', a.attempt_no, 'outcome', a.outcome, 'error', a.error)
    from public.job_attempts a where a.job_id = p_job_id and a.ended_at is not null
  union all
  select r.closed_at, 90, r.id, 'reservation_closed',
         jsonb_build_object('reservationId', r.id, 'stage', r.stage, 'state', r.state, 'credits', r.credits)
    from public.reservations r where r.job_id = p_job_id and r.closed_at is not null
  union all
  -- An ended job never changes again (jobs_guard_update), so updated_at is when it ended.
  select j.updated_at, 100, j.seq, 'job_ended',
         jsonb_build_object('state', j.state, 'stage', j.stage, 'endCode', j.end_code, 'discarded', j.discarded_at is not null)
    from public.jobs j where j.id = p_job_id and j.state in ('done', 'failed', 'refused')
  union all
  select a.created_at, 110, a.id, 'alert',
         jsonb_build_object('alertId', a.id, 'alertKind', a.kind, 'operationKey', a.operation_key, 'detail', a.detail)
    from public.alerts a where a.job_id = p_job_id
  union all
  select d.attempted_at, 120, d.id, 'alert_delivery',
         jsonb_build_object('alertId', d.alert_id, 'attempt', d.attempt_no, 'ok', d.ok, 'httpStatus', d.http_status, 'error', d.error)
    from public.alert_delivery_attempts d join public.alerts a on a.id = d.alert_id where a.job_id = p_job_id
  order by 1, 2, 3
$$;

-- Unchanged: nobody but the owner calls it (create or replace keeps the earlier revoke; repeated here so
-- this file says so on its own).
revoke all on function ops_private.job_history(uuid) from public, anon, authenticated, service_role;
