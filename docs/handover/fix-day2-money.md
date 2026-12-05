# Handover: Implementer, fix day 2 money/command/card faults (2026-12-05)

DONE (final report handed back). Role: Implementer (docs/ORCHESTRATION.md role 2). Branch yesh/overnight-2026-12-04.
Source: docs/verification/day2-2026-12-05.md (sections 2, 3, 4, 6). Do not touch: lib/projects, lib/runner,
lib/credits, lib/gateway, lib/voice, web/, tools/worker, tools/studio, supabase/migrations (new files only),
docs/REQUIREMENTS.md, docs/RTM.md, docs/verification/, tests/*-verify*.

Faults: 1 two plan pages (payments), 2 past_due offered new plan, 3 reads before set role + blind role test,
4 plan credits after plan ends (owner: report only), 5 command start failure charged, 6 command low faults
(slow-refused unpaid, chmod bricks tool, record cut mid-char, lifetime timer + six run_command checks untested),
7 one render per card + watchdog-killed innocent render free, 8 watchdog fails open + limits untested,
9 burst spill reduction (measure residual).

## Done

0. Read the report, slice handovers b/c/d, READMEs of lib/payments and lib/commands.
1. Faults 1-4 (payments) handed to a fork of this agent; it keeps docs/handover/fix-day2-money-payments.md.
   (A second fork for commands was refused by the permission system; commands (5, 6) done here by the parent;
   lib/runner is never edited, mutants of lib/runner only in copies under tmp/.)

2. Commands baseline: commands-verify6-money 2 FAULT fail (record 4098 bytes; ran 5001 ms), container file 2 FAULT
   fail (chmod; start failure charged). tests/helpers/commands-fakes.ts: added optional failCopyIn, failStart hooks.
   NEW tests/commands-fix-day2.spec.ts written (29 tests; 16 fail before the fix as intended; S11, S25, S22, C2, T*
   pass on unmutated code and are there to kill mutants).
   Design: open = host.start before block 1, release = destroy; canCover(containerId, pending, blockPrice) option +
   creditsBalanceCheck in index.ts; default maxUnpaidMs = min(15 s, half a block); copy-in failure (copy-in-failed)
   -> destroy + one replacement per command; a failed undo marks the container broken -> replaced at next command;
   cutBytes backs off UTF-8 continuation bytes.
   NOTE for the report: commands-verify6-money's slow-then-refused test expects `credits` within 2 s with NO balance
   check given to the session: impossible to know it is a refusal before the 4 s charge answers. With the bound the
   container stops at ~1.5 s, reply `error` ("not confirmed"). Test's `credits` assertion is wrong (say so).

3. lib/commands/session.ts + index.ts implemented (as designed above; creditsBalanceCheck exported, wired in
   commandSessions; cutBytes exported). tests/commands-fix-day2.spec.ts 29/29; NEW
   tests/commands-fix-day2-credits.spec.ts (Postgres, creditsBalanceCheck) 1/1; tests/commands-units.spec.ts: two
   tests retitled (old titles in comments) for the new order start-then-charge: 14/14. commands-verify6-money: 3/4,
   the remaining failure is the `credits`-without-a-balance-check assertion (see NOTE above).

4. commands-verify6-container after the fix: 12/12. Mutants in MY copy tmp/fixd2-c (mut.mjs; log
   scratchpad fix/mut-c.log) running: S11 S22 S25 C2 T1-T6 + my own F* mutants. Real files never mutated.
5. GPU plan (faults 7-9): measured nvidia-smi free 20 ms, -q -d PIDS 20 ms, docker exec 50 ms. Plan:
   gpuwatch: injectable proc root (tests), per-process "Used GPU Memory" attribution (kill only the container holding
   the most card memory = at fault; otherwise all ours, not at fault), fail closed when PIDS unreadable / nothing of
   ours found for 3 s, tick 50 ms, look-ahead on the fall rate; note(text, jobAtFault) -> DockerJobContainer.hostFault.
   lib/render: in-process FIFO slot per card (+ RENDER_MAX_CONCURRENT optional), acquired BEFORE runInBlocks (queue
   time unpaid), wait bounded by RENDER_TIMEOUT_MS and the turn's signal; render killed with hostFault -> refund via
   lib/credits `refund` (lib/credits untouched; returnCharge is voice-only). In-page WebGL cap in worker page.
   GPU verify baseline running -> scratchpad fix/gpu-base.log.

6. PAYMENTS FORK DONE (its handover docs/handover/fix-day2-money-payments.md): faults 1-3 fixed (lock + list at
   Stripe + expire open plan pages; duplicates cancelled at Stripe, alert, no grant, no auto refund; past_due etc.
   -> PlanNeedsPaymentError with portalUrl; role.ts: every statement after `set local role`; new test logs in as a
   role that can only become service_role). Fault 4 unchanged: on cancel has_active_plan false + alert; nothing calls
   rollover, plan credits stay spendable indefinitely; month turned only at the next paid plan invoice. Summary:
   verify6 1 failed (lapsed credits, owner) 20 passed; fix-day2 22; req-mon-06 4, 07 8, 08 17, 12-stripe 6,
   13-stripe 7, 12 5, 13 6, 14 26; stripe test mode 4. It edited req-mon-07 (count POSTs only) and req-mon-12-stripe
   (expects new alert). web/ must pass dbRole and handle plan_needs_payment (not ours).
7. lib/commands README updated. The first mutant run hung in the copy (S11 run never ended); killed; checking the
   copy unmutated (scratchpad fix/copy-run.log).

8. lib/host/gpuwatch.ts rewritten (stream `nvidia-smi -lms`, kill shell per container via `docker exec -i`,
   attribution by per-process card memory, fail closed, WATCH_RULES exported, options procRoot/stream/killShell/auto),
   default JOB_GPU_WATCH_MS 20. docker.ts: note(t, atFault) -> watchdogActed/jobAtFault, getter hostCaused; types.ts
   JobContainer.hostCaused?. NEW tests/host-fix-day2-gpu-watch.spec.ts 14/14 (stand-in nvidia-smi/docker/proc).
   GPU verify baseline (old code): burst host fell 2083, cgroup 192; innocent killed; fail-open: 3 FAULT fail.
   Mutant copy run for commands restarted (tmp/fixd2-c/mut.mjs -> scratchpad fix/mut-c.log).

9. First GPU run: innocent killed 20 ms after the hostile's kill (killed process leaves NVML's list before its memory
   is freed). Fix: for 1 s after any kill nothing new is judged; only the last-killed job may be destroyed meanwhile.
   host-fix-day2-gpu-watch 15/15. host-verify6-gpu-watch 6/6 (burst: host fell 870, cgroup 194 -> 676 uncounted;
   earlier run 1098/193 -> 905). 5 more burst runs -> scratchpad fix/burst-5.log.

10. Burst residual (host fell minus cgroup peak), 7 runs with the new watchdog: 676, 905, 775, 844, 780, 801, 899 MiB
    (all pass the verify test's <= 1024). Before: 1564-1891 (2764 with stalls). NOT closed.
11. lib/render/slots.ts (RenderSlots, renderSlots singleton, SlotWaitError); config RENDER_MAX_CONCURRENT optional;
    renderer: slot acquired before runInBlocks (cards: sandbox-gpu device or '*', local-gpu '*'), released after;
    done() async: hostCaused && cost > 0 -> giveBack via lib/credits refund (key render_host_return:<id>), reply
    cost 0; info.waitedMs/returnedMicroCredits. box.ts hostCaused getter. NEW tests/render-fix-day2.spec.ts 7/7.
    Command mutants so far: S11 S22 S25 KILLED.

12. Command mutants ALL KILLED (S11 S22 S25 C2 T1-T6, own F1 F3 F4a F4b F2b) by tests/commands-fix-day2.spec.ts;
    copy restored.
13. engine/tools/page.mjs: gpuGuard(maxMb) init script (counts WebGL allocations per page, refuses past
    ENGINE_GPU_MAX_MB (default 1024 placeholder) or a side past 8192; iframe realms refused; __vfGpuHeldMb()).
    Sample film counted ~510 MiB at scale 1, 128 at 0.5. NEW tests/engine-fix-day2-gpu-cap.spec.ts 7/7 (bound 768)
    + fixture tests/fixtures/engine-fix-day2/film.js. Needs a worker image rebuild to reach containers (new tag).

14. Image viralfarm-worker:gpu-fix7 built (worker/Dockerfile.gpu, with the page guard). CPU regression, each alone:
    engine-contract 8, engine-verify-request-fence 3, render-tool 24, render-fix6 6, render-verify-tool-blocks 8,
    render-verify6-blocks 3, commands-units 14, commands-verify6-money 3/4 (the wrong `credits` assertion),
    commands-fix-day2 29, -credits 1, host-fix-day2-gpu-watch 15, render-fix-day2 7, engine-fix-day2-gpu-cap 7.
    GPU suite with WORKER_GPU_TEST_IMAGE=gpu-fix7 running -> scratchpad fix/gpu-suite.log. Watchdog/render mutants
    in tmp/fixd2-c/mut2.mjs -> scratchpad fix/mut-g.log. lib/render README + research note updated.

15. tsc clean (whole tree). render-gpu-container 8/8 with gpu-fix7 (the sample film renders on the card with the
    page guard). Mutants so far G3a G3b G4 KILLED.

16. GPU suite with gpu-fix7, each alone: render-gpu-container 8/8, host-orphans-gpu-watch 4/4,
    render-verify5-gpu-memory 1/1, host-verify6-gpu-watch 6/6 (8th burst: fell 992, cgroup 193 -> 799).
    Watchdog/render mutants ALL KILLED: G3a G3b G4 G5 GF1 GF2 GA GAF GW GS GH RS1 RR1 SL1 SL2; copy restored.
    Final Docker + payments runs -> scratchpad fix/final-a.log.

17. req-tech-79 and req-prod-72 each failed 1 test asserting the OLD order (block 1 before the container) and the old
    message: updated both (comments name the old words). Re-run after the batch. req-tech-41 14/14.

18. Final, each file alone: req-tech-79 7/7, req-prod-72 3/3, req-tech-41 14/14, req-tech-43 22/22,
    commands-verify6-container 12/12, payments-verify6-attacks 20/21 (lapsed credits: owner), payments-fix-day2 22,
    req-mon-06 4, 07 8, 08 17, 12-stripe 6, 13-stripe 7. npm run typecheck clean; check-rtm: 182 rows.
    Containers: only viralfarm-db-1 and magical_chebyshev (not mine). Left on purpose: image
    viralfarm-worker:gpu-fix7 (new tag, with the page guard), mutation copy tmp/fixd2-c (git-ignored).

## Next

- Nothing of this task. Not done: web/ must pass dbRole and handle plan_needs_payment; RTM rows untouched (Verifier).
- (done) read gpu-suite.log, mut-g.log; req-tech-79, req-prod-72, req-tech-41, req-tech-43 re-run; typecheck; containers.
- mutants: G3 G4 G5 + render slot/refund in a copy; README lib/render + research note; final runs.
- lib/render: per-card FIFO slot + RENDER_MAX_CONCURRENT; refund on hostCaused; in-page WebGL cap.
- req-tech-79, req-prod-72 re-run.
- GPU implementation as planned.
