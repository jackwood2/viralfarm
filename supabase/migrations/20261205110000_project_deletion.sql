-- REQ-PROD-78 (DECISIONS-PENDING 97, 101): deleting a project MARKS it deleted; removing its content for good is behind
-- the setting PROJECT_DELETE_REMOVES_CONTENT (lib/projects' deleteProject, removeProjectContent). Changes tables of
-- 20261204070000_projects.sql, 20261205010000_project_commands.sql and 20261205060000_project_stops_and_remakes.sql,
-- each in the narrowest way; nothing is dropped.
--
--   projects                 NEW columns deleted_at, deleted_by (the Supabase user id that asked), content_removed_at
--                            (when the content was removed for good). Once set, none of them changes again. A deleted
--                            project can never be queued or claimed again (guard below), whoever writes.
--   reading                  the creators' row-level security policies of projects, project_inputs, project_turns,
--                            project_code_versions and project_files no longer show a deleted project's rows (the app
--                            itself refuses it in lib/projects). authenticated may read projects.deleted_at (always null
--                            on a row it can see) so the policies' subqueries can name it.
--   removal of the content   allowed ONLY for a project marked deleted AND inside a transaction that names it with
--                            `set_config('viralfarm.remove_project_content', <project id>, true)`:
--                              project_code_versions, project_sessions, project_session_entries   rows DELETED
--                                (service_role gets DELETE on these three, refused by trigger otherwise);
--                              project_inputs    payload emptied ('{}'; a remake keeps {"version": n}),
--                                                refusal_reason replaced by '[removed]'
--                              project_turns     outcome_detail emptied ('{}'), internal_reason cleared
--                              project_files     render_request cleared; every row marked deleted and purged (a code or
--                                                voice blob too: the rule that blobs are never deleted now holds
--                                                except for this removal, enforced by the guard instead of the check)
--                              project_commands  command emptied ('') (service_role gets UPDATE of that column only)
--                            Kept unchanged: every credit entry, model call, container record, media link, stop request,
--                            alert, and each kept row's costs, times, kinds, sizes and hashes.
--
-- The existing guards are replaced by versions that keep every earlier rule and add the removal case only.

-- ---------------------------------------------------------------------------------------------
-- The mark
-- ---------------------------------------------------------------------------------------------
alter table public.projects add column deleted_at timestamptz;
alter table public.projects add column deleted_by uuid;
alter table public.projects add column content_removed_at timestamptz;
alter table public.projects add constraint projects_deleted_shape check (
  (deleted_at is null) = (deleted_by is null) and (content_removed_at is null or deleted_at is not null));

create index projects_deleted on public.projects (deleted_at) where deleted_at is not null;
-- The worker claims only live projects; the index it uses stays as it is.

create function projects_private.projects_deletion_guard() returns trigger
language plpgsql set search_path = '' as $$
begin
  if old.deleted_at is not null and (new.deleted_at is distinct from old.deleted_at or new.deleted_by is distinct from old.deleted_by) then
    raise exception 'a project''s deletion is fixed once recorded' using errcode = 'insufficient_privilege';
  end if;
  if old.content_removed_at is not null and new.content_removed_at is distinct from old.content_removed_at then
    raise exception 'a project''s content removal is fixed once recorded' using errcode = 'insufficient_privilege';
  end if;
  -- A deleted project is never queued again, and never claimed again (a lease renewal keeps its status and fence).
  if new.deleted_at is not null and (new.status = 'queued' and old.status <> 'queued'
       or new.status = 'running' and (old.status <> 'running' or new.fence <> old.fence)) then
    raise exception 'project % is deleted: it is not worked on again', old.id using errcode = 'insufficient_privilege';
  end if;
  return new;
end;
$$;

create trigger projects_deletion_guard before update on public.projects
  for each row execute function projects_private.projects_deletion_guard();

-- ---------------------------------------------------------------------------------------------
-- Removal of a deleted project's content (the guards, replaced)
-- ---------------------------------------------------------------------------------------------

