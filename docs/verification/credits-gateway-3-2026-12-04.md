# Verification: the credit balance and the model gateway, third pass (c503753), 2026-12-04

Role: Verifier (`docs/ORCHESTRATION.md`, role 3). Under review: commit c503753, "fix(credits,gateway): the second
Verifier's five faults; bought credits last 12 months; the cap applied to the balance as it stands", written by an
Implementer in answer to `docs/verification/credits-gateway-2-2026-12-04.md` (the second report) and seen by no
Verifier before this one. The Implementer's own account was not read; the code was judged from its diff,
`lib/credits/README.md`, `lib/gateway/README.md` and `docs/research/agent-sdk-gateway-probe-2026-12-04.md`, against
the CURRENT words of `docs/REQUIREMENTS.md` §3.1.5 (REQ-PROD-57 to 64), REQ-MON-12 to 14 (REQ-MON-14 as amended by
`DECISIONS-PENDING` 82 and 84), §5.2 (REQ-TECH-69 to 73) and REQ-TECH-77, and the owner's standing rule that
ViralFarm absorbs no provider cost.

## Would I trust it with customers' money as it stands? No.

The accounting itself is now right: the balance, the plan and bought parts, the trim at a month's start and the
purchase expiry agree with an independent model over 2,000 random histories and three end-to-end histories through
the database, and all five faults of the second report are closed. What stops me is four ways money or service is
still lost, two of them medium:

1. **A model call abandoned with its cost measured can never be charged** (C3-1 below). A database blip of about
   3 seconds while replies finish turns every such call into provider cost ViralFarm pays, and the hand-settling tool
   the commit added refuses abandoned calls.
2. **One request can kill the gateway** (G3-1): a 57 MiB deeply nested body runs the new duplicate-key scan out of
   memory; every other creator's call in flight is cut and left open.
3. **One creator can cut other creators' replies** (G3-2): stalled connections keep the shared client buffer full
   indefinitely.
4. **An expired purchase still counts** until a sweep that nothing schedules (C3-2, low).

