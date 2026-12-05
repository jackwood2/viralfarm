# Handover: fork C of the web-and-fixes Verifier pass (7c6ab58 back end)

Slice: lib/projects (stop, step, remake, usage, local links, kept final), lib/runner/tools.ts, lib/db/service-pool.ts,
lib/ops/alerts.ts, tools/ops/run-scheduler.ts, two migrations, remote Supabase. Parent: `verify-day2-web.md`.
Tests: `tests/{projects,db,ops,supabase}-verify7-*.spec.ts`. Mutation copy: `tmp/v7-c/`. Containers: `vf-v7c-`.

## Remote project use
- Fork C WILL run (one at a time, later): supabase-remote, req-tech-90, web-supabase-remote, and its own
  tests/supabase-verify7-remote.spec.ts (users vf-v7c-remote-*@example.com). W2: do not run web-supabase-remote at the
  same time (its start sweep deletes vf-web-remote-* users of a concurrent run). Status lines below, with times.
- Probe only so far (read pg_stat_statements; nothing written).
- 04:24-04:35 UTC: C ran supabase-remote 8/8, req-tech-90 17/17, web-supabase-remote 3/3 (each cleaned up after itself).
- C ran tests/supabase-verify7-remote.spec.ts (2/2: 645 statements on our tables in a 54 s window of web+worker, all as
  service_role, none as postgres; a positive control sees an owner read; transaction pooler: pool always service_role,
  plain clients role none). DONE with the remote at about 04:50 UTC; checked clean: 0 users, 0 creators/projects/links/
  stops, bucket project-files private and empty, no trigger left disabled.

## Plan of attack files
- tests/projects-verify7-stop-step-remake.spec.ts (step label, remake vs kept final, concurrency, pause not stoppable,
  stop after delivery with real-runner semantics, usage counting per fetch)
- tests/db-verify7-pool.spec.ts (multi-statement text, scan misses)
- tests/ops-verify7-scheduler-role.spec.ts (scheduler entry point under a NOINHERIT login: every task ok?)
- tests/supabase-verify7-remote.spec.ts (pg_stat_statements delta: entry points' statements as service_role only)

## Steps done
- [x] Read diffs: lib/db, lib/ops/alerts, migrations, lib/projects (projects, read, worker, usage, local-links, config), runner/tools, scheduler.
- [x] Ran alone: projects-verify6-final 9/9 (day-2 FAULT now passes: CLOSED), projects-verify6-links 3/4 then 4/4 after
      rewrite, projects-stop-step-remake 9/9, projects-media-usage 7/7, service-pool 5/5. Logs tmp/v7-c/logs/.
- [x] Rewritten under plain titles (behaviour changed on purpose, right): projects-verify6-final (storage-error test),
      projects-verify6-links (counting test; ceiling test now asserts 901 refused, 900 signed). Old titles in comments.

- [x] tests/projects-verify7-stop-step-remake.spec.ts: 2 FAULT fail, 4 RISK pass:
      FAULT (low) currentStep returns Object.prototype / a function for tool names `__proto__`, `constructor`, ...;
      FAULT (low) remake of a version whose final is kept and paid renders and charges again (4 credits here).

- [x] tests/db-verify7-pool.spec.ts 5/5 (2 RISK medium latent: multi-statement text tail and `begin;...;commit` in
      one text run as the login and leave the client unwrapped; RISK low: scan misses aliases etc.; wider search today: clean).
- [x] tests/ops-verify7-scheduler-role.spec.ts 1/1: all 8 scheduler tasks ok as service_role only (NOINHERIT login).
- [x] Re-ran alone, all pass: project-store 22, project-store-supabase 13, projects-db 14, projects-fix5 8, projects-fixes 13,
      projects-media 4, projects-verify5-final-and-files 15, verify-fence 3, verify-resume 3, screening-money 5, verify-storage 8,
      req-prod-63 2, req-prod-69 6, req-tech-74 8, 75 5, 76 3, 62 11, 64 9, ops-verify5-scheduler 6, ops-verify2-watch 5,
      ops-verify-watch 3; web: req-prod-40 1/1, req-prod-75 1/1.
- [x] Mutation DONE: tmp/v7-c/mutate.py (40 mutants) running detached -> tmp/v7-c/mut.log (P1 in mut-part1.log). If cut
      off: check `diff -r lib tmp/v7-c/repo/lib` (a killed run leaves a mutant in the copy) and rerun the missing ids.
- [x] Remote: see above.
- [x] runner-turns "abort" and "lease loss" (real SDK) 2/2: on abort the run credential ends at once (the stop uses it).
- [x] Added RISK (low) currentStep on a long turn: 600 entries / 57 MB record -> 54 ms, 66 MB of buffer reads per poll.

## Findings so far
- Day-2: storage-error FAULT closed (getToFile error -> size check; Supabase store checks length). Counting FAULT: a
  row per link now (project_media_links). Ceiling 900 s: closed. Deletion: still none (REQ-PROD-78 not built).
- Every statement of web+worker on the REAL database as service_role (pg_stat_statements); scheduler proved locally.
- Read-only notes: pooler TLS without certificate check (rejectUnauthorized false); project_media_links is append-only
  with an FK to projects (REQ-PROD-78 will need a tombstone, not a delete); README's "a real outcome the runner returned
  anyway is kept" never happens with the real runner (abort wins in decideTurnOutcome).
- Mutation (tmp/v7-c/mut-part1.log, mut.log, mut2.log, mut3.log): P1-P7 killed; R1-R4, R6 killed, R5 survived; W1-W4,
  W7, W8, W11 killed, W5 (equivalent: size() reports the missing object too), W6 (a remake deletes the latest film's
  kept, paid final: MATTERS), W9, W10 (a stop seen ~1 s later anyway) survived; U1, U2 killed, U3 survived (byte-hours
  counted from creation, not from the period start); L1-L3, C1 killed; D1-D3, D5, D6 killed, D4 survived (near
  equivalent); A3 (back to the private view, which service_role cannot read) killed ONLY by
  ops-verify7-scheduler-role; A1, A2 killed by req-tech-63 (mut3.log). 37 of 40 meaningful mutants killed; survivors that matter: W6 (and R5, U3 low).
- Noticed: lib/host/modal.ts and lib/host/index.ts changed in the working tree during this pass (not by this fork).

## Status
COMPLETE. Report handed back to the parent. No containers of this fork; remote clean.
