# Verification: the credit balance and the model gateway, second pass (68af603), 2026-12-04

Role: Verifier (`docs/ORCHESTRATION.md`, role 3). Under review: commit 68af603, "fix(credits,gateway): the Verifier's
four faults; the gateway charges through the credit balance", written by an Implementer in answer to
`docs/verification/credits-gateway-2026-12-04.md` (the earlier report) and seen by no Verifier before this one. The
Implementer's own account was not read; the code was judged from its diff, `lib/credits/README.md`,
`lib/gateway/README.md` and `docs/research/agent-sdk-gateway-probe-2026-12-04.md`, against the CURRENT words of
`docs/REQUIREMENTS.md` §3.1.5 (REQ-PROD-57 to 64), REQ-MON-12 to 14, §5.2 (REQ-TECH-69 to 73) and REQ-TECH-77, and the
owner's standing rule that ViralFarm absorbs no provider cost.

**REQ-MON-14 changed while this pass ran** (`DECISIONS-PENDING` 82): bought credits are now outside the rollover cap,
expire `BOUGHT_CREDITS_MONTHS` (default 12) after purchase, and plan credits are spent before bought ones. The code
under review was written to the old words; it is judged against the new ones (section 5). `DECISIONS-PENDING` 83 (no
free tier for now, `FREE_TIER_CREDITS` a setting at 0) changes nothing judged here.

Database only, on the shared local Postgres 17 (port 54329), each test file in its own database. No Docker job
container, no render or pipeline test, no provider called, `.env` not read, no product code changed (every mutant ran
on a copy under `tmp/cv2/mut/`, git-ignored). No commit, no push, no `npm install`.

## 1. Re-runs before any change

The 26 files named in the brief at the start (28 with this pass's two) (`req-prod-5*`, `req-prod-6*`, `req-mon-12` to `14`, `req-tech-69` to `73`, `77`,
`credits-*`, `gateway-*`; `req-prod-50` and `56` are lib/jobs tests matched by the pattern and were run too):

```
 Test Files  3 failed | 23 passed (26)
      Tests  7 failed | 226 passed | 3 todo (236)
     Errors  3 errors
```

