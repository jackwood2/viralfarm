-- The credit balance (v1.4-proposed: REQ-PROD-57 to 64, REQ-MON-12 to 14, REQ-TECH-77), used by
-- lib/credits. Built beside the old reservation ledger (budget_caps, reservations, ledger_entries,
-- cost_log), which this migration does not touch and lib/credits does not read.
--
-- One balance per creator, kept as an append-only table of entries; the balance IS the sum of a
-- creator's entries (no stored total that could drift from it).
--
-- Units. Every amount is a whole number in bigint; no column is a floating-point or numeric type:
--   micro_credits              millionths of a credit, signed: negative takes from the balance,
--                              positive adds to it (REQ-PROD-59: exact, no rounding to whole credits)
--   provider_cost_usd_micros   millionths of a dollar the provider was paid (charges), or minus that
--                              (a voice_return); null for an entry that is not a provider cost
--   credit_covers_usd_micros   CREDIT_COVERS_USD_MICROS when the entry was made: the provider cost one
--                              credit covers, in millionths of a dollar (REQ-PROD-60)
--   credits_per_usd            CREDITS_PER_USD when the entry was made: what a credit sells for, as
--                              credits per dollar (REQ-MON-12). Kept so a margin report never depends
--                              on today's settings (REQ-TECH-77)
--
-- The kinds are a closed list:
--   charges (take from the balance; each names its project, records cost and both rates):
--     model, screening   charged after the reply is read; never refused for lack of balance
--     voice, renderer    charged before the step starts; refused unless the balance covers them
--   voice_return     a voice charge given back after every try failed: one per voice charge, its
--                    exact mirror (same project and rates, opposite credits and cost)
--   refund           credits given back by the team, recording who and why (REQ-PROD-64)
--   plan_grant       the month's PLAN_MONTHLY_CREDITS or FREE_TIER_CREDITS; one per creator and month
--   purchase         extra credits bought (REQ-MON-13)
--   rollover_expiry  plan credits that do not carry over at the month's turn (REQ-MON-14); one per
--                    creator and month, of zero credits when nothing expires, so the month is marked as
--                    turned. Records the cap it applied (rollover_cap_micro_credits; 0 without a paid
--                    plan), so a later turn run out of order can recompute it (lib/credits/buckets.ts)
--   purchase_expiry  what is left of one purchase BOUGHT_CREDITS_MONTHS after it was bought (REQ-MON-14
--                    as amended 2026-12-04); one per purchase (expires_entry_id), of zero when nothing
--                    is left, so the purchase is marked as expired
--
-- A purchase's expiry instant: created_at plus expires_after_months (BOUGHT_CREDITS_MONTHS when it was
-- bought, recorded on the purchase, so changing the setting later re-dates nothing) ON THE UTC CALENDAR,
-- whatever the session's TimeZone: timezone('UTC', timezone('UTC', created_at) + months). (Adding months to a
-- timestamptz uses the session's calendar: from a Pacific/Honolulu session a purchase made 1 March 2027 05:00
-- UTC would expire a day early; RISK of docs/verification/credits-gateway-3-2026-12-04.md.) lib/credits uses
-- the same expression. A purchase past its expiry instant counts for nothing in the balance lib/credits
-- computes, at once, before any entry records its expiry; the purchase_expiry entry written later takes
-- exactly what was left then, so it changes nothing lib/credits reports (C3-2).
--
-- Which credits a balance holds (plan credits, what is left of each purchase, a deficit) is not stored:
-- lib/credits/buckets.ts derives it from the entries in order. Bought credits are outside the rollover
-- cap; spending draws on plan credits first, then on the oldest purchase; whatever arrives fills a
-- deficit first.
--
-- Concurrency. Every insert UPDATES the creator's credit_accounts row first (the trigger below creates
-- the row the first time), which takes its row lock. So inserts for one creator are serialized, and a
-- check made under that lock (does the balance cover this voice call?) cannot be overtaken by another
-- insert. The trigger makes the cover check itself, so it holds for every writer, not only lib/credits.
-- It is an UPDATE (a counter, entry_count), not only SELECT ... FOR UPDATE, because of the isolation
-- level: at READ COMMITTED the cover check's sum is read in a fresh snapshot after the lock is granted;
-- at REPEATABLE READ and SERIALIZABLE it is read in the transaction's first snapshot, which may predate
-- an entry committed by the writer that held the lock. Updating a row that another transaction updated
-- and committed after this one's snapshot raises a serialization failure (40001) at those levels, so a
-- writer whose sum would be stale never gets to make the check (C1 of
-- docs/verification/credits-gateway-2026-12-04.md). lib/credits retries a 40001 a bounded number of
-- times when it owns the transaction; a caller's own transaction gets the error.
--
-- Guards that must hold for whoever connects are triggers, as in the earlier migrations: the server
-- most likely connects as the tables' owner, which grants and row-level security do not limit.
-- Row-level security and grants for the Data API's roles are at the end of this file.

