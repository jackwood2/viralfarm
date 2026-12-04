# Verification: the credit balance and the model gateway (0a94ab7), 2026-12-04

Role: Verifier (`docs/ORCHESTRATION.md`, role 3). Under review: commit 0a94ab7, "feat(credits,gateway): …", built by
two Implementers and seen by no Verifier before this report:

- **A. Credits.** `lib/credits/`, `supabase/migrations/20261204060000_credits.sql`, tests `req-prod-57`, `59`, `60`,
  `62`, `64`, `req-mon-12`, `13`, `14`, `req-tech-77`, `credits-return`, helper `tests/helpers/credits-db.ts`.
- **B. Gateway.** `lib/gateway/`, tests `req-tech-69` to `73`, helper `tests/helpers/gateway.ts`.

Judged against the CURRENT rows of `docs/REQUIREMENTS.md`: §3.1.5 (REQ-PROD-57 to 64), REQ-MON-12 to 14 (§3.2.1),
§5.2 (REQ-TECH-69 to 73) and REQ-TECH-77 (§5.3), and their Source cells against `docs/evidence/agent-sdk.md`,
`elevenlabs-credits.md` and `provider-prices.md`. The modules' READMEs were read for what they claim and attacked.

Database only, on the shared local Postgres 17 (port 54329), each test file in its own database; plain and under the
two Supabase default-privilege files. No Docker job container, no render, no provider called, `.env` not read. No
product code changed: every mutant ran on a copy under `tmp/cv/mut/` and `tmp/gw-mut/` (git-ignored);
`git diff --stat -- lib supabase` is empty at the end. No commit, no push, no `npm install`. The gateway half was
attacked by a fork of this Verifier working in parallel; its tests were re-run here.

