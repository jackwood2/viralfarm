# Verification, phase 4: the ledger, jobs and ops fixes (9c60f81) and the agent gate fixes (17f5a73), 2026-12-04

Role: Verifier (`docs/ORCHESTRATION.md`, role 3). Under review, against the CURRENT rows of `docs/REQUIREMENTS.md`
(REQ-TECH-24, 47 and 62 as amended by f446232 after phase 3):

- **A.** Commit 9c60f81: `lib/ledger`, `lib/jobs`, `lib/ops` and three migrations
  (`supabase/migrations/20261204040000_cost_log_split.sql`, `…040100_jobs_guards_and_events.sql`,
  `…040200_job_history_events.sql`). Claims: phase-3 faults F1, F3, F4, F5, F6 fixed, and four risks closed
  (a job running without an attempt; the scheduler on a small pool; one alert blocking the rest; a spend written
  after a failed job ended).
- **B.** Commit 17f5a73: `lib/agent`. Claims: P1 to P6 fixed; I1 (images), I3 (the gate's round ceiling), I4 (request
  ids) added.

Phase-3 reports: `ledger-jobs-ops-phase3-2026-12-04.md`, `agent-phase3-2026-12-04.md`.

Database only, on the local Postgres 17 (port 54329), plain and with the two Supabase default-privilege files. No
Docker job container was started and no Docker-using test was run (`req-tech-12`, `31`–`44`, `56`–`60`, `render-*`,
`host-*`, `engine-*`, `pipeline-*`, `ops-verify-log-worker`). No provider was called. No product code was changed:
every mutant ran on a copy under `tmp/phase4/mut/` (git-ignored). No commit, no push, no `npm install`.

## 1. Re-runs before any change

The 69 files of these areas (every `req-tech-15`…`30`, `45`…`55`, `61`…`66`, `req-prod-44`, `45`, `49`, `50`, `56`, and
every `ledger-verify*`, `jobs-verify*`, `ops-verify*` but `ops-verify-log-worker`, `agent-verify*`), serially:

```
npx vitest run <69 files>
 Test Files  3 failed | 66 passed (69)
      Tests  5 failed | 509 passed (514)
```

The five failures were exactly the five the brief named (section 3). Every phase-3 FAULT test now passes except the
F4 one, which asserts the old wording of REQ-TECH-47: F1 (`ops-verify-costs`, both), F3 (`ops-verify-watch`), F5
(`ledger-verify3-settle`), F6 as phase 3 wrote it (`jobs-verify3-fixes`, a mark at `screen`), and P2 to P6
(`agent-verify2-*`). Every Implementer test passes.

## 2. Claims checked

### A. Ledger, jobs, ops

