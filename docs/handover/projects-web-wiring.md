# Handover: lib/projects stop / step / re-make, the web app on Supabase storage, per-creator counting, one pool helper (2026-12-05)

Role: Implementer (docs/ORCHESTRATION.md, role 2). Authoritative over nothing. Kept current after every step, so a
session cut off mid-way can be picked up from here.

## Task (from the Orchestrator)

1. lib/projects: stop a turn at the creator's request; the current step of a working project; re-make an earlier
   version (REQ-PROD-69). Replace the three shims in web/ and tools/worker with them; delete the shims.
2. Wire web/ and tools/worker to `projectStoreFromEnv`, `videoLink`, `referenceLink`; drop web/server/media-link.ts;
   `PROJECT_STORE=supabase` makes both processes use the bucket; local stays the test default; signed-link lifetime
   with a ceiling in code.
3. Per-creator counting (REQ-TECH-80/90 last sentence; FAULT in tests/projects-verify6-links.spec.ts): a NEW migration,
   team-only table, read function; no charging.
4. A passing storage error must never drop a kept final (tests/projects-verify6-final.spec.ts).
5. One shared pool helper that runs as service_role for every back-end entry point; source-scan test; a query test;
   transaction-local settings only.
6. Apply the new migration remotely (docs/handover/supabase-first-apply.md); remote suites.
7. Web app's local test set, one file per run.

