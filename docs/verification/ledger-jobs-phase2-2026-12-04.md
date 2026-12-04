# Verification, phase 2: the budget ledger and jobs after the fix rounds, 2026-12-04

Role: Verifier (`docs/ORCHESTRATION.md`, role 3), second phase. Under review: the two fix commits
"fix(ledger): answer the two Verifiers' faults" and "fix(jobs): answer the Verifier's faults; build
REQ-TECH-55", against the two first-phase reports (`ledger-2026-12-04.md`, `jobs-2026-12-04.md`). I had
the code and the claims, not the Implementers' reasoning. Nothing in `lib/` or `supabase/` was changed;
`docs/REQUIREMENTS.md` was not edited. Scratch work (run logs, the mutation runner and its copies) is
under `tmp/phase2/`, which git ignores.

## 1. Re-runs

The 45 files named in the brief (`req-tech-15`…`30`, `req-prod-44`, `45`, `req-tech-45`…`51`, `55`,
`req-prod-49`, `50`, `56`, every `ledger-verify-*` and `jobs-verify-*`), three times, before I changed
any test. The same each time:

```
 Test Files  3 failed | 42 passed (45)
      Tests  8 failed | 247 passed (255)
```

The 8 failures were all Verifier tests that asserted the removed behaviour (section 3): three in
`jobs-verify-sweep-race` (a forced deadlock that no longer happens), two in `jobs-verify-released`
(reached through the ledger's hookless sweep, which now fails nothing), three in `ledger-verify-rls`
(two showing an attack succeed, one expecting functions in `public`). The Implementer said two in
`ledger-verify-rls`; it is three. Every builder test passed every time.

`npm run typecheck` before my changes: two errors, both in `tests/jobs-verify-stale.spec.ts` (lines 99 and
100: `approveTimeline` and `discardTimeline` now require `creatorId`). After my rewrite: no errors.

After the rewrites (section 3), the 45 files plus my eight new files, once, serially:

```
 Test Files  5 failed | 48 passed (53)
      Tests  15 failed | 304 passed (319)
```

All 15 failures are in my new files, each a fault in section 4 (N1 accounts for nine, one per set-up
and attack). The 45 named files all pass. `npm run typecheck`: no errors. `node tools/check-rtm.js`:
"All 121 live requirements have an RTM row".

## 2. The first-phase faults

### Ledger

| # | Fault (phase 1) | Now | Evidence |
|---|---|---|---|
| 1 | The sweep refunds a job that settled or finished after being listed | **fixed** | Phase-1 tests pass unchanged. Re-made at every point of a job's turn (`ledger-verify2-sweep`): settled between the listing and the hook, between the hook and the locked re-check (skipped `no_longer_stale`, the hook's writes rolled back, spend kept), ended `done` in between (left alone), and a settle that arrives after the re-check (it waits, then finds the reservation released: charged nothing, logged as ViralFarm's, alerted). Through the jobs layer: both lock orders of the old deadlock set-up (rewritten `jobs-verify-sweep-race`). Mutants F1 and F2 are caught. |
| 2 | One stuck job stops the backstop for everyone | **fixed** | Phase-1 test passes. Re-made with a hook that throws, one that returns false, one that rolls back and one that commits by itself: each is reported, the others are failed and loose operations released. Mutant F13 caught. One hook that never returns (waiting on a lock with no timeout) would still hold the whole sweep; not tested. |
| 3 | `runReserved` retried with the same key runs the provider without a hold | **fixed** | Phase-1 tests pass. `reserve` replays report `held` truthfully in every state (20 concurrent replays each of open, settled, released). Ten concurrent `runReserved` with one new key, and 12 seeds of mixed ok/refused/throwing calls raced and retried: every call was granted on an open hold, the cap was charged at most once, nothing stayed open, every reported cost reached the cost log exactly once, and a retry never reached the provider once the key was settled or released. (Under load, a concurrent duplicate can start its provider call after another settled the shared hold; its cost is then ViralFarm's and logged.) Mutants F4, F5, F21 caught. |
| 4 | `endJob` deadlocks at a month turn | **fixed** | Phase-1 test passes; `req-tech-25` now has a 10-round version. Mutant F16 (counters locked newest first) is caught. |
| 5 | Grants under Supabase's defaults (service_role extras, open sequences) | **fixed for the ledger's tables; not done for the jobs tables** (new fault N1) | Under plain Postgres and both default-privilege set-ups, no API role holds anything extra on the eight ledger tables or four ledger sequences, and no function is executable by them (`jobs-verify2-grants`; rewritten `ledger-verify-rls`). The evidence file now exists (`docs/evidence/supabase.md` 3.1–3.12). |
| 6 | Test gaps (key uniqueness, offset-once index, `release`'s lock) | see section 5 | |

The open question from phase 1 (a repeated `settle` with a cost-log entry): still as it was, and now
recorded by two tests marked OPEN QUESTION. A second `settle` on a settled key writes no cost row, so a
real second run reported through `settle` itself is logged nowhere. `runReserved` no longer reaches
that case (a settled key returns `already_done` without calling the provider; a concurrent duplicate
logs its own cost). In the jobs layer, a worker that finished, lost the answer, ran the stage again
and reported with the same fence gets `not_current` and its second cost is not logged (its attempt
ended `finished`). Whether that is "the same report twice" or "a second run" still cannot be told from
the call.

### Jobs

| # | Fault (phase 1) | Now | Evidence |
|---|---|---|---|
| 1 | The backstop refunds a job that finished or was discarded during the sweep | **fixed** | Phase-1 tests pass unchanged; the rewritten deadlock tests and 8 seeds of four sweeps at once racing finishes, failures, refusals, renewals, expiries, discards and claims (`jobs-verify2-sweep`): no done job lost spend, no job failed twice. Mutants F1, F2, F18, F19 caught. |
| 2 | A budget-blocked job is never unblocked or ended | **fixed** (REQ-TECH-55), with one low gap (new fault N6) | Phase-1 tests pass. Raise, too-small raise, lowering, month turn (also with the cap lowered meanwhile), budget freed by another job, discard, eight concurrent claimers, a discard racing claims (`jobs-verify2-waiting`). Mutants F9, F10 caught. |
| 3 | A finish after the reservation was released loses the cost row and burns all attempts | **fixed** | Rewritten `jobs-verify-released`: reached now through the ledger's exported `release()`. The cost row (ViralFarm's) and the `settle_after_release` alert are kept, the job is failed at once (`internal`), one attempt used. A released reservation found at a claim never runs the stage. Mutants F3, F20 caught. |
| 4 | A stale worker's cost is never logged (requirements conflict) | **fixed** by amending REQ-TECH-47 | Phase-1 test passes. Logged once per attempt even with 12 late writes at once; nothing logged for a fence the job never had, another stage, or an attempt that ended by its own report. Mutants F6, F7 caught. |
| 5 | The database does not enforce the conditions of its moves | **fixed** for what REQ-TECH-45 names | Phase-1 tests pass. Mutants F8a–F8f caught; F8k and M7d are not (section 5). Gaps remain outside those words: deletion (new fault N1) and revisions (N3, N4). |
| 6 | Sweep's report omits jobs after a deadlock retry | **fixed** (no deadlock any more) | Rewritten tests: no deadlock in either order, every listed job reported exactly once. |
| 7 | The creator reads the worker's raw error | **fixed** | Fixed sentences, enforced by CHECKs; `lease_holder` is an opaque token. |

## 3. Verifier tests I rewrote, and why

Each still tests its fault's intent and fails if the fault comes back (proved by mutation, section 5).

- `ledger-verify-rls`, three tests. (a) "no function in public…" expected functions in `public`; the
  trigger functions moved to `ledger_private`. Now: every function of `public` and `ledger_private` must
  be in `ledger_private`, none `SECURITY DEFINER`, none executable or the schema usable by any API role,
  and calling one as a creator is refused. (b) "service_role can erase the cost log…" showed the attack
  succeed. Now asserts it is refused: deleting, truncating or updating the cost log or alerts, deleting an
  open reservation, truncating reservations or counters with CASCADE, all `42501`, nothing removed.
  Mutant F14 (DELETE granted back) fails it. (c) "a creator-role connection resets the ledger sequence…"
  Now asserts `setval` and `nextval` are refused for `anon` and `authenticated` on all four sequences and
  the next charge goes through. Mutant F15 fails it.
- `jobs-verify-sweep-race`, the three deadlock tests. The same crossed-lock set-up, run in both orders,
  now asserts no deadlock: sweep first, the sweep fails B and the finish is refused as stale; finish first,
  the finish keeps its charge and the sweep reports B `no_longer_stale`; and every listed job reported
  once, A in both orders. Mutants F1, F2 and F19 fail them.
- `jobs-verify-released`, two tests. The ledger's hookless sweep now fails nothing (a new test checks it
  reports `no_hook` and leaves the job and reservation alone; mutant F22 fails that). The two tests reach
  the released state through `release()` and assert the fixed behaviour above. Mutant F20 fails them.
  The "REQUIREMENTS CONFLICT" test was renamed for the amended REQ-TECH-47; its body is unchanged.
- `jobs-verify-stale`, the type errors: approve and discard of an ended job now pass the owner's id and
  still expect a refusal (`not_waiting_approval`).

## 4. New faults, most serious first

Each has a test that fails now for the stated reason. Run `npx vitest run tests/<file>`.

**N1 (high if deployed on Supabase as is). The jobs migration does not revoke Supabase's default
privileges: `service_role` can empty the jobs tables, and a creator-role connection can stop every
claim.** The ledger fix revokes everything from `anon`, `authenticated` and `service_role` first; the
jobs migration revokes only from `anon` and `authenticated`, and not on its two sequences.
`jobs-verify2-grants`:
- under both default set-ups, `anon` and `authenticated` hold `USAGE, SELECT, UPDATE` (legacy) or
  `UPDATE` (current) on `jobs_seq_seq` and `job_attempts_id_seq`; a creator-role connection runs
  `setval('job_attempts_id_seq', 1)` and every later claim, for every creator, fails with `23505`;
- `service_role` holds `DELETE, TRUNCATE, REFERENCES, TRIGGER` (legacy) or `TRUNCATE, REFERENCES,
  TRIGGER` (current) on `jobs`, `job_stages`, `job_attempts`; it truncates all three, and the jobs'
  open reservations then stay open for ever (three daily sweeps report `declined`);
- legacy: `service_role` deletes a stage's attempts and the stage is attempted five times (REQ-TECH-48,
  REQ-PROD-50).