create schema credits_private;

-- What readers of a balance may call (the credit_balances view, lib/credits, the insert trigger): two functions, no
-- table. Apart from credits_private, which no API role may use.
create schema credits_read;

-- A purchase's expiry instant (see "A purchase's expiry instant" above): the ONE definition, used by the insert
-- trigger, the credit_balances view and lib/credits (buckets.ts purchaseExpiresAtSql calls it).
create function credits_read.purchase_expires_at(created_at timestamptz, months integer) returns timestamptz
language sql immutable parallel safe as $$
  select pg_catalog.timezone('UTC', pg_catalog.timezone('UTC', created_at) + pg_catalog.make_interval(months => months))
$$;

-- ---------------------------------------------------------------------------------------------
-- The lock row, one per creator. Holds the creator's id and a count of the creator's entries, which
-- the insert trigger raises by one per entry (see "Concurrency" above). The balance is NOT kept here:
-- it is always the sum of the entries.
-- ---------------------------------------------------------------------------------------------
create table public.credit_accounts (
  creator_id uuid primary key references public.creators (id),
  entry_count bigint not null default 0 check (entry_count >= 0),
  created_at timestamptz not null default now()
);

-- ---------------------------------------------------------------------------------------------
-- Entries.
-- ---------------------------------------------------------------------------------------------
create table public.credit_entries (
  id bigint generated always as identity primary key,
  creator_id uuid not null references public.creators (id),
  -- REQ-TECH-77: every entry names its project. Null only for an entry that has none: a grant, a
  -- purchase, an expiry, or a refund the team gives for no one project. No projects table exists yet,
  -- so this is not a foreign key.
  project_id uuid,
  kind text not null check (kind in ('model', 'screening', 'voice', 'renderer', 'voice_return',
                                     'refund', 'plan_grant', 'purchase', 'rollover_expiry',
                                     'purchase_expiry')),
  micro_credits bigint not null,
  provider_cost_usd_micros bigint,
  credit_covers_usd_micros bigint check (credit_covers_usd_micros > 0),
  credits_per_usd bigint check (credits_per_usd > 0),
  idempotency_key text not null unique check (idempotency_key <> '' and length(idempotency_key) <= 200),
  -- The billing month a grant or an expiry belongs to, as YYYY-MM.
  billing_month text check (billing_month ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'),
  -- A voice_return names the voice charge it gives back; unique, so one return per charge.
  returns_entry_id bigint unique references public.credit_entries (id),
  refund_by text check (length(refund_by) <= 200),
  refund_reason text check (length(refund_reason) <= 2000),
  -- A purchase_expiry names the purchase it expires; unique, so one expiry per purchase.
  expires_entry_id bigint unique references public.credit_entries (id),
  -- A rollover_expiry records the cap it applied, in millionths of a credit (0 without a paid plan).
  rollover_cap_micro_credits bigint check (rollover_cap_micro_credits >= 0),
  -- A purchase: the months after which what is left of it expires (BOUGHT_CREDITS_MONTHS when bought). Set
  -- by the insert trigger to 12 (REQ-MON-14's default) when a writer other than lib/credits leaves it out.
  expires_after_months integer check (expires_after_months >= 1),
  created_at timestamptz not null default now(),

  -- The shape of each kind. Wrapped in coalesce: a CHECK whose expression is null passes, and a
  -- comparison with a null column is null.
  constraint credit_entries_shape check (coalesce(case
    when kind in ('model', 'screening', 'voice', 'renderer') then
      project_id is not null
      and provider_cost_usd_micros >= 0
      and credit_covers_usd_micros is not null and credits_per_usd is not null
      -- REQ-PROD-60: the credits are the cost converted at the rate recorded, rounded up to the
      -- millionth of a credit: ceil(cost * 1,000,000 / rate), in exact integer arithmetic.
      and -micro_credits = div(provider_cost_usd_micros::numeric * 1000000 + credit_covers_usd_micros - 1,
                               credit_covers_usd_micros)
      and billing_month is null and returns_entry_id is null and refund_by is null and refund_reason is null
      and expires_entry_id is null and rollover_cap_micro_credits is null and expires_after_months is null
    when kind = 'voice_return' then
      project_id is not null and micro_credits >= 0 and provider_cost_usd_micros <= 0
      and credit_covers_usd_micros is not null and credits_per_usd is not null
      and returns_entry_id is not null
      and billing_month is null and refund_by is null and refund_reason is null
      and expires_entry_id is null and rollover_cap_micro_credits is null and expires_after_months is null
    when kind = 'refund' then
      micro_credits > 0
      and length(btrim(refund_by)) > 0 and length(btrim(refund_reason)) > 0
      and provider_cost_usd_micros is null and credit_covers_usd_micros is null and credits_per_usd is null
      and billing_month is null and returns_entry_id is null
      and expires_entry_id is null and rollover_cap_micro_credits is null and expires_after_months is null
    when kind = 'plan_grant' then
      project_id is null and micro_credits >= 0 and billing_month is not null
      and provider_cost_usd_micros is null and credit_covers_usd_micros is null and credits_per_usd is null
      and returns_entry_id is null and refund_by is null and refund_reason is null
      and expires_entry_id is null and rollover_cap_micro_credits is null and expires_after_months is null
    when kind = 'purchase' then
      project_id is null and micro_credits > 0 and billing_month is null
      and provider_cost_usd_micros is null and credit_covers_usd_micros is null and credits_per_usd is null
      and returns_entry_id is null and refund_by is null and refund_reason is null
      and expires_entry_id is null and rollover_cap_micro_credits is null
    when kind = 'rollover_expiry' then
      project_id is null and micro_credits <= 0 and billing_month is not null
      and provider_cost_usd_micros is null and credit_covers_usd_micros is null and credits_per_usd is null
      and returns_entry_id is null and refund_by is null and refund_reason is null
      and expires_entry_id is null and rollover_cap_micro_credits is not null and expires_after_months is null
    when kind = 'purchase_expiry' then
      project_id is null and micro_credits <= 0 and expires_entry_id is not null
      and provider_cost_usd_micros is null and credit_covers_usd_micros is null and credits_per_usd is null
      and billing_month is null and returns_entry_id is null and refund_by is null and refund_reason is null
      and rollover_cap_micro_credits is null and expires_after_months is null
  end, false))
);

create index credit_entries_by_creator on public.credit_entries (creator_id);
create index credit_entries_by_project on public.credit_entries (project_id) where project_id is not null;
-- One grant and one turn of the month per creator and month, whatever key a writer uses.
create unique index credit_entries_one_grant_a_month on public.credit_entries (creator_id, billing_month) where kind = 'plan_grant';
create unique index credit_entries_one_rollover_a_month on public.credit_entries (creator_id, billing_month) where kind = 'rollover_expiry';

-- Before each insert: take the creator's lock; check the cover of an upfront charge; check that a
-- voice_return mirrors its charge. Not SECURITY DEFINER (as no trigger function in the earlier
-- migrations is): it runs as the writer, so service_role is granted what taking the lock needs on
-- credit_accounts (below), and that table's own triggers refuse any change to its rows.
create function credits_private.credit_entries_guard_insert() returns trigger
language plpgsql set search_path = '' as $$
declare
  bal bigint;
  orig public.credit_entries%rowtype;
  bought public.credit_entries%rowtype;
begin
  new.created_at := now();
  if new.kind = 'purchase' and new.expires_after_months is null then
    new.expires_after_months := 12;
  end if;

  insert into public.credit_accounts (creator_id) values (new.creator_id) on conflict do nothing;
  -- The lock, taken by an update (see "Concurrency" at the top): at REPEATABLE READ or SERIALIZABLE this
  -- raises 40001 if another entry for this creator was committed after this transaction's snapshot.
  update public.credit_accounts set entry_count = entry_count + 1 where creator_id = new.creator_id;

  -- REQ-PROD-62: a step priced beforehand is not started unless the balance covers it. Under the lock
  -- just taken. At READ COMMITTED this statement has a new snapshot, so every earlier committed entry of
  -- this creator is counted; at the stricter levels the update above has already refused a stale one.
  if new.kind in ('voice', 'renderer') then
    -- C3-2: a purchase past its expiry instant counts for nothing; until its purchase_expiry entry is written the
    -- sum still holds it, so an upfront charge is refused while one is due (lib/credits writes the due expiries
    -- first, in the same transaction, and never meets this). Purchases with no recorded months were written
    -- around this trigger (a test fixture) and are left to lib/credits.
    if exists (select 1 from public.credit_entries p
                where p.creator_id = new.creator_id and p.kind = 'purchase' and p.expires_after_months is not null
                  and credits_read.purchase_expires_at(p.created_at, p.expires_after_months) <= now()
                  and not exists (select 1 from public.credit_entries x where x.expires_entry_id = p.id)) then
      raise exception 'a purchase of this creator is past its expiry and not yet expired; expire it first'
        using errcode = 'check_violation', detail = 'purchase_expiry_due';
    end if;
    select coalesce(sum(micro_credits), 0) into bal from public.credit_entries where creator_id = new.creator_id;
    if bal + new.micro_credits < 0 then
      raise exception 'balance of % millionths of a credit does not cover % for %', bal, -new.micro_credits, new.kind
        using errcode = 'check_violation', detail = 'balance_does_not_cover';
    end if;
  end if;

  if new.kind = 'voice_return' then
    select * into orig from public.credit_entries where id = new.returns_entry_id;
    if not found or orig.kind <> 'voice' then
      raise exception 'a voice_return must name a voice charge (got %)', new.returns_entry_id
        using errcode = 'check_violation';
    end if;
    if row (new.creator_id, new.project_id, new.micro_credits, new.provider_cost_usd_micros,
            new.credit_covers_usd_micros, new.credits_per_usd)
       is distinct from
       row (orig.creator_id, orig.project_id, -orig.micro_credits, -orig.provider_cost_usd_micros,
            orig.credit_covers_usd_micros, orig.credits_per_usd) then
      raise exception 'voice_return does not mirror voice charge %', orig.id
        using errcode = 'check_violation';
    end if;
  end if;

  -- A purchase_expiry names a purchase of the same creator and expires no more than it bought.
  if new.kind = 'purchase_expiry' then
    select * into bought from public.credit_entries where id = new.expires_entry_id;
    if not found or bought.kind <> 'purchase' or bought.creator_id <> new.creator_id
       or -new.micro_credits > bought.micro_credits then
      raise exception 'a purchase_expiry must name a purchase of the same creator and expire no more than it bought (got %)', new.expires_entry_id
        using errcode = 'check_violation';
    end if;
  end if;

  return new;
end;
$$;

create trigger credit_entries_guard_insert
  before insert on public.credit_entries
  for each row execute function credits_private.credit_entries_guard_insert();

-- Append-only, for every connection, the owner included.
create function credits_private.refuse_change() returns trigger
language plpgsql set search_path = '' as $$
begin
  raise exception '% on %.% refused: credit entries are append-only; correct one with a new entry', tg_op, tg_table_schema, tg_table_name
    using errcode = 'insufficient_privilege';
end;
$$;

create trigger credit_entries_no_update_or_delete
  before update or delete on public.credit_entries
  for each row execute function credits_private.refuse_change();
create trigger credit_entries_no_truncate
  before truncate on public.credit_entries
  for each statement execute function credits_private.refuse_change();

-- The lock rows: the one change allowed is the insert trigger's own raise of entry_count by one, made
-- from inside that trigger (pg_trigger_depth() > 1). Any other update, and every delete, is refused, to
-- every connection, the owner included. A row lock (SELECT ... FOR UPDATE) fires no trigger.
create function credits_private.credit_accounts_guard_update() returns trigger
language plpgsql set search_path = '' as $$
begin
  if pg_trigger_depth() > 1
     and new.creator_id = old.creator_id and new.created_at = old.created_at
     and new.entry_count = old.entry_count + 1 then
    return new;
  end if;
  raise exception 'UPDATE on %.% refused: a lock row changes only when an entry is written', tg_table_schema, tg_table_name
    using errcode = 'insufficient_privilege';
end;
$$;

create trigger credit_accounts_guard_update
  before update on public.credit_accounts
  for each row execute function credits_private.credit_accounts_guard_update();
create trigger credit_accounts_no_delete
  before delete on public.credit_accounts
  for each row execute function credits_private.refuse_change();
create trigger credit_accounts_no_truncate
  before truncate on public.credit_accounts
  for each statement execute function credits_private.refuse_change();

-- What is left, at p_at, of the creator's purchases past their expiry instant and not yet expired by an entry: what
-- the balance leaves out before the sweep's purchase_expiry entry is written (C3-2; the fourth report's RISK on this
-- view). 0 at once (one indexed exists) when no purchase is due. Otherwise the creator's entries are replayed in id
-- order by the rules of lib/credits/buckets.ts derive() (its comment states them; this is a line-by-line port, and
-- tests/req-mon-14.spec.ts checks the two agree on random histories): arriving credits fill the deficit first; a
-- charge draws plan credits, then the oldest purchase not past its expiry at the charge's instant, then a deficit; a
-- voice_return goes back to the lots its voice charge drew from (if not past their expiry), then plan credits; a
-- rollover_expiry takes plan credits, then like a charge; a purchase_expiry takes what is left of its lot.
-- SECURITY INVOKER: a creator's row-level security applies to what it reads, as it does to the view. A purchase with
-- no recorded months (only one written with the insert trigger disabled) is taken at the trigger's 12.
create function credits_read.due_unexpired(p_creator uuid, p_at timestamptz) returns bigint
language plpgsql stable set search_path = '' as $$
declare
  r record;
  plan bigint := 0;
  deficit bigint := 0;
  lot_id bigint[] := '{}';
  lot_exp timestamptz[] := '{}';
  lot_rem bigint[] := '{}';
  lot_done boolean[] := '{}';
  d_entry bigint[] := '{}';
  d_lot integer[] := '{}';
  d_amt bigint[] := '{}';
  nlots integer := 0;
  a bigint;
  x bigint;
  t bigint;
  rest bigint;
  i integer;
  total bigint := 0;
begin
  if not exists (select 1 from public.credit_entries p
                  where p.creator_id = p_creator and p.kind = 'purchase'
                    and credits_read.purchase_expires_at(p.created_at, coalesce(p.expires_after_months, 12)) <= p_at
                    and not exists (select 1 from public.credit_entries e where e.expires_entry_id = p.id)) then
    return 0;
  end if;
  for r in select e.id, e.kind, e.micro_credits, e.created_at, e.returns_entry_id, e.expires_entry_id, e.expires_after_months
             from public.credit_entries e where e.creator_id = p_creator order by e.id loop
    a := r.micro_credits;
    if r.kind in ('plan_grant', 'refund') then
      t := least(deficit, a); deficit := deficit - t; plan := plan + (a - t);
    elsif r.kind = 'purchase' then
      t := least(deficit, a); deficit := deficit - t;
      nlots := nlots + 1;
      lot_id[nlots] := r.id;
      lot_exp[nlots] := credits_read.purchase_expires_at(r.created_at, coalesce(r.expires_after_months, 12));
      lot_rem[nlots] := a - t;
      lot_done[nlots] := false;
    elsif r.kind = 'voice_return' then
      t := least(deficit, a); deficit := deficit - t; rest := a - t;
      for i in 1 .. coalesce(array_length(d_entry, 1), 0) loop
        exit when rest = 0;
        continue when d_entry[i] <> r.returns_entry_id or lot_done[d_lot[i]] or lot_exp[d_lot[i]] <= r.created_at;
        t := least(d_amt[i], rest);
        lot_rem[d_lot[i]] := lot_rem[d_lot[i]] + t;
        rest := rest - t;
      end loop;
      plan := plan + rest;
    elsif r.kind = 'purchase_expiry' then
      x := -a;
      i := array_position(lot_id, r.expires_entry_id);
      if i is null then
        deficit := deficit + x;
      else
        t := least(lot_rem[i], x); lot_rem[i] := lot_rem[i] - t; deficit := deficit + (x - t); lot_done[i] := true;
      end if;
    elsif r.kind in ('rollover_expiry', 'model', 'screening', 'voice', 'renderer') then
      x := -a;
      t := least(plan, x); plan := plan - t; x := x - t;
      for i in 1 .. nlots loop
        exit when x = 0;
        continue when lot_done[i] or lot_rem[i] = 0 or lot_exp[i] <= r.created_at;
        t := least(lot_rem[i], x);
        lot_rem[i] := lot_rem[i] - t;
        x := x - t;
        if r.kind = 'voice' then
          d_entry := d_entry || r.id; d_lot := d_lot || i; d_amt := d_amt || t;
        end if;
      end loop;
      deficit := deficit + x;
    end if;
  end loop;
  for i in 1 .. nlots loop
    if not lot_done[i] and lot_exp[i] <= p_at then total := total + lot_rem[i]; end if;
  end loop;
  return total;
end;
$$;

-- Each creator's balance: the sum of their entries, less what is left of a purchase past its expiry instant and not
-- yet expired by an entry, at the moment it is read (the fourth report's RISK: it showed such a lot until the sweep).
-- The same number lib/credits' balance() gives. security_invoker, so a reader's own permissions and row-level security
-- apply.
create view public.credit_balances with (security_invoker = true) as
select creator_id, (sum(micro_credits) - credits_read.due_unexpired(creator_id, now()))::bigint as micro_credits
  from public.credit_entries
 group by creator_id;

-- ---------------------------------------------------------------------------------------------
-- Model calls through the gateway (REQ-TECH-70, REQ-PROD-58), written by lib/credits/charger.ts.
--
-- A row is written when the gateway opens a call, BEFORE the request is forwarded to the provider, and
-- settled once, when the reply has been read:
--   open           not settled yet. A row still open long after opened_at is a call whose reply was
--                  never settled (a crash of the gateway between the provider's reply and the
--                  deduction, say): the team finds it here and settles it by hand
--   charged        the reply's usage was priced exactly; cost_usd_micros was deducted (entry_id)
--   charged_floor  the reply's usage held something the price table does not price exactly; what it
--                  could price at the standard table was deducted (entry_id), and reason says what was
--                  left out. Raised to the team (an alerts row, kind model_call_floor)
--   abandoned      not deducted when it was settled. Raised to the team (alerts, model_call_abandoned). Two states,
--                  told apart by cost_usd_micros:
--                    measured (cost_usd_micros not null): the provider's reply was read and priced, but the
--                    deduction failed every retry (the database unreachable for a few seconds). The CHARGE IS
--                    PENDING (C3-1 of docs/verification/credits-gateway-3-2026-12-04.md): lib/credits'
--                    chargePendingModelCalls (a scheduled sweep) deducts exactly that cost, once, and settles the
--                    row charged_late; a late closeCall of the same settlement does the same
--                    nothing measured (cost_usd_micros null): a cut-off stream, the provider unreachable; what
--                    the provider billed is not known. The team settles it by hand (charged_by_hand)
--   charged_late   an abandoned call whose measured cost was deducted afterwards (entry_id; cost and usage as
--                  measured; reason as abandoned)
--   charged_by_hand  a call left open (a crash between the reply and the deduction) or abandoned, settled by the
--                  team at a cost it states (settled_by, reason); cost_usd_micros was deducted (entry_id)
-- A settled row changes again only from abandoned (with nothing deducted) to charged_late (at the measured cost) or
-- charged_by_hand; then never. No row is ever deleted. An entry a settled row names must be this call's own charge:
-- same creator and project, the call's kind (model, or screening for a screening run), key model_call:<call_id>, the
-- same cost (the guard).
-- A row still open longer than OPEN_MODEL_CALL_ALERT_MINUTES is raised once (alerts, model_call_open) by
-- lib/credits' raiseOpenModelCalls.
-- ---------------------------------------------------------------------------------------------
create table public.credit_model_calls (
  call_id uuid primary key,
  creator_id uuid not null references public.creators (id),
  project_id uuid not null,
  -- The run of the agent the call belongs to (the gateway's run credential's run).
  run_id text not null check (run_id <> '' and length(run_id) <= 200),
  model text not null check (model <> '' and length(model) <= 200),
  -- What the call is charged as: model (the agent's calls) or screening (the screener's), from the gateway's run
  -- credential (REQ-PROD-58, 68).
  kind text not null default 'model' check (kind in ('model', 'screening')),
  opened_at timestamptz not null default now(),
  outcome text not null default 'open' check (outcome in ('open', 'charged', 'charged_floor', 'abandoned', 'charged_late', 'charged_by_hand')),
  settled_at timestamptz,
  cost_usd_micros bigint check (cost_usd_micros >= 0),
  -- The deduction, when cost_usd_micros > 0 (key model_call:<call_id>).
  entry_id bigint unique references public.credit_entries (id),
  usage jsonb,
  provider_request_id text check (length(provider_request_id) <= 200),
  reason text check (length(reason) <= 4000),
  -- Who in the team settled a call by hand (charged_by_hand only).
  settled_by text check (settled_by <> '' and length(settled_by) <= 200),
  constraint credit_model_calls_shape check (coalesce(case outcome
    when 'open' then settled_at is null and cost_usd_micros is null and entry_id is null and usage is null and reason is null
                     and settled_by is null
    when 'charged' then settled_at is not null and cost_usd_micros is not null and usage is not null and reason is null
                        and (entry_id is not null) = (cost_usd_micros > 0) and settled_by is null
    when 'charged_floor' then settled_at is not null and cost_usd_micros is not null and usage is not null and reason is not null
                        and (entry_id is not null) = (cost_usd_micros > 0) and settled_by is null
    when 'abandoned' then settled_at is not null and entry_id is null and reason is not null and settled_by is null
    when 'charged_late' then settled_at is not null and cost_usd_micros is not null and reason is not null
                        and (entry_id is not null) = (cost_usd_micros > 0) and settled_by is null
    when 'charged_by_hand' then settled_at is not null and cost_usd_micros is not null and reason is not null
                        and settled_by is not null and (entry_id is not null) = (cost_usd_micros > 0)
  end, false))
);

create index credit_model_calls_open on public.credit_model_calls (opened_at) where outcome = 'open';
create index credit_model_calls_charge_pending on public.credit_model_calls (settled_at)
  where outcome = 'abandoned' and cost_usd_micros is not null;
create index credit_model_calls_by_creator on public.credit_model_calls (creator_id);

create function credits_private.credit_model_calls_guard() returns trigger
language plpgsql set search_path = '' as $$
declare
  e public.credit_entries%rowtype;
begin
  if tg_op = 'INSERT' then
    if new.outcome <> 'open' then
      raise exception 'a model call is recorded open, then settled' using errcode = 'check_violation';
    end if;
    new.opened_at := now();
    return new;
  end if;
  -- UPDATE: from open to a settled outcome; or from abandoned (nothing deducted) to charged_late at the measured cost
  -- (C3-1) or to charged_by_hand; the call's identity unchanged.
  if row (new.call_id, new.creator_id, new.project_id, new.run_id, new.model, new.kind, new.opened_at)
       is not distinct from row (old.call_id, old.creator_id, old.project_id, old.run_id, old.model, old.kind, old.opened_at)
     and ((old.outcome = 'open' and new.outcome not in ('open', 'charged_late'))
          or (old.outcome = 'abandoned' and old.entry_id is null and new.outcome = 'charged_by_hand')
          or (old.outcome = 'abandoned' and old.entry_id is null and new.outcome = 'charged_late'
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

create trigger credit_model_calls_guard
  before insert or update on public.credit_model_calls
  for each row execute function credits_private.credit_model_calls_guard();
create trigger credit_model_calls_no_delete
  before delete on public.credit_model_calls
  for each row execute function credits_private.refuse_change();
create trigger credit_model_calls_no_truncate
  before truncate on public.credit_model_calls
  for each statement execute function credits_private.refuse_change();

-- A call left open is raised once: one model_call_open alert per call (operation_key model_call_open:<call_id>),
-- whoever runs the sweep and however often (lib/credits raiseOpenModelCalls).
create unique index alerts_one_open_model_call_alert on public.alerts (operation_key) where kind = 'model_call_open';

-- ---------------------------------------------------------------------------------------------
-- Grants and row-level security, in the style of 20261204010200_budget_ledger_rls.sql: first take
-- every privilege from anon, authenticated and service_role (a Supabase project's default privileges
-- grant some or all of them on new objects, docs/evidence/supabase.md 3.1 to 3.12), then grant back
-- the minimum.
-- ---------------------------------------------------------------------------------------------
revoke all on table public.credit_entries, public.credit_accounts, public.credit_balances, public.credit_model_calls
  from anon, authenticated, service_role;
revoke all on sequence public.credit_entries_id_seq from anon, authenticated, service_role;
revoke all on all functions in schema credits_private from public, anon, authenticated, service_role;
revoke all on schema credits_private from public, anon, authenticated, service_role;

alter table public.credit_entries  enable row level security;
alter table public.credit_accounts enable row level security;
-- A creator reads no model-call record (it holds the provider cost); no policy or grant for anon or
-- authenticated.
alter table public.credit_model_calls enable row level security;

-- A creator reads their own entries' credits, by COLUMN grant: not the provider cost, not either rate
-- (from which the margin could be worked out), not who in the team gave a refund, not the key. So a
-- creator's `select *` is refused; they name the columns below. No policy or grant exists for insert,
-- update or delete by anon or authenticated.
grant select (id, creator_id, project_id, kind, micro_credits, billing_month, returns_entry_id,
              refund_reason, created_at)
  on public.credit_entries to authenticated;

create policy credit_entries_read_own on public.credit_entries
  for select to authenticated
  using (creator_id in (select id from public.creators where user_id = (select auth.uid())));

grant select on public.credit_balances to authenticated;

-- The view's function reads, as the creator, two more columns of their own entries: which purchase an expiry closes
-- and the months a purchase lasts (no cost, rate, key or person). Both readable functions may be called by the
-- reader roles; nothing else in credits_read exists.
grant select (expires_entry_id, expires_after_months) on public.credit_entries to authenticated;
revoke all on all functions in schema credits_read from public, anon, authenticated, service_role;
revoke all on schema credits_read from public, anon, authenticated, service_role;
grant usage on schema credits_read to authenticated, service_role;
grant execute on function credits_read.purchase_expires_at(timestamptz, integer), credits_read.due_unexpired(uuid, timestamptz)
  to authenticated, service_role;

-- service_role, for server code that uses the Data API with a secret key: read and append only. No
-- UPDATE, DELETE, TRUNCATE, REFERENCES or TRIGGER on the entries. On credit_accounts, what the insert
-- trigger needs when service_role writes an entry: INSERT (the first lock row) and UPDATE (the trigger's
-- raise of entry_count, and SELECT ... FOR UPDATE); any other UPDATE is refused by the trigger above.
-- On credit_model_calls: record a call and settle it once (the trigger refuses any other change).
grant select, insert on public.credit_entries to service_role;
grant select on public.credit_balances to service_role;
grant select, insert, update on public.credit_accounts to service_role;
grant select, insert, update on public.credit_model_calls to service_role;
