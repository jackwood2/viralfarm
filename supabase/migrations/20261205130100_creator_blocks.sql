-- REQ-PROD-79 as amended (decision 121): a person on the team can BLOCK an account, stating a reason, and unblock it.
-- A blocked creator can sign in and see their projects and balance but cannot start or continue work or buy anything;
-- work in progress is stopped; nothing is taken from their balance; unblocking restores everything; both are recorded.
--
--   creator_blocks   every block and unblock: whom, which, why, by whom (Supabase user id and the email their session
--                    carried), when. Append-only. The creator's state is the latest row: blocked when it is a block.
--   the guard        on public.projects: a blocked creator's project is never queued and never claimed (a lease renewal
--                    keeps its status and fence and passes), whoever writes. It first takes KEY SHARE on the creator's
--                    row; the team's block takes FOR UPDATE on that row while it writes the block and stops the work,
--                    so a queue or claim racing a block either commits before it (and the block then stops it) or
--                    waits and sees it. The worker's claim also skips a blocked creator's queued work
--                    (lib/projects/worker.ts), so a refused claim never holds up the queue.
-- Nothing else changes: credits, payments and the creator's reading are untouched (Stripe's renewals still grant; the
-- web app refuses a blocked creator's checkout, plan change and work, web/server/guard.ts).

create table public.creator_blocks (
  id bigint generated always as identity primary key,
  creator_id uuid not null references public.creators (id),
  action text not null check (action in ('block', 'unblock')),
  reason text not null check (length(btrim(reason)) between 3 and 2000),
  actor_user_id uuid not null,
  actor_email text check (length(actor_email) <= 320),
  at timestamptz not null default now()
);
create index creator_blocks_latest on public.creator_blocks (creator_id, id desc);

create trigger creator_blocks_no_change before update or delete on public.creator_blocks
  for each row execute function accounts_private.refuse_change();
create trigger creator_blocks_no_truncate before truncate on public.creator_blocks
  for each statement execute function accounts_private.refuse_change();

create function accounts_private.projects_block_guard() returns trigger
language plpgsql set search_path = '' as $$
begin
  if (new.status = 'queued' and old.status <> 'queued')
     or (new.status = 'running' and (old.status <> 'running' or new.fence <> old.fence)) then
    -- Wait for a block being written for this creator (it holds the row FOR UPDATE), then read the latest action in a
    -- fresh snapshot (READ COMMITTED: each statement of a function sees what committed before it began).
    perform 1 from public.creators c where c.id = new.creator_id for key share;
    if (select b.action from public.creator_blocks b where b.creator_id = new.creator_id order by b.id desc limit 1) = 'block' then
      raise exception 'the account of creator % is blocked: its work is not started or continued', new.creator_id
        using errcode = 'insufficient_privilege', detail = 'creator_blocked';
    end if;
  end if;
  return new;
end;
$$;
create trigger projects_block_guard before update on public.projects
  for each row execute function accounts_private.projects_block_guard();

revoke all on table public.creator_blocks from anon, authenticated, service_role;
revoke all on sequence public.creator_blocks_id_seq from anon, authenticated, service_role;
revoke all on all functions in schema accounts_private from public, anon, authenticated, service_role;
alter table public.creator_blocks enable row level security;
grant select, insert on public.creator_blocks to service_role;
