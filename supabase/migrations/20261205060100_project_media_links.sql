-- REQ-TECH-90 ("What is stored and sent is counted per creator so its cost can be charged") and REQ-TECH-80 (data
-- transferred out and stored files): every link to a stored file that the back end signs for a creator, used by
-- lib/projects (read.ts signs and records in one call; usage.ts reads it for the team). COUNTING ONLY: nothing here
-- charges anyone (how storage and data transfer enter the price is the owner's open decision, REQ-TECH-80).
--
-- What is stored needs no table of its own: project_files (20261204070000_projects.sql) already records every stored
-- object's bytes, project, and life (created_at, then purged_at once its object is removed), so the bytes stored per
-- project at any moment, and byte-hours over a period, are computed from it (lib/projects' mediaUsage).
--
-- A link is a bearer link for its lifetime (Supabase Storage serves it to whoever holds it); `bytes` is what one full
-- fetch of it sends, the most the back end can know at signing (the provider counts the real egress).
create table public.project_media_links (
  id uuid primary key default gen_random_uuid(),
  creator_id uuid not null references public.creators (id),
  project_id uuid not null references public.projects (id),
  file_id uuid not null references public.project_files (id),
  kind text not null check (kind in ('video', 'reference')),
  bytes bigint not null check (bytes >= 0),
  -- How long the link works (MEDIA_LINK_SECONDS when it was signed).
  seconds int not null check (seconds >= 1),
  signed_at timestamptz not null default now(),
  expires_at timestamptz not null,
  constraint project_media_links_shape check (expires_at > signed_at)
);
create index project_media_links_by_creator on public.project_media_links (creator_id, signed_at);
create index project_media_links_by_project on public.project_media_links (project_id, signed_at);

-- Append-only, the owner included (as the projects' other records).
create trigger project_media_links_no_change before update or delete on public.project_media_links
  for each row execute function projects_private.refuse_change();
create trigger project_media_links_no_truncate before truncate on public.project_media_links
  for each statement execute function projects_private.refuse_change();

-- Team-only: every privilege taken from the API roles, then the minimum granted back. No creator reads it (it is what
-- the team may charge from); service_role reads and adds rows, never changes or deletes one.
revoke all on table public.project_media_links from anon, authenticated, service_role;
alter table public.project_media_links enable row level security;
grant select, insert on public.project_media_links to service_role;
