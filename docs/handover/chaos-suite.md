# Handover: the chaos suite (REQ-TECH-93)

Role: Implementer of tests only (ORCHESTRATION.md role 2). Started 2026-12-05.
Writes only under tests/chaos/, tests/req-tech-93.spec.ts and this file.

## Status (update after every step)
- Step 1 reading: done.
- Step 2 harness pieces written and a smoke run passed (stack up in 6 s; one project idea->video in 2 s):
  tests/chaos/bin/preload.mjs (network guard, model address redirect, clock offset),
  tests/chaos/lib/{model-standin,voice-standin,supabase-standin,dbproxy,proc,stack,workload}.ts
- Step 3: done: tests/chaos/lib/invariants.ts (the six checks), lib/runner.ts (one scenario, one seed, fresh stack),
  tests/chaos/scenarios.ts (alone + pairs), tests/chaos/findings.ts (registry -> "FAULT (sev)" titles),
  tests/chaos/lib/leftovers.ts, tests/req-tech-93.spec.ts.
- Step 3b: done: payments scenarios (lib/faultproxy.ts in front of Stripe; pay-web-kill-mid-webhook,
  pay-stripe-{fail,slow,nonsense}), Docker render scenarios (model stand-in `docker` script: sample film, voice, DRAFT,
  plan; render-container-{kill,gone,freeze}, render-worker-kill), health sampled every 10 s during a failure,
  tests/chaos/README.md written (run, checks, what they cannot see, add a scenario, replay, deployed-stack design).
  Harness fixes after pass 1 began: settle loop needs two quiet polls; doneAt from the turn's ended_at; normal stops
  need no alert (`quiet`); tools/studio's vf-studio-render-* temp folders not counted (stand-in code).
- Step 4 (running now): pass 1, every scenario once, seed 1, driver in the session scratchpad (pass1.mts); results to
  be copied into findings.ts and the README. Then: README, more seeds, re-run findings against the tree at the end.

## Product gaps found while standing the stack up (to report)
- tools/worker/run-worker.ts has no setting for the model provider's address outside --dry (hard-coded
  https://api.anthropic.com); the suite redirects it in tests/chaos/bin/preload.mjs.
- The command container (lib/commands, AGENT_COMMANDS) is not wired into tools/worker/run-worker.ts: nothing outside
  tests passes `commands` to ProjectWorker, so no command container runs in the real worker process.
- The web app names ONE screening service (SCREENING_URL); each worker serves its own on its own port, so the app
  depends on one worker for every new send.
- Each worker runs ONE turn at a time (ProjectWorker.loop is serial).
- Nothing in the repo restarts a program that died (no process manager named in docs/DEPLOYMENT.md); the suite's
  supervisor plays one (restart after 2 s).
- No faketime; the suite moves a process's wall clock through the preload (Date only).

## Findings so far (seen on HEAD e0d2d0d with a dirty tree: other agents editing lib/credits, lib/projects, lib/ops...)
1. HIGH db-restart: a database restart kills the worker process: `Connection terminated unexpectedly` emitted as an
   unhandled 'error' on a checked-out lib/db ServiceRoleClient (node_modules/pg client.js:422). The worker exits 1 mid-turn
   (a crash, a model call left open). lib/db, lib/credits/db.ts, lib/projects/sessions.ts were NOT modified in the tree.
   Also: while the database is down the worker refuses to start (exit 1): without a process manager it stays down.
   CONFIRMED again on cd5aa42+dirty (db-unreachable seed 1): worker-b exit 1 (unhandled 'error', ServiceRoleClient) AND
   the SCHEDULER exit 1 the same way (read ECONNRESET on a checked-out client) - both programs die on one DB blip.
5. HIGH (seen once, db-unreachable seed 1 on e0d2d0d+dirty): after the DB outage the worker lost its lease, the turn
   was closed crashed, and the project RESUMED from a conversation record with entries missing (session.mirror_error
   during the outage): the resumed agent no longer had the creator's idea (its marker gone from every request) and
   made a video without it. The suite now flags this (`markerMissing`, work check). Not reproduced on the second run.
