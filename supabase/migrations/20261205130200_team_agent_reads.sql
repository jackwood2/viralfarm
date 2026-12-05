-- REQ-TECH-94 (decisions 116, 121) and the log lines of REQ-PROD-79 as amended.
--
-- The team's own coding agents read what is needed to debug a creator's problem, and nothing more, through ONE door:
-- the functions of schema team_reads. Each is SECURITY DEFINER (it runs as this migration's owner, with an empty
-- search_path and every name qualified), checks that the person connected holds a live credential the team issued
-- (team_private.agent_credentials, by session_user), RECORDS the read in team_actions (who, what, about whom, when)
-- before it returns anything, and returns only what it names. Nothing else is granted:
--
--   viralfarm_team_reader   a NOLOGIN group role. Its only privileges: USAGE on schema team_reads and EXECUTE on its
--                           functions. No table, view, sequence or other schema is granted to it, so it can read no
--                           table directly and write none; the functions change nothing but appending their own read to
--                           team_actions. It is never granted to anon, authenticated or service_role.
--   per-person login roles  one per team member, made and removed by the owner (tools/support/issue-access.ts,
--                           revoke-access.ts): LOGIN, its own generated password, member of viralfarm_team_reader, and a
--                           row in team_private.agent_credentials naming the team member (their Supabase user id and
--                           email) it was issued to. Revoking marks the row revoked and drops the role.
--   team_logs.log_lines     the log lines of a creator's projects (REQ-PROD-79): what each turn did, each tool used with
--                           its duration and outcome, each command, container and model call, each error and alert; the
--                           content of the creator's films and the agent's reasoning only when asked for (p_content).
--                           SECURITY INVOKER: the team's page calls it as service_role; team_reads' functions call it as
--                           their owner. One definition for both.
--
-- The roles are cluster-wide: the group role is made only if it does not exist (the test databases share one server).

do $$
begin
  if not exists (select from pg_roles where rolname = 'viralfarm_team_reader') then
    create role viralfarm_team_reader nologin noinherit;
  end if;
exception when duplicate_object or unique_violation then
  null; -- made at the same moment by another database's migration on the same server
end;
$$;

create schema team_reads;
create schema team_logs;