-- project_inputs: append-only, except that `delivered` may become true once, and a deleted project's content may be
-- emptied during its removal.
create or replace function projects_private.project_inputs_guard_update() returns trigger
language plpgsql set search_path = '' as $$
begin
  if old.delivered = false and new.delivered = true
     and (to_jsonb(new) - 'delivered') = (to_jsonb(old) - 'delivered') then
    return new;
  end if;
  if current_setting('viralfarm.remove_project_content', true) = old.project_id::text
     and exists (select 1 from public.projects p where p.id = old.project_id and p.deleted_at is not null)
     and (to_jsonb(new) - 'payload' - 'refusal_reason') = (to_jsonb(old) - 'payload' - 'refusal_reason')
     and new.payload = (case when old.kind = 'remake' then jsonb_build_object('version', old.payload -> 'version') else '{}'::jsonb end)
     and new.refusal_reason is not distinct from (case when old.refusal_reason is null then null else '[removed]' end) then
    return new;
  end if;
  raise exception 'a project input is not changed once written (only delivered may become true)'
    using errcode = 'insufficient_privilege';
end;
$$;

-- project_turns: while open, only its save points and closing it may change; once closed, nothing, except that a
-- deleted project's turn loses what the creator was shown and the worker's reason during its removal.
create or replace function projects_private.project_turns_guard() returns trigger
language plpgsql set search_path = '' as $$
begin
  if tg_op = 'INSERT' then
    if new.ended_at is not null and new.outcome <> 'out_of_credits' then
      raise exception 'a turn is recorded open, then closed (only a turn paused before it ran is written closed)'
        using errcode = 'check_violation';
    end if;
    new.started_at := now();
    return new;
  end if;
  if old.ended_at is not null then
    if current_setting('viralfarm.remove_project_content', true) = old.project_id::text
       and exists (select 1 from public.projects p where p.id = old.project_id and p.deleted_at is not null)
       and (to_jsonb(new) - 'outcome_detail' - 'internal_reason') = (to_jsonb(old) - 'outcome_detail' - 'internal_reason')
       and new.outcome_detail = '{}'::jsonb and new.internal_reason is null then
      return new;
    end if;
    raise exception 'turn % is closed (%); it does not change', old.id, old.outcome using errcode = 'insufficient_privilege';
  end if;
  if row (new.id, new.project_id, new.creator_id, new.input_id, new.fence, new.worker, new.runner_input_kind,
          new.session_id_in, new.started_at, new.credit_mark, new.session_mark)
     is distinct from
     row (old.id, old.project_id, old.creator_id, old.input_id, old.fence, old.worker, old.runner_input_kind,
          old.session_id_in, old.started_at, old.credit_mark, old.session_mark) then
    raise exception 'a turn''s identity and watermarks are fixed' using errcode = 'insufficient_privilege';
  end if;
  if old.fresh_after_loss and not new.fresh_after_loss then
    raise exception 'a turn that went on in a new conversation stays marked so' using errcode = 'insufficient_privilege';
  end if;
  if new.save_points < old.save_points then
    raise exception 'save points only go up' using errcode = 'insufficient_privilege';
  end if;
  if new.ended_at is not null then new.ended_at := now(); end if;
  return new;
end;
$$;

-- project_files: only deleted_at, then purged_at, may be set, once each; a code or voice blob is never marked deleted;
-- nothing else changes. During a deleted project's removal: any file (blobs too) is marked deleted and purged, and its
-- render request cleared.
create or replace function projects_private.project_files_guard_update() returns trigger
language plpgsql set search_path = '' as $$
declare
  removing boolean := current_setting('viralfarm.remove_project_content', true) = old.project_id::text
    and exists (select 1 from public.projects p where p.id = old.project_id and p.deleted_at is not null);
begin
  if (to_jsonb(new) - 'deleted_at' - 'purged_at' - 'render_request') = (to_jsonb(old) - 'deleted_at' - 'purged_at' - 'render_request')
     and (old.deleted_at is null or new.deleted_at = old.deleted_at)
     and (old.purged_at is null or new.purged_at = old.purged_at)
     and new.deleted_at is not null
     and (new.render_request is not distinct from old.render_request or (removing and new.render_request is null))
     and (old.kind not in ('code_blob', 'voice_blob') or removing) then
    return new;
  end if;
  raise exception 'a stored file''s record changes only to mark it deleted, then purged'
    using errcode = 'insufficient_privilege';
end;
$$;

-- The blob rule moves from the check (which cannot see the project) into the guard above.
alter table public.project_files drop constraint project_files_shape;
alter table public.project_files add constraint project_files_shape check (coalesce(
  (purged_at is null or deleted_at is not null)
  and (kind <> 'reference' or (width is not null and height is not null)), false));

