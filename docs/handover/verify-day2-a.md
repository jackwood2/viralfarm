# Handover: fork A of the day-2 Verifier (commit 3ec0430, the five faults)

DONE (handed back to the parent). Parent: docs/handover/verify-day2.md. Report section goes back to the parent, not into the report file.

## Task
Verify 3ec0430 (P5-1, P5-2, P5-3, V5-1, F-REDOS); re-judge earlier Verifier tests for projects, runner, voice,
credits, ops, studio, gateway and named tests req-prod-57..70, req-mon-12/14, req-tech-69..77; mutation on copies
in tmp/v6-a/. New tests: tests/*-verify6-*.spec.ts. No product code, RTM or report edits.

## Done
1. Read the diff of 3ec0430 in full (lib + tools/ops/run-scheduler.ts).
2. F-REDOS: measured the new pattern on 12 adversarial shapes at 65,000 / 260,000 / 1,040,000 chars: linear
   (1 MB 3-18 ms; balanced "<a>" 160 ms). CLOSED. tests/runner-verify5-input.spec.ts's FAULT rewritten under a plain
   title (it asserted ratio > 8 AND gap < 1 s, so could never pass); now asserts linear, 1 MB < 1 s. Passes.
3. Background: every slice-A test file run alone (script in scratchpad a/runall.sh, summary a/summary.txt).

## Findings so far
- P5-1: the drop is triggered by ANY getToFile error (not only a missing object): a transient storage error deletes
  an intact paid final (object purged). To prove in tests/projects-verify6-final.spec.ts.
- P5-2: finalFilm is read when the render REPORTS, not when it started: a film changed during the render (parallel
  tool call) is still recorded under the new code. Reachability via the real SDK to check (runner harness).
- V5-1: swap is one transaction; still charges billed before returning the first (overcharge RISK when balance low).

4. Written and run:
   - tests/projects-verify6-final.spec.ts: 9 tests, 1 FAULT fails (P5-1 a passing 503 drops an intact paid final,
     row AND object). Truncated/emptied/directory finals dropped and raised (plain); P5-2 A-B-A and added-file cases
     plain; RISK film read at report time; P5-3 claim between listing and lock skipped (plain), two sweeps x 40 (plain).
   - tests/runner-verify6-parallel.spec.ts: 1 passes: the real SDK runs render_final and write_file of one reply one
     after the other, so P5-2's residual (film changed during the render) is not reached through the SDK.
   - tests/credits-verify6-swap.spec.ts: 3 pass: session killed before each of 18 queries: never one of the two
     entries alone (V5-1 CLOSED); 4 concurrent swaps one pair; RISK overcharge (charge-before-return) still open.
5. Mutation: tmp/v6-a/mutate.py over tmp/v6-a/repo (copy); log tmp/v6-a/mut.log (running in background).

6. Mutation so far (projects/ops/credits/voice/runner groups): survivors W6 (finalFilm null treated as same film),
   W11 (move-catch recheck), W12 (list error thrown not reported), S1 (task not failing on failed sweeps), C2 (swap's
   own lock: chargeUpfront locks, equivalent), C4 (kind check: returnCharge checks, equivalent), V3
   (voice_cost_not_covered on swap DB error), R4 (creditRefused with is_error), R5 (equivalent). Baseline
   projects-fix5 group 47/48 (the 1 is my FAULT).

7. All 70 slice-A files run alone: every one passes (rc=0), including the rewritten runner-verify5-input. Earlier
   FAULT tests that now pass were retitled plainly (old title in a comment): projects-verify5-final-and-files (P5-1,
   P5-2, P5-3), voice-verify5-reconcile (V5-1). Re-run: 15/15, 21/21. `npx tsc --noEmit` clean.
8. Waiting only for the CT (creator-text) mutants and V1b/PM5/PM10 (tmp/v6-a/mut2.log); then hand back.
   Mutants so far: 29 run, V1 invalid (did not compile), 18 killed of 28 valid; CT1 killed.
   Row verdicts drafted: PROD-58 failing (named test covers the model half only), 61 failing (no test; voice rule
   vs words), 63 failing (503 drops paid final), 64/66/68 failing unchanged, 69 failing (kept final not in row),
   57 failing unchanged, 59/60/62/65/67/70 passing, TECH-74/75/76/77 passing, 69 planned, 70-73 passing,
   MON-12/14 named credits tests pass (fork d has a MON-14 fault).

## Next (old list)
1. Write tests/projects-verify6-final.spec.ts (P5-1, P5-2, P5-3 attacks), tests/credits-verify6-swap.spec.ts (V5-1
   crash at every query), runner parallel-call probe.
2. Mutation testing in tmp/v6-a/.

## Final
Mutation complete: 31 valid mutants (V1 did not compile, replaced by V1b), 21 killed. Survivors: W6, W11, W12, S1,
V1b, V3, R4 (untested branches, low value); C2, C4, R5 (equivalent). Old survivors PM5, PM10 now killed.
No container started by this fork. Files: tests/projects-verify6-final.spec.ts, tests/credits-verify6-swap.spec.ts,
tests/runner-verify6-parallel.spec.ts (new); tests/runner-verify5-input.spec.ts, projects-verify5-final-and-files,
voice-verify5-reconcile (retitled/rewritten).