-- Who may read, and for whom on the team: one row per credential issued (the login role's name).
create table team_private.agent_credentials (
  role_name text primary key check (role_name ~ '^vf_agent_[a-z0-9_]{1,40}$'),
  member_user_id uuid not null,
  member_email text check (length(member_email) <= 320),
  issued_at timestamptz not null default now(),
  issued_by text not null check (length(issued_by) between 1 and 200),
  revoked_at timestamptz
);

-- ---------------------------------------------------------------------------------------------
-- The log lines (shared by the team's page and the agents' door)
-- ---------------------------------------------------------------------------------------------
create function team_logs.log_lines(p_creator uuid, p_project uuid default null, p_content boolean default false)
returns table (at timestamptz, project_id uuid, turn_id uuid, kind text, name text, duration_ms bigint, outcome text, detail jsonb)
language sql stable set search_path = '' as $$
  with projects as (
    select p.id from public.projects p where p.creator_id = p_creator and (p_project is null or p.id = p_project)
  ),
  entries as (
    select e.project_id, e.created_at, e.entry
      from public.project_session_entries e where e.project_id in (select id from projects)
  ),
  blocks as (
    select en.project_id, en.created_at, c
      from entries en,
           jsonb_array_elements(case when jsonb_typeof(en.entry -> 'message' -> 'content') = 'array'
                                     then en.entry -> 'message' -> 'content' else '[]'::jsonb end) c
  ),
  uses as (
    select b.project_id, b.created_at, b.c ->> 'id' as use_id, b.c ->> 'name' as tool, b.c -> 'input' as input
      from blocks b where b.c ->> 'type' = 'tool_use'
  ),
  results as (
    select b.project_id, b.created_at, b.c ->> 'tool_use_id' as use_id, coalesce(b.c -> 'is_error' = 'true'::jsonb, false) as is_error
      from blocks b where b.c ->> 'type' = 'tool_result'
  )
  -- Each turn: what it was given, how long it ran, how it ended, what it cost; the worker's reason when it failed.
  select t.started_at, t.project_id, t.id, 'turn'::text, t.runner_input_kind,
         (extract(epoch from (coalesce(t.ended_at, now()) - t.started_at)) * 1000)::bigint,
         coalesce(t.outcome, 'running'),
         jsonb_strip_nulls(jsonb_build_object(
           'worker', t.worker, 'ended', t.ended_at, 'ours', t.ours, 'costUsdMicros', t.cost_usd_micros,
           'microCredits', t.micro_credits, 'lostMicroCredits', t.lost_micro_credits, 'savePoints', t.save_points,
           'freshAfterLoss', t.fresh_after_loss, 'error', t.internal_reason))
         || case when p_content then jsonb_build_object('shown', t.outcome_detail) else '{}'::jsonb end
    from public.project_turns t where t.project_id in (select id from projects)
  union all
  -- Each tool the agent used: its name, how long until its result, whether the result was an error.
  select u.created_at, u.project_id,
         (select t.id from public.project_turns t where t.project_id = u.project_id and t.started_at <= u.created_at order by t.started_at desc limit 1),
         'tool'::text, u.tool,
         case when r.created_at is null then null else (extract(epoch from (r.created_at - u.created_at)) * 1000)::bigint end,
         case when r.created_at is null then 'no result' when r.is_error then 'error' else 'ok' end,
         jsonb_build_object('toolUseId', u.use_id)
         || case when p_content then jsonb_build_object('input', u.input) else '{}'::jsonb end
    from uses u
    left join lateral (select x.created_at, x.is_error from results x where x.project_id = u.project_id and x.use_id = u.use_id
                        order by x.created_at limit 1) r on true
  union all
  -- Each command run in the turn's command container (lib/commands): the text only when asked for.
  select c.started_at, c.project_id, c.turn_id, 'command'::text, 'command ' || c.seq, c.duration_ms,
         c.ended || coalesce(' ' || c.exit_code, ''),
         jsonb_build_object('container', c.container, 'exitCode', c.exit_code, 'outputBytes', c.output_bytes, 'truncated', c.output_truncated)
         || case when p_content then jsonb_build_object('command', c.command) else '{}'::jsonb end
    from public.project_commands c where c.project_id in (select id from projects)
  union all
  -- Each render or command container the host ran for the creator.
  select cr.started_at, cr.project_id,
         case when cr.turn_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then cr.turn_id::uuid end,
         'container'::text, cr.kind,
         (extract(epoch from (coalesce(cr.ended_at, now()) - cr.started_at)) * 1000)::bigint,
         coalesce(cr.ended, 'running'),
         jsonb_strip_nulls(jsonb_build_object('host', cr.host, 'gpu', cr.gpu, 'stoppedByHost', cr.stopped_by_host, 'atFault', cr.at_fault,
           'blocks', cr.blocks, 'chargedMicroCredits', cr.charged_micro_credits, 'notes', cr.notes))
    from public.container_runs cr
   where cr.creator_id = p_creator and (p_project is null or cr.project_id = p_project)
  union all
  -- Each model call through the billing proxy: the model, how it was settled, what it cost.
  select m.opened_at, m.project_id,
         (select t.id from public.project_turns t where t.project_id = m.project_id and t.started_at <= m.opened_at order by t.started_at desc limit 1),
         'model_call'::text, m.model,
         case when m.settled_at is null then null else (extract(epoch from (m.settled_at - m.opened_at)) * 1000)::bigint end,
         m.outcome,
         jsonb_strip_nulls(jsonb_build_object('callKind', m.kind, 'costUsdMicros', m.cost_usd_micros, 'usage', m.usage, 'reason', m.reason))
    from public.credit_model_calls m
   where m.creator_id = p_creator and (p_project is null or m.project_id = p_project)
  union all
  -- Each alert raised about the creator (or one of these projects).
  select a.created_at,
         case when a.detail ->> 'projectId' ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then (a.detail ->> 'projectId')::uuid end,
         null::uuid, 'alert'::text, a.kind, null::bigint,
         case when exists (select 1 from public.alert_resolutions r where r.alert_id = a.id) then 'dealt with' else 'open' end,
         jsonb_build_object('alertId', a.id) || a.detail
    from public.alerts a
   where (p_project is null and (a.detail ->> 'creatorId' = p_creator::text or a.detail ->> 'creator' = p_creator::text))
      or a.detail ->> 'projectId' in (select id::text from projects)
  order by 1, 4, 5
$$;

-- ---------------------------------------------------------------------------------------------
-- The agents' door: every function checks the credential and records the read before returning anything.
-- ---------------------------------------------------------------------------------------------

-- The team member a live credential was issued to, and the read recorded in team_actions. Raises for anyone else.
create function team_reads.record(p_action text, p_creator uuid, p_detail jsonb) returns void
language plpgsql security definer set search_path = '' as $$
declare
  cred team_private.agent_credentials%rowtype;
begin
  select * into cred from team_private.agent_credentials c where c.role_name = session_user and c.revoked_at is null;
  if not found then
    raise exception 'no live team credential for %', session_user using errcode = 'insufficient_privilege';
  end if;
  if p_creator is not null and not exists (select 1 from public.creators c where c.id = p_creator) then
    raise exception 'no such creator' using errcode = 'no_data_found';
  end if;
  insert into public.team_actions (actor_user_id, actor_email, action, creator_id, detail)
  values (cred.member_user_id, cred.member_email, p_action, p_creator,
          jsonb_build_object('via', 'agent', 'role', session_user::text) || coalesce(p_detail, '{}'::jsonb));
end;
$$;

-- A creator by creator id, Supabase user id, or (where the Auth schema is readable) sign-in email.
create function team_reads.find_creator(p_query text)
returns table (creator_id uuid, user_id uuid, email text, created_at timestamptz, email_confirmed_at timestamptz,
               blocked boolean, has_active_plan boolean)
language plpgsql security definer set search_path = '' as $$
declare
  q text := lower(btrim(coalesce(p_query, '')));
  uid uuid;
  found_id uuid;
  mail text;
begin
  if q ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
    select c.id into found_id from public.creators c where c.id = q::uuid or c.user_id = q::uuid limit 1;
  elsif position('@' in q) > 1 and to_regclass('auth.users') is not null then
    begin
      execute 'select id from auth.users where lower(email) = $1 limit 1' into uid using q;
    exception when insufficient_privilege then uid := null;
    end;
    select c.id into found_id from public.creators c where c.user_id = uid;
  end if;
  perform team_reads.record('agent_find_creator', found_id, jsonb_build_object('query', left(q, 320), 'found', found_id is not null));
  if found_id is null then return; end if;
  if to_regclass('auth.users') is not null then
    begin
      execute 'select u.email from auth.users u join public.creators c on c.user_id = u.id where c.id = $1' into mail using found_id;
    exception when insufficient_privilege then mail := null;
    end;
  end if;
  return query
    select c.id, c.user_id, mail, c.created_at, c.email_confirmed_at,
           coalesce((select b.action = 'block' from public.creator_blocks b where b.creator_id = c.id order by b.id desc limit 1), false),
           c.has_active_plan
      from public.creators c where c.id = found_id;
end;
$$;

-- Every alert about the creator, with whether and how it was dealt with.
create function team_reads.alerts(p_creator uuid)
returns table (alert_id bigint, kind text, at timestamptz, project_id text, detail jsonb, dealt_with_at timestamptz,
               dealt_with_by text, refund_entry_id bigint, note text)
language plpgsql security definer set search_path = '' as $$
begin
  perform team_reads.record('agent_alerts', p_creator, '{}'::jsonb);
  return query
    select a.id, a.kind, a.created_at, a.detail ->> 'projectId', a.detail, r.resolved_at,
           coalesce(r.resolved_by_email, r.resolved_by_user_id::text), r.refund_entry_id, r.note
      from public.alerts a left join public.alert_resolutions r on r.alert_id = a.id
     where a.detail ->> 'creatorId' = p_creator::text or a.detail ->> 'creator' = p_creator::text
        or a.detail ->> 'projectId' in (select p.id::text from public.projects p where p.creator_id = p_creator)
     order by a.id;
end;
$$;

-- The agent's reports and the creator's problem reports (REQ-PROD-81): alerts whose kind is a report. No such kind is
-- raised yet (REQ-PROD-81 is not built); this returns what exists.
create function team_reads.reports(p_creator uuid)
returns table (alert_id bigint, kind text, at timestamptz, project_id text, detail jsonb)
language plpgsql security definer set search_path = '' as $$
begin
  perform team_reads.record('agent_reports', p_creator, '{}'::jsonb);
  return query
    select a.id, a.kind, a.created_at, a.detail ->> 'projectId', a.detail
      from public.alerts a
     where a.kind like '%report%'
       and (a.detail ->> 'creatorId' = p_creator::text or a.detail ->> 'creator' = p_creator::text
            or a.detail ->> 'projectId' in (select p.id::text from public.projects p where p.creator_id = p_creator))
     order by a.id;
end;
$$;

-- Log lines without content (turns, tools, commands, containers, model calls, alerts), optionally for one project and
-- of chosen kinds.
create function team_reads.logs(p_creator uuid, p_project uuid default null, p_kinds text[] default null)
returns table (at timestamptz, project_id uuid, turn_id uuid, kind text, name text, duration_ms bigint, outcome text, detail jsonb)
language plpgsql security definer set search_path = '' as $$
begin
  if p_project is not null and not exists (select 1 from public.projects p where p.id = p_project and p.creator_id = p_creator) then
    raise exception 'no such project for this creator' using errcode = 'no_data_found';
  end if;
  perform team_reads.record('agent_logs', p_creator, jsonb_build_object('project', p_project, 'kinds', p_kinds));
  return query select l.* from team_logs.log_lines(p_creator, p_project, false) l where p_kinds is null or l.kind = any(p_kinds);
end;
$$;

-- Every entry on the creator's balance, in order, with the provider's cost beside each charge.
create function team_reads.charges(p_creator uuid)
returns table (entry_id bigint, at timestamptz, kind text, project_id uuid, micro_credits bigint, provider_cost_usd_micros bigint,
               credit_covers_usd_micros bigint, credits_per_usd bigint, billing_month text, refund_by text, refund_reason text,
               running_micro_credits bigint)
language plpgsql security definer set search_path = '' as $$
begin
  perform team_reads.record('agent_charges', p_creator, '{}'::jsonb);
  return query
    select e.id, e.created_at, e.kind, e.project_id, e.micro_credits, e.provider_cost_usd_micros, e.credit_covers_usd_micros,
           e.credits_per_usd, e.billing_month, e.refund_by, e.refund_reason,
           (sum(e.micro_credits) over (order by e.id))::bigint
      from public.credit_entries e where e.creator_id = p_creator order by e.id;
end;
$$;

-- One project's content, on request (decision 121: whatever the agent reads is sent to the model's provider; the team
-- accepts this for debugging): what the creator sent, what they were shown, the conversation's record, the code
-- versions' manifests, the log lines with their content. The files' bytes are in Storage, which this door cannot reach.
create function team_reads.project_content(p_creator uuid, p_project uuid)
returns table (part text, at timestamptz, ref text, content jsonb)
language plpgsql security definer set search_path = '' as $$
begin
  if not exists (select 1 from public.projects p where p.id = p_project and p.creator_id = p_creator) then
    raise exception 'no such project for this creator' using errcode = 'no_data_found';
  end if;
  perform team_reads.record('agent_project_content', p_creator, jsonb_build_object('project', p_project));
  return query
    select 'project'::text, p.created_at, p.id::text,
           jsonb_build_object('title', p.title, 'status', p.status, 'deletedAt', p.deleted_at, 'contentRemovedAt', p.content_removed_at)
      from public.projects p where p.id = p_project
    union all
    select 'input', i.created_at, i.id::text, to_jsonb(i) - 'project_id'
      from public.project_inputs i where i.project_id = p_project
    union all
    select 'code_version', v.created_at, v.version::text, to_jsonb(v) - 'project_id'
      from public.project_code_versions v where v.project_id = p_project
    union all
    select 'record', e.created_at, e.seq::text, e.entry
      from public.project_session_entries e where e.project_id = p_project
    union all
    select 'log', l.at, l.kind || ' ' || coalesce(l.name, ''), to_jsonb(l)
      from team_logs.log_lines(p_creator, p_project, true) l
    order by 2, 1;
end;
$$;

-- ---------------------------------------------------------------------------------------------
-- Grants: the API roles get nothing here; the group role gets the door only; service_role (the team's page) the log
-- lines only.
-- ---------------------------------------------------------------------------------------------
revoke all on table team_private.agent_credentials from public, anon, authenticated, service_role;
revoke all on all functions in schema team_reads from public, anon, authenticated, service_role;
revoke all on schema team_reads from public, anon, authenticated, service_role;
revoke all on all functions in schema team_logs from public, anon, authenticated, service_role;
revoke all on schema team_logs from public, anon, authenticated, service_role;

grant usage on schema team_reads to viralfarm_team_reader;
grant execute on function team_reads.find_creator(text), team_reads.alerts(uuid), team_reads.reports(uuid),
  team_reads.logs(uuid, uuid, text[]), team_reads.charges(uuid), team_reads.project_content(uuid, uuid)
  to viralfarm_team_reader;
-- team_reads.record is called by the other functions as their owner; nobody else may call it.

grant usage on schema team_logs to service_role;
grant execute on function team_logs.log_lines(uuid, uuid, boolean) to service_role;