While I worked, `package.json` and `package-lock.json` changed under me and commit 937cf3d landed ("the real Agent SDK
run through the gateway; the SDK added as a dependency", `docs/research/agent-sdk-gateway-probe-2026-12-04.md`). It
changes no file under review; what it measured bears on REQ-TECH-69 and 71 and is used below as the Orchestrator's
research, not as my own measurement.

## 1. Re-runs before any change

```
npx vitest run <the 15 Implementer files>
 Test Files  15 passed (15)
      Tests  111 passed | 3 todo (114)
```

The three `todo`s are `req-tech-71`'s runs against the real SDK. `node tools/check-rtm.js`: "All 160 live
requirements have an RTM row." `npm run typecheck`: no error in any file under review.

## 2. Claims checked

### A. Credits

| Claim (README, migration) | How checked | Result |
|---|---|---|
| The balance is the sum of the entries; nothing rounded to a whole credit | Sums computed independently in BigInt; 3 seeds × 240 writes at once from 24 connections on 4 creators (every writer, shared keys reused on purpose, rates varied per call) | **Holds** |
| `charge` converts at `ceil(cost × 10^6 / CREDIT_COVERS_USD_MICROS)`, exact | Every cost 1 to 2,000 (step 37) × seven rates: the result is the least whole number of millionths that covers the cost; 1 µ$ at a rate of 2^53−1 is 1 millionth; the database's CHECK enforces the same formula on direct inserts | **Holds** |
| `chargeUpfront` is atomic: two upfront charges that together exceed the balance cannot both pass; the trigger re-checks for every writer | Two at once, at READ COMMITTED, REPEATABLE READ and SERIALIZABLE, through lib/credits and by direct SQL; 40 at once mixed with purchases and voice returns; 20 direct-SQL writers at once; two upfront rows in one statement (data-modifying CTEs, a multi-row insert) | **Holds at READ COMMITTED (the default) and SERIALIZABLE; fails at REPEATABLE READ** (fault C1) |
| Idempotency: the same key writes once; a key reused for something else throws `key_reused` | Same key on 10 connections; a key reused across kind, creator, project, cost, amount; purchase and refund replays with another amount | **Holds** for charges, purchases, refunds, grants, returns. A refund replay with another giver or reason is returned as a duplicate silently (RISK). `rollover` does not check what entry its key names (RISK, below) |
| Append-only for every connection, the owner included | update, delete, truncate, `truncate creators cascade` as the owner; the same and sequence use as service_role, anon, authenticated, plain and under both Supabase set-ups | **Holds while the triggers are on.** The owner can `alter table … disable trigger` (RISK, as for the earlier migrations) |
| A creator reads only their own entries' credits, not cost, rates, refund giver or key | Under plain, legacy and current privileges: another creator's entries by id, by creator, by `<>` sum, through the view; cost and rate columns in `where`/`order by`/row expressions; `for update`; the lock table; `lock table` | **Holds** |
| `voice_return`: one per voice charge, its exact mirror | 6 returns at once; a return of a return; a return to another creator or another project; a return of a model or renderer charge | **Holds** |
| Rollover: paid keeps up to the cap; free keeps none; a deficit is left; one per creator and month; refused after the next month's grant | At the cap, one millionth over, cap 0; December into January; a deficit across a turn, a purchase and a grant; a grant two months on; the grant given before the turn | **Holds as written.** Three RISKs on how it is called (below) |
| The cost report equals the entries; a creator's report is the sum of their projects'; refunds apart; each entry at its own recorded rate | The fuzz above recomputes every project's and creator's report from the entries in BigInt | **Holds** |

### B. Gateway

| Claim (README) | How checked | Result |
|---|---|---|
| After `openCall`, every path ends in exactly one of `closeCall` or `abandonCall` | 5 seeds × 120 requests, 14 hostile provider behaviours (stalls, resets, garbage, cuts mid-event, compressed, error events), random client aborts, charger delays (`gateway-verify-fuzz`) | **Holds** for a charger that answers. Not when `closeCall` throws (W2) or the meter throws (W3) |
| A stream is measured from `message_start` and the last `message_delta`, as it arrives | LF, CRLF and lone-CR streams split at every byte, 300 random splits, one byte at a time, an 8 MiB event, comments, missing final usage, usage fields absent, null or strings, a second `message_start` (`gateway-verify-sse`) | **Holds** for the provider's real shapes. A second `message_start` or a smaller later output count replaces the earlier figures (RISK; needs a hostile provider) |
| Compressed replies passed on unchanged, a decoded copy measured | gzip, x-gzip, deflate, br; "gzip, gzip", zstd, corrupt and truncated gzip | **Holds** (the last four left unconfirmed) |
| Usage the table does not price leaves the call unconfirmed | fast mode, US-only, a server tool, a priority tier, in a 200 reply read to its end | **Holds as written, and that is the fault**: nothing is deducted (W1) |
| Credentials: one run's token; none, forged, two disagreeing or an ended run's refused | odd header casing, Bearer forms, two agreeing and disagreeing, an ended run with a call in flight (still charged to the right creator) | **Holds** |
| Headers forwarded whole, hop-by-hop dropped both ways; error bodies and retry headers untouched; pings passed as they arrive | byte-for-byte comparisons; Connection-named headers | **Holds** (`Accept-Encoding` is replaced by `identity`, as the README says) |
| Request smuggling shapes | duplicate Content-Length, Transfer-Encoding with Content-Length, an obfuscated Transfer-Encoding | Node's parser answers 400; nothing forwarded |
| Refused before anything is recorded: wrong path, method, body without a model, a model not in the table | path tricks (`..`, `//`, encoded slashes, trailing slash, query) | **Holds** |
| The provider's key never in a reply, header, log line or error | every reply and log entry of every test searched | **Holds** for the gateway's own output. A provider reply that echoes the key is passed to the agent unscrubbed, and a Charger's own error text reaches the log (RISKs) |

## 3. Faults, most serious first

Each has a test that fails now, titled FAULT. Run `npx vitest run tests/<file>`.

**C1 (medium; REQ-PROD-62, and the README's "Atomic"). At REPEATABLE READ two upfront charges that together exceed
the balance both pass, and the balance goes below zero.** The insert trigger takes the creator's row lock, then sums
the creator's entries. At READ COMMITTED that sum is a fresh snapshot; at REPEATABLE READ it is the transaction's first
snapshot, so the entry committed by the transaction that held the lock is not counted, and locking a row the other
transaction only locked (never updated) raises no serialization error. lib/credits' own pre-check reads the balance
the same way. Reproduction (`credits-verify-guards` › three "FAULT (medium)" tests): a creator with 10 credits; two
upfront charges of 6 credits each, (a) through `chargeUpfront` on a pool whose sessions default to
`repeatable read`: both `ok`, balance −2 credits, in 5 of 5 rounds; (b) through `chargeUpfront` on two clients each
inside a caller's REPEATABLE READ transaction (the README invites "a client inside the caller's transaction"): both
`ok`; (c) two direct inserts at REPEATABLE READ: both inserted. Postgres and Supabase default to READ COMMITTED, so
nothing in the repo trips it today; one database, role or session setting does. At SERIALIZABLE the overdraft is
prevented but the loser gets a 40001 thrown, not a refusal (RISK test). A fix: keep a running balance on the
`credit_accounts` row and UPDATE it in the trigger (a concurrent update at REPEATABLE READ then raises 40001 instead
of passing), or have the trigger refuse unless `transaction_isolation` is `read committed`.

**W1 (medium; REQ-TECH-70, REQ-PROD-58, 62). A model call the agent asks to run in fast mode, US-only, with a server
tool or at a priority tier is read to its end and never deducted, so the work never stops at zero.** The agent's
process writes the request body and the gateway forwards it whole. When the reply's usage carries a modifier the
price table does not price, the gateway abandons the call ("unconfirmed") instead of charging it; the balance never
moves, so the zero-balance refusal is never reached. REQ-TECH-70 keeps "open and unconfirmed" for a reply "never read
to its end"; these are read to their end. Reproduction (`gateway-verify-money` › "FAULT (medium)…"): a creator at 1
millionth of a credit; 20 Opus 5.5 calls with those modifiers; all 20 forwarded and answered 200, nothing deducted
(each cost at least $0.36 at the standard rates). Either fix passes the test: refuse such a request before forwarding
it, or price the modifier (with evidence) and deduct it.

**W2 (low; REQ-TECH-70).** A `closeCall` that throws (a transient database error) is neither retried nor turned into
`abandonCall`: the measured cost survives only in a `call.close_failed` log line and the call stays open with no
alert. Reproduction (`gateway-verify-money` › "FAULT (low): a closeCall that fails…").

**W3 (low; the README's "the reply cannot be parsed … left open and unconfirmed").** A 200 reply whose
`usage.server_tool_use` is nested 200,000 deep overflows the stack in `anyPositive`; `meter.finish()` rejects, the
rejection is unhandled (it ends a Node process by default) and the call is neither closed nor abandoned. Needs a
hostile provider. Reproduction (`gateway-verify-crash` › "FAULT (low)…").

**Risks recorded as passing tests (no row's words broken):**

- **Bought credits and team refunds expire at the month's turn** (`credits-verify-months`). A paid creator who buys
  10,000 credits on the last day of the month keeps only `ROLLOVER_CAP_CREDITS` of everything the next day; a creator
  whose plan lapses loses every bought credit and every refund. REQ-MON-14 says "credits a creator has not used", so
  the code follows the row; but the evidence the row cites keeps bought credits apart ("PAYG credits expire 12 months
  after purchase", `elevenlabs-credits.md` §6). See section 6.
- **The turn and the next grant are two calls in a fixed order.** If the next month's grant runs first, the turn is
  refused for good (`out_of_order`) and the cap is never applied to that month (a balance of 40,000 where 25,000 was
  due). The turn checks only the next month's grant: with a grant two months on already given, turning the month
  expires that grant. `rollover` returns any entry under its key without checking it (a purchase keyed
  `rollover:<creator>:<month>` is returned as the turn with a negative expiry). Each needs a caller's mistake.
- **The margin report values every credit at `CREDITS_PER_USD`**, including free-tier credits (sold for $0) and bought
  credits (whose price is not recorded anywhere): a free creator's $0.05 of provider cost shows a "difference" of
  +$0.05. See section 6.
- **Arithmetic edges:** a model call already paid whose cost in millionths of a credit passes 2^53 cannot be recorded
  (`invalid` thrown; needs $4.5 million a call at a rate of 500, $9,007 at a rate of 1; the rate has no upper bound);
  a balance past 2^53 millionths (9 billion credits) can no longer be read (`balance`, `canSpend` throw).
- **SERIALIZABLE** gives a 40001 to the loser of a race instead of a refusal; **the owner** can switch the
  append-only triggers off; **a refund replayed** with another giver or reason returns the first one silently.

Gateway risks (tests in `gateway-verify-*`, passing):

- **The gateway cuts the provider off when the client leaves** instead of reading the reply to its end, so a call the
  provider bills is left unconfirmed (REQ-TECH-70 allows "a dropped connection"; REQ-PROD-58 wants no cost absorbed).
  The real-SDK probe (937cf3d) met it: the SDK's own title request was cut this way on its default run.
- **A stalled provider with a client still waiting is never given up on**: no deadline, no abandon, `settled()` hangs.
  A client that leaves during the balance check still has its request forwarded (then abandoned).
- **Concurrent calls at a balance of 1 millionth all pass the check**; 40 at once left −2.4 million millionths. REQ-PROD-62
  allows "the calls that were in flight", but nothing bounds how many are in flight.
- **Usage fields the gateway does not know are priced at nothing**, with a warning only (real replies carry
  `output_tokens_details` and `iterations`, per the probe); **dated model ids** are refused in a request and left
  unconfirmed when a reply names one.
- **`agentEnvironment` passes other routes and credentials through** (`CLAUDE_CODE_USE_BEDROCK`, `HTTPS_PROXY`, AWS keys,
  `ANTHROPIC_CUSTOM_HEADERS`) and does not set `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC`, without which the probe saw
  the SDK connect to two hosts besides the gateway.

## 4. Evidence and test strength

**Evidence.** Every quote the Source cells of REQ-TECH-69 to 73 attribute to `docs/evidence/agent-sdk.md` is there
(sections 1 to 4 and "Not found"). `lib/agent/prices.ts` (which the gateway prices with) matches `provider-prices.md`
§1.1 and agent-sdk §9 for Fable 5.2, Opus 5.5, Sonnet 5.5 and both Haiku 5.5 tiers; `provider-prices.md` itself says
its figures came through a summarising tool and should be spot-checked. For the credits rows: `elevenlabs-credits.md`
§1 has the rollover cap REQ-MON-14 cites ("up to 2x your quota (balance capped at 3x)"), §5 the stop at zero
REQ-PROD-62 cites ("your service will pause immediately"), §2 the small unit REQ-MON-12 cites. But see section 6 on
what §1 and §6 say about bought credits.

**Test strength.** `req-prod-57` plays "two channels, manual and autopilot" as two project ids: nothing about a channel
or a mode reaches lib/credits. `req-prod-62` proves the ledger's half (`chargeUpfront`, `canSpend`), not that a voice
call or renderer block is not started (no v1.4 voice tool or renderer exists). `req-prod-64` covers the refund half
only (its header says so). `req-mon-13` takes "verified" and "has a paid plan" as the caller's booleans. `req-tech-69`
checks `agentEnvironment` and the gateway's forwarding, not an agent process or its other traffic. `req-tech-70` asserts
the row, but only against the in-memory `FakeCharger`: no Charger backed by lib/credits exists (grep), so "deducts it"
and "raised to the team" are shown on a stand-in. `req-tech-71` asserts the gateway's half; its three real-SDK cases
are `todo`. `req-prod-59`, `60`, `req-mon-12`, `14`, `req-tech-72`, `73`, `77` assert their rows.

## 5. What each row says, against the code (verdicts)

| REQ-ID | Verdict | Evidence |
|---|---|---|
| `REQ-PROD-57` | **failing** | lib/credits keeps one balance with no cap, but no paid step pays from it: nothing outside the tests calls lib/credits; lib/pipeline and lib/jobs still reserve from lib/ledger's per-channel and autopilot caps. The row's "every paid step … is paid from it" is not true of the system today |
| `REQ-PROD-58` | planned (unchanged) | Needs the project loop, voice, renderer and a worker crash |
| `REQ-PROD-59` | passing | re-run; the conversion property; the display never shows more than there is; mutants M1, M2, M27 caught |
| `REQ-PROD-60` | passing | re-run; rates recorded per entry; a rate change alters no past entry or report |
| `REQ-PROD-61` | planned (unchanged) | Needs the voice tool, its retries, the renderer's blocks (`credits-return` covers only the ledger's return) |
| `REQ-PROD-62` | **failing** | C1 (an upfront step passes a balance that does not cover it, at REPEATABLE READ); W1 (a model call with a billing modifier is never deducted, so the stop at zero is never reached). At READ COMMITTED the upfront refusal and the deficit-filled-first hold |
| `REQ-PROD-63` | planned (unchanged) | Needs the host and the project's saved state |
| `REQ-PROD-64` | **failing** | The refund half holds (one entry, who and why, raises the balance). The crash report to the team with the cost charged for lost work is not built and not tested |
| `REQ-MON-12` | passing | re-run; one grant per creator and month under 6 at once; settings without defaults. Nothing yet calls the grant at the start of a month (the caller's) |
| `REQ-MON-13` | **failing** | Purchase, paid-plan refusal, deficit first, replay: hold. "At a price per credit that is a setting": no such setting exists and what a purchase cost is recorded nowhere |
| `REQ-MON-14` | passing | re-run; the edges in section 2. RISKs: the order of turn and grant is the caller's; bought credits and refunds expire (section 6) |
| `REQ-TECH-69` | planned (unchanged) | Needs the agent's process: "pointed at it and at nothing else" needs a network sandbox (the probe saw two other hosts without `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC`). The gateway's half holds |
| `REQ-TECH-70` | **failing** | W1, W2, W3; and no Charger backed by lib/credits exists, so the deduction and the alert are shown only on a stand-in |
| `REQ-TECH-71` | planned (unchanged) | The gateway's refusal holds. The real-SDK form was measured as research (937cf3d: a 402 is not retried, the session resumes) but the row's test still has its three `todo`s, and the pause needs the host |
| `REQ-TECH-72` | passing | re-run; byte-for-byte under hostile chunking; `Accept-Encoding: identity` is the README's stated exception |
| `REQ-TECH-73` | passing | re-run; credentials in odd casings and forms, disagreeing pairs, ended runs. Credentials live in memory (a restarted gateway forgets them; README) |
| `REQ-TECH-77` | passing | re-run; fuzzed reports equal the entries; a creator's report is the sum of their projects'; RLS under plain, legacy and current privileges. See section 6 on what "difference" means |

Changed in `RTM.md` (17 rows judged): 59, 60, MON-12, MON-14, TECH-72, 73, 77 to passing; PROD-57, 62, 64, MON-13,
TECH-70 to failing; PROD-58, 61, 63, TECH-69, 71 left `planned`.

## 6. Rows that are wrong or ambiguous

- **REQ-MON-14 against its evidence.** "Credits a creator has not used" includes bought credits and team refunds, so a
  paid creator loses bought credits above the cap at the next turn, and a lapsed one loses all of them. The evidence
  the row cites keeps them apart: ElevenLabs' cap is on a plan's monthly quota, and "PAYG credits expire 12 months
  after purchase" (`elevenlabs-credits.md` §1, §6). Say whether bought credits and refunds roll over, and for how
  long.
- **REQ-MON-14** does not say what happens when the next month's grant comes before the turn (the code refuses the
  turn for good, and the cap is then never applied).
- **REQ-TECH-77's "difference at the rates then in force".** The code values deducted credits at `CREDITS_PER_USD`,
  the plan's rate. Free-tier credits sold for $0 and bought credits at REQ-MON-13's own price (not recorded): the
  "difference" is not a margin for either. Say which price a credit is valued at, or record the price per source.
- **REQ-PROD-57 and §3.1.5's coexistence clause.** The section keeps the old reservation rows "until the code built to
  them is retired", while REQ-PROD-57 says every paid step is paid from the one balance. Both cannot be true of the
  running system; until the pipeline moves, REQ-PROD-57 is failing by its own words.
- **REQ-TECH-70** says "of every kind that is billed" but not what to do with a kind that is billed and not in the
  table (fast mode, US-only, server tools, priority tier): W1 shows that "leave it unconfirmed" means "free". Say
  "refused before forwarding" or "priced from evidence".
- **REQ-TECH-70's "a dropped connection"** reads as allowing the gateway to cut the provider when the client leaves;
  REQ-PROD-58 wants no provider cost absorbed. Say whether the gateway reads a reply to its end after the client goes.
- **REQ-PROD-62's deficit** is "no more than the calls that were in flight", with no bound on how many may be in
  flight (40 at once at 1 millionth). Say whether a bound is wanted.

## 7. Mutation

**A. lib/credits and its migration: 35 mutants** (`tmp/cv/mutants.mjs`, runner `tmp/cv/mutate.mjs`; each a copy of
`lib/`, `supabase/`, `tests/helpers`, `tests/sql` and the 13 credits test files with one exact edit, refused unless it
occurs once). "Caught" = a test failed that passes unmutated (my three FAULT tests excluded). The `none` control
survived.

| Mutant | Caught by |
|---|---|
| M1 conversion rounds down; M2 the database's formula rounds down | req-prod-59, 60, req-tech-77 and mine |
| M3 an exact cover refused (lib); M7 `canSpend` true at zero; M28 the upfront replay path removed; M29 the trigger refuses an exact cover | req-prod-62 |
| M5 the trigger's cover check removed | req-prod-62, req-tech-77, mine |
| M8 expiry not floored at zero; M9 a cap for free creators; M10 no out-of-order check; M11 next month wrong in December | req-mon-14 and mine (M11: the December test is mine; req-mon-14 caught it through 2026-12) |
| M12 a charge replay ignores the cost; M13 ignores the creator | req-prod-60 (M13 also mine) |
| M15 a purchase without a paid plan; M33 the verified flag ignored | req-mon-13 |
| M17 a return of any kind (lib) | credits-return, mine |
| M18 grant settings swapped | req-mon-12, 14, req-prod-57, 62, mine |
| M19 report value floored; M20 refunds omitted; M21 returns not counted | req-tech-77, mine |
| M22 the cost column readable by a creator; M23 every row readable | req-tech-77, mine |
| M24 no truncate trigger; M27 the display truncates; M31 the savepoint skipped | Implementer tests (and mine for M27, M31) |
| M14 a replay ignores the project; M26 the return mirror ignores the project; M34 key reuse across kinds accepted | **mine only** |
| M6 the trigger takes no lock | **mine only** (a new test: 20 direct-SQL writers at once) |
| M16 a purchase replay ignores the amount; M25 no one-grant-a-month index; M32 `created_at` not forced; M35 a refund replay ignores the amount | **mine only** (new targeted tests) |
| M4 lib's `chargeUpfront` takes no lock | **survives** (equivalent while the trigger takes the same lock) |
| M30 `rollover` takes no lock | **survives**: no test races a turn against charges (the expiry would be computed on a stale balance) |

Implementer tests alone: 25 of 35. With mine: 33 of 35.

**B. lib/gateway: 47 mutants** (`tmp/gw-mut/mutants.mjs`, runner `tmp/gw-mut/mutate.mjs`, log `tmp/gw-mut/run.log`;
the fork's run). The Implementers' five files alone catch 30 of 47. Caught only by the Verifier's files: G6 (a
malformed `Authorization` skipped), G10 (reply hop-by-hop headers kept), U10 (negative counts), M2 (`message_stop` not
required), M4 (lone CR), M9 (unknown encoding read as plain), M10 (an unended last event kept). Four that survived the
first run (U11 an unknown cache kind ignored, M3 an error event ignored, M8 any delta counted as final, M11 the copy
unbounded) are caught by tests the fork then added to `gateway-verify-sse`. Still surviving: G20 (the method check
removed; nearly equivalent, the body check refuses the same requests, though a GET to `count_tokens` with a body would
be forwarded as a POST), G24 (built wrongly: it only delays `openCall`, still before forwarding; means nothing), M5 and
M6 (a held-back CR, UTF-8 decoded per chunk: equivalent for measuring, since the provider's data always carries
`type` and a split character only lands inside a JSON string).

## 8. Old tests after the new migration

The tests that enumerate schema objects, roles, functions, triggers or `SECURITY DEFINER` (`req-tech-16`, `17`, `20`,
`30`, `45`, `62`, `67`, `jobs-verify2-grants`, `jobs-verify4-events`, `ledger-verify-rls`, `ledger-verify4-split`) and
a sample of ledger and jobs tests (`req-tech-15`, `22`, `46`, `49`, `req-prod-44`, `ledger-verify-fuzz`,
`jobs-verify-db`): 18 files, 177 tests pass, 1 fails: `ledger-verify4-split` › "a database at 20261204030000 …". It
picks "the last three migrations" by position and expects the first to be the cost-log split; that stopped being true
when `20261204050000` and `050100` were added in 8c21c6f, before this commit. **Not caused by the credits migration**;
the test should name its migrations, not count them.

## 9. My tests

New (FAULT tests fail now; RISK tests pass and record behaviour; the rest pass and record attacks refused):

| File | What it attacks | Fails now |
|---|---|---|
| `tests/credits-verify-guards.spec.ts` | the cover check under READ COMMITTED, REPEATABLE READ, SERIALIZABLE; 40-way mixed storm; 20 direct writers; CTE and multi-row inserts; cascade truncate; returns of returns, to other creators and projects; malformed entries; owner disabling triggers; API roles under plain, legacy and current privileges | C1 (×3) |
| `tests/credits-verify-months.spec.ts` | the month's turn (bought credits, refunds, order, December, caps at the edge, deficits); idempotency keys across kinds, creators, projects, amounts; arithmetic and settings at the edges; display rounding; what the margin report means | none |
| `tests/credits-verify-fuzz.spec.ts` | 3 seeds × 240 concurrent writes of every kind; balance, entries, keys, returns, grants, turns and both reports against an independent computation | none |
| `tests/gateway-verify-money.spec.ts` | billing modifiers; a failing close; concurrent calls at 1 millionth; the balance changing between check and reply; charger faults | W1, W2 |
| `tests/gateway-verify-crash.spec.ts` | replies the meter throws on | W3 |
| `tests/gateway-verify-sse.spec.ts` | SSE parsing under hostile chunking, line endings, sizes, duplicated and missing events, compression | none |
| `tests/gateway-verify-edges.spec.ts` | credentials, headers, paths, methods, smuggling shapes, the key in replies and logs, `agentEnvironment` | none |
| `tests/gateway-verify-fuzz.spec.ts` | exactly one of close or abandon after open, under seeded hostile providers and client aborts | none |

## 10. Final run

All 23 files (the 15 Implementer files and my 8), serially:

```
npx vitest run <23 files>
 Test Files  3 failed | 20 passed (23)
      Tests  6 failed | 199 passed | 3 todo (208)
```

The six failures are exactly the FAULT tests (C1 ×3, W1, W2, W3). `npx tsc --noEmit`: no error. `node
tools/check-rtm.js`: "All 161 live requirements have an RTM row." `git diff --stat -- lib supabase`: empty.

## 11. What I did not check

- A real Supabase project (plain Postgres 17 with the shim and the two default-privilege files), and whether any
  Supabase path (PostgREST, an RPC) runs at REPEATABLE READ by default (C1 depends on the isolation level).
- The real Agent SDK or any provider: the SDK's behaviour is taken from the probe note of 937cf3d, not re-measured.
  TLS upstream, HTTP/2, memory and CPU under many large concurrent streams, a gateway restart with runs in flight.
- A rollover racing charges (mutant M30 survives), the month's turn as a scheduled job, a grant at a real month start.
- What a real Charger (lib/credits plus the provider-call records of REQ-TECH-67) would do with an open or abandoned
  call: none exists.
- The timing of the credential check against forged tokens (coarse only).
- Docker-using tests and renders (not run, as briefed).
