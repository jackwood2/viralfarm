-- REQ-TECH-89: "At most RENDER_MAX_CONCURRENT render containers run at once (the provider's plan allows a fixed number
-- of graphics cards); further renders wait in order." A count shared by every worker process on every machine, used
-- by lib/render (lib/render/dbslots.ts) whenever RENDER_MAX_CONCURRENT is set and the render tool has its database.
--
-- One row per render that holds a slot or waits for one. A row lives while its process renews it (`expires_at`, a
-- lease): a holder or a waiter whose process crashed stops renewing, and the next call of take() deletes its row, so a
-- crashed holder's slot comes back within the lease. Waiters are served in the order they asked (the row's id): only
-- the first waiter in line is given a slot, when fewer than the limit are held. A waiter that leaves (its turn stopped,
-- its creator's credits ran out, its time ran out) deletes its row and the line moves on. A holder deletes its row when
-- its render's container is gone.
--
-- Not a record (lib/host's container_runs is): rows are deleted, so no append-only trigger. Team-only, as the other
-- back-end tables: no creator reads it.
create schema render_slots_private;

create table public.render_slot_claims (
  id bigint generated always as identity primary key,
  -- Which count the row is in ('render' for every render container; another name for another shared limit).
  pool text not null check (pool ~ '^[a-z][a-z0-9_]{0,31}$'),
  ticket uuid not null unique,
  -- Which process asked (lib/host's owner tag: a hash of the machine's name, the pid and its start time).
  holder text not null check (length(holder) between 1 and 200),
  creator_id uuid references public.creators (id),
  project_id uuid,
  asked_at timestamptz not null default now(),
  granted_at timestamptz,
  expires_at timestamptz not null
);
create index render_slot_claims_line on public.render_slot_claims (pool, id);

-- Asks for a slot, or renews a ticket's lease and says where it stands: 'granted' (it holds a slot), 'waiting' (with
-- `ahead`, the waiters before it), or 'gone' (no such ticket: it expired or left). Serialised per pool by a
-- transaction-level advisory lock, so two calls cannot both take the last slot.
create function render_slots_private.take(p_pool text, p_ticket uuid, p_holder text, p_max integer, p_lease_seconds integer,
                                          p_creator uuid default null, p_project uuid default null, p_ask boolean default false)
returns table (state text, ahead integer, held integer)
language plpgsql set search_path = '' as $$
declare
  v_id bigint;
  v_granted timestamptz;
  v_held integer;
  v_ahead integer;
begin
  if p_max is null or p_max < 1 then raise exception 'render slots: the limit must be at least 1' using errcode = '22023'; end if;
  if p_lease_seconds is null or p_lease_seconds < 1 then raise exception 'render slots: the lease must be at least 1 s' using errcode = '22023'; end if;
  perform pg_advisory_xact_lock(hashtextextended('viralfarm.render_slots:' || p_pool, 0));
  -- a crashed holder's or waiter's row: gone once its lease has passed
  delete from public.render_slot_claims c where c.pool = p_pool and c.expires_at < now();
  if p_ask then
    insert into public.render_slot_claims (pool, ticket, holder, creator_id, project_id, expires_at)
    values (p_pool, p_ticket, p_holder, p_creator, p_project, now() + make_interval(secs => p_lease_seconds))
    on conflict (ticket) do nothing;
  end if;
  update public.render_slot_claims c set expires_at = now() + make_interval(secs => p_lease_seconds)
   where c.ticket = p_ticket and c.pool = p_pool
   returning c.id, c.granted_at into v_id, v_granted;
  select count(*)::integer into v_held from public.render_slot_claims c where c.pool = p_pool and c.granted_at is not null;
  if v_id is null then
    return query select 'gone'::text, 0, v_held; return;
  end if;
  if v_granted is not null then
    return query select 'granted'::text, 0, v_held; return;
  end if;
  select count(*)::integer into v_ahead from public.render_slot_claims c where c.pool = p_pool and c.granted_at is null and c.id < v_id;
  if v_ahead = 0 and v_held < p_max then
    update public.render_slot_claims c set granted_at = now() where c.id = v_id;
    return query select 'granted'::text, 0, v_held + 1; return;
  end if;
  return query select 'waiting'::text, v_ahead, v_held;
end $$;

-- Gives a slot back, or leaves the line. Safe to call twice.
create function render_slots_private.leave(p_ticket uuid) returns void
language sql set search_path = '' as $$
  delete from public.render_slot_claims where ticket = p_ticket;
$$;

-- Grants and row-level security in the style of 20261204060000_credits.sql: every privilege taken from the API roles,
-- then the minimum given back to service_role (the back end); anon and authenticated get nothing.
revoke all on table public.render_slot_claims from anon, authenticated, service_role;
revoke all on sequence public.render_slot_claims_id_seq from anon, authenticated, service_role;
alter table public.render_slot_claims enable row level security;
grant select, insert, update, delete on public.render_slot_claims to service_role;
revoke all on all functions in schema render_slots_private from public, anon, authenticated, service_role;
revoke all on schema render_slots_private from public, anon, authenticated, service_role;
grant usage on schema render_slots_private to service_role;
grant execute on function render_slots_private.take(text, uuid, text, integer, integer, uuid, uuid, boolean),
                          render_slots_private.leave(uuid)
  to service_role;
