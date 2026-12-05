# Handover: deleting a project, the handed-over outcome, the busy refusal, the team's page

Implementer (docs/ORCHESTRATION.md role 2), 2026-12-05, branch `yesh/overnight-2026-12-04`. Kept current after every
step; the session can be cut off.

Items: (1) `REQ-PROD-78` delete (mark; removal behind `PROJECT_DELETE_REMOVES_CONTENT`); (2) a handed-over turn gets
its own outcome; (3) a busy refusal is refused before screening; (4) `REQ-PROD-79` the team's page; (5) apply the new
migrations to the remote project.

## Progress

- [x] reading done
- [x] migrations written, all apply on a fresh local database (psql, shim + every file):
      `20261205110000_project_deletion.sql`, `20261205110100_turn_handed_over.sql`,
      `20261205110200_project_sending.sql`, `20261205110300_team_actions.sql`
- [x] lib/projects: delete.ts (deleteProject, removeProjectContent, removeDeletedProjectsContent), the gate on every
      read (assertOwner, lockProject, listProjects), the claim (never a deleted project's queued work; a deleted project
      whose worker died is closed as crashed and waits), finish (a deleted project only waits), handOver ->
      `handed_over`, sendInput's hold before screening (also respected by resume and remake). Typecheck clean.
- [x] items 2 and 3 tested: tests/projects-handover-busy.spec.ts 6/6 passed. tests/worker-fix-entry.spec.ts updated
      to expect `handed_over` (not yet re-run: it spawns workers, slow).