Plain Postgres passes (nothing is granted by default). The table owner can do all of this too
(`jobs-verify2-owner`): no trigger guards the jobs tables against DELETE or TRUNCATE, unlike the ledger's.

**N2 (medium). One job whose worst case cannot be computed stops every claim, for every creator.**
`claimNextStage` calls `worstCaseMicros` and `reserve` for candidates oldest first inside one
transaction; an exception for one candidate aborts the whole claim. If the hook throws for one job, or
returns 0 (the ledger refuses a reservation under 1 credit), every claim throws for as long as that job
is queued. Realistic: the worst case is computed from the job (the TTS cost from the script's length),
and N3 leaves some revisions without a timeline to price. `jobs-verify2-waiting` › "FAULT (medium)…".
Against REQ-TECH-49 and REQ-PROD-56 (queued jobs start when a slot frees).

**N3 (medium). A revision of a revision of an autopilot video cannot find its timeline.** `readJob`'s
`revisionBase` takes the stage results of the job revised and searches the chain only for an
*approved* timeline, which autopilot jobs never have. A revision's own stages include no timeline, so
the second revision gets neither (`results` = screen, scene_code, voice, render, check;
`approvedTimelineRef` null). REQ-PROD-54: "resumes from its saved files". `jobs-verify2-revisions`.

**N4 (medium, consistency). A manual-flow revision of an autopilot video reaches generation with no
timeline the creator ever approved.** `createJob` takes a revision's flow from the caller and does not
compare it with the revised job's. The revision is claimed at `scene_code` and reserves on the manual
cap with `approvedTimelineRef` null. REQ-PROD-19 ("no video-generation spend … until the creator
explicitly approves the timeline", manual flow) and REQ-TECH-45 ("skips the approval").
`jobs-verify2-revisions`. On decision 37 itself: for a manual revision of a manual video the revision
starts from a timeline the creator approved and is asked for explicitly, so I see no live row it
contradicts; REQ-PROD-54 does not say a revision gets a new timeline. Only this cross-flow case does.

**N5 (low). An ended job whose reservation is still open is never released.** The jobs hook declines
any ended job (correctly, so it is not refunded), and the ledger then does nothing with its open
reservations, on every run. Any path that ends a job outside `lib/jobs` leaves this: a direct UPDATE,
a hook that commits early (shown in `ledger-verify2-sweep`: the hook's writes stay and the refund does
not happen), or N1's truncation. REQ-TECH-26: "No reservation stays open forever". `jobs-verify2-sweep`.

**N6 (low). After a wake that does not bring enough budget, a job shows no shortfall and cannot be
ended until a claim reaches it**, which does not happen while its creator's slots are full (the
Implementer named this window). Nothing is lost: once a slot frees it is re-checked and waits again. But
for that time REQ-TECH-55's "shows the creator the shortfall" and "the creator can end it" do not hold.
`jobs-verify2-waiting` › "FAULT (low)…".

**N7 (low, against the fix's own claim). The test-clock guard is advisory.** The ledger refuses a
caller's clock unless the setting `viralfarm.ledger_test_clock` is `on`; any session, of any role,
can set that custom setting for itself (`set local …`). On a database not marked for tests, a server
session that does so reserves into January 2025 with this month's cap full. It cannot be set at role or
database level by an API role or `service_role` (passing test), and API roles have no right to reserve,
so only server code can do this. Through `lib/jobs`: the jobs functions pass `at` to the ledger only when
given a `now`, so on a production database a claim with `now` is refused at a charged stage; I found no
production path that dates a reservation. `ledger-verify2-replay` › "FAULT (low…)".

**Risks recorded as passing tests, not faults against a row's words:**
- Late-cost logging trusts the caller: the job id and a fence are the only credential, fences count 1, 2,
  3 per job, and the amount is whatever is reported. A caller naming another creator's job and its
  expired attempt's fence logs any amount there, once, as ViralFarm's cost. The creator's cap is never
  touched. The control plane must only ever pass the job its worker claimed (`jobs-verify2-sweep`, RISK).
- Ten concurrent `runReserved` calls with one new key all call the provider (one hold, nine extra calls,
  all logged as ViralFarm's). Idempotency stops double charging, not duplicate provider calls.
- One caller's failure releases a key's shared hold while another call on that key is still running;
  the second's cost is then ViralFarm's (logged, alerted).
- 120 waiting jobs due for their re-check delayed a claimable job by one claim (the candidate list is 100
  long). Not starvation.
- The database does not check revisions: a revision of a failed job, or naming another creator's job on
  the same project id, can be inserted directly. Only the code checks (no row asks the database to).
- The owner can disable a guard trigger, replace a trigger function's body or drop a guarded table
  (`jobs-verify2-owner`). The ledger migration says the first ("a table owner can still drop or disable
  a trigger"); it does not mention replacing the function. A non-superuser owner cannot set
  `session_replication_role`; whether Supabase's `postgres` can is not in the evidence file.

## 5. Mutation

Runner: `tmp/phase2/mutate.mjs` (each mutant a copy of `lib/`, the ledger and jobs migrations and the
tests, one edit, run with vitest; four or two at once). "Caught" means a test failed that does not fail
on the unchanged copy. Under four-at-once load three tests were flaky and are not counted as catches:
`req-tech-19` (two racing-connection tests), `ledger-verify-fuzz` and my `ledger-verify2-replay`
ten-at-once test (whose assertion I then relaxed, see section 2). All three pass on serial runs.

### 5.1 The first-phase sets against the fixed code (builder's tests only, as in phase 1)

Ledger (43 mutants). Every applicable mutant is now caught by the builder's 18 files, **including the
four phase 1 found surviving**: dropping `UNIQUE` on the reservation key (`req-tech-22`), either spend
unique index (`req-tech-22`, `25`), the offset-once index (`req-tech-25`) and `release`'s row lock
(`req-tech-22`); and `service_role` granted UPDATE/DELETE on the ledger (`req-tech-16`, `30`). Nine
mutants no longer applied because the code changed; I re-made eight of them (5.3); the ninth,
`reserve-no-for-share`, has nothing to remove (the cap is read without a lock by design, as phase 1
found equivalent).

Jobs (27 mutants). Caught by the builder's files: M1, M2, M3a, M3b, M4a, M4b, M8, M9, M10, M12, M13,
M14, M15, M16, M19, M20, M23, M26, M27, M6b, M6c, M7f. Not caught by the builder's files: M7a (caught by
`jobs-verify-db`), M7b (equivalent now: `queued → done` is in the fixed list, guarded by the discard
condition), M7c (equivalent now: the other guards and a CHECK refuse it), **M7d (allow `queued →
refused` in the trigger): caught by no test**. Ten no longer applied; re-made in 5.3 where meaningful
(M5, M6a, M6d, M17, M18, M21, M24); M11 is covered by F11/F12, M7e by F8c, M22 and M25 dropped.

### 5.2 Mutants of each fix (all tests)

| Mutant | Caught by |
|---|---|
| F1 no locked re-check in the sweep | `req-tech-26`, `ledger-verify2-sweep`, `jobs-verify-sweep-race` |
| F2 hook run after the refund | rewritten `jobs-verify-sweep-race` (the deadlock returns; the full run also hung to its 15-minute limit) |
| F3 claim without the `held` check | `jobs-verify-released` (rewritten) |
| F4 `runReserved` without the `held` check | `req-prod-44`, `ledger-verify-runreserved-retry`, `ledger-verify2-replay` |
| F5 every replay reported as held | `req-prod-44`, `req-tech-22`, `ledger-verify-runreserved-retry`, `jobs-verify-released` |
| F6 late cost without de-duplication | `req-tech-47`, `jobs-verify2-sweep` |
| F7 late cost logged whatever the attempt's outcome | `jobs-verify-stale`, `jobs-verify2-sweep` |
| F8a drop the jobs insert guard | `req-tech-45` |
| F8b drop the job_stages insert guard | `req-tech-45`, `jobs-verify-db` |
| F8c stages may skip | `req-tech-45` |
| F8d done without the check stage's result | `req-tech-45`, `jobs-verify-db` |
| F8e approval passed without the approved timeline | `req-tech-45`, `jobs-verify2-fuzz` |
| F8f moving on without a saved result | `req-tech-45` |
| F8g drop the cost-log guards | `req-tech-24`, `jobs-verify2-owner` |
| F8h drop the alerts guards | `req-tech-21`, `jobs-verify2-owner` |
| F8i drop "reservations never deleted" | `req-tech-18` |
| F8j drop the reservation update guard | `req-tech-18` |
| **F8k a stage finished while the job is not running it (job_stages update guard)** | **nothing** |
| F9 no wake on a cap raise | `req-tech-55`, `jobs-verify2-waiting`, `jobs-verify2-fuzz` |
| F10 no wake on a month turn | `req-tech-55`, `jobs-verify-blocked`, `jobs-verify2-waiting`, `jobs-verify2-fuzz` |
| F11 re-check with no delay | `req-tech-55`, `jobs-verify2-waiting` |
| F12 never re-checked for freed budget | `req-tech-55` |
| F13 sweep stops at the first error | `req-tech-26`, `ledger-verify-sweep-race`, `ledger-verify2-sweep` |
| F14 `service_role` may delete the cost log and reservations | `req-tech-30`, `ledger-verify-rls` (rewritten) |
| F15 ledger sequences not revoked | `req-tech-30`, `ledger-verify-rls` (rewritten) |
| F16 `endJob` locks newest month first | `req-tech-25`, `ledger-verify-deadlock` |
| F17 no test-clock guard | `req-tech-27`, `ledger-verify2-replay` |
| F18 the jobs hook fails ended jobs | `jobs-verify2-sweep` only |
| F19 the jobs hook does not lock the job's row | `jobs-verify-sweep-race`, `jobs-verify-fuzz`, `jobs-verify2-fuzz`, `jobs-verify2-sweep` |
| F20 a released-reservation finish rolls back (old behaviour) | `req-tech-47`, `jobs-verify-released` (rewritten) |
| F21 `runReserved` does not log a duplicate's cost | `ledger-verify2-replay` only |
| F22 the hookless sweep fails jobs (old behaviour) | `req-tech-26`, `jobs-verify-released` (rewritten) |

### 5.3 Phase-1 mutants re-made for the changed code (all tests)

| Mutant | Caught by |
|---|---|
| drop the append-only trigger | `req-tech-16`, `jobs-verify2-owner` |
| drop the ledger truncate trigger | `req-tech-16`, `jobs-verify2-owner` |
| drop the release-mirror trigger | `req-tech-16` |
| `endJob('refused')` does not offset | `req-tech-16`, `25`, `51`, fuzz tests |
| `endJob('done')` offsets | `req-tech-25`, `50`, `55`, `req-prod-49`, sweep and fuzz tests |
| `endJob` without its row lock | `req-tech-25`, `ledger-verify-samekey` |
| `setCap` uses the plan allowance always | `req-tech-29`, `ledger-verify-allowance` |
| reserve always on the manual cap | `req-tech-15`, `req-prod-45` and many |
| M5 finish without the settle | many |
| M6a no `endJob` when done | **nothing (equivalent, as in phase 1: a done job has nothing open)** |
| M6d discarding a timeline refunds it | `req-tech-50`, sweep-race and fuzz tests |
| M6e discarding a waiting job refunds it | `req-tech-55`, `jobs-verify2-waiting`, `jobs-verify2-fuzz` |
| M17 approval from any live state | `req-tech-45`, `50` |
| M18 the manual flow skips approval | `req-tech-45`, `49`, `50`, `req-prod-49` and more |
| M21 `sweepStaleJobs` without the hook | `req-tech-45`, `jobs-verify-released`, `jobs-verify-sweep-race` |
| M24 no failure alert | `req-prod-50`, `req-tech-47`, `48` |

**Mutants not caught:** F8k (the job_stages update guard's "only while the job is running that stage";
the code never tries it, so it is a test gap, not a fault), M7d (the jobs trigger allowing `queued →
refused`: a direct UPDATE could end a queued job as refused without its refund running), M6a
(equivalent). F18 and F21 are caught only by my new tests.

## 6. Verdicts

| REQ-ID | Verdict | Why |
|---|---|---|
| `REQ-TECH-15` | passing | Re-run; mutants caught. |
| `REQ-TECH-16` | passing | Re-run; append-only, truncate and mirror triggers each caught; `service_role` grant mutant now caught. |
| `REQ-TECH-17` | passing | Re-run. |
| `REQ-TECH-18` | passing | Re-run; reservation guards caught. |
| `REQ-TECH-19` | passing | Re-run three times serially (flaky only under four parallel mutation runs). |
| `REQ-TECH-20` | passing | Re-run; rounding mutants caught. |
| `REQ-TECH-21` | passing | Re-run. |
| `REQ-TECH-22` | passing (was failing) | The phase-1 test gaps are closed: every uniqueness and lock mutant is caught by the builder's test. |
| `REQ-TECH-23` | passing | Re-run. |
| `REQ-TECH-24` | passing (was failing) | Fault 3 fixed. The open question (a second run reported through `settle` or with a finished fence) is recorded, not a fault against the row's words. |
| `REQ-TECH-25` | passing (was failing) | Deadlock fixed, offset-once index now tested. |
| `REQ-TECH-26` | **failing** | Phase-1 faults fixed, but N5 (an ended job's open reservation never released) and N1 (truncated jobs leave reservations open for ever). |
| `REQ-TECH-27` | passing | Re-run; N7 is against the fix's claim (server code only), not the row's words. |
| `REQ-TECH-28` | passing | Re-run. |
| `REQ-TECH-29` | passing | Re-run; the amended row (lowering always accepted) is tested. |
| `REQ-TECH-30` | passing (was failing) | Ledger tables, sequences and functions clean under plain Postgres and both default set-ups; evidence file exists. |
| `REQ-PROD-44` | passing (was failing) | Fault 3 fixed. |
| `REQ-PROD-45` | passing | Re-run. |
| `REQ-TECH-45` | **failing** | Phase-1 fault 5 fixed for the named moves, but N1 (the database lets `service_role` or the owner delete or truncate job records and attempts; creator roles can reset the jobs sequences) and N4 (a manual-flow job reaches generation without an approved timeline). |
| `REQ-TECH-46` | passing | Re-run. |
| `REQ-TECH-47` | passing | Re-run; the amended row (late cost logged) holds, once per attempt. The credential risk is recorded. |
| `REQ-TECH-48` | **failing** | N1: after `service_role` (legacy defaults) or the owner deletes attempts, a stage is attempted five times. |
| `REQ-TECH-49` | **failing** | N2: one job whose worst case cannot be computed stops every claim. |
| `REQ-TECH-50` | passing (was failing) | Discarded timeline keeps its spend in the race; the database refuses a skipped approval. |
| `REQ-TECH-51` | passing | Re-run. |
| `REQ-TECH-55` | **failing** (was planned) | Built and mostly holds; N6 (after a wake, no shortfall shown and no discard while slots are full). |
| `REQ-PROD-49` | passing | Re-run; resume holds in both random runs. |
| `REQ-PROD-50` | **failing** (was passing) | N1, as for `REQ-TECH-48`. |
| `REQ-PROD-56` | **failing** (was passing) | N2: a queued job does not start when a slot frees while a bad job is queued. |

`docs/RTM.md` is updated for these 29 rows only.

## 7. Consistency

- No fix contradicts another. The amended REQ-TECH-26, 29, 45, 47 are what the code now does, apart from
  the faults above.
- N4 contradicts REQ-PROD-19 for one case (above).
- REQ-PROD-21 ("blocked up front … rather than started and left failing partway") still sits badly with
  REQ-TECH-55: a job can be charged for its first stages and then wait at a later one. It no longer
  waits for ever unseen, which was the phase-1 complaint; the up-front estimate is still not built.
- REQ-PROD-17 against REQ-PROD-44 (decision 26) and REQ-PROD-54's active-plan check are still open, as
  before.
- Nothing from `REQUIREMENTS.md` §4.2 is built (no top-ups, markup, styles, analytics, workspaces). The
  cost log (decision 6) is still new scope awaiting a yes.

## 8. What a deployed system must run, now

1. **Workers call `claimNextStage` continually**, with `MAX_CONCURRENT_JOBS` set. Each claim now also
   expires leases and wakes waiting jobs. While holding a stage they call `renewLease` at least every
   `LEASE_SECONDS` ÷ 3. Workers never pass `now`. Until N2 is fixed, the `worstCaseMicros` given to the
   claim must never throw or return less than one credit's worth for any job.
2. **`expireLeases` on a schedule, about every `LEASE_SECONDS` ÷ 2**, independent of workers. It now also
   wakes jobs waiting for budget after a cap raise or at 00:00 UTC on the 1st, so with no worker claiming
   it is the only thing that does.
3. **`sweepStaleJobs` (the jobs one) every 1 to 5 minutes, with a pool.** The ledger's own
   `sweepStaleReservations` now fails no job without the hook (it only releases operations outside a job),
   so calling it instead is harmless but leaves stuck jobs stuck.
4. `unblockJobs` is no longer needed: waking and the `BUDGET_RECHECK_SECONDS` re-check replace it.
5. **Read the `alerts` table**: `job_failed`, `reservation_max_age`, `actual_cost_over_reservation`,
   `settle_after_release`, and the new `sweep_error`.
6. Until N5 is fixed, a check for ended jobs (or missing jobs) with open reservations:
   `select r.* from reservations r left join jobs j on j.id = r.job_id where r.state = 'open' and r.job_id is not null and (j.id is null or j.state in ('done','failed','refused'))`.
7. Before going live on Supabase, until N1 is fixed: revoke all on `jobs`, `job_stages`, `job_attempts`
   and their two sequences from `anon`, `authenticated`, `service_role`, then grant back what the
   migration grants; and check with `has_table_privilege` / `has_sequence_privilege`.
8. Jobs in `waiting_approval` still never end by themselves (they hold nothing).

## 9. What I could not check

- Supabase itself: everything ran on plain Postgres 17 with the test shim and the two default-privilege
  files, which follow `docs/evidence/supabase.md` but are not a real project. Whether `postgres` there
  can set `session_replication_role`, and statement timeouts' effect on a hook that waits.
- A sweep hook that blocks on a lock for a long time (no lock timeout is set); not tested.
- A deadlock between a claim re-marking several waiting jobs and a concurrent wake: by reading the code
  it looks possible (the claim holds the rows it re-marked while it tries the next candidate; the wake
  updates waiting rows in its own order). If it happens, the claim is retried or the wake's caller gets an
  error; nothing would be lost. I did not force it.
- Real wall-clock month turns (the clock is the test's), real worker containers, performance at volume.
