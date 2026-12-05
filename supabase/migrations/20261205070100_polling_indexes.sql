-- The web app's polling (docs/verification/web-and-fixes-2026-12-05.md, W2 new fault 1): the project page asks for a
-- stamp of what it shows from one query (web/server/views.ts, projectStamp), which reads the latest entry of the
-- conversation's record of a project and the latest credit entry of a creator. Neither had an index that answers it
-- without reading every row of the project or the creator: these do.
--
-- Not applied to the remote project by the agent that wrote it: the owner applies it with the others.

create index project_session_entries_by_project_seq on public.project_session_entries (project_id, seq);
create index credit_entries_by_creator_id on public.credit_entries (creator_id, id);