Do not touch: lib/payments, lib/commands, lib/host, lib/render, lib/credits, lib/gateway, lib/voice, worker/, engine/,
tools/studio, existing migrations, REQUIREMENTS, RTM, docs/verification/, tests/*-verify* files.

## Status

- [x] 0. Read the documents named in the task.
- [x] 1a. Two NEW migrations written, applied cleanly to a throwaway local DB (all files in order):
      `supabase/migrations/20261205060000_project_stops_and_remakes.sql` (table project_stop_requests; input kind and
      turn runner_input_kind 'remake'; turn outcome 'stopped'; project_files.render_request jsonb, team-only) and
      `supabase/migrations/20261205060100_project_media_links.sql` (table project_media_links, append-only, team-only).
      Versions 2026120506xxxx chosen to stay clear of the other agent (fix-day2-money may add migrations).
- [x] 1b. lib/db (servicePool, README) + tests/service-pool.spec.ts (4 DB tests pass; the scan fails until
      tools/worker is switched). web/server/db.ts and tools/ops/run-scheduler.ts switched to servicePool.
- [x] 1c. lib/projects code written (typecheck clean): types (ToolOutput.render, RenderArgs, VersionRenderer), config
      (MEDIA_LINK_SECONDS ceiling 900), read.ts (recordLink, currentStep, STEP_*, remake/stopped lines), projects.ts
      (STOPPED_MESSAGE, requestStop, requestRemake, remakeableVersions, lastOutcome 'stopped'), worker.ts (stop poll,
      remake turn, P5-1 fix, render_request recorded on finals/videos, stop after crash), usage.ts (mediaUsage),
      local-links.ts (LocalLinkSigner, openLocalLink), errors ('stopped'), index exports. lib/runner/tools.ts: the render
      tool reports {film, audio, words, beats} with the video.
- [x] 1d. tests/projects-stop-step-remake.spec.ts 9/9 and tests/projects-media-usage.spec.ts 7/7 pass (a mutation
      hiding stop requests from the worker makes the stop test fail: checked, restored). tests/helpers/projects-fakes.ts:
      ScriptedRunner's ctx.render takes an optional render request (additive).
- [x] 2a. Web wired: web/server/store.ts (projectStoreFromEnv; LocalLinkSigner for local), web/server/media.ts (cached
      videoLink, renewed past half its life), app/api/media/file (local links), stop route -> requestStop, send ->
      requestRemake for kind remake, views -> currentStep/remakeableVersions/stopped, Project.tsx. DELETED: web/server/
      media-link.ts, web/server/step.ts, app/api/media/video, app/api/media/reference; constants STOP_CHANNEL/STOPPED.
      tools/worker/run-worker.ts: lib/db pool, projectStoreFromEnv, renderer for remakes; StoppableRunner/LISTEN gone.
      tests/helpers/web-scripted-worker.ts follows. projectStoreFromEnv: PROJECT_STORE unset + PROJECT_STORE_DIR -> local.
      run.mjs/local.settings.env/.env.example: PROJECT_STORE, PROJECT_STORE_BUCKET, SUPABASE_SERVICE_ROLE_KEY. Web build OK.
- [x] 2b. Web tests updated: req-prod-74 (stop -> outcome stopped, ours null, awaiting_input), req-prod-75 (other creator
      gets no link (404) and none is counted; tampered token 403; expired 410; links counted, <= 6 for the page; remake ->
      input kind remake, render tool, latest video = that version, no agent turn). tests/service-pool.spec.ts 5/5 (scan
      strips comments). Remote lists extended: tests/supabase-remote.spec.ts (NEVER_READABLE + project_stop_requests,
      project_media_links; SECRET_COLUMNS project_files.render_request; removeRows deletes both new tables first);
      tests/web-supabase-remote.spec.ts (cleanup + NEW test: app and worker on PROJECT_STORE=supabase with a throwaway
      bucket vf-test-web-<hex>, removed in afterAll; video in bucket, Supabase signed link plays/downloads, counted).
- [x] 6a. REMOTE APPLIED (2026-12-05): local ledger-verify-rls 8/8, jobs-verify2-grants 17/17, projects-db 14/14 first;
      survey (14 recorded, 0 project rows); dry run in one transaction rolled back (tables present inside, gone after;
      only service_role INSERT,SELECT; RLS on; no API-role grant on project_files.render_request); then ONE transaction
      committed with both rows in supabase_migrations.schema_migrations (version, name, statements, sha256):
      20261205060000 project_stops_and_remakes sha256 0aa3e758..., 20261205060100 project_media_links sha256 1477849e....
      16 rows recorded now. Script: scratchpad apply-remote.mts (throwaway, not in the repo).
- [x] 6b. Remote suites (SUPABASE_REMOTE_TESTS=1): supabase-remote 8/8, req-tech-90 17/17, web-supabase-remote 3/3
      (new test: app + worker on PROJECT_STORE=supabase, a throwaway bucket, Supabase signed link plays, downloads as an
      attachment, counted). Remote state after: 36 public tables all empty, 0 Auth users, 0 disabled triggers, 16
      migrations recorded, buckets: project-files only (private, empty).
- [x] 2c. Web set, one file per run: 38 5/5, 39 3/3, 41 5/5, 73 3/3, 74 2/2, 76 1/1, 77 3/3, tech-91 5/5, tech-92 3/3;
      40 and 75 failed first and were fixed: 40 asserted the shim's creator-bound link (A's link refused to B): a Supabase
      signed link is a bearer link, so the test now checks B gets no link and none is counted for B (REPORT THIS);
      75: the dry model writes the same film every turn, so no earlier version had a video: the second video now comes
      from a scripted turn with changed code (web-scripted-worker takes a renderer; PlayableStandInRenderer). Both 1/1 now.
      supabase-remote (REMOTE, after the apply): 8/8.
- [x] Root typecheck clean; web build OK; check-rtm OK. Final changed-area run in progress (scratchpad summary-final.txt). one per file (after the regression run ends; both heavy).
- [x] 1e. Regression run (39 files, one per run): all pass except projects-verify6-links' RISK "MEDIA_LINK_SECONDS has no
      ceiling" (fails because the ceiling now exists: the Verifier's file, not edited). Its FAULT test passes now;
      projects-verify6-final 9/9 (its FAULT passes). Regression list was: of existing lib/projects, runner, store, studio tests + verify6-final/-links (scratchpad
      script runall.sh, one file per vitest run, summary in scratchpad summary.txt). Then web wiring (step 2).

## Design (decided here; for the report)

- STOP: `requestStop(db, {projectId, creatorId})` in lib/projects. Queued (not started): the project goes back to
  awaiting_input at once, the input never runs. Running: a row in project_stop_requests for the open turn; the worker
  polls it every second (and at the lease renewal) and aborts the runner's signal; the turn is recorded with outcome
  `stopped` (ours null, no alert), files saved as at any stop (finish's save), nothing refunded, project status
  awaiting_input. A real outcome the runner returned anyway (question, plan, video, out of credits) is kept. Replaces the
  pg_notify LISTEN (which also cannot work through a transaction pooler).
- STEP: `currentStep(db, {projectId, creatorId})` in read.ts (moved from web/server/step.ts): a fixed label per tool
  name of the last tool_use in the open turn's record; never inputs, text, thinking or paths.
- REMAKE: `requestRemake({db, env}, {projectId, creatorId, version})`: a queued input of kind `remake` (not screened,
  nothing to the agent). The worker claims it like any turn (so it never runs beside an agent turn), restores that
  version's files, calls ProjectWorkerOptions.renderer (lib/runner's Renderer: it charges the render itself, kind
  renderer) with the render request recorded when that version's video was made (project_files.render_request, from
  ToolOutput.render reported by lib/runner's render tool), and records the result as the latest video with that
  version's code_version. No new code version, the kept undelivered final untouched, the conversation untouched.
- LINKS: videoLink/referenceLink insert a project_media_links row per link handed out; MEDIA_LINK_SECONDS ceiling 900
  in code (readProjectSetting). Local store: LocalLinkSigner (HMAC, opaque token) served by the web app's
  /api/media/file route; Supabase: the store signs. Both bearer links for their lifetime.
- POOL: lib/db `servicePool(url, opts)`: a pg.Pool whose clients wrap every statement outside a transaction in
  `begin; set local role service_role` ... `commit` and add `set local role service_role` after every `begin`;
  pipelined so the wrap costs no extra round trip. No session-level `set`.

- [x] 5b. FOUND by the final run: the scheduler on servicePool (as service_role) failed deliver_alerts: "permission
      denied for schema ops_private" (lib/ops read the owner-only view ops_private.alert_delivery_state; REQ-TECH-62's
      test pins service_role out of ops_private). Fixed in lib/ops/alerts.ts: the same rows read from public.alerts and
      public.alert_delivery_attempts (service_role reads both). lib/ops/health.ts still reads the view (team report,
      not scheduled). After the fix, one file per run: ops-verify5-scheduler 6/6, req-prod-58 21/21, ops-verify2-watch 5/5,
      ops-verify-watch 3/3, req-tech-61 12/12, req-tech-62 11/11, req-tech-63 13/13, req-tech-64 9/9.

TASK COMPLETE (2026-12-05). Final: npm run typecheck clean; npm --prefix web run build OK; check-rtm OK. Final changed-area
run: service-pool 5/5, projects-stop-step-remake 9/9, projects-media-usage 7/7, project-store 22/22,
project-store-supabase 13/13, projects-verify6-final 9/9, projects-verify6-links 3/4 (the RISK on the missing ceiling,
now closed), runner-units 17/17, req-prod-69 6/6.

## Decisions no requirement settles (for the report; built against, reversible)

1. Stop of a QUEUED project: taken off the queue, back to awaiting_input; no turn is recorded (nothing ran).
2. A stop that arrives after the runner already returned a real outcome keeps that outcome (the work had ended).
3. A stopped turn is outcome `stopped`, the project `awaiting_input` (the shim made it `failed`, not ours).
4. A dead worker's turn the creator asked to stop: closed as crashed (raised and costed as any crash) and not carried on.
5. Remake: no new code version; the next agent turn still starts from the LATEST code, and the agent is not told the
   latest video is now an earlier version's. Only versions once made into a video with a recorded render request can be
   remade (videos made before this change cannot). The kept undelivered final is untouched. Refused for credits: paused;
   a resume runs the remake again.
6. MEDIA_LINK_SECONDS ceiling 900 s (15 min), in lib/projects' config.
7. Counting: one row per link handed out with what ONE full fetch sends; the page reuses a link until half its life.
   Stored bytes and byte-hours come from project_files (no new table for storage).
8. The local store's link route also asks for a session (the proxy); a Supabase link does not (bearer).
9. The pool: a pipelined client; role set per transaction (begin; set local role ...; stmt; commit).

## Not done

- Charging for storage and transfer (owner's open decision; counting only).
- Deleting a project's rows (no requirement row defines it; see proposed wording).
- Telling the agent that a remake changed the latest video.
- Reference pictures are not shown in the page, so no link is signed for them there.
- RTM rows untouched (Verifier's job); the new test files are not named in RTM.

## Proposed requirement wording (owner; not edited)

- New row REQ-PROD-78 "Deleting a project": the creator (for now the team) deletes a project; its stored files are
  removed at once; its rows are removed or anonymised except credit entries (kept for the accounts, anonymised); it is no
  longer listed, read or linked; links already signed stop within MEDIA_LINK_SECONDS (plus the CDN's minute).
- REQ-TECH-90: "Deleting a project removes its files (`REQ-PROD-78`)" instead of `REQ-PROD-67`.
- REQ-TECH-92: "Deleting an account is the team's action for now and deletes its projects (`REQ-PROD-78`), its sign-in
  user and its creator row, anonymising its credit entries" instead of "what `REQ-PROD-67` names".
- REQ-PROD-75: "through a link signed only for its owner, after checking the project is theirs, that works for a short
  time (whoever holds it may use it while it works)".