-- Code versions and the conversation's record: deleted only during a deleted project's removal.
create function projects_private.delete_only_when_removing() returns trigger
language plpgsql set search_path = '' as $$
begin
  if current_setting('viralfarm.remove_project_content', true) = old.project_id::text
     and exists (select 1 from public.projects p where p.id = old.project_id and p.deleted_at is not null) then
    return old;
  end if;
  raise exception '% on %.% refused', tg_op, tg_table_schema, tg_table_name using errcode = 'insufficient_privilege';
end;
$$;

drop trigger project_code_versions_no_change on public.project_code_versions;
create trigger project_code_versions_no_update before update on public.project_code_versions
  for each row execute function projects_private.refuse_change();
create trigger project_code_versions_delete_guard before delete on public.project_code_versions
  for each row execute function projects_private.delete_only_when_removing();

drop trigger project_session_entries_no_change on public.project_session_entries;
create trigger project_session_entries_no_update before update on public.project_session_entries
  for each row execute function projects_private.refuse_change();
create trigger project_session_entries_delete_guard before delete on public.project_session_entries
  for each row execute function projects_private.delete_only_when_removing();

drop trigger project_sessions_no_delete on public.project_sessions;
create trigger project_sessions_delete_guard before delete on public.project_sessions
  for each row execute function projects_private.delete_only_when_removing();

-- project_commands had no guard: it now refuses every update and delete, except emptying a command during its project's
-- removal.
create function projects_private.project_commands_guard() returns trigger
language plpgsql set search_path = '' as $$
begin
  if tg_op = 'UPDATE'
     and current_setting('viralfarm.remove_project_content', true) = old.project_id::text
     and exists (select 1 from public.projects p where p.id = old.project_id and p.deleted_at is not null)
     and (to_jsonb(new) - 'command') = (to_jsonb(old) - 'command') and new.command = '' then
    return new;
  end if;
  raise exception '% on public.project_commands refused', tg_op using errcode = 'insufficient_privilege';
end;
$$;
create trigger project_commands_guard before update or delete on public.project_commands
  for each row execute function projects_private.project_commands_guard();
create trigger project_commands_no_truncate before truncate on public.project_commands
  for each statement execute function projects_private.refuse_change();

-- ---------------------------------------------------------------------------------------------
-- Creators no longer see a deleted project's rows
-- ---------------------------------------------------------------------------------------------
grant select (deleted_at) on public.projects to authenticated;

drop policy projects_read_own on public.projects;
create policy projects_read_own on public.projects for select to authenticated
  using (deleted_at is null and creator_id in (select id from public.creators where user_id = (select auth.uid())));

drop policy project_inputs_read_own on public.project_inputs;
create policy project_inputs_read_own on public.project_inputs for select to authenticated
  using (creator_id in (select id from public.creators where user_id = (select auth.uid()))
         and project_id in (select p.id from public.projects p where p.deleted_at is null));

drop policy project_turns_read_own on public.project_turns;
create policy project_turns_read_own on public.project_turns for select to authenticated
  using (creator_id in (select id from public.creators where user_id = (select auth.uid()))
         and project_id in (select p.id from public.projects p where p.deleted_at is null));

drop policy project_code_versions_read_own on public.project_code_versions;
create policy project_code_versions_read_own on public.project_code_versions for select to authenticated
  using (project_id in (select p.id from public.projects p join public.creators c on c.id = p.creator_id
                         where c.user_id = (select auth.uid()) and p.deleted_at is null));

drop policy project_files_read_own on public.project_files;
create policy project_files_read_own on public.project_files for select to authenticated
  using (project_id in (select p.id from public.projects p join public.creators c on c.id = p.creator_id
                         where c.user_id = (select auth.uid()) and p.deleted_at is null));

-- ---------------------------------------------------------------------------------------------
-- Grants: the new functions closed to every API role; service_role may delete the three removable tables (the guards
-- above refuse every delete but a removal's) and empty a command.
-- ---------------------------------------------------------------------------------------------
revoke all on all functions in schema projects_private from public, anon, authenticated, service_role;
grant delete on public.project_code_versions, public.project_sessions, public.project_session_entries to service_role;
grant update (command) on public.project_commands to service_role;