| Claim (9c60f81) | How checked | Result |
|---|---|---|
| F1: a cost-log row records the part charged and the part ViralFarm bore; the reports split on it | Constraints attacked by direct insert; a 4-seed × 60-operation fuzz of settles (costs below, at, just above and far above the reservation, repeats, second runs, released keys) and 5 seeds × 16 settles at once on one key, each `cap` row checked against the ledger's own spend entry and reservation (`ledger-verify4-split`); the back-fill run on a database built to `…030000` with rows under, at and over the reservation, a later-offset spend, rows with no key; the cost report of a failed job (refund = what was charged); the health report with an over-reservation and a second run (`ops-verify2-watch`) | **Holds.** Every `cap` row: charged = min(cost, reserved micros), the spend = charged in credits rounded up, parts add up, one `cap` row per key, `viralfarm` rows charge 0. The back-fill gives what settle recorded at the time. |
| F3: each approval, discard and wait for budget is in the history | Implementer's `req-tech-62`; append-only attacked (`jobs-verify4-events`) | **Holds**, but the table can be forged into by service_role (fault G2) |
| F4: a late cost is logged at the stage's stored worst case | Rewritten phase-3 test; the bound taken from the FIRST claim's figure in micros, not rounded to credits, logged once for three reports (`jobs-verify4-guards`) | **Holds for charged stages. Not for screening** (fault G3) |
| F5: a repeated settle of a released key changes nothing | Phase-3 FAULT test passes; mutants L2, L3 | **Holds** |
| F6: the database guards the wait-for-budget mark | Hand-made marks at screen, at a stage holding a reservation, asking no more than is left, with a shortfall larger than real: all refused. A hand-made mark at a charged stage asking more than the cap has left: accepted, and the job is then discarded `done` (`jobs-verify4-guards`). 2 seeds of 6 workers on tight caps while caps are raised and lowered: no error escapes a claim, no job stays marked for credits that fit after a wake | **Narrowed, not closed** (fault G1). The migration's header admits the residual. |
| Risk: a job running without an attempt | Every ordering inside one transaction (end the attempt alone; with another job change after; `set constraints all immediate`; requeue then end; hand-made running with an attempt of another fence, an ended attempt, the right one; a stage moved on while running) and a concurrent stress (3 seeds × 8 workers + 2 sweepers, 24 jobs, finish/fail/stall, lease expiry, the stuck-job sweep) | **Closed.** No ordering commits a running job without its open attempt; a hand-made running job with its own open attempt commits and that attempt counts. No deadlock and no error from the triggers under the stress; every running job had its open attempt; no stage over 3 attempts; stored totals equal the ledger's sums. |
| Risk: the scheduler on a small pool | Refused at 3 and at 7; at exactly 8 the three real tasks run and record; at 8 with two tasks hung on an exclusively locked `jobs` table: both time out and are recorded, delivery runs each tick, the hung ones are not restarted while in flight, and once the lock goes all three run again (`ops-verify2-watch`) | **Closed** for the scheduler's own pool (the check cannot count other users of a shared pool, as its comment says) |
| Risk: one alert blocking the rest | Set-aside after `ALERT_BLOCKING_ATTEMPTS`, order kept among alerts not set aside, a set-aside alert delivered once the address takes it, passed over only while in back-off | **Closed for one alert; comes back for a batch** (fault G4) |
| Risk: an unoffset spend after a failed job ended | 2 rounds × 6 sweeps at once on a job with 3 stray spends: each offset exactly once (the unique index on `offsets_entry_id` and the job's row lock), one alert, counters equal to the ledger; a sweep racing a settle (5 times): zero after one more sweep; a done job's later spend kept, a refused job's offset | **Closed.** No double offset. |
| `createEventLog` (for lib/pipeline) | A failure event carrying a key, a provider reply and the idea in `error`, extra fields, the message, an Error's message; a bad level and component | **Holds** for what it is given (the idea in a plain sentence cannot be detected; its comment says so). Whether lib/pipeline's worker now writes through lib/ops was not judged here (section 7). |

### B. The agent gate

| Claim (17f5a73) | How checked | Result |
|---|---|---|
| P1: calls are held on admission | The phase-3 test, rewritten (section 3). A 1,500-run seeded property over every model and tier in the table (Fable 5.2, Opus 5.5, Sonnet 5.5, Haiku 5.5 short and long, Haiku forced long), ceilings up to 250,000, margins 0 to 300% plus 0 to 3,000 tokens, calls in parallel groups ending in every way (reply, send error, unreadable usage, control-plane refusal, control plane throwing, a count as low as the margin allows). An abort with calls in flight, one waiting on the control plane, one counting, on every model | **Holds.** After every run the private holds are zero, `tokensLeft = ceiling − used`, every sent call is recorded, money never passed the reservation (196 runs had a count mismatch). Every release path (refusal, throw, abort before and during the send, reply, unreadable usage, count mismatch) releases once; the release closure is idempotent; there is no `await` between the checks and the hold. |
| P2: the count is an estimate; a margin | Margin arithmetic at 0, 1, 50, 98,039, 98,040, a fixed part, the safe-integer edge; Haiku at ceiling 100,000 (98,039 admitted short, 98,040 refused at the ceiling, never sent) and 200,000 (counted 98,040, billed 100,001 at the long tier: count_mismatch, money inside the reservation); a fixed margin with no slack (output limit taken from the bound) | **Holds within the margin.** The margin itself (2%) is a guess without evidence (row note) |
| The "slack" proof in budget.ts's header | Read step by step; the property above; a check that every row in `PRICE_TABLE_FROM_EVIDENCE` has its dearest prompt rate at most 0.4 of its output rate (all five rows: exactly 0.4, the 1-hour write) | **Right.** Correctness does not even depend on the 0.4 figure: where the reservation's price for the count does not cover the bound, the gate charges the bound. The proof's stated limits are real (a count worse than the margin; the token ceiling passed by the under-count of a mismatched call). |
| P3: unreadable usage recorded at the worst case | Phase-3 test; 19 malformed usages to `readReportedUsage` | **Holds for unreadable values; not for a reply that throws when read or a usage whose cost is past a safe integer** (fault G6) |
| P4: errors come back as failures | Phase-3 test; mutant B30 | **Holds in the stand-in's `run()`; the gate itself can still throw** (G6) and can hang (G5) |
| P5: resume validated | 19 malformed states (shape, extra keys, version, runner, stage, model, `roundsPlayed` −1, 1.5, "1", 3 of 2, 1e300, NaN, `__proto__`) | **Holds** for shape. A well-formed state is trusted as to how much was done (RISK; no integrity check, the money is unaffected) |
| P6: timeline totals in whole microseconds | Phase-3 tests; 8.3 + 32.2 + 19.5 = 60 and 4.1 + 8.2 + 2.7 = 15 (exact in tenths, not as float micros) accepted at the bounds | **Holds.** Sub-microsecond excesses are accepted (RISK, negligible) |
| I1: images | base64 only, four media types, user messages only, well-formed base64, no `url`/`file` source, a document refused, 8 MB of base64 accepted (it is counted) | **Holds for `image` blocks; a `tool_result`'s content is not checked at all** (fault G7) |
| I3: the gate enforces the round ceiling | A runner that ignores `beginRound`'s answer is stopped by the gate; a runner that never marks a round makes 25 calls in "round 1" with `maxRounds` 1 | **Holds when the runner marks rounds** (RISK otherwise; the token ceiling still bounds the money) |
| I4: request ids recorded | Mutant B29 | Holds |

## 3. Stale Verifier tests: judged and rewritten

Each was judged against the current row; each rewrite carries a comment saying why. No test that reflects a current
row was weakened.

| Test | Was | Judgement | Now |
|---|---|---|---|
| `jobs-verify3-fixes` › "FAULT (low, row conflict): a late worker's reported cost…" | asserted the cost logged as reported (450,000) | **Stale.** REQ-TECH-47 was amended (f446232): written "at no more than the stage's worst-case cost; a reported figure above that is written at the worst case and an alert carries the figure reported". The Implementer is right | Asserts the amended row: logged at usd(30) (the first claim's worst case), charged 0, ViralFarm's 300,000, one `late_cost_over_worst_case` alert carrying 450,000 |
| `jobs-verify3-fixes` › "RISK: a spend written for a failed job after it ended… stays" | asserted 9 credits stay | **Stale.** It recorded behaviour, and the behaviour was against REQ-TECH-25 ("After it, the job contributes zero") | Asserts the row: 0 after the sweep, one alert, a second sweep changes nothing |
| `jobs-verify3-fixes` › "RISK: a job can be put to running by hand with no attempt" | asserted `accepted` | **Stale.** The new deferred trigger refuses it, which REQ-TECH-48 wants | Asserts 23514 and the job still queued |
| `ops-verify-watch` › "RISK…with a pool of 3…nothing runs" | asserted the scheduler hangs and writes nothing | **Stale.** REQ-TECH-64 wants every run recorded; the refusal at start-up is what the row needs | Asserts refusal at 3 and at 7, and at 8 all three real tasks run and record |
| `agent-verify2-gate.spec.ts` line ~53, the P1 test's first assertion | `toEqual([9_000, 9_000])` | **I agree with the Implementer: the assertion encoded the fault** (each concurrent call given everything left); it could only pass while P1 was present. The test's two bound assertions (tokens ≤ ceiling, spent ≤ reservation), which state REQ-TECH-53, were kept unchanged | Asserts only the first call is sent, with 9,000, the second is not sent; renamed "(was FAULT P1, fixed in 17f5a73)" |

## 4. Faults, most serious first

Each has a test that fails now, titled FAULT. Run `npx vitest run tests/<file>`.

**G1 (low; REQ-TECH-45). F6 narrowed, not closed: by direct SQL a job that never waited is ended `done` without its
stages' results.** The guard checks the mark against the ledger's counters, but the credits asked for are the writer's
own figure (the database keeps no worst case for a stage not yet claimed). Reproduction
(`jobs-verify4-guards` › "FAULT (low, F6 narrowed…)"): a job past screening, cap 1,000 credits, nothing reserved;
`update jobs set blocked_at = now(), blocked_shortfall_credits = 1, blocked_cap_credits = 1000,
blocked_requested_credits = 1001, blocked_period = <this month> where id = X` is accepted; `discardWaitingJob` then
ends it `done` with only the screening result. Server-side connections only (no API role can update jobs); the
migration's header admits it. Closing it needs the refusal itself on record (for example the ledger writing a row for
a refused reservation, which the guard checks), or REQ-TECH-45 saying the database does not check a wait's figure.

**G2 (low; the migration's own guarantee, REQ-TECH-62's history).** `job_events` "written only by the trigger on
jobs (a direct insert is refused)" is not true for service_role. The guard accepts any insert at
`pg_trigger_depth() >= 2`; service_role may create a temporary table, a function in `pg_temp` and a trigger on that
table (PUBLIC holds TEMPORARY on a Postgres database by default), so its own trigger inserts at depth 2. Reproduction
(`jobs-verify4-events` › "FAULT [plain|legacy|current] (low)…"): an `approved` event a year in the past with a
forged timeline reference, inserted as service_role, under all three set-ups; `jobHistory` shows it. Direct inserts,
CTEs, DO blocks, updates, deletes and truncates are refused for the owner and service_role; anon and authenticated hold
nothing. Severity is low because service_role already holds INSERT on `ledger_entries`, `cost_log` and `alerts`, which
the history also shows. A fix: revoke INSERT from service_role and make the event trigger's function the only writer
(a SECURITY DEFINER function owned by the table owner, which the repo's "no SECURITY DEFINER" test would need to
allow), or drop the claim.

**G3 (low; REQ-TECH-47 as amended).** A late worker's cost at the **screen** stage is written as reported, with no
bound and no alert. The amendment's reason: "a worker that has lost its claim must not be able to write an unbounded
cost". Screening is never reserved (REQ-PROD-53), so no worst case is kept for it (the migration forbids one on the
screen stage). Reproduction (`jobs-verify4-guards` › "FAULT (low): a late worker at the screen stage…"): a late
screening worker reports 10,000,000,000,000 millionths ($10 million): logged in full, no alert. The Implementer
reported it as a gap in the row. Either the row excludes screening explicitly, or screening's worst case (it is an
agent stage with ceilings, REQ-TECH-53) is kept and used as the bound.

