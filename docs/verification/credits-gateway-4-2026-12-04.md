# Verification: the credit balance and the model gateway, fourth pass (4a63054), 2026-12-04

Role: Verifier (`docs/ORCHESTRATION.md`, role 3). Under review: commit 4a63054, "fix(credits,gateway,ops): the third
Verifier's four faults; the sweeps put on a timer", written by an Implementer in answer to
`docs/verification/credits-gateway-3-2026-12-04.md` (the third report) and seen by no Verifier before this one. The
Implementer's own account was not read; the code was judged from its diff, `lib/credits/README.md`,
`lib/gateway/README.md` and `docs/research/agent-sdk-gateway-probe-2026-12-04.md`, against the CURRENT words of
`docs/REQUIREMENTS.md` §3.1.5 (REQ-PROD-57 to 64), REQ-MON-12 to 14, §5.2 (REQ-TECH-69 to 73), REQ-TECH-77,
`DECISIONS-PENDING` 82 to 85, and the owner's standing rule that ViralFarm absorbs no provider cost.

## Would I trust it with customers' money as it stands? No.

All four faults of the third report are closed for the agent's model calls: a measured cost the database could not
take is now kept and charged exactly once (raced four ways on 20 calls: one charge each), a purchase past its expiry
counts for nothing at every check from its instant on the UTC calendar, a deeply nested body is refused before
parsing, and one creator's stalled connections no longer cut another's reply. The balance bookkeeping holds. What
stops me is three ways money is still lost, two of them medium:

1. **One creator can still take the gateway down** (G4-1, medium): request bodies being received are held in memory
   with no bound per creator or in all. 24 connections each sending 63 MiB of a 64 MiB body and holding back the last
   byte raised the gateway's memory by 1.5 GiB; about 30 exhaust a 2 GiB container, and every other creator's call in
   flight is cut and left open: paid by ViralFarm until the team settles it by hand.
2. **The screener's calls have none of C3-1's fix** (C4-1, medium; C4-2, low): lib/screening's own charger, the one
   its tests put on the gateway, keeps screening calls in a table no sweep, alert or hand settlement reads. A
   screening call abandoned with its measured cost is never charged; one left open by a crash is never raised; a spill
   line for one is dropped as `not_found` after a restart.
3. **Large bodies hold the event loop** (G4-2, low): eight 62 MiB bodies scanned at once delay another creator's
   stream by 1.4 to 4 s between events.

Must change first: bound request bytes being received per creator and in total (and limit how many large bodies are
scanned at once, or scan them off the event loop); make the screener issue `kind: 'screening'` credentials through the
one `CreditsCharger` (the commit built this; lib/screening does not use it) or give `ScreeningCharger` the same pending
charge, open-call alert and hand settlement. Each has a failing test. With those fixed I would say yes, under the
conditions in section 4's risks: a scheduler process running `creditsTasks` beside `opsTasks`, the gateway given a
`spillFile` on local disk only it can write and `replaySpill()` called before it serves, the payment side calling only
`startBillingMonth`, a session time zone of anything (now safe), and the team watching the `model_call_*` alerts. Still
tested only against stand-ins: the provider (a local stand-in), Supabase (local Postgres 17), the network (loopback),
the container's memory limit; the real Agent SDK was run only against the stand-in provider.

A dropped client is charged twice (RISK, no row covers it): the real Agent SDK 0.3.336 re-sends a request whose stream
was cut, and the gateway charges the cut reply in full and the retry again. At the defaults a client must average under
about 1.5 KB/s, or stop reading, to be dropped: a real agent on a real network is very unlikely to hit it unless its
process freezes.

Database only, on the shared local Postgres 17 (port 54329), each test file in its own database. No Docker job
container, no render or pipeline test, no provider called, `.env` not read, no product code changed (every mutant ran
on a copy under `tmp/cv4/mut/` and `tmp/gw4-mut/`, git-ignored). No commit, no push, no `npm install`. The gateway half
was attacked by a fork of this Verifier working in parallel, as in the third pass; its tests were re-run here.
Another agent's uncommitted work in `lib/render`, `lib/runner/tools.ts` and `tests/render-*` was neither run nor judged.