Must change first: let `settleModelCallByHand` (or an automatic retry) charge an abandoned call's measured cost; bound
JSON nesting before parsing (or build the scan's path only on a duplicate); release a dropped or settled client's
bytes and give client writes a deadline; schedule `expireDuePurchases` (or treat a lot past its expiry as zero in the
balance and the cover check). Each has a failing test.

Database only, on the shared local Postgres 17 (port 54329), each test file in its own database. No Docker job
container, no render or pipeline test, no provider called, `.env` not read, no product code changed (every mutant ran
on a copy under `tmp/cv3/mut/` and `tmp/gw3-mut/`, git-ignored). No commit, no push, no `npm install`. The gateway half
was attacked by a fork of this Verifier working in parallel; its tests were re-run here.

## 1. Re-runs before any change

The 24 files named in the brief (`req-prod-57` to `62`, `req-mon-12` to `14`, `req-tech-69`, `70`, `72`, `73`, `77`,
`credits-*`, `gateway-*`):

```
 Test Files  4 failed | 20 passed (24)
      Tests  11 failed | 259 passed (270)
```

The eleven failures are exactly the earlier Verifiers' tests the commit message names (section 4). `node
tools/check-rtm.js`: "All 161 live requirements have an RTM row" (162 by the end: another agent added one).
`npm run typecheck`: no error in lib/credits, lib/gateway or lib/ops (none anywhere by the end of the pass).

**The Implementer's tests the commit changed.** None was weakened. `req-mon-13` adds the bought-credit case.
`req-mon-14` replaces purchases by team refunds where a test needed plan credits (the amended row exempts bought ones),
replaces the "turn applied as of the month's end" case by the owner's "as it stands" rule (DECISIONS-PENDING 84), and
adds bought-credit, expiry and `startBillingMonth` cases; it asserts its RTM row as now worded. `req-prod-58` adds the
open-call alert, the settle-by-hand, the settlement guard and F4 at both stricter levels. `req-tech-69` adds the
secret-name patterns. `req-tech-70`'s figures went up (fast mode at evidence 1.3's price, iterations at their sums),
and it adds F1, duplicate keys, `context_management` and `close()`. The Implementer's suite does not test a purchase
expiring at its exact instant, the turn expiring a due purchase, January turning December, or the settle path's lock
(section 6).

## 2. The second report's faults and risks

| Earlier | Now | How checked |
|---|---|---|
| **F1** (a stalling client's call abandoned undeducted) | **Closed.** The provider's stream is never paused; the call is settled when the provider's reply ends. 1,000 clients that never read, 3 MiB each, default bounds: every call charged once, client memory peaked at 256 MiB (process 624 MiB), 542 clients dropped, all settled in 12.4 s. A silent or trickling provider is still given up on and raised. **But** see G3-2 | fork, `gateway-verify3-money` |
| **F2** (two late turns expire an excess twice) | **Closed** by the owner's rule: `startBillingMonth` trims as the balance stands, then grants, once per month. Three months started late, in order or out of order, replayed, give the on-time 25,000 | rewritten tests, `credits-verify2-money` |
| **F3** (bought credits under the cap) | **Closed.** Bought credits are outside the cap, spent after plan credits, expire 12 months after purchase. Fuzzed (section 3) | `credits-verify-months` (retitled), `credits-verify3-*` |
| **F4** (deductions lost to 40001 at stricter levels) | **Closed.** lib/credits begins its own transactions `isolation level read committed`. 200 calls at once at SERIALIZABLE and REPEATABLE READ defaults: all charged; 40 `charge()` at RR: all land; starts of four months racing 40 charges at RR: none lost. Inside a caller's REPEATABLE READ transaction the level cannot be changed (it is fixed at the first statement); lib/credits leaves it and throws 40001 to the caller, as documented | retitled and tightened tests, new tests |
| **F5** (an open call raised to no one) | **Closed** as the second report allowed ("or a line in the health report"): `health()` counts open model calls and flags `model_calls_open_stale`; `raiseOpenModelCalls` raises each once (20 sweeps at once: one alert per call). Neither is on a timer yet (RISK) | retitled test, new test |
| RISK: duplicate keys, casing, `container`, `context_management` forwarded unchecked | **Closed**: refused with 400 before anything is recorded. **But** G3-1 | fork |
| RISK: a floor below cost (fast mode, iterations) | **Closed**: fast mode at evidence 1.3's price, iterations at their sums | rewritten test |
| RISK: closing the gateway abandons every call | **Closed**: calls in flight finish and are charged within `closeGraceMs`; later ones are cut and raised | rewritten test |
| RISK: service_role can settle a call with any entry | **Closed**: the guard requires the call's own model charge (creator, project, key, cost); mutant M3 needed a new test | rewritten test, new test |
| RISK: `agentEnvironment`'s `extra` passes host secrets | **Narrowed**: `*_KEY`, `*_TOKEN`, `*_SECRET`, `PASSWORD` refused; nothing lib/runner passes is refused (`CLAUDE_CODE_MAX_OUTPUT_TOKENS` ends `_TOKENS`) | fork |
| RISK: a late turn's cut-off as an entry id | Gone with the month-end computation | — |

## 3. Claims checked

| Claim (README) | How checked | Result |
|---|---|---|
| Plan, bought and deficit are derived exactly from the entries in order (`buckets.ts`) | 2,000 random histories × 60 entries, every prefix compared with the Verifier's independent model (`tests/helpers/credits-model.ts`, BigInt, written from the rows): grants, refunds, purchases, model/screening/voice/renderer charges into deficit, voice returns, turns at caps 0 to 20,000, purchase expiries at, one millisecond before and after the 12-month edge, months of 1, 12, 13, 24, starts on 31 January 23:59:59, a leap day, the last second of a year; time steps of 0 ms to a year. Properties over 1,000 more: a turn never touches a lot; a lot is never drawn at or after its expiry instant or after its expiry entry, never expired twice, never above what was bought; a deficit only with no plan credits; parts sum to the entries | **Holds** (> 100,000 prefixes) |
| The same through the database | three histories × 150 steps through lib/credits (starts with caps 0, 1, 5,000, 50,000 or none, lapsed months, replays, purchases, charges into deficit, upfront charges refused or taken, voice returns, refunds): after every step `balanceParts` and `balance` equal the model, every trim equals the plan credits above the cap, no lot changes at a trim | **Holds** |
| Expiry at the edge | five backdated purchases (31 Jan 23:59:59 + 1 month, 29 Feb 2028 + 12, 31 Dec 23:59:59 + 12, 28 Feb 23:59:59.999 + 12, 31 Mar + 11): `expiresAt` equals the UTC calendar; nothing 1 ms before, one expiry at the instant, never a second, not by the sweep either | **Holds** in a UTC session; see RISKs |
| `startBillingMonth` idempotent per creator and month, safe concurrently | 20 starts of one month at once with 10 purchases, through a SERIALIZABLE-default pool: one grant, one turn, bought credits untouched, the result of one start; four months at once with 40 charges at RR: all land | **Holds** |
| Downgrade, cap 0, deficit, no plan | in the fuzz and Implementer tests | **Holds** |
| What "plan credits" holds | grants, refunds, voice returns of plan draws, and whatever was carried over: all capped. Matches the row's words (only bought credits are exempt); see the refund RISK | — |
| Performance at 100,000 entries | one creator, bulk entries: charge 1 ms, `canSpend` 17 ms, an upfront charge 29 ms, `startBillingMonth` 693 ms (holding the creator's lock), `balanceParts` 360 ms | No charge is O(entries) beyond one indexed sum; a start is (RISK) |
| The open-call alert and settle by hand | 20 sweeps at once; a call settled meanwhile not raised; 8 settles at once charge once; another cost refused; unknown call `not_found`; a later gateway close or abandon of a settled call deducts nothing more; authenticated and anon refused (42501), service_role allowed | **Holds**; but see C3-1 |
| lib/projects' calls into lib/credits | `charge` (screening) and `refund` on a pool (READ COMMITTED, idempotent by key); `balance` read in its own transactions; `atomically` re-exported with an optional third argument | No path found that loses or doubles a charge (lib/projects itself not judged) |

## 4. Faults, most serious first

Each has a test that fails now, titled FAULT. Run `npx vitest run tests/<file>`.

**C3-1 (medium; REQ-PROD-58, REQ-TECH-70). A model call abandoned with its measured cost is never deducted, and
nothing can deduct it afterwards.** When `closeCall` fails every retry (100, 500, 2,000 ms: about 2.6 s), the gateway
abandons the call with `measured` on the record. Nothing retries the deduction later, and `settleModelCallByHand`
refuses any call not `open` (`already_settled`); no other function deducts for a creator. The same holds for every
abandoned call whose provider did bill (a cut stream, a deadline): REQ-TECH-70 says such a request "stays on record as
open and unconfirmed", but the code closes it as `abandoned`, out of reach of the hand-settle tool. Reproduction
(`credits-verify3-money` › "FAULT (medium): a call abandoned with its measured cost…"): the database refuses
connections for 2.9 s from the moment the provider answers five calls; all five end `abandoned` at 3,000 millionths
of a dollar; the team's `settleModelCallByHand` at that cost is refused five times; the balance stays at 100 credits
(70 due). A fix: let `settleModelCallByHand` settle an `abandoned` call (to `charged_by_hand`), and/or a sweep that
charges abandoned calls whose measured cost is confirmed.

**G3-1 (medium; REQ-PROD-58, REQ-TECH-70; the fork's). One request body kills the gateway.** A 57 MiB body of arrays
nested 30 million deep (under the 64 MiB limit): `JSON.parse` takes 9 s and 1.7 GB, then the new duplicate-key scan
(`lib/gateway/json.ts`) 8.6 s and 4.4 GB more (a frame and a path string per level). At Node's default 4 GiB heap the
process dies; another creator's reply in flight is cut and its call left open (paid, not deducted). The gateway at
1ab676a survived the same request. The sender pays nothing (refused before forwarding) and can repeat it; it needs code
holding a run credential, the assumption F1 was judged on. A 28 MiB body of nested objects blocks the gateway about 4 s.
Reproduction: `gateway-verify3-money` › "FAULT (medium): one request body of nested arrays…" (runs the gateway in a
child process, `tests/helpers/gateway-verify3-child.ts`). A fix: refuse nesting past a small depth before parsing, or
build the path only when a duplicate is found.

**G3-2 (medium; REQ-TECH-72, and REQ-PROD-58 for the victim; the fork's). One creator's stalled connections cut other
creators' replies.** Bytes a client never reads stay counted against `clientBufferTotalBytes` while its connection is
open, even after its call is settled, and there is no write deadline. With 1 MiB per client and 4 MiB in all (test
bounds), 20 connections of one creator that never read held 4.17 MB indefinitely; another creator's next streamed reply
was then cut part way (sometimes at 0 bytes) and charged in full. At the defaults, about 200 stalled maximum-length
replies do it, each paid by the staller. The SDK's binary holds a fallback that re-sends a broken stream unstreamed
(strings found, behaviour not measured): if so, the victim pays twice. Reproduction: `gateway-verify3-money` › "FAULT
(medium): one creator's stalled connections…". A fix: release a client's bytes when it is dropped or its call settled,
and give client writes a deadline; or bound the buffer per creator.

**C3-2 (low; REQ-MON-14 "each purchase expires", REQ-PROD-62 "not started unless the balance covers it"). A purchase
past its expiry still counts in the balance until something writes its expiry, and nothing scheduled does.**
`expireDuePurchases` is "for the ops side to run on a timer (not yet in lib/ops' task list)"; the turn runs it only
when a plan payment arrives. So a lapsed creator's purchases never expire, and a paying creator's count for up to a
month past expiry. Meanwhile `canSpend` is true and the cover check passes on expired credits; the derivation records
the spending as a deficit, which the sweep then exposes. Reproduction (`credits-verify3-money` › "FAULT (low): a
purchase past its expiry…"): a purchase of 100 credits bought 400 days ago; `canSpend` true; a voice charge of 100
credits is taken; the parts show "deficit 100, bought 100"; after the sweep the balance is −100 with no model call in
flight. A fix: schedule the sweep, and/or count a lot past its expiry instant as zero in `balance` and the trigger's
cover check.

**Risks recorded as passing tests (no row's words broken):**

- **`rollover` and `grantPlanCredits` are still exported separately**: called in the old order (next month's grant,
  then the turn) the new grant is trimmed (40,000 → 5,000). `startBillingMonth` does it right; the payment side must use
  it. A turn after a later month's start also trims that month's credits as they stand (by the owner's rule).
- **Nothing starts the month of a creator whose payment does not arrive**: their plan credits are never trimmed while
  lapsed, and on return the paid cap applies to everything held (25,000 where a no-plan start would leave 20,000). The
  row ties the start to a payment arriving; it does not say who expires a lapsed creator's credits.
- **A team refund is plan credits**: a refund of work paid from bought credits is capped at the next start (here wholly
  trimmed).
- **The expiry instant depends on the session's TimeZone** (Postgres adds months on the local calendar): from a
  Pacific/Honolulu session a purchase made 1 March 2027 05:00 UTC expires 29 February 2028, a day early; from
  America/New_York some move by an hour around daylight saving. Supabase sessions default to UTC.
- **`BOUGHT_CREDITS_MONTHS` is not recorded per purchase**: changing it re-dates every purchase already made (a
  7-month-old purchase expires at once when it goes from 12 to 6).
- **Each start, turn and expiry reads all of a creator's entries**: 0.7 s holding the creator's lock at 100,000.
- **service_role may close an open call with nothing deducted** by plain SQL (`charged_by_hand` at 0, or `abandoned`);
  after that it can never be charged (see C3-1).
- **`raiseOpenModelCalls` and `expireDuePurchases` are on no timer**; the health line is the only standing signal.
- Gateway (the fork's): a client reading steadily but slower than the provider is dropped once 1 MiB waits (test
  bound; real replies are a few MB against 8 MiB), the call charged once; a request still at its balance check when
  `close()` starts is forwarded after the grace and holds `close()` until a provider deadline; an invalid UTF-8 "e" in a
  key and the long s (ſ) are forwarded as sent though the gateway checked another text; `agentEnvironment` accepts some
  names the SDK binary holds that look like other routes (`CLAUDE_CODE_API_BASE_URL`, `CLAUDE_CODE_HTTPS_PROXY`,
  `GLOBAL_AGENT_HTTPS_PROXY`), only if our own code passes them.
- **`context_management`**: the probe recorded only the field's name. The fork read the SDK 0.3.336 binary: the code
  that builds the field emits only `clear_thinking_20251015` and `clear_tool_uses_20250919`, both allowed;
  `compact_20260112` appears only in a bundled helper. So "every request refused" is unlikely for this version; a later
  SDK with a new edit would get a 400 at no cost. The probe's recorded request shapes pass the check unchanged.

## 5. The eleven earlier tests that failed

| Test | New behaviour | Judged | Done |
|---|---|---|---|
| `credits-verify-months` › a turn run after the next month's grant… | trims as the balance stands, the new grant too | right by DECISIONS-PENDING 84 for `rollover`; the payment side's operation is `startBillingMonth` | rewritten as a RISK asserting both: separate calls trim the new grant; `startBillingMonth` gives 25,000 |
| `credits-verify-months` › a grant two months on… | trimmed as it stands | right (84) | rewritten: "a turn trims plan credits as they stand, whichever month granted them" |
| `credits-verify-months` › December turns into January | — | right | rewritten through `startBillingMonth` (key `rollover:<creator>:2026-12`, replay, a first January) |
| `credits-verify2-money` › FAULT F2 ×2 | no excess expired twice through `startBillingMonth`; a separate late `rollover` trims as it stands | right (84) | rewritten: "F2, closed in c503753: …" (three late months in three orders, replays; the late-turn case with its `startBillingMonth` counterpart) |
| `credits-verify2-money` › a turn run twice… a charge… not counted | counted, as it stands | right (84) | rewritten through `startBillingMonth` |
| `credits-verify2-money` › RISK: service_role can settle with another entry | refused by the guard | right | rewritten to assert refusal of another creator's, an unrelated, and a wrong-cost entry, and acceptance of the call's own |
| `gateway-verify2-money` › RISK: closing abandons every call | calls in flight charged; one past the grace abandoned and raised | right | rewritten (the fork) |
| `gateway-verify2-money` › RISK: raw/duplicate bodies forwarded | all refused 400, nothing forwarded | right | rewritten (the fork) |
| `gateway-verify2-money` › RISK: floor at standard price | 1,200,000 and 678,000 millionths | right (evidence 1.3) | rewritten with exact figures (the fork) |
| `gateway-verify-edges` › a JSON body naming the model twice | 400, nothing forwarded | right | rewritten (the fork) |

Also retitled, assertions unchanged: F3 ×2 (`credits-verify-months`), F4 and F5 (`credits-verify2-money`), F1
(`gateway-verify2-money`). The RISK "charge() at REPEATABLE READ: some throw 40001" no longer described the code; it
now asserts that all 40 land.

## 6. Verdicts

| REQ-ID | Verdict | Evidence |
|---|---|---|
| `REQ-PROD-57` | **failing** | lib/pipeline and lib/jobs still reserve from lib/ledger |
| `REQ-PROD-58` | **failing** | C3-1, G3-1 (G3-2 charges a victim for a cut reply); voice, renderer, crash rerun not built |
| `REQ-PROD-59` | passing | re-run |
| `REQ-PROD-60` | passing | re-run |
| `REQ-PROD-61` | planned (unchanged) | voice and renderer not built |
| `REQ-PROD-62` | **failing** | C3-2: an upfront step started on expired credits; C1, W1, F1 closed |
| `REQ-PROD-63`, `64` | not judged | lib/projects' work, another agent's |
| `REQ-MON-12` | passing | re-run; `startBillingMonth` grants once per month |
| `REQ-MON-13` | **failing** (unchanged) | no price-per-credit setting |
| `REQ-MON-14` | **failing** | C3-2; F2, F3 closed; the trim, the cap, bought credits, plan-first spending hold under fuzz |
| `REQ-TECH-69` | planned (unchanged) | the gateway's half holds; "nothing else" needs a network sandbox |
| `REQ-TECH-70` | **failing** | C3-1, G3-1; F1, F4, F5 closed |
| `REQ-TECH-71` | not judged (its real-SDK cases are `todo`) | — |
| `REQ-TECH-72` | **failing** | G3-2 |
| `REQ-TECH-73` | passing | re-run |
| `REQ-TECH-77` | passing | re-run; the new kinds are not cost kinds and stay out of the report |

Changed in `RTM.md`: the Status cells of REQ-PROD-57, 58, 62, REQ-MON-13, 14, REQ-TECH-70 (still failing, reasons
rewritten) and REQ-TECH-72 (passing → failing). Nothing else.

## 7. Mutation

**lib/credits, lib/ops/health.ts and the credits migration: 38 mutants** (`tmp/cv3/mutants.mjs`, runner
`tmp/cv3/mutate.mjs`, log `tmp/cv3/mutate.log`), run against every credits file and `req-prod-57` to `62`,
`req-mon-*`, `req-tech-77`. Caught by an Implementer test: 23. Caught only by this pass's tests: B2 (a lot drawn at
its exact expiry instant), B3 (no expiry-time check on draws), B10 and B11 (a voice return, a grant or refund not
filling the deficit: the sum still adds up), B12 (a voice return ignoring expiry), C4 (`startBillingMonth` without the
lock), C6 (January turning the wrong December; `credits-verify-months`), C10 (a purchase not expired at its exact
instant), H1 (settled calls raised), H4 (settle without the row lock), M2 (the settle guard ignoring the cost;
`credits-verify2-money`). Survived the first run, then caught by tests added in this pass: C2 (the turn not expiring
due purchases), M3 (the settle guard ignoring the creator). **Still surviving:** C12 (`<` for `<=` in
`expireDuePurchases`: equivalent at microsecond resolution), C13 (`expirePurchases` without the lock: nearly
equivalent, a racing pair writes the same keyed expiry once).

**lib/gateway: 36 mutants** (the fork's; `tmp/gw3-mut/results.txt`). Six caught only by the fork's new files (J2, S1,
S2, S4, S7, U7). Survivors: S5 (the waiting-byte count not refreshed when a client catches up: over-counts only), S10
(no 503 while closing: Node closes the busy connection first, unreachable), U5 (the clearing-edit pattern not
anchored: caught by two cases the fork added afterwards, confirmed on a copy). The crash test was skipped per mutant
(about 6 GB a run); no mutant changes memory use.

## 8. My tests

| File | What it attacks | Fails now |
|---|---|---|
| `tests/credits-verify3-buckets.spec.ts` | `buckets.ts` against the independent model, prefix by prefix; the properties; the UTC calendar | none |
| `tests/credits-verify3-money.spec.ts` | expiry at the edge, time zones, the setting re-dating purchases, an expired purchase still counting; the database fuzz; `startBillingMonth` under contention, at stricter levels, in a caller's RR transaction, lapsed months, refunds, 100,000 entries; abandoned, open and hand-settled calls, roles | C3-2, C3-1 |
| `tests/gateway-verify3-money.spec.ts` (the fork) | a body that exhausts the heap; stalled and slow clients, the shared buffer, 1,000 stalled clients; deadlines with a stalled client; `close()` | G3-1, G3-2 |
| `tests/gateway-verify3-requests.spec.ts` (the fork) | duplicate keys and escapes; the SDK's recorded shapes; `context_management`; bodies whose parsed text differs; `agentEnvironment`'s names | none |
| `tests/helpers/credits-model.ts`, `tests/helpers/gateway-verify3-child.ts` | the model; a gateway in a child process | — |

## 9. Final run

The 24 files of section 1 plus the four new ones:

```
 Test Files  2 failed | 26 passed (28)
      Tests  4 failed | 300 passed (304)
```

The four failures are exactly the FAULT tests: C3-1, C3-2 (`credits-verify3-money`), G3-1, G3-2
(`gateway-verify3-money`). `npm run typecheck`: no error. `node tools/check-rtm.js`: "All 162 live requirements have
an RTM row." `git diff -- lib/credits lib/gateway lib/ops supabase/migrations/20261204060000_credits.sql`: empty.

## 10. What I did not check

- A real Supabase project and its session time zone; whether any Supabase path runs lib/credits inside a caller's
  REPEATABLE READ transaction.
- The real Agent SDK or provider: how the SDK reacts to a dropped stream (G3-2's double charge rests on strings in its
  binary), what a later SDK puts in `context_management`.
- A real network rather than loopback, HTTP/2 and TLS to the provider; G3-1 at heap limits other than 4 GiB.
- The month's start, the purchase sweep and the open-call sweep as scheduled jobs (none exists).
- lib/projects, lib/runner, lib/voice and the other agents' uncommitted work (only lib/projects' calls into
  lib/credits were read). Docker-using tests and renders (not run, as briefed).