- [x] web for item 1: DELETE /api/projects/:id (origin, session, deleteProject with deletedBy = the session's user id),
      the button with an inline confirmation (components/Project.tsx; "Delete this project" -> "Yes, delete it" /
      "Keep it"), views.ts filters deleted projects (list, stamp, title; spending folds them into one "Deleted projects"
      line), /api/media/file refuses a deleted project's file (404) even within the link's life.
- [x] tests/req-prod-78.spec.ts: 13 passed, 6 skipped (the remote bucket part, SUPABASE_REMOTE_TESTS unset).
- [x] item 4 built: web/server/team/{members,access,auth-admin,read,actions}.ts; pages built at web/app/vfteam/ and
      served at /team/... by a proxy rewrite to the people on the list ONLY (for anyone else /team/... is an address no
      page has: Next's own 404, byte for byte but the nonce); web/app/api/team/refund/route.ts answers anyone else with
      the same JSON 404 as the new catch-all web/app/api/[...rest]/route.ts (every unknown API address, every method);
      web/components/team/RefundForm.tsx. Auth stand-in: the admin API's two user reads (STANDIN_SERVICE_KEY).
- [x] tests/req-prod-79.spec.ts: 8/8 passed, three runs in a row.
- [x] tests/projects-db.spec.ts updated (DELETE allowed on the three removable tables; the new guard functions; a blob
      refused by the guard, 42501, not the check): 14/14. tests/req-prod-77.spec.ts extended (a team is named; the
      creator's probes of /team, /team/creators/<own id>, /api/team/refund are 404 and hold none of the team's field
      names): 3/3. Fixed on the way: views.ts' spending query (it 500'd); req-prod-78 now asserts the credits answer is 200.
- [x] READMEs (lib/projects, web) updated.
- [x] neighbours passed (one file each): projects-stop-step-remake 13/13, req-prod-64 7/7, req-prod-65 4/4,
      req-prod-68 6/6, req-prod-63 2/2, req-tech-75 5/5, req-prod-69 6/6.
- [x] req-prod-74 2/2, req-prod-73 3/3, req-tech-91 5/5, worker-fix-entry 6/6 (expects `handed_over` now).
      web-fix-surface 16/17: the poll-count measurement ("unchanged" 2.4 transactions per poll > 1.5) fails as it did
      BEFORE this work (docs/handover/migrations-and-projects-fixes.md, 4c), three runs.
- [x] root `npm run typecheck` clean; `npm --prefix web run build` compiled (routes /vfteam, /vfteam/creators/[id], /api/team/refund, /api/[...rest]).

TASK COMPLETE apart from what is listed under "Not done".
- [x] remote: the 20 earlier files were all applied with the same bytes; the local grant suites passed first
      (ledger-verify-rls 8/8, jobs-verify2-grants 17/17, projects-db 14/14); a trial of the four files in ONE
      transaction was rolled back cleanly; then applied in one transaction and committed, one row each in
      supabase_migrations.schema_migrations with its sha256:
        20261205110000_project_deletion.sql   1f39896af6f600e23a462a224d994baa3b832f7c450896bf36187d74039f7e05
        20261205110100_turn_handed_over.sql   5b8064d90e4df5b666ad43fd079e3890a3cd3601965625a76c2b6d3f40fc0ce6
        20261205110200_project_sending.sql    0e32ed89b0302953f153bc715740a39821faaedb59f22296acffa32e08e9ec89
        20261205110300_team_actions.sql       4f18dfcf8fe50fe9435138ee31a0fccbd7afc3e89b1855920f90b7a48fd468ac
      Only these four (no plans migration existed in the folder when applied). Script: a scratch file, not in the repo.
      To undo: drop schema team_private cascade; drop table team_actions, alert_resolutions; the column and policy
      changes are additive (drop the added columns, re-create the five old policies from 20261204070000_projects.sql).
- [x] tests/supabase-remote.spec.ts extended (team tables closed; team_private private; new projects columns hidden;
      a deleted project's rows hidden from its creator through the Data API; removal needs naming; charges stay).
- [x] tests/supabase-remote.spec.ts with SUPABASE_REMOTE_TESTS=1: 10/10 (cleaned up).
- [x] with SUPABASE_REMOTE_TESTS=1: req-tech-90 17/17, req-prod-78 19/19 (bucket part included; test bucket removed).
      web-supabase-remote did not start: its worker refuses the database without DATABASE_CA_FILE (another agent's TLS
      rule in lib/db, commit 334ad77); not bypassed.

## Design (decided here; no requirement settles these)

- Mark: `projects.deleted_at`, `deleted_by` (Supabase user id that asked), `content_removed_at`. Fixed once set; a deleted
  project can never be queued or claimed again (trigger). Creators' RLS policies hide a deleted project's rows.
- Removal (switch on): only inside a transaction that sets `viralfarm.remove_project_content` = the project id, and only
  for a project marked deleted (every guard checks both). DELETED rows: project_code_versions, project_sessions,
  project_session_entries. EMPTIED: project_inputs.payload ('{}', remake keeps version) and refusal_reason ('[removed]'),
  project_turns.outcome_detail ('{}') and internal_reason (null), project_files.render_request (null; every file row marked
  deleted + purged), project_commands.command (''), projects.title and session_id (null). KEPT: credit_entries,
  credit_model_calls, container_runs, project_media_links, project_stop_requests, alerts, and each kept row's costs,
  times, kinds, sizes and hashes. Storage: every object under `projects/<id>/` removed (removeProjectFiles).
- Grants changed: service_role gets DELETE on project_code_versions, project_sessions, project_session_entries (guarded),
  UPDATE (command) on project_commands (guarded); authenticated gets SELECT (deleted_at) on projects.
- Busy: `projects.sending_input_id`, `sending_until`: sendInput takes the project for the message it screens, under the
  row lock, BEFORE screening; a second send meanwhile is refused as busy with no request made.
- Team: `team_actions` (every action, views included), `alert_resolutions` (dealt with, by whom, the refund entry).
  Access: setting `TEAM_MEMBERS` (comma-separated emails or Supabase user ids), empty by default.

## Decisions no requirement settles (made here; for Yesh to confirm or change)

1. Removal (switch on) DELETES code versions, sessions and the record; it EMPTIES the content of inputs, turns, files and
   commands but keeps those rows, because they are what was charged for (screening outcome, turn costs, crash reports,
   stored bytes, command times).
2. A paused project that is deleted has its pause ended (status `awaiting_input`), so the resume sweep never takes it.
3. The creator's credits page shows what deleted projects used as ONE line, "Deleted projects" (no title or id).
4. A Supabase signed link handed out before the deletion keeps working until it expires (at most `MEDIA_LINK_SECONDS`,
   900 s), unless the content was removed: Supabase cannot revoke one link. The local store's links are refused at once.
5. `deleteProject` waits up to 30 s for a running turn; with the switch on and the turn still open, removal is left
   `pending` for `removeDeletedProjectsContent`, which nothing schedules yet.
6. The busy hold lapses after 600 s (`SEND_HOLD_SECONDS`), for a web server that died mid-send.
7. `TEAM_MEMBERS` takes emails as well as user ids; an email matches the verified session's email claim. Ids are safer.
8. Viewing is recorded too (open_alerts, find_creator, view_creator), not only refunds.
9. An alert can be marked dealt with only by a refund tied to it (the row says so); there is no "dealt with, no refund".
10. At most 1,000,000 credits in one refund (a typing slip guard).
11. The team's pages are built at `app/vfteam/` and served at `/team/...` by a proxy rewrite to members only; every
    unknown API address now answers one JSON 404 (`app/api/[...rest]`), which the team route gives non-members.
12. An alert is "about" a creator when its detail has `creatorId` or `creator` equal to them, or `projectId` of one of
    their projects; its cost to them is `lostMicroCredits`, else `microCredits`, else `microCreditsStanding`.
13. A handed-over turn shows the creator "Carried on" with "The work went on with another of our workers...".

## Not done / residual

- REQ-PROD-79 was amended at 08:54 (commit bd7dfac, after this brief): project log lines and blocking an account. Not
  built here.
- A non-member asking for `/vfteam/...` directly (the built location) gets the layout's not-found, whose markup differs
  slightly from an unknown address's; only someone who already knows that path can tell.
- web-fix-surface's poll-count test fails as before this work. `web/next-env.d.ts` and `web/tsconfig.json` show changes
  made by another agent's build into `.next-chaos`, not by this work.