## 1. Re-runs before any change

The 28 files named in the brief (`req-prod-57` to `62`, `req-mon-12` to `14`, `req-tech-69`, `70`, `72`, `73`, `77`,
`credits-*`, `gateway-*`):

```
 Test Files  4 failed | 24 passed (28)
      Tests  6 failed | 323 passed (329)
```

The six failures are exactly the earlier Verifiers' tests the commit message names (section 5). The third report's
four FAULT tests (C3-1, C3-2, G3-1, G3-2) all pass. `npm run typecheck`: no error anywhere. `node tools/check-rtm.js`:
"All 162 live requirements have an RTM row."

**The Implementer's tests the commit changed.** None was weakened. `req-mon-12` replaces a bare grant of the next
month (now refused `out_of_order`) by the refusal plus `startBillingMonth`, with the stricter 25,000 result.
`req-mon-14` replaces one November grant made before October's turn (now refused) by a team credit standing in for
it, records the purchase's months through `purchaseCredits` instead of the setting at expiry, and adds the UTC
calendar from four zones, the months recorded per purchase, `balance`/`balanceParts` leaving an expired lot out, the
sweep under two schedulers, and the refusal of the old order. `req-prod-58` adds the pending charge (sweep twice at
once, late closeCall, hand settlement), the in-memory retry, the spill file, the scheduled sweeps, the health line,
`kind: 'screening'`, and a SIGKILLed gateway. `req-prod-62` adds three expiry cases. `req-tech-69`, `70` and `72`:
only gained lines (no assertion removed or loosened); `req-prod-58` only rearranged its imports besides its new cases. The fork found that `req-tech-72`'s new buffer-limit tests use 3 MiB replies, which the loopback kernel buffers absorb whole (about 3.4 MB a connection), so they never reach the gateway's limits: weak evidence, not weakened; the fork's tests use 5 and 8 MiB replies.

## 2. The third report's faults and risks

| Earlier | Now | How checked |
|---|---|---|
| **C3-1** (a call abandoned with its measured cost never deducted) | **Closed for the agent's calls.** An abandoned row with a cost is a charge pending; `chargePendingModelCalls` (every minute), a late `closeCall` at that cost, or `settleModelCallByHand` takes it once. 20 pending calls each raced by two sweeps, a late closeCall and a hand settlement at once: one charge each, at the measured cost; a hand settlement at another cost racing the sweep: one charge, at whichever landed first; a late closeCall at another cost refused. **But** lib/screening's charger, the one its tests put on the gateway, has none of this (C4-1) | `credits-verify4-money`, fork |
| **C3-2** (an expired purchase still counts until an unscheduled sweep) | **Closed.** `balance`, `canSpend`, `balanceParts`, the upfront path and the database's cover check leave a lot out from its expiry instant; the sweep is on lib/ops' scheduler. Checked at the real instant from Honolulu and New York sessions, and with upfront charges fired across the instant from three connections (none passed after it, no deficit, the expiry took exactly what was left). The `credit_balances` view still shows the lot until the sweep (RISK) | `credits-verify4-money` |
| **G3-1** (one nested body kills the gateway) | **Closed.** The scan refuses nesting past 64 levels and more than 1,000,000 keys and values before `JSON.parse`: depth 64 passes, 65 refused; exactly 1,000,000 values passes, 1,000,001 refused; the scan's count agrees with an independent count on 2,000 random documents with braces, quotes and escapes in strings; the forwarded bytes are those scanned. Real request shapes pass (a 2,500-turn conversation: under 200,000 values, depth under 16; the 25 tests that run the real SDK through the gateway). **But** see G4-1 and G4-2 | fork |
| **G3-2** (one creator's stalled connections cut others) | **Closed.** Per-creator (64 MiB) and total (256 MiB) bounds drop the creator holding the most; a dropped client's bytes are released at once; another creator's reply arrives whole and is charged once (8 and 5 MiB replies). The third report's test was rewritten: its precondition (more than 3 MiB held) can no longer arise. **But** `clientStallMs` does not fire while the provider is still streaming (RISK) | fork |
| RISK: `rollover`/`grantPlanCredits` in the old order trim the new grant | **Closed**: both refuse the old order (`out_of_order`, nothing written). Nothing in `lib/` calls either; only tests | grep, rewritten tests |
| RISK: the expiry instant depends on the session's TimeZone | **Closed**: the UTC calendar from eight zones (Honolulu, New York, Kolkata, Lord Howe, Kiritimati, London, St John's, UTC), month ends, a leap day, 48 months, daylight saving; and the database's own cover check from a New York session across a daylight-saving change | `credits-verify4-money` |
| RISK: `BOUGHT_CREDITS_MONTHS` re-dates past purchases | **Closed** for every purchase lib/credits or a plain insert writes (recorded on the row; the trigger fills 12). Only a row written with the trigger skipped follows the setting | retitled test |
| RISK: `raiseOpenModelCalls`, `expireDuePurchases` on no timer | **Closed in code**: `creditsTasks` (three tasks) beside `opsTasks`. No process in the repository starts any scheduler yet, and `health()`'s default task list does not include them (RISK) | read, `credits-verify4-money` |
| RISK: service_role may close an open call with nothing deducted | **Unchanged**, and now also a pending one (`charged_by_hand` at 0 by plain SQL) | `credits-verify4-money` |
| RISK: each start, turn, expiry reads all of a creator's entries | **Unchanged**, and `balance`/`canSpend` now do too while a purchase is due and not swept (section 3, timings) | measured |
| RISK: a lapsed creator's month never started; a refund is plan credits | Unchanged (no payment side is built) | — |
| Gateway RISKs (slow reader dropped, close race, UTF-8, `agentEnvironment` names) | Invalid UTF-8 and a long-s top-level key: **closed** (400; a long s below the top level is still forwarded). The five route-like `agentEnvironment` names: **closed** (they throw). Slow reader: changed (below). Close race: not re-tested | fork |