2. MEDIUM/LOW leftovers: a worker killed mid-turn leaves its turn workspace (WORKER_DATA_DIR/work/<project>/<turn>/)
   and the SDK's scratch (WORKER_DATA_DIR/scratch/viralfarm-turn-*) on disk; the restarted worker does not clean them.
3. LOW money: a model reply the provider finished while the worker died is billed and never charged; the call stays
   open; model_call_open alert names it (left to the team to settle by hand). By design (lib/gateway README).
4. MEDIUM told: the web server killed: no alert and no health flag (nothing watches the web app).

## Pass 1 notes (seed 1, harness as it was then; some runs errored on the web build: another agent mid-edit in web/)
- PASS: worker-freeze-one, model-garbage, model-bad_json, model-unknown_tool, model-wrong_types.
- told violated (nothing tells the team): web-kill, scheduler-kill, model-error, model-overloaded, model-slow.
- Harness fixed since: settle loop, doneAt from DB, quiet scenarios, versioned web builds with fallback, stand-in
  records saved per run (standins.json), tree state in every result, session-based attribution, tone audio for the
  Docker voice, smaller drafts (DRAFT_SCALE 0.25, DRAFT_FPS 8: a full-size software draft took 5 minutes).
- Next: pass 2 with the fixed harness on everything not yet run cleanly; then fill tests/chaos/findings.ts.
- model-hang-one-creator (pass 1, seed 1): HIGH isolation finding. The model hangs for ONE creator's requests; each
  worker runs one turn at a time, so that creator's two projects hold both workers; every other creator's projects
  and a NEW creator's project sit queued with no progress (STUCK) until the gateway's stall limit (10 minutes,
  providerStallMs default, not set by tools/worker). The hung calls are raised (model_call_open) only after 1 min.
- voice-error, voice-hang, voice-drop, voice-nonsense PASS (seed 1); voice-slow: nothing tells the team (low).
- pass 2 running (db-*, store-*, worker-stop-one, scheduler-kill, worker-kill-one; seed 2).
- pass 2 (seed 2, fixed harness): db-unreachable, db-slow, db-partition, store-fail/slow/hang/nospace, worker-stop-one
  PASS; db-restart, db-drop FAIL (worker exit 1, unhandled pg error); store-lie_upload FAIL (files recorded saved are
  missing); scheduler-kill FAIL (not told); worker-kill-one FAIL (leftovers only).
- Added check 0 "nothing else down" (a program that exits without the suite's signal). README updated.
- vitest quick set verified: 247 s; on 9ec6694+5 files db-restart killed BOTH workers and the scheduler at once.
  The last test (nothing left running) is now scoped to runs started by the same process (other passes ran beside).
- pass 3a/3b running (payments, deploy, clock, web, all-down, pairs; Docker render x4), seed 3.
- pass 3 (seed 3, stopped early when the session had to hand back): pay-stripe-fail, pay-stripe-nonsense, deploy PASS;
  pay-web-kill-mid-webhook (plan granted exactly once; not told), pay-stripe-slow (other pages fine; not told),
  clock-jump (not told) FAIL on "told" only. NOT RUN to a valid result: the four Docker render scenarios (the one
  seed-1 run was spoiled by the stand-in's silent audio, fixed since), web-kill/worker-all-down/pairs on the fixed harness.
- Cleanup done: no process with CHAOS_RUN, no vfchaos container, no vf_ledger_chaos database or vfchaos_app role,
  no /tmp/vfchaos-* folder. Left on purpose: web/.next-chaos-<hash> build folders (reused by the next run).

## What is left
- Run `CHAOS_FULL=1 npx vitest run tests/req-tech-93.spec.ts` once end to end (about 2 hours) and the render-* scenarios
  (`CHAOS_SCENARIO=render-container-kill,render-container-gone,render-container-freeze,render-worker-kill`).
- Re-check each finding against the tree then, update tests/chaos/findings.ts (`seen`), remove fixed ones.
