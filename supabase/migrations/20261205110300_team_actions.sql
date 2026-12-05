-- REQ-PROD-79 (DECISIONS-PENDING 100): the team's page (web/app/team). Two records, team-only and append-only:
--
--   team_actions        every action a person on the team takes there: who (their Supabase user id and the email
--                       their session carried), what (a short name: open_alerts, find_creator, view_creator, refund),
--                       about whom (the creator, the alert), when, and the details (a refund's amount, reason, entry).
--                       Viewing is recorded too: what the team looked at is a record of who saw a creator's data.
--   alert_resolutions   an alert marked as dealt with: by whom, when, and the refund that dealt with it (a credit entry
--                       of kind refund, written by lib/credits' refund in the same transaction). One per alert. `alerts`
--                       itself refuses every update, so "dealt with" lives here.
--
-- No creator or visitor reads or writes either (no grant, RLS on with no policy); service_role reads and adds rows and
-- never changes or deletes one; triggers refuse update, delete and truncate to every connection, the owner included.
create schema team_private;

create table public.team_actions (
  id bigint generated always as identity primary key,
  actor_user_id uuid not null,
  actor_email text check (length(actor_email) <= 320),
  action text not null check (action ~ '^[a-z][a-z_]{0,63}$'),
  creator_id uuid references public.creators (id),
  alert_id bigint references public.alerts (id),
  detail jsonb not null default '{}'::jsonb check (octet_length(detail::text) <= 16384),
  at timestamptz not null default now()
);
create index team_actions_by_at on public.team_actions (at);
create index team_actions_by_creator on public.team_actions (creator_id, at) where creator_id is not null;

create table public.alert_resolutions (
  alert_id bigint primary key references public.alerts (id),
  resolved_by_user_id uuid not null,
  resolved_by_email text check (length(resolved_by_email) <= 320),
  refund_entry_id bigint references public.credit_entries (id),
  note text check (length(note) <= 2000),
  resolved_at timestamptz not null default now()
);

create function team_private.refuse_change() returns trigger
language plpgsql set search_path = '' as $$
begin
  raise exception '% on %.% refused', tg_op, tg_table_schema, tg_table_name using errcode = 'insufficient_privilege';
end;
$$;

create trigger team_actions_no_change before update or delete on public.team_actions
  for each row execute function team_private.refuse_change();
create trigger team_actions_no_truncate before truncate on public.team_actions
  for each statement execute function team_private.refuse_change();
create trigger alert_resolutions_no_change before update or delete on public.alert_resolutions
  for each row execute function team_private.refuse_change();
create trigger alert_resolutions_no_truncate before truncate on public.alert_resolutions
  for each statement execute function team_private.refuse_change();

revoke all on table public.team_actions, public.alert_resolutions from anon, authenticated, service_role;
revoke all on sequence public.team_actions_id_seq from anon, authenticated, service_role;
revoke all on all functions in schema team_private from public, anon, authenticated, service_role;
revoke all on schema team_private from public, anon, authenticated, service_role;
alter table public.team_actions enable row level security;
alter table public.alert_resolutions enable row level security;
grant select, insert on public.team_actions, public.alert_resolutions to service_role;