## 3. Claims checked

| Claim (README) | How checked | Result |
|---|---|---|
| A pending charge is taken exactly once, by whichever comes first | section 2; and a pending call of a creator in deficit (taken, deficit grows), a pending screening-kind call (taken as `screening`), a call settled by hand and later swept or replayed from a spill line (nothing more) | **Holds** |
| The guard allows only open → settled, abandoned (nothing deducted) → `charged_by_hand`, or → `charged_late` at the measured cost | direct SQL as each role: authenticated and anon cannot read or update (42501); service_role cannot re-cost a pending call, move it to `charged_late` at another cost, without its entry, or naming its own key's entry at another cost or of another kind, move an open call to `charged_late`, reopen a call, change its kind, move a `charged_late` call again, or delete | **Holds**; service_role may write a pending call off at 0 (RISK) |
| The sweeps are safe from two schedulers and repeated | Implementer's tests (two schedulers, repeated); one task failing every run (the credits settings missing from the scheduler's environment) stops neither the other two tasks nor the loop; its heartbeat records the error; the next run with the settings back takes the charge | **Holds** |
| A purchase past its expiry counts for nothing at every check | every reader of a balance: lib/credits' `balance`, `canSpend` (the gateway's Charger), `balanceParts`, `chargeUpfront` (lib/voice, lib/render) and the insert trigger leave it out; lib/projects calls `balance` (projects.ts, worker.ts); lib/screening's `canSpend` delegates to `CreditsCharger`; `report.ts` sums refunds only. Not covered: the `credit_balances` view (the creator's client), a plain sum | **Holds**, view excepted (RISK) |
| The expiry instant is on the UTC calendar whatever the session | section 2 | **Holds** |
| Charges stay cheap | measured below | see below |

