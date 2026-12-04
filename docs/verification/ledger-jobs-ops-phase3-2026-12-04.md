# Verification, phase 3: the ledger and jobs after the second fix rounds, and lib/ops, 2026-12-04

Role: Verifier (`docs/ORCHESTRATION.md`, role 3). Under review:

- `lib/ledger` (REQ-TECH-15 to 30), third verification, after commit 8353d99 ("test clock by marker;
  second runs' costs logged; flaky tests"), against `ledger-jobs-phase2-2026-12-04.md`;
- `lib/jobs` (REQ-TECH-45 to 51, 55; REQ-PROD-49, 50, 56), after commit d4fa331 ("answer the
  second-phase Verifier's faults N1 to N6");
- `lib/ops` and `supabase/migrations/20261204030000_ops.sql` (REQ-TECH-61 to 66), first verification.
  The Implementer wrote this code before its tests (commit 7d8f335 says so), so every one of its tests
  was put through mutation (section 6).

Database only: local Postgres 17 (`npm run db:up`, port 54329), plain and with the two Supabase
default-privilege files. No Docker job container was started. Nothing under `lib/`, `supabase/`,
`worker/` or `engine/` was changed: every mutant ran on a copy under `tmp/phase3/mut/` (git-ignored), and
`git diff --stat -- lib supabase worker engine` is empty. `docs/REQUIREMENTS.md` was not edited.

## 1. Re-runs

All 59 files of the three areas (`req-tech-15`…`30`, `req-prod-44`, `45`, `req-tech-45`…`51`, `55`,
`req-prod-49`, `50`, `56`, `req-tech-61`…`66`, every `ledger-verify*` and `jobs-verify*`), serially, before
I changed anything:

```
npx vitest run <the 59 files>
 Test Files  3 failed | 56 passed (59)
      Tests  4 failed | 372 passed (376)
```

The four failures are all phase-2 Verifier tests (section 3). Every Implementer test passed, the six
`req-tech-6x` files included.

After my changes (section 3) and with my new files (section 7), once, serially: section 8.

`npx tsc --noEmit`: no error in any file of these three areas (one error remains, in another Verifier's
new `tests/render-verify3-history.spec.ts`, not mine). `node tools/check-rtm.js`: see section 8.

## 2. The phase-2 findings

### Ledger (commit 8353d99)

| Phase-2 finding | Now | Evidence |
|---|---|---|
| N7 (low): the test-clock guard was a session setting any session could set | **fixed** | The guard is now a table `ledger_test_clock.enabled` that must be owned, with its schema, by the database's owner. Phase-2's FAULT test (`ledger-verify2-replay` › "FAULT (low…)") passes; `req-tech-27` has a test for a setting, a temporary table and a schema the session does not own. Mutants L1 (guard ignored) and L2 (ownership not checked): section 6.3. Residual, stated in the code: the owner can create the marker on any database. |
| Open question: a second real run reported through `settle` was logged nowhere | **answered** | A settle on a settled key with a new call identity logs that cost as ViralFarm's; the same identity again writes nothing (unique index on `(operation_key, call_id)`). Raced: 16 settles at once on one open key, call ids drawn from a small set, 6 seeds (`ledger-verify3-settle`): one spend, one cost row per distinct identity, only the winner's marked `cap`, stored totals equal the sums. New low fault found next to it (F5, section 4). |
| Flaky tests under parallel runs (claimed: connection limit) | **not re-judged** | Every ledger file passed on each serial run here, and under two mutants at once. I did not try to reproduce the earlier flakiness. |

### Jobs (commit d4fa331)

| Phase-2 fault | Now | Evidence |
|---|---|---|
| N1 (high on Supabase): default grants on the jobs tables and sequences; no DELETE/TRUNCATE guard | **fixed** | `jobs-verify2-grants` (all FAULT tests now pass, under plain, legacy and current defaults): no API role holds anything extra on any table or sequence of the three migrations; `setval` refused; service_role's truncate refused (42501); the legacy attempt-deleting attack refused and the stage gets exactly 3 attempts. `jobs-verify2-owner` (rewritten, section 3): the owner's TRUNCATE and DELETE on all three tables refused, with real rows present. Mutants J1 to J3: section 6.3. |
| N2 (medium): one job whose worst case cannot be computed stopped every claim | **fixed** | Phase-2 FAULT test passes. `jobs-verify3-fixes`: a worst case of NaN, -5, 1.5, Infinity, a string, a rejected promise or 2^60 each fails only that job (`internal`, one `job_failed` alert, no attempt counted, nothing recorded against the cap) and another creator's job is claimed in the same call. Mutants J4, J5. |
| N3 (medium): a revision of a revision of an autopilot video lost its timeline | **fixed** | Phase-2 FAULT test passes. `jobs-verify3-fixes`: chains four revisions deep, autopilot and manual: every level's `revisionBase.timelineRef` is the first generation's (its approved timeline, for manual). Mutant J6. |
| N4 (medium): a manual revision of an autopilot video reached generation unapproved | **fixed** | Phase-2 FAULT test passes. The database refuses a revision of the other flow inserted directly, both ways (23514). Mutants J7, J8. |
| N5 (low): an ended job's open reservation was never released | **fixed for open reservations** | Phase-2 FAULT test passes. A reservation opened by a stray call for a done job is released by the next sweep, with an `ended_job_held_budget` alert and nothing refunded. Recorded, not a fault: a *spend* written for a failed job after it ended, by direct ledger calls, is not offset (the sweep looks for open reservations only); `lib/jobs` cannot produce it. Mutants J9, J10. |
| N6 (low): after a wake, no shortfall shown and no discard while slots are full | **fixed** | Phase-2 FAULT test passes. Mutant J11. |
| Late-cost credential risk (phase-2 RISK) | **reduced** | A claim token (uuid) now exists; a write that carries a wrong token logs nothing. The token is optional, so a write without one is still checked by fence alone; the amount is now bounded by the stage's worst case. That bound contradicts REQ-TECH-47's words (fault F4). |
| F8k, M7d (mutants no test caught in phase 2) | see 6.3 (J17, J18) | |

## 3. The four failing phase-2 tests: stale or right?

The brief said four `jobs-verify2-*` tests were believed stale because REQ-TECH-26, 29, 45 and 47 were
amended. Checked against the current rows: none of those rows changed after phase 2
(`git log 8f18701..HEAD -- docs/REQUIREMENTS.md` touches only REQ-TECH-56…66). The four failed because
the code was fixed, and in one case because the test itself was wrong. Each was changed, with a comment
in the test saying why:

| Test | Why it failed | Code or test wrong against the current row? | Change |
|---|---|---|---|
| `jobs-verify2-owner` › "the owner CAN empty or delete from the jobs tables…" | It recorded fault N1 as accepted; the owner's TRUNCATE and DELETE are now refused | the test (it recorded a fault the fix removed). REQ-TECH-45, 48 want the refusal | Renamed "…can no longer empty…(N1 fixed)"; asserts 42501 for TRUNCATE jobs, TRUNCATE attempts, DELETE attempts, DELETE stages, DELETE jobs. It now seeds a real attempt first: the old version's `delete from job_attempts` matched no row, so it would have passed whatever the guard. |
| `jobs-verify2-grants` › "FAULT [current]…service_role can empty the jobs tables…" | Attack now refused (right), but it expected `open: 1` | the test: with the attack refused the job is alive, stuck past `RESERVATION_MAX_AGE`, so REQ-TECH-26 requires the reservation released and the job failed. The `open: 1` was never reached in phase 2 | Asserts refused, 0 open, the job `failed`/`stuck`. Renamed "(N1 fixed)…". |
| the same, [legacy] | as above | as above | as above |
| `jobs-verify2-sweep` › "RISK, recorded as it is…a cost of any size" | The fix bounds a late cost at the stage's worst case | neither, exactly: the test recorded behaviour, not a row. The *old* behaviour matched REQ-TECH-47's words; the new one does not (F4) | Now records the new behaviour (bounded at 30 credits, an alert carrying the reported figure; a wrong token logs nothing). The row's words are asserted by a new FAULT test in `jobs-verify3-fixes`, which fails. |

No test that reflects a current row was weakened.

## 4. Faults, most serious first

Each has a test that fails now. Run `npx vitest run tests/<file>`.

**F1 (medium). The cost report and the health report count a stage's cost above its reservation as
charged to the cap; it is ViralFarm's.** REQ-TECH-21: "the entry is written for the reserved amount only,
the excess is ViralFarm's cost". `settle()` writes the whole actual cost to the cost log as `borne_by =
'cap'`, and `costReport` and `health` split money by that column. Reproduction
(`ops-verify-costs`): an autopilot stage reserves 50 credits and costs 60. The ledger charges 50 (right).
`costReport` says charged to cap 600,000 millionths (60 credits) and ViralFarm bore 0; it should be
500,000 and 100,000. `health().providerCost` likewise: cap 600,000, ViralFarm 10,000 (should be 500,000
and 110,000). REQ-TECH-66 exists to set `PLAN_MONTHLY_CREDITS` from these figures; this error overstates
what caps carry and understates ViralFarm's cost exactly in the case (over-reservation) that matters for
pricing. The Implementer's own `req-tech-66` asserts the wrong figure (`chargedToCapMicros: 600_000` for
a 50-credit reservation) and passes. Against REQ-TECH-61, 66. Root cause sits in what the cost log can
say (REQ-TECH-24's "whether it was charged to a cap or borne by ViralFarm" has no "partly"); section 9.

**F2 (medium). The worker's log lines carry the failure's raw error text, credential and idea
included.** REQ-TECH-65: "Every log line the workers… write… No log line contains a credential, a
creator's idea text, or a provider's full reply." `lib/ops/log.ts` keeps these out, but the worker
(`lib/pipeline/worker.ts`) does not use it: it writes through `lib/pipeline/log.ts`'s `jsonLog`, and its
"stage failed" line carries `error: errorText(e)` (the error's message, up to 300 characters, no
credential check). Reproduction (`ops-verify-log-worker`, no Docker: the screen runner is replaced by one
that throws `provider replied 401 {"error":"invalid x-api-key sk-ant-api03-…","echo":"<idea>"}`): the
worker's line on standard output contains the key and the idea. The `req-tech-65` test passes because it
only exercises `createLogger`.

**F3 (low). A job's history shows nothing of its approval.** REQ-TECH-62 lists "every stage"; the
approval is one of a manual job's stages (REQ-PROD-49). `ops_private.job_history` has no event for it, and
the jobs table keeps no time for it, so between the timeline's finish and the scene-code claim the history
is silent about when (or whether) the creator approved. `ops-verify-watch` › "FAULT (low…)". This rests
on reading "every stage" as including the approval: see section 9.

**F4 (low, a row conflict). A late worker's cost above its stage's worst case is logged as the bound, not
as reported.** REQ-TECH-47: "The provider cost it reports is still written to the cost log"; REQ-TECH-24:
"Every provider call's actual cost". Commit d4fa331 writes `min(reported, reserved worst case)` and puts
the reported figure only in a `late_cost_over_worst_case` alert. A sound hardening against a forged
report, but not what the rows say; either the rows or the code must change (on-time finishes above the
reservation, by contrast, are logged in full). `jobs-verify3-fixes` › "FAULT (low, row conflict)…":
reported 450,000, logged 300,000.

**F5 (low). Settling a released key again writes another alert each time.** REQ-TECH-22: "settling…
twice with the same key changes nothing the second time". The cost is logged once (right), but each
repeat appends a `settle_after_release` alert: three identical settles, three alerts, and (with lib/ops)
three deliveries to the team. `ledger-verify3-settle` › "FAULT (low)…".

**F6 (low). By direct SQL, a job that never ran can be ended "done" without its stages' results.**
REQ-TECH-45: "any other change is refused… by the database, including a change made directly in SQL
that… ends a job without its stages' results". The discard of a job waiting for budget is a defined
move, but the database takes "waiting for budget" from the `blocked_*` columns, which nothing guards:
`update jobs set blocked_at = now(), blocked_shortfall_credits = 1, … where id = X;` then the discard
UPDATE, and a queued job at `screen` is `done`. `jobs-verify3-fixes` › "FAULT (low): by direct SQL…".
Server-side connections only (no API role can update jobs).

**Risks recorded as passing tests (not faults against a row's words):**

- The scheduler holds one pool connection per running task for its lock, and the tasks then need more
  from the same pool. With a pool of 3, the three real tasks each take one and wait for another for ever:
  nothing runs, the task timeout cannot record anything (its heartbeat needs a connection too), and no
  heartbeat is written (`ops-verify-watch` › "RISK…"). The code's comment says the pool needs room; nothing
  checks it. Health (on its own pool) would flag every task overdue after twice its interval. A start-up
  check (pool size at least 2 × tasks + 1, or a dedicated client for the locks) would close it.
- A job can be put to `running` by direct SQL with no attempt recorded; attempts are counted only by
  `claimNextStage` (REQ-TECH-48 does not ask the database to enforce it).
- A spend written for an ended failed job by direct ledger calls is not offset by the sweep (N5's fix
  looks at open reservations only). Not reachable through `lib/jobs`.
- Alert delivery stops at the first failure, oldest first: one alert the address always refuses (for
  example a 4xx for that one body) holds back every later alert for ever. The bodies are fixed sentences,
  so this needs an odd receiver; the health report shows the oldest undelivered alert.
- The worst-case figure is computed inside the claim's transaction (documented). A hook that never
  resolves holds that job's row and its creator's row, so that creator's other claims wait.

## 5. What each requirement row says, against the code (ops, first verification)

- REQ-TECH-61: every listed figure is present and computed in one read-only snapshot. Failure share
  counts discards and refusals among "ended"; provider cost is the cost log's rows written in the current
  UTC month. Fault F1 in the cost split. Implementer test gap: whether a *younger* reservation is left out
  was not tested (mutant O5 survived); `ops-verify-watch` now tests it.
- REQ-TECH-62: events from every listed table, merged by time and a per-transaction rank; team only
  (function in `ops_private`, no grant; checked under both default sets). Fault F3. Order within one
  transaction is by a fixed rank, not by write order (for a settle the cost row ranks before the ledger
  entry and the reservation's close after the attempt's end); all share one `now()`, so the row's "in the
  order they happened" is met at the database's resolution.
- REQ-TECH-63: posted oldest first, at least once, retried after a back-off, recorded delivered only on a
  2xx (also enforced by a CHECK and an append-only table), no redirect followed, no address: nothing sent
  and the health report flags it. Body carries no `detail`. Passing; the blocking risk above.
- REQ-TECH-64: one scheduler, per-task intervals, heartbeats with counts, a lock per task, a timeout,
  overdue flag at twice the interval. Note: "overdue" is judged from the last *successful* run, so a task
  that runs and fails every time is flagged; the row says "has not run". Stricter than the row; I count it
  as meeting it. Pool risk above.
- REQ-TECH-65: `createLogger` meets the row; the worker does not use it (F2). The control plane writes no
  log lines today (`lib/pipeline/control.ts` has none), so nothing to check there.
- REQ-TECH-66: per stage and totals, for a job and a period, micros and credits, refunds shown. Fault F1.
  Implementer test gaps closed in `ops-verify-costs` (mutants O40, O44).

## 6. Mutation

Runner: `tmp/phase3/mutate.mjs` with `tmp/phase3/mutants.mjs` (git-ignored). Each mutant is a copy of
`lib/`, `supabase/`, `tests/helpers`, `tests/sql` and the chosen tests, one edit, run with vitest there, two
at once. "Caught" means a test failed that passes on the unmutated copy (the `*-none` control mutant
survived in each set, as it must). Known FAULT tests are excluded from "caught".

### 6.1 lib/ops against the Implementer's six files only (45 mutants)

Command: `PAR=2 node tmp/phase3/mutate.mjs ops`. Caught by the Implementer's tests: 40 of 45.

| Caught by | Mutants |
|---|---|
| `req-tech-61` | O1 a state not counted, O2 oldest queued taken newest, O3 run-out leases missed, O4 waiting jobs not listed, O6 mismatches hidden, O8 the day window an hour, O9 cost split swapped, O10 overdue at 1× the interval (also `64`) |
| `req-tech-62` | O13 alerts left out of the history, O14b the per-transaction rank dropped, O15 history callable by API roles, O45 spend entries left out |
| `req-tech-63` | O7 every alert counted undelivered (also 61, 64), O12 no "not configured" flag, O16 a 3xx counted delivered, O17 no stop at a failure, O18 no back-off, O19 no delivery lock, O20 alert detail in the body, O21 redirects followed, O22 the 2xx CHECK dropped, O23 a second success recordable, O24 attempts rewritable, O26 attempt number constant |
| `req-tech-64` | O11 overdue judged from any run, O27 a failing task writes no heartbeat, O28 no task lock, O29 interval ignored, O30 no timeout, O31 a credential kept in the heartbeat error, O32 text kept in the summary, O33 heartbeats rewritable, O42 the sweep task does nothing, O43 the lease task does nothing |
| `req-tech-65` | O34 any field logged, O35 no redaction, O36 an error's message logged, O37 message not cut |
| `req-tech-66` | O38 refunds ignored, O39 ledger rows not filtered by scope, O41 "largest" takes the smallest |
| several | O25 grants to anon/authenticated on the ops tables |

**Survived the Implementer's tests:** O5 (old-reservation threshold ignored: every open reservation
listed), O40 (discarded jobs counted as finished in a period), O44 (credits as a sum of rounded parts).
Two mutants (O14, and the first O14b) did not apply as meant: the runner's `String.replace` turned `$$`
into `$` and broke the migration, so every file failed. Those two are not counted; the runner now
replaces literally and O14b was re-run (6.2).

### 6.2 The three survivors and one broken mutant, re-run with my ops-verify files added

Command: `node tmp/phase3/mutate.mjs opsv` (the six `req-tech-6x` files plus `ops-verify-costs` and
`ops-verify-watch`, known FAULT tests excluded).

| Mutant | Caught by |
|---|---|
| O5 old-reservation threshold ignored | `ops-verify-watch` (new test) |
| O40 discarded jobs counted as finished | `ops-verify-costs` (new test) |
| O44 credits summed after rounding | `ops-verify-costs` (new test) |
| O14b history without the per-transaction rank (re-made, literal replacement) | `req-tech-62` |

Every lib/ops mutant is now caught.

### 6.3 The ledger and jobs fixes (all ledger and jobs tests, builder and Verifier)

Command: `PAR=2 node tmp/phase3/mutate.mjs fix` (every ledger and jobs file, builder and Verifier, my
three new files included; known FAULT tests excluded), then `fix2` for J14 and a re-made J15.

| Mutant | Caught by |
|---|---|
| L1 test-clock marker ignored | `req-tech-27`, `ledger-verify2-replay` |
| L2 marker's ownership not checked | `req-tech-27` |
| L3 a second real run not logged | `req-tech-24`, `ledger-verify2-replay`, `ledger-verify3-settle` |
| L4 `runReserved` calls share one call id | `ledger-verify2-replay` |
| L5 no unique index on (key, call id) | `req-tech-24`, `ledger-verify3-settle` |
| L6 a second run logged as the cap's | `req-tech-24`, `ledger-verify2-replay`, `ledger-verify3-settle` |
| J1 attempts deletable | `req-tech-45`, `jobs-verify2-owner` (rewritten) |
| J2 service_role keeps Supabase's defaults on the jobs tables | `req-tech-45`, `jobs-verify2-grants` |
| J3 jobs sequences not revoked | `req-tech-45`, `jobs-verify2-grants` |
| J4 a bad worst case throws out of the claim | `req-tech-49`, `jobs-verify2-waiting`, `jobs-verify3-fixes` |
| J5 the worst case not validated | **survived: equivalent** (the ledger refuses the same values, and the claim catches its LedgerError / RangeError as the same `no_worst_case`) |
| J6 no inherited root timeline | `req-tech-45`, `jobs-verify2-revisions`, `jobs-verify3-fixes` |
| J7 database does not check a revision's flow | `jobs-verify3-fixes` only |
| J8 code does not check a revision's flow | `req-tech-45` |
| J9 ended jobs' holds not released | `req-tech-45`, `jobs-verify2-sweep`, `jobs-verify3-fixes` |
| J10 an ended failed job's spend not offset | `req-tech-45` |
| J11 a wake only when the job fits | `req-tech-55`, `jobs-verify2-waiting`, `jobs-verify2-fuzz` |
| J13 late cost not bounded | `jobs-verify2-sweep` (rewritten RISK test; my FAULT test F4 passes under it, as it should) |
| J14 token not checked on a live finish/fail | **survived every existing test**; caught by `jobs-verify3-fixes` (new token test) |
| J15 token not checked on renew | the first version broke the query (an untyped parameter), not counted; re-made J15b caught by `jobs-verify3-fixes` |
| J16 token not checked on a late cost | `jobs-verify2-sweep` |
| J17 a stage finished while the job is not running it (phase 2's uncaught F8k) | `req-tech-45` |
| J18 `queued -> refused` allowed (phase 2's uncaught M7d) | `req-tech-45` |

## 7. My tests

| File | What it attacks | Fails now |
|---|---|---|
| `tests/ledger-verify3-settle.spec.ts` | settle with call identities raced (6 seeds × 16 at once); repeated settles of a released key | F5 |
| `tests/jobs-verify3-fixes.spec.ts` | revisions four deep, both flows; revision flow inserted directly; seven bad worst-case figures; ended jobs holding budget; direct-SQL routes around the move rules; a late cost above the worst case; a wrong claim token on a live lease | F6, F4 |
| `tests/ops-verify-costs.spec.ts` | money split against the ledger; credits converted once; discarded jobs not "finished" | F1 (two tests) |
| `tests/ops-verify-log-worker.spec.ts` | the worker's own log lines, without Docker | F2 |
| `tests/ops-verify-watch.spec.ts` | old-reservation threshold both ways; approval in the history; scheduler on a small pool | F3 |

Changed: `tests/jobs-verify2-owner.spec.ts`, `tests/jobs-verify2-grants.spec.ts`,
`tests/jobs-verify2-sweep.spec.ts` (section 3).

## 8. Final run

```
npx vitest run <64 files: the 59 of section 1 plus my five new ones>
 Test Files  5 failed | 59 passed (64)
      Tests  7 failed | 401 passed (408)
```

The seven failures are exactly my FAULT tests (F1 twice, F2, F3, F4, F5, F6). Every Implementer test and
every phase-1 and phase-2 Verifier test passes. `node tools/check-rtm.js`: "All 132 live requirements
have an RTM row" (run after the RTM update).

## 9. Requirement rows that are wrong or ambiguous

- **REQ-TECH-24** records "whether it was charged to a cap or borne by ViralFarm" per call, but REQ-TECH-21
  makes one call partly charged and partly ViralFarm's. Either the cost log gets a charged amount per row,
  or the reports must derive the split from the ledger. F1 follows from this.
- **REQ-TECH-47 / 24 against commit d4fa331**: decide whether a late report is logged as reported (the
  rows) or bounded by the stage's worst case (the code). F4.
- **REQ-TECH-62** "every stage": whether the approval (a stage in REQ-PROD-49's list, not run by a worker)
  and waiting for budget (REQ-TECH-55) belong in the history. I read the approval as included (F3).
- **REQ-TECH-61** "the share of jobs that failed": the code's denominator is every job that ended
  (done, discarded, failed, refused). A discard or a refusal is not a failure; whether they count in the
  denominator is not said.
- **REQ-TECH-64** "has not run": the code flags a task whose runs all fail; the row could say "has not run
  successfully".
- **REQ-TECH-45**'s database clause cannot be fully met for the discard of a waiting job without a record
  of the refusal behind the mark (F6); the row may want to say which conditions the database itself checks.

## 10. Verdicts

| REQ-ID | Verdict | Evidence |
|---|---|---|
| `REQ-TECH-15` | passing | `req-tech-15` re-run; mutants from phases 1 and 2 caught |
| `REQ-TECH-16` | passing | `req-tech-16` re-run; owner and service_role refused |
| `REQ-TECH-17` | passing | re-run |
| `REQ-TECH-18` | passing | re-run |
| `REQ-TECH-19` | passing | re-run serially and under two mutants at once |
| `REQ-TECH-20` | passing | re-run |
| `REQ-TECH-21` | passing | re-run; the ledger charges the reserved amount and alerts. (The reports' misreading of it is F1, counted against 61 and 66.) |
| `REQ-TECH-22` | **failing** | F5: a repeated settle of a released key writes another alert |
| `REQ-TECH-23` | passing | re-run |
| `REQ-TECH-24` | **failing** | F4: a late cost above the worst case is logged as the bound, not as the actual reported cost; and section 9 (no way to say "partly charged") |
| `REQ-TECH-25` | passing | re-run; a stray spend after the end by direct ledger calls recorded as a RISK only |
| `REQ-TECH-26` | passing (was failing) | N5 and N1 fixed; jobs-verify2 tests and mine pass; J9 caught |
| `REQ-TECH-27` | passing | N7 fixed; L1, L2 caught |
| `REQ-TECH-28` | passing | re-run |
| `REQ-TECH-29` | passing | re-run |
| `REQ-TECH-30` | passing | re-run; ops tables also closed to API roles under both default sets (O25 caught) |
| `REQ-TECH-45` | **failing** | N1 and N4 fixed; F6: by direct SQL a never-run job is ended done through a hand-set "waiting for budget" mark |
| `REQ-TECH-46` | passing | re-run; token checked on renew (J15b caught) |
| `REQ-TECH-47` | **failing** | F4: the row says the reported cost is written; the code writes a bound (a row conflict to decide) |
| `REQ-TECH-48` | passing (was failing) | N1 fixed (attempts cannot be deleted; stage attempted exactly 3 times under legacy defaults). RISK: running by direct SQL without an attempt |
| `REQ-TECH-49` | passing (was failing) | N2 fixed; seven bad figures each fail one job only; J4 caught |
| `REQ-TECH-50` | passing | re-run |
| `REQ-TECH-51` | passing | re-run |
| `REQ-TECH-55` | passing (was failing) | N6 fixed; J11 caught |
| `REQ-PROD-49` | passing | re-run |
| `REQ-PROD-50` | passing (was failing) | N1 fixed |
| `REQ-PROD-56` | passing (was failing) | N2 fixed |
| `REQ-TECH-61` | **failing** | F1: provider-cost split counts the excess over a reservation as charged to caps |
| `REQ-TECH-62` | **failing** | F3 (low, on my reading of "every stage"): no approval event |
| `REQ-TECH-63` | passing | `req-tech-63` re-run; 13 mutants caught; blocking-alert risk recorded |
| `REQ-TECH-64` | passing | `req-tech-64` re-run; 12 mutants caught; small-pool risk recorded |
| `REQ-TECH-65` | **failing** | F2: the worker's log lines carry raw error text with a credential and the idea |
| `REQ-TECH-66` | **failing** | F1: excess over a reservation reported as charged to the cap, not ViralFarm's |

Counts (33 rows): 25 passing, 8 failing (REQ-TECH-22, 24, 45, 47, 61, 62, 65, 66), 0 not provable.

## 11. What I did not check

- Supabase itself: plain Postgres 17 with the shim and the two default-privilege files only.
- Real webhook receivers (only a local HTTP server); real Supabase Cron or a long-running scheduler
  process; real wall-clock month turns (the ledger's test clock was used).
- REQ-TECH-65 for the control plane: it writes no log lines yet. The worker's other log lines (the
  stage runners' own, through `ctx.log`) were not traced one by one; F2 shows the shape is not policed.
- Performance at volume; the scheduler under a real clock for long periods.
- I did not re-judge the earlier flaky ledger tests' cause (connection limit), only that they pass now.
- REQ-PROD-44 and 45 were run (they pass) but are not in this brief, so their RTM rows were not touched.