The seven failures are exactly the earlier Verifier's tests the commit message names (section 4). The three errors are
unhandled `key_reused` rejections from `credits-verify-months` (the test's own fault, fixed, section 4). All six FAULT
tests of the earlier report (C1 ×3, W1, W2, W3) pass. `npm run typecheck`: no error. `node tools/check-rtm.js`: "All 161
live requirements have an RTM row."

**The tests the commit changed or added.** None was weakened to pass. `req-prod-57`'s plain `TRUNCATE` now accepts
`0A000` (Postgres refuses it before the trigger because `credit_model_calls` refers to the entries) and adds the
`CASCADE` case, which must be refused by the trigger: equivalent strength. `req-tech-70`'s old "unconfirmed" cases
(server tools, billing modifiers, cache writes without their split) became floors deducted and raised: the behaviour
the earlier report asked for, asserted with exact figures. `req-mon-14`'s `out_of_order` case became the late-turn
case; it covers one month late only (two months late is a fault, section 3). `req-tech-77` adds `credit_model_calls`
to the role checks and the two new trigger functions to the function list. `req-prod-62` adds the C1 cases at
REPEATABLE READ and SERIALIZABLE. `req-tech-69` asserts the allow-list. `req-prod-58` is new and drives the real
gateway against the real balance. Each still asserts its RTM row, with the gaps in section 5. `req-mon-14`'s own tests
(a purchase of 30,000 expected to lose 15,000 at the turn, mutant M30's test) now assert the OLD words of REQ-MON-14.

## 2. The earlier report's faults and risks

| Earlier | Now | How checked |
|---|---|---|
| **C1** (overdraft at REPEATABLE READ) | **Closed.** The insert trigger updates the creator's `credit_accounts` row (a counter) before the cover check; a writer whose snapshot predates another entry gets 40001. Two upfront charges over the balance never both pass through a pool, a caller's transaction or direct SQL, at RR or SERIALIZABLE (the earlier three tests, `req-prod-62`). A caller's RR snapshot taken before the creator's first entry also gets 40001 (`credits-verify2-money`). Mutant K1 (back to a plain row lock) is caught | re-run, new tests, mutant |
| **W1** (billing-modifier calls never deducted) | **Closed for what the request asks for**: fast mode, `service_tier` other than `standard_only`, other geographies, server tools other than web search and fetch (any other version or shape), an advisor tool, any non-empty `mcp_servers` are refused before anything is recorded or forwarded. What the reply reports and the table cannot price is deducted as a floor and raised. **But** the request check reads the parsed body (section 3, RISKs) and the slow-client fault (F1) re-opens the same hole by another door | `gateway-verify2-money` |
| **W2** (a failed close lost) | **Closed.** `closeCall` is retried after 100, 500, 2,000 ms, then the call is abandoned with the measured cost on the record and an alert. A close whose commit succeeded but whose answer was lost is retried and deducts once; a floor raises exactly one alert (a pool that fails after `COMMIT`, `credits-verify2-money`) | test, mutants C1, G13, G14 |
| **W3** (meter stack overflow) | **Closed.** Every walk is iterative and bounded (depth 16, 10,000 values); `finish()` never rejects | earlier test, W3 battery in `req-tech-70` |
| RISK: client leaves, provider cut | **Closed**: the reply is read to its end and charged (300 clients that leave at once are all charged) | rewritten test, new test |
| RISK: stalled provider never given up | **Closed** with `providerStallMs` (10 min) and `providerMaxMs` (60 min). But the stall timer also fires on the gateway's own back-pressure: F1 | new test |
| RISK: client leaves during the balance check, request forwarded | **Closed**: nothing forwarded or recorded | rewritten test |
| RISK: unknown usage fields priced at nothing | Now a floor (the known kinds deducted, the call raised); an unknown billed kind is still not charged | retitled test |
| RISK: dated model ids | A reply naming one is charged at the requested model as a floor and raised; a request naming one is still refused (400) | rewritten test |
| RISK: `agentEnvironment` passes other routes | **Closed**: an allow-list from `base`; forbidden names in `extra` throw; `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1` and `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1` forced. What the probe passes (`CLAUDE_CONFIG_DIR`) still reaches the agent | rewritten test, new test, mutants G15, G16, G23 |
| RISK: the turn and the grant in a fixed order | **Changed**: a turn run after the next month's grant applies the cap to the balance before that grant. Correct for one month late; wrong for two (F2) | rewritten tests, new tests |
| RISK: bought credits and refunds expire at the turn | **Now a FAULT** under amended REQ-MON-14 (F3) | rewritten tests |
| RISK: concurrent calls at 1 millionth, no bound on calls in flight | Unchanged (REQ-PROD-62 allows it) | new test (300 at once) |
| RISK: margin report values every credit at `CREDITS_PER_USD`; arithmetic edges; owner can disable triggers; refund replay with another giver | Unchanged; not re-attacked | — |

## 3. Faults, most serious first

Each has a test that fails now, titled FAULT. Run `npx vitest run tests/<file>`.

**F1 (medium; REQ-TECH-70, REQ-PROD-58, 62). A client that stops reading for `providerStallMs` makes the gateway abandon
a call whose whole reply the provider sent; nothing is deducted.** When the client's socket is full the gateway pauses
the provider's stream (back-pressure, `r.pause()`); the stall timer is re-armed only by bytes from the provider, so after
`providerStallMs` the gateway cuts the call "the provider sent nothing for … ms", abandons it and deducts nothing,
although the provider sent everything and bills it. The agent's process holds the run credential (it is in its
environment) and controls how fast it reads, so a stalling client (a bug, or code the agent was talked into running)
gets every such call free, and the balance never reaches zero. The same holds for a client that reads slowly past
`providerMaxMs`. Reproduction (`gateway-verify2-money` › "FAULT (medium): a client that stops reading…"): stall limit
400 ms, a 32 MB stream sent in full, a client that pauses 1.5 s: abandoned, cost not recorded. A fix: once the client is
slow, keep reading the provider into the meter and drop (or buffer) what the client cannot take; or stop the stall timer
while the gateway itself holds the stream paused.

**F2 (medium; REQ-MON-14). Two months turned late expire a month's excess twice.** `rollover` takes the balance at the
month's end as the sum of the entries with an id below the next month's first grant. A turn run late is written after
that grant, so the next month's late turn leaves the earlier turn's expiry out of its sum and expires the same excess
again. Grants for October, November and December, then both turns (either order): balance 10,000 credits where on-time
turns give 25,000 (test settings: grant 20,000, cap 5,000). Likewise October turned late after November was turned on
time expires 15,000 that November's turn already took. Reproduction (`credits-verify2-money` › the two "FAULT (medium)"
tests under "the month's turn run late"). A fix: count every `rollover_expiry` of an earlier month in the month-end sum,
whatever its id; or refuse a turn while an earlier month is unturned.