**Timings** (median of 5 runs unless stated; one creator's history of bulk `model` entries; local Postgres 17; the
gateway's Charger path is `canSpend` + `openCall` + `closeCall`):

| | 10,000 entries | 100,000 entries |
|---|---|---|
| `charge` (a model charge) | 1.0 ms | 1.3 ms |
| a gateway call's database work | 4.8 ms | 37 ms |
| `canSpend` / `balance` | 2.4 ms | 27 ms |
| `chargeUpfront` (voice, renderer) | 7.2 ms | 71 ms |
| `balanceParts` | 36 ms | 325 ms |
| `startBillingMonth` (holds the creator's lock) | 29 ms | 366 ms |
| `canSpend` while a purchase is past its expiry and not swept | 38 ms | 350 ms |
| a gateway call's database work, the same | 36 ms | 358 ms |
| `chargeUpfront` that writes the expiry first | 36 ms | 400 ms |

`expireDuePurchases` over 2,000 creators each with one purchase due: 5.1 s (about 2.5 ms a creator, one at a time).
`chargePendingModelCalls` over 500 pending calls: 1.3 s. **Judgement:** acceptable for launch. A creator's entries are
roughly their model calls (a few hundred a video), so 100,000 is several hundred videos. The balance check is one sum
over the creator's entries, linear: about 0.27 µs an entry, so near 1,000,000 entries every model request waits about
a quarter of a second in the database before it is forwarded, and the database spends that per request. While a
purchase is due and not yet swept (up to one sweep interval, 5 minutes, per purchase) every request reads and derives
the whole history: 350 ms at 100,000. It stops being acceptable around a few hundred thousand entries per creator;
before then the balance should be kept as a running total (or a per-month checkpoint) rather than summed.

## 4. Faults, most serious first

Each has a test that fails now, titled FAULT. Run `npx vitest run tests/<file>`.

**G4-1 (medium; REQ-PROD-58, REQ-TECH-70; the fork's). Request bodies being received have no memory bound, per
creator or in total; one creator can exhaust the gateway.** The body limit is 64 MiB a request, but nothing bounds how
many bodies are held while they arrive, and Node gives a request 300 s. 24 connections of one creator each sent 63 MiB
and held back the last byte: the gateway's resident memory rose 1,546 MiB. About 30 exhaust a 2 GiB container; every
other creator's call in flight is then cut and left open (paid, not deducted until the team settles it). It needs a
valid run credential, the assumption G3-1 was judged on. Reproduction: `gateway-verify4-requests` › "FAULT (medium):
request bodies still arriving…". A fix: count bytes being received per creator and in all, and refuse (413/503) past a
bound; a shorter request deadline.

**G4-2 (low; REQ-TECH-72 "passes a streamed reply through as it arrives"; the fork's). Scanning and parsing a large
body holds the event loop.** Decode, scan and parse are synchronous: a 63 MiB body takes 102 ms (one string) to 910 ms
(500,000 escaped keys); 834 ms of escaped quotes. Eight such bodies of one creator at once held another creator's
stream, a ping every 20 ms, 1.4 to 4.0 s between two events, across runs. Nothing limits how many bodies are scanned at
once. Reproduction: `gateway-verify4-requests` › "FAULT (low): eight request bodies…".

**C4-1 (medium; REQ-PROD-58 "including the screening of each thing the creator sends", REQ-TECH-70). A screening
call abandoned with its measured cost is never charged; the fix for C3-1 does not reach it.** lib/screening's
`ScreeningCharger` (the charger lib/screening's own tests and the project end-to-end test put on the gateway) keeps
screening calls in its own table, `project_screening_calls`. When the deduction fails every retry, the gateway
abandons the call with its measured cost there; `chargePendingModelCalls` reads only `credit_model_calls`; the
gateway's late `closeCall` (from memory or its spill file) is routed to the agent's charger because
`ScreeningCharger` forgets the call once abandoned (and a restarted process never knew it), which answers
`not_found`, which the gateway takes as "settled already" and drops; and the screening table's guard refuses any
change to a settled row, with no hand settlement. The provider is paid, the creator never charged. The commit's own
answer to this, a run credential issued with `kind: 'screening'` so that one charger and one table serve both, is
not what lib/screening uses (it issues credentials without a kind and marks its runs by a `screening:` prefix).
Reproduction: `credits-verify4-money` › "FAULT (medium): a screening call abandoned with its measured cost…". A fix:
have the screener issue `kind: 'screening'` credentials and drop `ScreeningCharger`, or give it the same pending
path, hand settlement and alert.

**C4-2 (low; REQ-TECH-70 "stays on record as open and unconfirmed and is raised to the team"). A screening call left
open is never raised, and its settlement is lost across a restart.** A gateway killed between a screening reply and
its charge (or one whose settlement was given up) leaves the `project_screening_calls` row open; neither
`raiseOpenModelCalls` nor the health report reads that table. A spill line for it replayed by a restarted gateway is
dropped as `not_found` (above). Reproduction: `credits-verify4-money` › "FAULT (low): a screening call left open…".

**Risks recorded as passing tests (no row's words broken):**

- **A pending charge is not in the balance** until the sweep (within a minute) or the gateway's in-memory retry takes
  it: a creator with 10 credits and 60 pending can still send model calls and ends further in deficit than the calls
  in flight. Only after a database outage of at least 2.6 s.
- **A pending call whose charge can never be written** (its key used by another entry written around lib/credits) fails
  the sweep every minute for ever; the task's heartbeat fails every run (which also hides other runs' health), the
  other pending calls are still charged.
- **service_role may write a pending call off by plain SQL** (`charged_by_hand` at 0): then never charged. The same as
  an open call (third report).
- **The `credit_balances` view a creator's client reads is a plain sum**: it shows a purchase past its expiry until the
  sweep writes the entry (5 minutes; for ever if no scheduler runs `creditsTasks`), while every check already leaves
  it out (documented in the README as "not covered").
- **No process starts a scheduler**: `creditsTasks`, like `opsTasks`, is called only by tests; `health()`'s default task
  list is the three ops tasks, so a credit sweep that never runs is not flagged `task_overdue` (a pending charge older
  than two minutes and a stale open call are).
- **`spillFile` has no default**: without one, a settlement held in memory when the process stops is lost from memory;
  the call stays open and is raised after 90 minutes; the cost is then only in the log line `call.settlement_pending`.
- Gateway (the fork's): **`clientStallMs` does not fire while the provider streams** (the socket's `bytesWritten` counts
  bytes still queued): a client that took nothing for 3 s held 21 MB and was dropped about 0.5 s after the provider
  finished; at the defaults the real bound is the 8 MiB per client. The README's claim is wrong. **A dropped client is
  charged twice**: the real Agent SDK 0.3.336 re-sends a request whose stream was cut (retries after 0.5, 1, 2.4 s), so
  one turn pays the cut reply and its retry; no row protects the creator. "Too slow" at the defaults: a reply is at
  most about 12.8 MB over 53 minutes (4 KB/s); a client must average under about 1.5 KB/s, or stop reading, to be
  dropped. **Past `pendingRetryMs`** (15 minutes) the call stays open with nothing deducted until a restart replays the
  spill file or the team settles it. **Spill lines are trusted as written**: a forged line, any cost, charges an open
  call's own creator at that cost; only the file's mode protects it (600 when the gateway creates it; an existing file
  keeps its mode); settled calls are safe. **A replay killed or hung mid-way** leaves `<spill>.replaying-*` lines no
  later replay reads (the calls stay open and raised); a line whose call id is not a UUID is written back on every
  replay. Credentials do not survive a gateway restart (401), and a credential's kind cannot be changed by any header,
  body field or query.

## 5. The six earlier tests that failed

| Test | New behaviour | Judged | Done |
|---|---|---|---|
| `credits-verify-months` › RISK: rollover and grantPlanCredits… old order… | the second grant is refused `out_of_order` | right: REQ-MON-14 "trimmed to the cap and then the new month's plan credits are added, as one operation"; the payment side's operation is `startBillingMonth` | rewritten: "the old order is refused since 4a63054…" (nothing written; `startBillingMonth` gives 25,000; a later turn of the month is a replay) |
| `credits-verify-months` › a turn trims plan credits as they stand… a grant two months on | a turn of a month before one already granted is refused | right (same) | rewritten: the refusal writes nothing; a turn with nothing granted later still trims as it stands (a team credit) |
| `credits-verify2-money` › F2, closed in c503753: a month turned late after the next… | the old order refused at the second grant and at the late turn | right (same) | rewritten: "F2, closed: … refused since 4a63054 … through startBillingMonth … the on-time result" |
| `credits-verify3-money` › RISK: the expiry instant depends on the session's TimeZone | the UTC calendar from any session | right (REQ-MON-14 "expires `BOUGHT_CREDITS_MONTHS` after it was bought"; the earlier result was a day early) | rewritten as a plain test from three zones, and the sweep from Honolulu not a day early |
| `gateway-verify3-requests` › RISK: bodies whose parsed text differs… | a body that is not valid UTF-8, or a long-s top-level key, is refused 400 | right (REQ-TECH-70: nothing is forwarded that the check did not read) | rewritten by the fork as a plain test ("the third pass's RISK, closed in 4a63054"); a long s below the top level still forwarded, recorded |
| `gateway-verify3-requests` › RISK: names the SDK's CLI binary contains… | the five route-like names throw | right | rewritten by the fork as a plain test; `DATABASE_URL` still passes |

Also retitled, assertions unchanged: C3-1 and C3-2 in `credits-verify3-money` ("closed in 4a63054 (was FAULT …)"),
and the third report's RISK on `BOUGHT_CREDITS_MONTHS` ("narrowed in 4a63054": only a row written with the trigger
skipped follows the setting). The fork retitled G3-1 in `gateway-verify3-money` ("closed in 4a63054 (was FAULT (medium))", assertions unchanged) and rewrote G3-2 there (section 2).

## 6. Verdicts

| REQ-ID | Verdict | Evidence |
|---|---|---|
| `REQ-PROD-57` | **failing** (unchanged) | lib/pipeline and lib/jobs still reserve from lib/ledger |
| `REQ-PROD-58` | **failing** | C4-1, G4-1; C3-1 and G3-1 closed; voice, renderer, crash rerun not verified end to end here |
| `REQ-PROD-59` | passing | re-run |
| `REQ-PROD-60` | passing | re-run |
| `REQ-PROD-61` | not judged | another Verifier set it meanwhile |
| `REQ-PROD-62` | **passing** (was failing) | C3-2 closed: no check, including the database's, starts work on expired credits; the model call refused at zero (re-run). The pending charge outside the balance is a RISK |
| `REQ-PROD-63`, `64` | not judged | lib/projects' work |
| `REQ-MON-12` | passing | re-run |
| `REQ-MON-13` | **failing** (unchanged) | no price-per-credit setting |
| `REQ-MON-14` | **passing** (was failing) | C3-2 closed; the UTC calendar; months recorded per purchase; the old order refused; the Implementer's test asserts the row as worded. The view's lag and the lapsed creator's month are RISKs |
| `REQ-TECH-69` | planned (unchanged) | "nothing else" needs a network sandbox |
| `REQ-TECH-70` | **failing** | C4-2 (an open screening call never raised), G4-1; C3-1, G3-1 closed |
| `REQ-TECH-71` | not judged | — |
| `REQ-TECH-72` | **failing** | G4-2; G3-2 closed |
| `REQ-TECH-73` | passing | re-run; a credential's kind is fixed at issue; not valid after a restart |
| `REQ-TECH-77` | passing | re-run; a pending screening call is charged as `screening` |

Changed in `RTM.md`: the Status cells of REQ-PROD-57, 58, REQ-MON-13 (still failing, reasons rewritten), REQ-PROD-62
and REQ-MON-14 (failing → passing), REQ-TECH-70 and 72 (still failing, reasons rewritten). Nothing else. (Other rows
changed in the working tree meanwhile were another Verifier's.)

## 7. Mutation

**lib/credits, lib/ops (scheduler, health) and the credits migration: 30 mutants of what 4a63054 changed**
(`tmp/cv4/mutants.mjs`, runner `tmp/cv4/mutate.mjs`, logs `tmp/cv4/mutate-*.log`), each run against every
`credits-*` file, `req-prod-57` to `62`, `req-mon-*`, `req-tech-77` and `screening-gateway`. **Caught: 27.** Caught
only by this pass's tests: P2 (a late closeCall at any cost taken), P6 (a pending charge always of kind `model`), G1
(the guard's `charged_late` at any cost), G2 (open → `charged_late` allowed), G3 (the guard not checking the entry's
kind; caught after a test was added), T3 (the trigger's expiry on the session calendar; caught after the New York
daylight-saving test was added), S1 (the pending sweep's failures swallowed). **Survivors:** P3 (the sweep's recheck
under the row lock removed: the guard then refuses the racing update and the call lands in `failed`; no money
changes), T2 (`<` for `<=` in the trigger's due check) and B3 (`<` for `<=` in `dueUnexpired`): equivalent but at an
instant equal to the microsecond (millisecond in JavaScript).

**lib/gateway: 38 mutants** (the fork's; `tmp/gw4-mut/`, the heavy child-process tests skipped per mutant). Caught:
33; S5, S6, S14 and S19 only after the fork added tests. The unmutated copy failed one `req-prod-58` test under four
workers (flaky under load), so a catch credited to it alone was discounted. Survivors: S8 (a connection's count not
released on close: something else releases it, not confirmed what), S9 and S28 (counts not refreshed on eviction or
drain: stale counts only, released at the reply's end), S21 (the guard rethrowing: no outside input reaches it), S22
(a refused status text not cleared: the third fallback still writes the status).

## 8. My tests

| File | What it attacks | Fails now |
|---|---|---|
| `tests/credits-verify4-money.spec.ts` | the pending charge raced four ways, by hand at another cost, after a hand settlement, at another cost, in deficit, as screening; the guard by role; a stuck pending call; the pending charge outside the balance; the expiry instant in eight zones and at the real instant, the cover check across daylight saving, upfront charges across the instant, the view; the scheduler with a failing task, the health list; timings at 10,000 and 100,000 entries and the sweeps; lib/screening's charger | C4-1, C4-2 |
| `tests/gateway-verify4-requests.spec.ts` (the fork) | the scan's bounds at their edges, its count against an independent one, scanned = forwarded, real shapes, timings of 63 MiB bodies, the event loop, bodies held while arriving; malformed upstream replies, resets, 100-continue, pipelining, control characters | G4-1, G4-2 |
| `tests/gateway-verify4-money.spec.ts` (the fork) | the database down 1 s, 30 s and past `pendingRetryMs`; the spill file torn, missing, forged, replayed by two gateways, after the sweep or a hand settlement, 2,000 lines; per-creator and total buffer bounds; `clientStallMs`; the real Agent SDK re-sending a cut stream; a credential's kind | none |
| `tests/helpers/gateway-verify4-child.ts` | a gateway in a child process | — |

## 9. Final run

The 28 files of section 1 plus the three new ones (`credits-verify4-money`, `gateway-verify4-money`,
`gateway-verify4-requests`):

```
 Test Files  2 failed | 29 passed (31)
      Tests  4 failed | 367 passed (371)
```

The four failures are exactly the FAULT tests: C4-1, C4-2 (`credits-verify4-money`), G4-1, G4-2
(`gateway-verify4-requests`). `npm run typecheck`: no error. `node tools/check-rtm.js`: "All 162 live requirements have
an RTM row." `git diff -- lib/credits lib/gateway lib/ops supabase`: empty.

## 10. What I did not check

- A real Supabase project, its session time zone, and a database that already had the credits migration applied: the
  commit edits `20261204060000_credits.sql` in place (new columns, a new outcome, a new trigger branch) rather than
  adding a migration, so a database built from the earlier version would not get them. Nothing is deployed yet.
- The payment side (none is built): who calls `startBillingMonth`, including for a lapsed creator.
- The real Agent SDK or provider: what the SDK does with a dropped stream or a 500, what a later SDK puts in a body.
- lib/projects, lib/voice, lib/runner and lib/screening beyond their calls into lib/credits and the gateway's charger;
  the other agent's uncommitted work in lib/render, lib/runner/tools.ts and tests/render-*; Docker-using tests and
  renders (not run, as briefed).
- Gateway: a real provider, TLS, HTTP/2; a real SIGKILL during a settlement (approximated in-process); memory bounds
  inside a real container; the SDK's stream idle timeout.
