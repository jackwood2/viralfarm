-- The cost log says how much of each provider call's cost was charged to a cap and how much ViralFarm
-- bore (REQ-TECH-24 as amended after the phase-3 Verifier's F1). A cost above its reservation is charged
-- up to the reservation and the excess is ViralFarm's (REQ-TECH-21), so one row can be partly each: the
-- single column borne_by ('cap' or 'viralfarm') could not say so, and the reports built on it counted the
-- excess as charged.
--
--   charged_micros     the part recorded against a creator's cap (0 on every row ViralFarm bore)
--   viralfarm_micros   the rest
-- charged_micros + viralfarm_micros = cost_micros, both whole and not negative. borne_by stays: 'cap' marks
-- the one row per operation that was charged (the settle that won), 'viralfarm' every other.
--
-- A row inserted without the two parts gets them from borne_by: 'cap' all charged, 'viralfarm' none.
-- lib/ledger's settle always gives them. Rows already in the table are filled the same way, except that a
-- 'cap' row whose operation's spend entry recorded fewer credits than the cost is filled with the spend's
-- credits (at CREDIT_USD_MICROS = 10,000, REQ-TECH-20) as charged and the rest as ViralFarm's: what
-- settle recorded at the time.
--
-- The cost log stays append-only for every connection (its update trigger is switched off only for the
-- fill below, inside this migration's transaction).

alter table public.cost_log add column charged_micros bigint, add column viralfarm_micros bigint;

alter table public.cost_log disable trigger cost_log_no_update_or_delete;
update public.cost_log c
   set charged_micros = case
         when c.borne_by = 'viralfarm' then 0
         else least(c.cost_micros, coalesce((select e.credits * 10000 from public.ledger_entries e
                                              where e.kind = 'spend' and e.operation_key = c.operation_key), c.cost_micros))
       end;
update public.cost_log set viralfarm_micros = cost_micros - charged_micros;
alter table public.cost_log enable trigger cost_log_no_update_or_delete;

alter table public.cost_log
  alter column charged_micros set not null,
  alter column viralfarm_micros set not null,
  add constraint cost_log_split_whole check (charged_micros >= 0 and viralfarm_micros >= 0),
  add constraint cost_log_split_adds_up check (charged_micros + viralfarm_micros = cost_micros),
  add constraint cost_log_split_bearer check (borne_by = 'cap' or charged_micros = 0);

create function ledger_private.cost_log_fill_split() returns trigger
language plpgsql set search_path = '' as $$
begin
  if new.charged_micros is null and new.viralfarm_micros is null then
    new.charged_micros := case when new.borne_by = 'cap' then new.cost_micros else 0 end;
    new.viralfarm_micros := new.cost_micros - new.charged_micros;
  elsif new.viralfarm_micros is null then
    new.viralfarm_micros := new.cost_micros - new.charged_micros;
  elsif new.charged_micros is null then
    new.charged_micros := new.cost_micros - new.viralfarm_micros;
  end if;
  return new;
end;
$$;

create trigger cost_log_fill_split
  before insert on public.cost_log
  for each row execute function ledger_private.cost_log_fill_split();

-- As in 20261204010200_budget_ledger_rls.sql: no API role executes anything in ledger_private.
revoke all on function ledger_private.cost_log_fill_split() from public, anon, authenticated, service_role;

-- settle looks for an earlier settle_after_release alert of a key (REQ-TECH-22).
create index alerts_by_operation_key on public.alerts (operation_key, kind) where operation_key is not null;