**F3 (medium; REQ-MON-14 as amended). Bought credits are counted against the cap and expire at the next turn; nothing
expires them after `BOUGHT_CREDITS_MONTHS`; spending does not use plan credits first.** The code follows the row's old
words. A paid creator who buys 10,000 credits keeps 5,000 of 30,000 at the turn (the row now keeps the 10,000 bought and
5,000 of plan credits); a creator whose plan lapses loses 700 bought credits (the row: only the refund of 50 expires).
Reproduction (`credits-verify-months` › the two "FAULT (medium)" tests). No Implementer has built the amendment yet.

**F4 (low; REQ-PROD-58, REQ-TECH-70). At SERIALIZABLE or REPEATABLE READ, model calls of one creator answered at once lose
their deduction to serialization failures.** The C1 fix makes every entry update the creator's lock row, so at the
stricter levels every concurrent writer but one gets 40001. lib/credits retries 8 times, the gateway 4 times, then
abandons the call with its measured cost and an alert: the provider is paid, the creator is not charged. 200 calls at
once: 89 abandoned at SERIALIZABLE, 49 at REPEATABLE READ (gateway retries at 5 ms; fewer with the default 100/500/2000
ms, not measured to zero). Nothing is charged twice. At READ COMMITTED (the Postgres and Supabase default) all 200 are
charged. Reproduction (`credits-verify2-money` › "FAULT (low): at SERIALIZABLE or REPEATABLE READ…"). `charge()` itself,
40 at once at RR, throws 40001 for some callers (RISK test). A fix: retry a model charge without bound (it must land),
or run lib/credits' own transactions at READ COMMITTED whatever the session default (`begin isolation level read
committed` in `ownTransaction`).

**F5 (low; REQ-TECH-70 "raised to the team (REQ-TECH-67, 68)"). A call left open by a crash between the reply and the
deduction is raised to no one.** The open `credit_model_calls` row is there, and `unsettledModelCalls` finds it, but
nothing calls it: no alert is written, and lib/ops' health report counts only the old `provider_calls`. The row also
keeps no measured cost and no provider request id (RISK test), so the team cannot settle it from the record alone.
Reproduction (`credits-verify2-money` › "FAULT (low): a call left open by a crash…"). A fix: a scheduled sweep that
raises open rows older than `providerMaxMs`, or a line in the health report.

**Risks recorded as passing tests (no row's words broken):**

- **The request check reads the parsed body; the provider reads the raw bytes.** A key given twice (`"speed":"fast"`
  then `"speed":"standard"`) passes the check (JSON.parse keeps the last) and is forwarded as sent; which one the
  provider keeps is not in evidence. A tool object with two `type` keys likewise. Differently cased keys, `container`,
  `context_management` (a server-side compaction edit) and any beta header are forwarded unchecked. If the provider acts
  on one, the reply's usage makes the call a floor (deducted, raised), except where the floor is far below the cost
  (next point).
- **A floor can be zero or well below the cost.** A reply with no tokens and an unpriced kind closes at 0 and does not
  stop a creator at 1 millionth. Fast mode is floored at the standard price, half of evidence 1.3's Opus 5.5 fast price.
  `iterations` that add up to more than the totals (a compaction or advisor step) are floored at the totals: 18,000
  millionths of a dollar deducted where the iterations sum to 678,000. Every floor is raised once.
- **A usage object past the meter's bounds** (1,200 `iterations`, more than 10,000 values) is abandoned with nothing
  deducted rather than charged at the input and output it carries. Real-sized replies are well inside: 5,000 tool_use
  blocks in a plain reply and 3,000 content blocks in a stream are charged exactly (the bounds apply to `usage` only).
- **Closing the gateway** (a deploy) abandons every call still being read: paid, not deducted, each raised.
- **The lock rows.** service_role has UPDATE on `credit_accounts` (the insert trigger needs it), so it may `LOCK TABLE`
  or `SELECT … FOR UPDATE` them, and every charge, model charges included, waits meanwhile (no statement timeout in
  lib/credits). Any trigger at depth 2 may raise a count by one (the owner can bump one from a temporary trigger of its
  own); that only makes writers at RR retry. No API role can bump, reset or re-create a count by an update or upsert;
  anon and authenticated cannot lock either table.
- **`credit_model_calls` integrity.** service_role can settle an open call as `charged` with any entry id (another call's,
  another creator's, another amount): nothing ties the entry to the call. A settled row cannot be changed or deleted by
  any role; no creator reads it or `alerts`.
- **`agentEnvironment`'s `extra`** is checked only for routes, forced names and the provider's key as written: another
  secret of the host (a database address) or the key base64-encoded is passed if the caller passes it.
- **Two callers' transactions charging two creators in opposite order**: one call gets 40P01 and undoes only itself
  (its savepoint); the caller's transaction stays usable. Correct as the README says; a caller who expects Postgres's
  usual "the whole transaction is aborted" will be surprised.
- **A late turn takes "the month's end" as an entry id**, which is assigned before the insert waits on the creator's lock:
  a charge that started before the next month's grant and committed after it is counted in the old month.

## 4. The earlier Verifier's tests

The seven that failed recorded behaviour the commit changed on purpose. Each new behaviour was judged against the rows:

| Test | New behaviour | Judged | Done |
|---|---|---|---|
| `gateway-verify-edges` › RISK: agentEnvironment passes other routes | allow-list; forced variables | right (REQ-TECH-69) | rewritten: "agentEnvironment keeps from the host only its allow-list…" |
| `gateway-verify-money` › RISK: client drops before `message_delta`, provider cut | read to its end, charged | right (REQ-PROD-58) | rewritten to assert both calls charged and the provider not cut |
| `gateway-verify-money` › RISK: client leaves during the balance check, forwarded | nothing forwarded or recorded | right | rewritten |
| `gateway-verify-money` › RISK: dated model id left unconfirmed | floor at the requested model, raised; request still refused | right; the refusal stays a RISK | rewritten, still RISK |
| `credits-verify-months` › RISK: next month's grant first, turn refused for good | late turn applied as of the month's end | right for one month late | rewritten; two months late is F2 |
| `credits-verify-months` › RISK: a grant two months on is expired | not expired | right | rewritten |
| `credits-verify-months` › December turns into January | January's grant marks December's end | right | rewritten |

Also: the test that left unhandled `key_reused` rejections started all seven attempts before awaiting the first (the
test's own fault); it now runs them one at a time with the same assertions. The two RISK tests on bought credits now
assert the amended REQ-MON-14 and fail (F3). The cap-edge test used purchases to make a balance; it now uses team
refunds, which the amended cap still counts. The six earlier FAULT tests that now pass were retitled ("C1, closed in
68af603: …", "W1, …", "W2, …", "W3, …"), their assertions unchanged. One passing RISK test whose title had gone stale
(unknown usage fields "priced at nothing") was retitled and now also asserts the floor.

## 5. What each row says, against the code (verdicts)

| REQ-ID | Verdict | Evidence |
|---|---|---|
| `REQ-PROD-57` | **failing** (unchanged) | Only the gateway's Charger pays from the balance; lib/pipeline and lib/jobs still reserve from lib/ledger |
| `REQ-PROD-58` | **failing** | The model-call half is now built and tested (`req-prod-58`); F1 and F4 leave paid calls undeducted. Voice, renderer, screening and work redone after a crash are not built |
| `REQ-PROD-59` | passing | re-run |
| `REQ-PROD-60` | passing | re-run |
| `REQ-PROD-61` | planned (unchanged) | voice and renderer not built |
| `REQ-PROD-62` | **failing** | C1 and W1 closed; F1: a client that stalls is never deducted, so zero is never reached |
| `REQ-PROD-63` | planned (unchanged) | needs the host |
| `REQ-PROD-64` | **failing** (unchanged) | the crash report to the team is not built |
| `REQ-MON-12` | passing | re-run |
| `REQ-MON-13` | **failing** (unchanged) | no price-per-credit setting |
| `REQ-MON-14` | **failing** | F3: bought credits are not set apart (the amendment). Apart from that: the cap holds on time and one month late; F2 breaks it for two months late. `req-mon-14`'s own tests assert the old words |
| `REQ-TECH-69` | planned (unchanged) | the gateway's half holds (allow-list, forced variables); "nothing else" needs a network sandbox |
| `REQ-TECH-70` | **failing** | W1 to W3 closed; a real Charger exists; F1 (medium), F4, F5 (low) |
| `REQ-TECH-71` | planned (unchanged) | the three real-SDK cases are still `todo` |
| `REQ-TECH-72` | passing | re-run |
| `REQ-TECH-73` | passing | re-run |
| `REQ-TECH-77` | passing | re-run; `credit_model_calls` and `alerts` unreadable by any creator |

Changed in `RTM.md`: REQ-PROD-58 from planned to failing; the failing cells of REQ-PROD-62, REQ-MON-14 (from passing)
and REQ-TECH-70 rewritten to name this report; nothing else.

## 6. Mutation

37 mutants of the changed product files (the migration's counter update and guards, lib/credits' retry and the late
turn, `charger.ts`, `usage.ts`, `server.ts`, `meter.ts`), each on a copy under `tmp/cv2/mut/`, run against the
Implementer's tests and the Verifier's (the earlier and this pass's). A mutant is caught when a test that passes
unmutated fails; the seven FAULT tests above, failing before any mutation, are not counted.

**No survivor.** Caught by an Implementer test (`req-*`, `credits-return`): 32. Caught only by a Verifier test, so the
Implementer's suite would let them through:

| Mutant | Caught only by |
|---|---|
| the lock row's guard allows any update (not just +1 from a trigger) | `credits-verify2-money` (a reset from a trigger at depth 2; the check was added in this pass after this mutant first survived) |
| a model call may be inserted already settled | `credits-verify2-money` |
| the meter's value bound lowered from 10,000 to 100 | `gateway-verify2-money` (real-sized replies) |
| a client gone before forwarding is not checked (the request is forwarded) | `gateway-verify-money` |
| a stream without `message_stop` is charged as complete | `gateway-verify-sse` |

Mutants caught by the Implementer's tests include: the counter update replaced by `SELECT … FOR UPDATE` (C1 back),
40001 not retried, one try only, the late turn ignoring the later grant or counting its own month, a settled call
updated, `closeCall` replay not idempotent, floor or abandon not raised, abandon dropping the measured cost, floors not
deducted, abandon overwriting a settled call, the US multiplier, web-search price, each request check (speed, tool
types, `mcp_servers`, `service_tier: auto`), the depth bound, floors abandoned, the provider cut when the client
leaves, the stall timer not re-armed, no total deadline, no close retry, give-up without the measured cost,
`agentEnvironment` without its allow-list or forced variables or with forbidden names allowed in `extra`, the Haiku
tier boundary off by one, iterations and unknown usage fields not raised. Runner and mutant list: `tmp/cv2/` (not in
the repo).

## 7. My tests

| File | What it attacks | Fails now |
|---|---|---|
| `tests/credits-verify2-money.spec.ts` | the counter update at each isolation level, under contention, in callers' transactions, deadlocks; the lock row's guard and who may lock it; `closeCall` idempotency after a lost commit; floors and abandons raised once; crash-left calls; `credit_model_calls` by role; the month's turn run late | F2 (×2), F4, F5 |
| `tests/gateway-verify2-money.spec.ts` | stalled and departing clients, a gateway closed mid-call; requests for unpriced things (versions, casing, duplicated keys, shapes, paths); prices against `provider-prices.md` computed independently; floors; real-sized replies against the meter's bounds; the agent's environment | F1 |

## 8. Final run

The 28 files of section 1 plus the two new ones:

```
 Test Files  3 failed | 25 passed (28)
      Tests  7 failed | 257 passed | 3 todo (267)
```

The seven failures are exactly the FAULT tests: F1 (`gateway-verify2-money`), F2 ×2, F4, F5 (`credits-verify2-money`),
F3 ×2 (`credits-verify-months`). No unhandled error. `npm run typecheck`: no error in any tracked file (one error in
an untracked, git-ignored SDK probe output written by another agent during this pass, not judged). `node
tools/check-rtm.js`: "All 161 live requirements have an RTM row." `git diff -- lib supabase`: nothing of this pass
(one change in `lib/host/` belongs to the agent running renders).

## 9. What I did not check

- A real Supabase project, and whether any Supabase path runs at REPEATABLE READ or SERIALIZABLE (F4 needs one).
- The real Agent SDK or provider: what the provider does with a duplicated JSON key, a differently cased field,
  `container` or a compaction edit, how `iterations` add up with more than one entry, and whether the SDK ever reads
  slowly enough to trip F1. No evidence file covers any of these.
- F4 with the gateway's default retry delays at a contention that loses calls; memory and sockets under thousands of
  concurrent large replies (each non-streamed reply's copy may be up to 64 MiB).
- The month's turn as a scheduled job, and `BOUGHT_CREDITS_MONTHS` (not built).
- Docker-using tests and renders (not run, as briefed).
