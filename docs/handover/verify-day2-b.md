# Handover: verify-day2 fork B (commit e7d9d94, render tool and graphics card mode)

DONE (reported to the parent through the hand-back).

Scope: F1-F5 of docs/verification/sandbox-gpu-2026-12-04.md; the render tool's five faults of
docs/verification/fix-rounds-2026-12-04.md section 7. New tests: tests/render-verify6-*.spec.ts,
tests/host-verify6-*.spec.ts. Mutation copies: tmp/v6-b/. Parent writes the report and RTM.

Containers before my runs: only viralfarm-db-1 (not mine; other forks' vf-cmd-* are not mine).

## Done

1. Read the diff in full, READMEs, research notes, Implementer handover fix-render-6.md.
2. tests/render-verify-tool-blocks.spec.ts: tie RISK asserted the flaw; fixed on purpose -> rewritten as plain
   "a render that ends exactly on a boundary is not charged the next block"; the four FAULTs pass now -> retitled
   plainly (old title in a comment). 8/8 pass.
3. Watchdog experiments (tmp/v6-b/gpuexp.mts, by hand, 1 GB container, watchdog live in the same process):
   - pbo/vbo buffers (3 GB, card not full): counted by the cgroup (Chrome's shared memory), no escape.
   - "fast" (texStorage+clear per 16 MiB, ~1.3 GB/s): watchdog fired in time; host fell 59 MiB.
   - "lazy" burst (texStorage2D of card free + 4 GB in one loop, no wait): card 40 MiB free, spill ~6.5 GB/s;
     note ~300 ms after spill began; host fell 1951 MiB, cgroup peak 192 MiB (uncounted ~1.76 GB). With my
     harness's blocking spawnSync every 300 ms (an event-loop stall in the watchdog's process): 2764 MiB.
4. Started tmp/v6-b/run-cpu.sh (background, sequential non-GPU render/host/engine tests) -> tmp/v6-b/results-cpu.log.
   Do NOT run GPU tests at the same time as GPU experiments (a second watchdog process kills its own containers).

5. tests/host-verify6-gpu-watch.spec.ts written and run: 
   - RISK card unreadable -> destroyed: passes.
   - FAULT (low) PIDS list unreadable -> fails open (never destroyed): fails as intended.
   - FAULT (medium) burst (card free + 3 GB, texStorage2D): host fell 1758, cgroup 194 -> 1564 MiB uncounted: fails.
   - FAULT (medium) two jobs on one card: the innocent one (256 MiB held) was killed too; host fell 3410: fails.
   - RISK owner SIGKILLed with a gpu container holding the card: gone, off the card: passes.
6. render-verify5-gpu-memory rewritten (plain title; READY line first; page crash caught): passes (host fell 1397,
   cgroup 250, watchdog note). The Implementer was right that the script needed the crash caught.
7. run-cpu.sh results so far: tool-checks 10/10, tool-orphan 1/1, tool-localgpu 3/3, render-tool 24/24, render-fix6
   6/6, gpu-args 2/2, render-verify-hostile 10/11 (known phase-3 GAP?) ... see tmp/v6-b/results-cpu.log.
8. Started tmp/v6-b/run-gpu.sh -> tmp/v6-b/results-gpu.log (spoof, states, render-gpu-container, host-orphans).
   No GPU experiments while it runs.

9. render-verify5-gpu-spoof: 2/2 (FAULT closed) -> retitled plainly. gpu-states: F4 FAULT passes -> retitled
   plainly (also asserts sandbox-mode 0). F3 test failed because its fixture (an old :test image) is gone: :test now
   draws on the card (ok, 4 blocks). Built `viralfarm-v6b-old:test` from `git archive e5772fe^` (MINE: remove at the
   end) and rewrote the F3 test to use it (WORKER_OLD_IMAGE), plain title. To re-run after run-gpu.sh.
10. Mutation copy tmp/v6-b/repo (lib, tests, supabase, engine, worker; node_modules link); tmp/v6-b/mutate.py;
    blocks/renderer mutants running -> tmp/v6-b/mut.log. gpuwatch (G*) and docker (D*) mutants after the GPU queue.
11. F5 re-measure: tmp/v6-b/f5.mts (copy of the Implementer's with our images), sd running -> f5-sd.log; gd after
    the GPU queue; compare with tmp/v6-b/f5cmp.mjs tmp/v6-b/f5out '[["sd","gd",1]]'.
12. Other failures seen: render-verify-hostile GAP "blank picture refused" (phase 3, and REQ-PROD-71 now says blank is
    reported, not refused: stale, not this commit); render-verify-final "voice not delayed" (worker join, not touched
    by e7d9d94; to confirm on a copy of e7d9d94^).

13. render-verify-final "voice not delayed" and render-verify2-time FAULT fail the SAME on a copy of e7d9d94^
    (tmp/v6-b/parent): pre-existing, not this commit.
14. F5 re-measured with our rebuilt images: SW draft vs GPU draft worst mean 0.65 (f61), worst local 23.04 (f61), 0/105
    over 3/30 -- identical to the Implementer's numbers. Closed for the sample film.
15. GPU queue: render-gpu-container 8/8; host-orphans-gpu-watch "textures" failed once (3127 MiB fell while my F5
    render and CPU runner were loading the host), then passed twice (1494, 282): noisy measure; bounded at this rate.
    burst FAULT re-run twice: uncounted ~1.53/1.69 GB (fails). two-jobs FAULT re-run: innocent killed again (fails).
16. gpu-states (rewritten) 5/5: old image ends in 1 s, 1 block; spoof 2/2. F2, F3, F4 closed.
    Note: a stale image (ViralFarm's misconfiguration) still costs the customer one block.
17. tests/render-verify6-blocks.spec.ts: 3/3 pass (maxUnpaid stop; RISK balance asked once per waiting charge;
    RISK block 1 refused after open: release, nothing charged, box start unpaid). Added host-verify6 RISK "card
    unreadable at start: no container" (passes).
18. Mutants so far: B1 SURVIVED (tie fixture does not need the microtask loop), B2-B4, B6, B8, B9 killed, B5 survived
    (now covered by render-verify6-blocks: rerun), B10 survived (near-equivalent: box null when open throws),
    R1, R2, R5 killed, R3 survived (canCover's "- written" untested), R4 survived vs T_BLOCKS (render-gpu-container
    checks it: rerun there).

19. R6 (watchdog notes not appended to the render's message) and R7 (MAX_UNPAID_MS 15 s -> 15 000 s) SURVIVED.
    req-tech-12 1/1 (84 s). render-verify3-history 2 FAULT and render-verify4-draft 4 FAULT fail (phase 3/4 faults;
    the draft one checked on the parent copy). `npx tsc --noEmit`: only auth-standin (web agent's).
20. Draft verdicts: REQ-TECH-12 passing; REQ-PROD-61 failing (no named test; renderer half now holds); REQ-PROD-71
    planned; REQ-TECH-13 planned; REQ-TECH-80 planned (no named test; provider comparison and transfer not built);
    REQ-TECH-41-43 pending the CPU runner; REQ-PROD-58 render half: no new fault, named test covers model calls only.

21. CPU runner DONE: req-tech-41 14/14, req-tech-43 22/22, host-verify-attacks 6/6, host-verify2-tar 11/11,
    engine-contract 8/8, engine-verify-request-fence 3/3, engine-verify-shots-shape 1/1, req-tech-42 6/7: the image
    scan finds library files of @anthropic-ai/claude-agent-sdk and jose in /app/node_modules (checked by hand: a PEM
    header constant and an "sb_secret_" prefix, not keys): named test fails -> REQ-TECH-42 failing (not this commit).
    B5 now KILLED by render-verify6-blocks; B1, B10 still survive. G*/D* running.

## Next

- rerun B1 B5 B10 with render-verify6-blocks; R4 vs render-gpu-container; G* and D* mutants (GPU, nothing else on card).
- (done) Write tests/host-verify6-gpu-watch.spec.ts (burst FAULT; innocent second job killed; fail-open when the PIDS list
  cannot be read (fake nvidia-smi); unreadable card destroys; multi-card; SIGKILL of owner with gpu container).
- Rewrite render-verify5-gpu-memory (page crash caught) under a plain title.
- GPU test files after run-cpu.sh: render-verify5-gpu-spoof, -states, -memory, render-gpu-container,
  host-orphans-gpu-watch. Then mutation in tmp/v6-b/.

## Final state

22. Mutants, 27 run, 18 killed. blocks.ts 7/9 (survivors B1: the end-instant microtask loop removed, the tie fixture
    does not need it; B10: release on a failed open removed, near-equivalent). renderer.ts 4/7 (R3 canCover's
    "- written" removed; R6 the watchdog's notes not added to the render's message; R7 MAX_UNPAID_MS x1000).
    gpuwatch.ts 3/6 (G3 3 kills/3 s -> 30/300 s; G4 1 s between kills -> 60 s; G5 a failed kill no longer destroys).
    docker.ts 4/5 (D1 the sweep at start removed: the test calls sweepOrphans directly).
23. Removed my image viralfarm-v6b-old:test (the rewritten F3 test now skips until it is built again; the command is in
    the test's comment). No container of mine left (prefixes vf-v6b-, vf-verify5-, vf-fix6-t-, vf-job- from my runs).