**G4 (low; REQ-TECH-63).** With `ALERT_DELIVERY_BATCH` alerts set aside at the head of the queue, an alert written
after them is never delivered. A run reads only the oldest batch of undelivered alerts and passes over set-aside ones in
back-off, so a batch made only of set-aside alerts never reaches the rest. Reproduction (`ops-verify2-watch` ›
"FAULT (low)…"): default batch 50, `ALERT_BLOCKING_ATTEMPTS` 1, 50 alerts the address refuses (422), then one it
accepts: not delivered after a simulated day of runs, one a minute. This is the phase-3 blocking risk again, for a
batch instead of one alert (an address that refuses every alert of one kind would do it). A fix: select past set-aside
alerts still in back-off in SQL, or page through the queue.

**G5 (low; REQ-TECH-52, "must honour signal").** The gate races the count and the send against the run's signal, but
not the control plane's `beforePaidCall`: a check that never answers keeps the gate waiting after the abort, with the
call's share still held. Reproduction (`agent-verify3-gate` › "FAULT (low): an abort while the control plane's check…"):
still waiting 1 s after the abort.

**G6 (low; REQ-TECH-53, P3's class).** A reply that throws when read (a `usage` getter that throws), or a usage whose
cost does not fit a safe integer of micros (`outputTokens` 10^15 on Sonnet: readable, but `ceilMicros` throws), makes
the gate throw after it released the hold: the sent call is in neither `calls` nor the money, against budget.ts's
"Every error after step 2 is returned as a failure outcome, never thrown". The stand-in's `run()` catches the throw, so
a run still ends in `failure`, but the billed call is missing from it. Reproduction (`agent-verify3-gate` › "FAULT
(low): a reply that throws when read…"). A fix: read the reply inside a try, and on any error record the call at its
worst case.

**G7 (low; REQ-TECH-53).** `assertBoundableRequest` does not check a `tool_result`'s `content` (typed `string`): a list
of blocks of any shape passes, including an image with a `url` source and a document, the two things the image rule
refuses because they cannot be counted. request.ts says the check refuses "any other field at any level". Reproduction
(`agent-verify3-gate` › "FAULT (low): a tool_result whose content is a list of blocks…"). The count would most likely
fail for a `url` source and nothing would be sent, but that is the provider's behaviour, not the gate's check.

**Risks recorded as passing tests (no row's words broken):**

- A call refused because another call in flight holds the rest is told `ceiling_reached: tokens`; the first call is
  given every token left, so a runner that fans out ends "at the ceiling" with most of its budget unused
  (`agent-verify3-gate` › "RISK: a call refused because another call in flight…": 1,050 of 10,000 tokens used). Money
  is safe; the outcome misleads and fan-out is effectively impossible. A per-call output cap, or a distinct outcome
  ("busy"), would fix the reading.
- The round ceiling binds only a runner that marks rounds (I3 partly closed).
- Resume state is validated for shape, not integrity.
- Timeline lengths are compared after rounding each to the microsecond: 0.4 µs over the maximum passes.
- A log message is cut to 200 characters before the credential check, so a key that starts near character 190 can
  leave its first few characters in the line (not new in this commit; `createLogger` and `createEventLog` both).

## 5. What each row says, against the code (verdicts)

| REQ-ID | Verdict | Evidence |
|---|---|---|
| `REQ-TECH-15` | passing | re-run |
| `REQ-TECH-16` | passing | re-run; cost log append-only after the migration (the fill switched its trigger off only inside the migration's transaction; the trigger is enabled after) |
| `REQ-TECH-17` | passing | re-run |
| `REQ-TECH-18` | passing | re-run |
| `REQ-TECH-19` | passing | re-run |
| `REQ-TECH-20` | passing | re-run; split fuzz: spend = charged micros in credits rounded up, every row |
| `REQ-TECH-21` | passing | re-run; the excess is ViralFarm's on the same row (split fuzz, cost report) |
| `REQ-TECH-22` | passing (was failing) | F5 fixed: phase-3 FAULT test passes; mutants L2, L3 caught |
| `REQ-TECH-23` | passing | re-run |
| `REQ-TECH-24` | passing (was failing) | F1 fixed: per-row split, constraints, back-fill, reports (section 2); F4's conflict settled by amending 47 (but see section 6 on 24's "actual cost") |
| `REQ-TECH-25` | passing | re-run; the sweep now also offsets a later spend (no double offset under 6 sweeps at once) |
| `REQ-TECH-26` | passing | re-run |
| `REQ-TECH-27` | passing | re-run |
| `REQ-TECH-28` | passing | re-run; counters equal the ledger's sums after both stresses |
| `REQ-TECH-29` | passing | re-run |
| `REQ-TECH-30` | passing | re-run |
| `REQ-TECH-45` | **failing** | G1: by direct SQL a job that never waited is marked waiting and discarded `done` |
| `REQ-TECH-46` | passing | re-run; the stress |
| `REQ-TECH-47` | **failing** | Charged stages meet the amended row (rewritten test, first-claim bound in micros, once per attempt). G3: screening's late cost unbounded |
| `REQ-TECH-48` | passing | re-run; the deferred triggers under every ordering and the stress |
| `REQ-TECH-49` | passing | re-run; the stresses |
| `REQ-TECH-50` | passing | re-run; approval time and event written by the approval only |
| `REQ-TECH-51` | passing | re-run |
| `REQ-TECH-52` | **failing** | The real Claude runner does not exist (the row names two implementations); G5 (the gate waits on a hung control plane after an abort); G6 (the gate can throw) |
| `REQ-TECH-53` | **failing** | P1, P2 fixed (property, 1,500 runs), but: the margin is an unevidenced third-party figure (the bound rests on it; `docs/DECISIONS-PENDING.md` 61); G6 (a billed call can go unrecorded); G7 (the request check misses tool_result content) |
| `REQ-TECH-54` | passing (was failing) | P6 fixed; float-hostile sums accepted at both bounds; mutant B28 caught |
| `REQ-TECH-55` | passing | re-run; the tight-cap stress reached the wait path in both seeds (10 waits each) |
| `REQ-TECH-61` | passing (was failing) | F1 fixed in the health report (over-reservation and a second run: 50 charged, 17 ViralFarm's) |
| `REQ-TECH-62` | passing (was failing) | F3 fixed (the row now names approvals, discards and waits). G2 is a fault against the migration's claim of trigger-only writes, not against the row under the current trust model (service_role can already insert the ledger and cost rows the history shows) |
| `REQ-TECH-63` | **failing** (was passing) | G4: an alert behind a full batch of set-aside alerts is never delivered |
| `REQ-TECH-64` | passing | pool refusal at 3 and 7; at 8, hung tasks time out and are recorded, the others go on |
| `REQ-TECH-65` | not judged; status left as it was | F2 lives in lib/pipeline's worker and its test (`ops-verify-log-worker`) is on the Docker Verifier's list. `createEventLog` holds (section 2) |
| `REQ-TECH-66` | passing (was failing) | F1 fixed: a failed job's refund is what was charged (50 of a 60-credit call), net ViralFarm 60 |
| `REQ-PROD-44` | passing (unchanged) | `req-prod-44` re-run. The row's formula ("input tokens plus `max_tokens` at the provider's rates") is still short of what the code reserves (phase 3); now also the token count's margin |
| `REQ-PROD-48` | planned (unchanged) | No `tests/req-prod-48.spec.*`. The gate enforces the token ceiling and, for a runner that marks rounds, the round ceiling |

Counts (35 rows): 28 passing, 6 failing (REQ-TECH-45, 47, 52, 53, 63 judged here; REQ-TECH-65 left as it was, not
judged), 1 planned (REQ-PROD-48). Changed in `RTM.md`: 22, 24, 54, 61, 62, 66 to passing; 63 to failing; 45, 47, 52,
53 now point at this report.

## 6. Rows that are wrong or ambiguous

- **REQ-TECH-24 against 47.** 24 says "every provider call's actual cost … is written"; 47 (amended) writes a late
  worker's report at no more than the worst case. 47 is the narrower row and the code follows it; 24 should say
  "except a late worker's report above its stage's worst case (REQ-TECH-47)".
- **REQ-TECH-47** names "the stage's worst-case cost"; screening has none in the system (G3). Say which.
- **REQ-TECH-45**'s database clause cannot be met for the discard of a waiting job without a record of the refusal
  behind the mark (G1). Either the row says what the database itself checks, or the refusal is recorded.
- **REQ-TECH-53 / REQ-PROD-44**: the bound now rests on a count margin of 2% that is a guess (no evidence row, nothing
  measured); a third-party figure without a file in `docs/evidence/` (ORCHESTRATION's Verifier rule). REQ-PROD-44's
  formula still says "input tokens plus `max_tokens`" (phase 3's note stands).
- **REQ-TECH-52**'s RTM row tests only the stand-in (phase 3's note stands).

## 6a. Mutation

Runner: `tmp/phase4/mutate.mjs` with `tmp/phase4/mutants.mjs` (git-ignored; adapted from phase 3's). Each mutant is a
copy of `lib/`, `supabase/`, `tests/helpers`, `tests/sql` and the chosen tests under `tmp/phase4/mut/`, one exact edit
(refused unless it occurs once), run with vitest there. "Caught" = a test failed that passes unmutated (my seven FAULT
titles excluded). The working tree was never edited; `git diff --stat -- lib supabase engine` is empty at the end.

**B. lib/agent: 30 mutants, all caught** (tests: `req-tech-52`…`54`, `agent-verify-bound`, `agent-verify2-*`,
`agent-verify3-gate`; the `none` control survived).

| Mutant | Caught by |
|---|---|
| B1 no hold | req-tech-53, agent-verify2-gate, agent-verify3-gate |
| B2 control-plane refusal keeps its hold; B3 control plane throwing keeps it | req-tech-53, agent-verify3-gate |
| B4 abort after the control plane keeps it; B5 a send error keeps it; B6 an in-flight abort keeps it | **agent-verify3-gate only** |
| B7 a reply keeps it | req-tech-52, 53, agent-verify3-gate |
| B8 no margin; B10 bound always charged; B20 margin rounded down | req-tech-53 and mine |
| B9 the bound never charged (slack ignored) | req-tech-53, agent-verify3-gate (new targeted test) |
| B11 tier from the count; B12 rates from the count's tier; B16 a count error thrown; B29 request id dropped from errors | req-tech-53 |
| B13 unreadable usage not recorded; B15 round ceiling ignored; B18 a missing required usage read as 0; B19 unsplit writes at the cheaper rate | req-tech-53 and mine |
| B14 halt not re-checked after the count | **agent-verify3-gate only** (new test: the control plane is not asked after a halt; otherwise equivalent, the later re-check catches it) |
| B17 a failed send's prompt not counted against the ceiling | **agent-verify3-gate only** (new test) |
| B21 image `url` source allowed | **agent-verify3-gate only** (new case: a url source without a `url` field) |
| B22 image in any role | req-tech-52 and mine |
| B23 base64 length unchecked | **agent-verify3-gate only** |
| B24–B27 resume: rounds unbounded, stage, model, extra keys unchecked | req-tech-52 and mine |
| B28 timeline totals summed as float micros | **agent-verify3-gate only** (new test: 8.3 + 32.2 + 19.5, 4.1 + 8.2 + 2.7) |
| B30 the stand-in rethrows | req-tech-52 |

Implementer tests alone: 22 of 30. With mine: 30 of 30.

**A. ledger, jobs, ops: incomplete.** 38 mutants were written (`tmp/phase4/mutants.mjs`: the split constraints and
back-fill, settle's split and repeat alerts, the reports' split and refund, every clause of the wait guard, the
deferred attempt triggers, the event table's guards and events, the stored worst case, the late-cost bound, the
sweep's late-spend offset, the mark's savepoint, the history's events and ranks, alert set-aside, the pool check,
the event logger). Only the control and two ran before the run was **stopped by the system for low memory** (another
Verifier's Docker renders were running alongside); I did not restart it. Ran: `none` survived (as it must); A1
(the parts-add-up constraint dropped) caught by `req-tech-24`, `ledger-verify4-split`; A2 (back-fill charges every
cap row in full) caught by `ledger-verify4-split` only. **The other 36 are not run**; the A-side verdicts above rest
on the re-runs and the attacks in section 2, not on mutation. To run them: `PAR=1 node tmp/phase4/mutate.mjs a`
(each mutant names its own test group, about 1 to 3 minutes each on an idle machine).

## 7. My tests and changes

New (FAULT tests fail now; RISK tests pass and record behaviour):

| File | What it attacks | Fails now |
|---|---|---|
| `tests/ledger-verify4-split.spec.ts` | split constraints and fill; settle fuzz and race against the ledger; back-fill from `…030000`; a failed job's refund in the cost report | none |
| `tests/jobs-verify4-guards.spec.ts` | the deferred attempt triggers in every ordering; concurrent claim stress; tight-cap stress with cap changes; wait-guard refusals; late-cost bound from the first claim; screening's late cost; the sweep's offset under racing sweeps and a racing settle | G1, G3 |
| `tests/jobs-verify4-events.spec.ts` | `job_events` append-only for the owner and service_role (plain, legacy, current); forging through a temp-table trigger | G2 (×3 set-ups) |
| `tests/ops-verify2-watch.spec.ts` | set-aside alerts and order; a batch of set-aside alerts; the scheduler with hung tasks at pool 8; `createEventLog`; the health split | G4 |
| `tests/agent-verify3-gate.spec.ts` | the hold under interleavings (property, aborts); the margin and tiers at the boundaries; the slack; hostile replies and `readReportedUsage`; resume; images; the round ceiling; gaps mutation found | G5, G6, G7 |

Rewritten (section 3): `tests/jobs-verify3-fixes.spec.ts`, `tests/ops-verify-watch.spec.ts`,
`tests/agent-verify2-gate.spec.ts`.

## 8. Final run

All 74 files (the 69 of section 1, my five new ones), serially:

```
npx vitest run <74 files>
 Test Files  15 failed | 59 passed (74)
      Tests  10 failed | 485 passed | 70 skipped (565)
```

Ten failures are exactly my FAULT tests (G1, G2 ×3, G3, G4, G5, G6, G7). The other 11 files failed in their
`beforeAll` (a 120 s hook timeout creating the test database) while the machine was short of memory; re-run alone
straight after, serially: `Test Files 11 passed (11)`, `Tests 75 passed (75)`. So: 555 tests pass, the 10 FAULT tests
fail, nothing else. `npx tsc --noEmit`: no error in any file of mine or these areas (errors remain in another
Verifier's `tests/render-verify4-draft.spec.ts`). `node tools/check-rtm.js`: "All 132 live requirements have an RTM
row." 

## 9. What I did not check

- Supabase itself: plain Postgres 17 with the shim and the two default-privilege files. Whether a real Supabase
  project grants TEMPORARY to service_role (G2 depends on it) was not checked.
- Docker-using tests (listed at the top), including `ops-verify-log-worker` (F2, REQ-TECH-65), and whether
  lib/pipeline's worker now writes only through lib/ops (read only: `lib/pipeline/log.ts`'s `jsonLog` goes through
  `createLogger` since 8d143a1).
- A real provider, a real token count, the size of the count's error (the margin), real image limits (no evidence row
  on image size; an 8 MB base64 image is accepted by the check).
- The real Claude runner (not built).
- Real webhook receivers, a long-running scheduler process, real month turns.
- Another Verifier's in-place change to `worker/render.mjs` was present in the working tree while I worked (a mutant of
  theirs); it is not mine and I did not touch it.
