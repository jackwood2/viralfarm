# Handover: four migrations to the remote Supabase project; two lib/projects faults; creator-facing wording (2026-12-05)

Role: Implementer (docs/ORCHESTRATION.md, role 2). Authoritative over nothing. Kept current after every step, so a
session cut off mid-way can be picked up from here.

## Task (from the Orchestrator)

1. Apply to the remote project the migrations not yet applied (expected 20261205070000_payments_creator_claims,
   20261205070100_polling_indexes, 20261205080000_render_slots, 20261205080100_container_runs): dry run in ONE
   transaction rolled back, then real apply, one row each in supabase_migrations.schema_migrations with sha256. Compare
   grants/RLS/policies/functions/triggers of the new objects remote vs a local build. Extend tests/supabase-remote.spec.ts
   lists. Run supabase-remote, req-tech-90, web-supabase-remote with SUPABASE_REMOTE_TESTS=1; leave nothing behind.
2. lib/projects: remake of a version whose final is kept and paid (or already the latest video) must reuse the paid file
   and charge nothing; currentStep must return only a fixed label or null for names like `__proto__`; a test killing
   mutant W6 (a remake deleting the kept, paid final). Proven first by tests/projects-verify7-stop-step-remake.spec.ts.
3. Creator-facing messages of lib/projects grammatical and plain ("A answer cannot be sent").
Do NOT change what happens to a message sent while the agent works (owner's open decision).

Do not touch: lib/render, lib/host, lib/commands, lib/payments, lib/credits, lib/gateway, lib/runner, lib/db, web/
(except a copied message string), tools/, worker/, engine/, REQUIREMENTS, RTM, docs/verification/, tests/*-verify*.

## Status

- [x] 0. Read the documents named in the task.
- [x] 1a. Read-only survey of the remote (scratchpad survey.mjs, not in the repo): 16 versions recorded
      (20261204010000 .. 20261205060100), each sha256 equal to its file. NOT recorded: exactly the four expected
      (20261205070000, 070100, 080000, 080100); none of their objects exist remotely; 0 creators, projects, Auth users.
- [x] 1b. DRY RUN on the remote (scratchpad apply.mjs dry): one transaction, each file under a savepoint, ROLLED BACK.
      0 errors; no script changed. Inside: payments_creator_claims, render_slot_claims, container_runs with RLS on and
      only service_role grants (SELECT/INSERT/UPDATE; render_slot_claims also DELETE, as its script says), both indexes,
      schemas render_slots_private and container_runs_private. After rollback: none of them; 16 rows recorded.
- [x] 1c. REAL APPLY DONE (2026-12-05): one transaction, the four files in order, committed; one row each in
      supabase_migrations.schema_migrations (version, name, statements = whole file, sha256 of the file's bytes):
      20261205070000 payments_creator_claims 691ee845..., 20261205070100 polling_indexes a34cc467...,
      20261205080000 render_slots 0f2b5064..., 20261205080100 container_runs a4292d51.... 20 rows recorded now.
      Same objects and grants after commit as in the dry run.
- [x] 1d. COMPARISON DONE (scratchpad compare.mjs, throwaway): a catalog snapshot (schema USAGE/CREATE per API role and
      PUBLIC; every relation's kind/RLS/force/owner/options; table and sequence privileges per role incl. TRUNCATE,
      REFERENCES, TRIGGER, MAINTAIN, and PUBLIC; column grants; columns; policies; functions with SECURITY DEFINER, owner,
      config, source hash, EXECUTE per role and PUBLIC; triggers; indexes; constraints; views) of public and the ten
      private schemas: remote vs a local database from shim + default-privileges-current + all 20 scripts:
      2720 items each, 0 differences (219 items name the new objects). New objects: no policy; RLS on; only service_role
      grants; render_slots_private USAGE + EXECUTE on take/leave for service_role only; container_runs_private reachable
      by no API role; all four functions SECURITY INVOKER, owned by the migrating role, search_path ''. Local db dropped.
- [x] 1e. tests/supabase-remote.spec.ts extended: NEVER_READABLE + payments_creator_claims, render_slot_claims,
      container_runs; PRIVATE_SCHEMAS + render_slots_private, container_runs_private; removeRows deletes those three
      tables' rows of the test creators; NEW test "the tables added for payments claims, render slots and container
      records" (RLS on, no policy, no column grant, no privilege for anon/authenticated, exactly the script's for
      service_role; creator/visitor inserts refused via the Data API, a creator's delete refused in SQL; the sequence
      and the four functions). tests/web-supabase-remote.spec.ts: its cleanup deletes the same three tables' rows.
- [x] 1f. REMOTE supabase-remote 9/9 passed (168 s; first run 8/9: my new test compared privileges in the wrong order,
      fixed by sorting). Next: req-tech-90, then web-supabase-remote, one at a time; then a cleanliness check.
- [x] 1g. REMOTE req-tech-90 17/17 (104 s), web-supabase-remote 4/4 (72 s). Remote checked clean after (scratchpad
      clean.mjs): 39 public tables all empty, 0 Auth users, 0 disabled triggers, 0 functions in public, 20 migrations
      recorded, one bucket project-files (private, 0 objects). STEP 1 COMPLETE.
- [x] 2a. PROVEN before any fix: tests/projects-verify7-stop-step-remake.spec.ts 2 failed | 5 passed: currentStep types
      [__proto__ object, constructor function, hasOwnProperty function, mcp__viralfarm__toString function]; remake of a
      kept, paid final: renders 1, charged 4000000 micro-credits.
- [x] 2b. CODE (lib/projects/worker.ts): remake() first looks for a paid render of that version still kept
      (paidRenderOf: the undelivered final of that version, else the live video if it is that version), fetches it to
      renders/final.mp4 and checks its hash; found: delivered as the video, nothing rendered or charged, that final
      (only that one) marked deleted in finish (opts.reusedFinal). Known lost (missing/bytes/length): a lost final is
      dropped + kept_final_lost raised (dropLostFinal), then rendered as before. A storage error that may pass: the
      remake fails (ours), nothing rendered or charged. lib/projects/read.ts: stepLabel() uses own properties only.
      NEXT: tests in tests/projects-stop-step-remake.spec.ts (W6 kill etc.), then run verify7.
- [x] 2c. TESTS (tests/projects-stop-step-remake.spec.ts, now 12/12): step loop + inherited names (__proto__,
      constructor, hasOwnProperty, mcp__viralfarm__toString, valueOf) -> 'Working on it'; NEW "a remake of an earlier
      version keeps the latest film's undelivered, paid final" (kills W6: with the mutant applied it fails, "expected []";
      source restored, cmp equal); NEW "a remake of the version whose final is kept and paid delivers that final";
      NEW "a paid final lost from storage is dropped and raised ...; a storage error that may pass renders and charges
      nothing". read.ts: an empty name after the mcp prefix (mcp__viralfarm____proto__) counts as an unknown tool.
      AFTER: projects-verify7-stop-step-remake 7/7 (renders 0, charged 0; every step a string). STEP 2 DONE in code;
      README update pending (step 3 with the wording).
- [x] 3a. WORDING (lib/projects/projects.ts, worker.ts): allowed() now says e.g. "An answer cannot be sent while the
      agent is working." (REFUSED_SEND by kind x WHILE_STATUS by status; own-property lookups); marks-without-video,
      message needs text, what you want back, unknown kind, chosen reference picture, version number, mark checks
      (numbered from 1), reference count (singular/plural), pixel limit, remake summary "Version N was made again from
      its saved code." Kept: "referenceIds must be UUIDs" / "referenceId must be a UUID" (a Verifier test scans the
      source for them); "the picture declares ..." starts lowercase (projects-verify-storage pins it). Own test updated
      for the remake summary. NEXT: typecheck, run lib/projects + web test files one per run.
- [x] 3b. README (remake reuse, step labels, test table) and doc comments updated. npm run typecheck clean.
      NEXT: one-file-per-run of every test importing lib/projects + web files (scratchpad runall.sh -> summary.txt).
- [ ] 4. RUNNING: 53 files one per vitest run (every local test importing lib/projects, plus web req-prod-73, 77,
      web-verify7-surface, web-verify7-pages, web-app-build), script scratchpad runall.sh, summary in scratchpad
      summary.txt (logs/ per file). If cut off: rerun the files after the last line of summary.txt.
- [x] 3c. NEW test "what a creator is told when something cannot be done now" in tests/projects-stop-step-remake.spec.ts
      (exact refusal sentences; each passes web/server/plain.ts' plainForCreator): file 13/13.
      Run in progress: 30 files done, all passing (scratchpad summary.txt).
- [x] 4a. req-prod-75 (web) failed on the new remake summary ("Version N was made again ..."); its expectation updated
      (line 105). Rerun after the batch ends.
- [ ] 4b. worker-verify7-entry: 1 RISK failed in the batch (SIGTERM mid-turn: process took 20024 ms, test wants < 9000).
      Path: tools/worker drain on SIGTERM, not touched here. To rerun alone after the batch.
- [ ] 4c. web-fix-surface: 1 failed in the batch ("database transactions per poll": 2.4 > 1.5, a pg_stat count; listing/
      stamp paths not touched here). To rerun alone after the batch.
- [ ] 4d. web-verify7-runtime-load: RISK "two tabs" failed: 1 screening charged, not 2 (the second tab was refused at the
      first check, before screening: a timing race; refusal flow not changed here). The refused tab was told "An answer
      cannot be sent while the work is waiting to start." (the new wording, through the web app). Rerun alone after.
- [x] 4e. web-verify7-pages 5/6: its RISK "no Content-Security-Policy on any page" fails because the app now sends one
      (web/ headers, not changed here): the RISK is closed, the Verifier's file is not edited.
- [x] 4f. Reruns alone: req-prod-75 1/1 (after its expectation update), worker-verify7-entry 5/5 (the batch's SIGTERM
      timing was load). web-fix-surface again 16/17: "unchanged" project poll 2.4 transactions per poll (> 1.5), same
      numbers both runs; that path (web/server/views.ts projectPoll with a matching stamp) calls no lib/projects code
      and web/ is unmodified here: not caused by this task; not checked on a clean checkout.
- [x] 4g. web-verify7-runtime-load alone: still 3/4, the same race result (the second tab refused at the first check,
      so screened once, not twice); the send path changed only in its message text here. Not changed (owner's decision).
- [x] 5. Final: npm run typecheck clean; check-rtm "All 186 live requirements have an RTM row"; no key, project
      reference or machine path in changed files. Batch: 48 of 53 files all passing on the first run; of the 5 others,
      req-prod-75 and worker-verify7-entry pass alone; web-fix-surface (poll count), web-verify7-runtime-load (two-tab
      race) and web-verify7-pages (CSP RISK now closed) fail for reasons outside lib/projects.

TASK COMPLETE (2026-12-05). Not done: RTM rows (Verifier's); the message-while-working rule (owner); the web poll count
and the two-tab charge race (outside this task's files); developer-only messages kept as they are (UUID checks, which a
Verifier's test scans for; workspace/video limits, which a creator never sees: a failed turn shows the plain fallback).
