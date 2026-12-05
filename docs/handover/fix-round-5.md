# Handover: fix round 5 (Implementer), 2026-12-04

Task: fix P5-1, P5-2, P5-3, V5-1, F-REDOS of `docs/verification/fix-rounds-2026-12-04.md`, and add tests that kill
the mutation survivors it calls real gaps (voice VM9, VM13; projects PM2, PM5, PM10; runner R1 detection rules, status
guard, path scrub). Not to touch: lib/render, lib/host, worker/, engine/, lib/gateway, tools/studio, REQUIREMENTS,
RTM, docs/verification, tests/*-verify*. The voice rule for unknown outcomes stays (owner's decision).

## Done (with evidence)

- F-REDOS FIXED. `lib/projects/creator-text.ts` pattern now `/<\s*(?:\/\s*)?[A-Za-z][^<>]*>/g` (same language,
  no backtracking). New `tests/creator-text.spec.ts` (9): before the fix 3 timing cases failed (3.6 s, 3.1 s, 0.75 s
  at 65,000 chars; also found: "<" + 65,000 spaces was quadratic too); after: 9/9, differential vs the old pattern on
  20,000 random strings equal. runner-verify5-input's two non-SDK escape tests pass.
  VERIFIER TEST WRONG: runner-verify5-input "FAULT (low): escaping ... quadratic" asserts `big/small > 8` (that it IS
  quadratic); after the fix it fails on that line only (0 ms both); its real bound (timer gap < 1 s) holds (20 ms).

- P5-1, P5-2, P5-3 FIXED (lib/projects/worker.ts). Verifier's projects-verify5-final-and-files: 3 failed / 12 passed
  before; 15/15 after. My `tests/projects-fix5.spec.ts` (8): 5 failed before, 8/8 after.
  - P5-1: prepare() restores the kept final in a try; missing/unreadable/hash mismatch -> `dropLostFinal` (fenced
    tx: row deleted_at, alert `kept_final_lost` once, then purge); turn goes on. Drop failure (db) logged, not fatal.
  - P5-2: at onToolOutput for renders/final.mp4 the worker snapshots the film (`filmKey(copyOut(...))`, code+voice);
    a save keeps the final only if its own film equals that snapshot (else log final.not_kept).
  - P5-3: sweepStrays lists, then per project takes the row `for update` and re-checks free + same fence; skips if a
    worker claimed since; per-object errors go to `failed` (new field), also `skipped`. Scheduled: lib/ops
    `projectsTasks(db, store)` (sweep_project_strays, purge_deleted_project_files; config
    `loadProjectsTaskConfig`, placeholders 600 s). tools/ops/run-scheduler.ts: added ONLY when PROJECT_STORE_DIR is
    set (the Verifier's ops-verify5-scheduler expects exactly six tasks otherwise).

- run-scheduler.ts wired (PROJECT_STORE_DIR). 22 projects-related files run one by one, all pass (projects-*,
  req-prod-63..69, req-tech-64/74/75/76, ops-verify5-scheduler 6/6, screening-gateway, project-agent-e2e 6/6,
  runner-verify-injection 5/5).
- V5-1 FIXED. lib/credits `swapVoiceCharge(db, {entryId, providerCostUsdMicros})`: one RC transaction, creator lock,
  billed charge (key voice_billed:<id>) THEN return (same entry order as before, so the Verifier's entry-order test
  and the voice_overcharged RISK stay as they are); idempotent; refuses non-voice or already-returned. No SQL/migration
  change needed (composed of existing inserts). lib/voice reconcile uses it; a thrown swap -> first charge stands,
  raised voice_overcharged / voice_cost_not_covered with `error` (before: speak threw and the audio was lost).
  New `tests/credits-swap.spec.ts` 7/7 (7 failed before: not a function). Verifier's V5-1 test: failed on the
  committed tool.ts (5.8 credits for 2 billed), passes now (2 for 2). voice-verify5 21/21, voice-tool 28/28,
  voice-verify-money 12/12, credits-return 4/4.

- Mutation tests: `tests/runner-fix5.spec.ts` (10, no SDK) kills RN3, RN4, RN5, TL1, TL2, PM10 (each applied by
  scratchpad script, run, file restored and compared). For R1, `decide()` was lifted out of runOne VERBATIM into
  exported `decideTurnOutcome(end: TurnEnd)` in lib/runner/runner.ts (same expressions, param named lastResult), no
  behaviour change. `tests/projects-fix5.spec.ts` kills PM2 and PM5 (result in next line when run).

- PM2, PM5 KILLED by projects-fix5. `tests/voice-fix5.spec.ts` (5) kills VM9 and VM13 (no behaviour change).
- Credits files (background): all passing so far (see scratchpad cred-runs; credits-verify4-money last, slow).

- READMEs updated: lib/projects (P5-1/2/3, sweep scheduling), lib/voice (swap), lib/credits (swapVoiceCharge),
  lib/runner (decideTurnOutcome). `npm run typecheck` clean.
- Credits batch: all 21 files pass (incl. req-tech-71 10/10, req-tech-77 15/15, credits-verify4-money 20/20).

- Final batch: every file passes (runner-units 17, runner-turns 19, req-prod-70 3, req-tech-69 8, runner-verify-resume
  4, runner-verify-reach 16, runner-verify-orphan 1, studio 19, studio-verify-* 6/7/5/2, my five new files) except
  runner-verify5-input 12/13: only the F-REDOS FAULT test, on its "ratio > 8" line (see above: the test is wrong now).
  `npm run typecheck` clean.

## In the middle of

- Nothing. DONE; report sent.

## Remaining

- Not done: Verifier must re-run; the F-REDOS Verifier test needs its quadratic-ratio assertion removed (Verifier's
  file, not mine to edit).

## Files changed

- this file; lib/projects/creator-text.ts; tests/creator-text.spec.ts (new); lib/projects/worker.ts;
  lib/ops/config.ts, lib/ops/scheduler.ts, lib/ops/index.ts; tests/projects-fix5.spec.ts (new).

## Traps

- One test file per vitest invocation for anything using the Agent SDK or Docker.
