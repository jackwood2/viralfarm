# Verification, phase 3: the agent gate, the runner interface, the timeline, 2026-12-04

Role: Verifier (`docs/ORCHESTRATION.md`, role 3). Second verification of `lib/agent/` after the fix round in commit
`c46a6bc`; the first is `docs/verification/render-host-agent-phase2-2026-12-04.md` (faults N14, N15). Scope:
`lib/agent/*.ts`, `tests/req-tech-52..54`, `tests/agent-verify-bound.spec.ts`, `tests/helpers/agent-fakes.ts`, and
how `lib/pipeline` calls the runner. I changed no product code: every mutation below was applied to one file,
tested, and restored with `git checkout`; `git diff --stat -- lib` is empty at the end. No provider was called and
no key was used.

## Summary

- **The fix round's claims hold for one call at a time.** Every model call in `lib/` goes through
  `gatedModelCall`; it counts before sending, clamps the output limit, admits only a call whose own worst case
  fits, and prices every prompt token at the dearest prompt rate of its tier (1-hour cache write) and the stage at
  the dearest rate of the dearest reachable tier. The Haiku tier line is right ("over 100,000": 100,000 is short,
  100,001 long). Costs are summed exactly in 10^-12 dollars and rounded up once; credits round up. An aborted or
  failed send is recorded at its worst case. The Implementer's 48 tests pass (`npx vitest run` on the four files,
  48 of 48); the two phase-2 FAULT tests now pass and are renamed FIXED, assertions unchanged.
- **It is not yet a bound in every case.** Six new faults, each with a failing test (P1 to P6 below). The worst:
  two calls made at the same time through one run's gate are both admitted against the same remaining budget
  (P1: 20,000 tokens billed under a 10,000 ceiling, 1.84x the reservation); and the provider's own token count is
  documented as an estimate, so a count a few tokens low at the Haiku tier line costs more than the reservation (P2).
- **Interface:** it now has what a real runner needs to run text-only agent loops (signal, container tools, per-call
  records, resume, `beforePaidCall`), but it cannot send an image, so the check stage's agent cannot look at a frame
  (I1), and the real runner is not built, so REQ-TECH-52's second sentence is unmet.
- **Mutation testing:** 27 mutants. The Implementer tests kill 19. Of the 8 they miss, my tests kill 6; the
  remaining 2 are equivalent (dead code while the reservation is at least the worst case).
- **Rows:** `REQ-TECH-52` failing, `REQ-TECH-53` failing, `REQ-TECH-54` failing (was passing: P6, a valid timeline
  is refused). `node tools/check-rtm.js`: "All 132 live requirements have an RTM row."

## Verdicts

| REQ-ID | Verdict | Evidence |
|---|---|---|
| `REQ-TECH-52` | **failing** | The row's test passes (18 of 18). But: the real Claude runner does not exist (the requirement names two implementations); the stand-in throws instead of ending in `failure` when the counting call fails (P4), against `runner.ts`'s own contract; resume state is trusted as given (P5); the request shape cannot carry an image, which the check stage's "look" needs (I1). |
| `REQ-TECH-53` | **failing** | The row's test passes (14 of 14, including the 3,000-run property test, highest cost / worst case 1.000). But the runner does not always stop at the token ceiling: concurrent calls pass it (P1), and an under-count passes it and the reservation (P2); a malformed reply loses the record of a billed call (P3). |
| `REQ-TECH-54` | **failing** | The row's test passes (12 of 12) and a 20,000-timeline seeded fuzz agrees with an oracle written from the requirement's words on every case it generated. But beats whose lengths add up to exactly `MAX_VIDEO_SECONDS` (or `MIN_`) can be refused, because the total is a floating-point sum (P6). Nothing the requirement forbids was accepted. |
| `REQ-PROD-44` (not my row) | no change | The ledger holds the cap even when the agent overshoots: `settle` records at most the reservation and raises an alert, and `lib/jobs` logs a late cost above the reservation at the reservation with `late_cost_over_worst_case`. So P1/P2 overspend is ViralFarm's provider cost, never the creator's cap. The row's formula is itself wrong (below). |
| `REQ-PROD-48` (not my row) | no change | Row is `planned`; `tests/req-prod-48.spec.*` does not exist. The token ceiling is enforced by the gate; the round ceiling only by a runner that calls `beginRound` (I3). |

## Claims checked

| Claim (c46a6bc) | Checked how | Result |
|---|---|---|
| Every model call goes through `gatedModelCall` | `grep` for `send(`, `countTokens(`, `ModelClient`, `anthropic`, `fetch(` across `lib/`, `worker/`, `engine/`, `tools/`. `lib/pipeline/stages.ts` reaches the model only through `ctx.agent.run(...)`. The only `ModelClient` is the stand-in's, inside `scripted.ts`. The `fetch` calls in `engine/` and `worker/` load data URLs and a words file. | Holds, but only by convention: the gate is one exported function; nothing stops a future `AgentRunner` from calling a provider directly. The real runner must be reviewed for this. |
| Counts the prompt before sending | Code read (`budget.ts` step 3); P2 test | Holds; the bound then depends on the count, which the provider calls an estimate (P2) |
| Clamps output to what is left | M6, M7, M26 mutants; context-window test added | Holds (token ceiling, 128K per call, context window) |
| Admits a call only if its worst case fits the reservation | Code read; M8 | Holds for sequential calls; not for concurrent ones (P1). The money clamp never binds while the reservation is at least the worst case (M8 is equivalent) |
| Prices every token at the dearest rate it could be billed at | Per-call: input, 5m write, 1h write, read, max taken (M3, M4 killed). Stage: dearest of every kind in every reachable tier (M19 killed) | Holds for every priced feature the request can ask for |
| 3,000-run random test never exceeded the bound | Re-ran; read the test; added 500 seeded runs straight on the gate with counts at or above the truth | Holds, but every one of those runs calls sequentially with exact or high counts, so they cannot find P1 or P2 |
| Abort signal, container tools, per-call records, resume, `beforePaidCall` | Tests in `req-tech-52`; my tests on abort during the count, during `beforePaidCall`, during the send | Present. Abort during the send: the call is recorded at its worst case. Abort during the count: nothing sent or recorded (the count is free, quoted below) |

### Priced features in `docs/evidence/provider-prices.md`, one by one

| Feature | How it is bounded | Verdict |
|---|---|---|
| Cache writes, 5-minute and 1-hour | Per call, every prompt token at max(input, 5m, 1h, read); stage at max of all kinds | Bounded (test: a prompt of 1-hour writes is checked at $8 on Opus 5.5) |
| Haiku 5.5 long-prompt tier, boundary | `tierForPrompt` uses `<= 100,000` short; evidence "over 100,000"; reach uses `below < maxTokens`, and a prompt needs prompt+1 to fit, so the reach is conservative by one | Correct (M1 and M2 killed) |
| Tools priced outside tokens (web search, code execution, Managed Agents time) | `request.ts` refuses any field, block type or tool shape that could ask for one; a reply with a non-token cost ends the run | Bounded at the request shape; relies on the real runner mapping the shape "field for field" (not enforced on what `send` puts on the wire) |
| Tool-use system prompt overhead (evidence 1.3, 286 tokens) | Inside the count (count_tokens accepts tools) | Bounded |
| Batch | Cannot be asked for; cheaper anyway | Bounded |
| Fast mode, US-only inference (1.1x), service tier | Refused by the request shape | Bounded |
| Thinking tokens | Cannot be asked for. If the shape gains `thinking`, the API says "Thinking tokens count toward your `max_tokens` limit", so they stay inside the output clamp | Bounded |
| Usage larger than requested | Output over the limit: caught as `count_mismatch` (test added; M11 now killed). Prompt over the count: caught, but after billing (P2) | Detected, not prevented |
| Count lower than actual | Not prevented (P2) | **Not bounded** |
| Concurrent calls in one run | Not prevented (P1) | **Not bounded** |
| Integer direction | `ceilMicros` rounds up; `callsCostMicros` sums exactly, rounds once (test: 3 x 0.4 micro = 2, not 3, not 1); `creditsFromMicros(1) = 1` | Correct |
| The counting call failing or costing | Free (quoted below); a failure throws out of the run (P4); nothing is recorded, which is right since a count is not billed | Cost right; contract wrong |
| Overrides | `PRICE_*` environment variables may set any price, including below the evidence; the entry says "overridden by configuration" | By design; a configured price is not evidence (`REQ-EVID-01`) |

## Faults, ranked

Each has a failing test in `tests/agent-verify2-gate.spec.ts` or `tests/agent-verify2-timeline.spec.ts` whose title
starts with `FAULT`.

**P1 (high, REQ-TECH-53). Concurrent calls pass the token ceiling and the reservation.** `gatedModelCall` reads
`tokensLeft` and `leftExact()` before awaiting the count, `beforePaidCall` and the send, and only `add`s the call when
the reply comes back. Two calls started together are each given everything that is left.
Reproduction: Sonnet 5.5, ceiling 10,000 tokens (reservation 100,000 micros); two `gatedModelCall`s under
`Promise.all`, each a 1,000-token prompt, each writing all it is allowed. Both are sent with `maxOutputTokens`
9,000; the run bills 20,000 tokens and 184,000 micros. An agent loop that runs two sub-tasks at once (or a runner
that pipelines a call while a tool runs) would do this. Fix: reserve each admitted call's tokens and worst case
in the budget before the first `await`, and settle it to the billed amount when the reply comes (or keep it at
the worst case on an unknown end); or make the gate a queue so calls on one budget are one at a time.

**P2 (high, REQ-TECH-53). The bound rests on a count the provider calls an estimate.** Token-counting page
(https://platform.claude.com/docs/en/build-with-claude/token-counting, read 2026-12-04): "The token count is an
**estimate**. In some cases, the actual number of input tokens used when creating a message might differ by a
small amount." The gate catches a billed prompt larger than the count only after the call is billed.
Reproduction: Haiku 5.5, ceiling 100,000 (reserved at the short tier, 50,000 micros); a prompt that is really
100,001 tokens counted as 99,999. The gate admits it at the short tier with 1 output token; it is billed at the long
tier: 100,001 x $0.50 + 1 x $2.50 per MTok = 50,003 micros, over the reservation, and 100,002 tokens, over the
ceiling. Away from the tier line a small under-count still passes the token ceiling but stays inside the money,
because no prompt rate is as high as the output rate the reservation uses. Fix: a count margin in the gate
(admit `count x (1 + m) + k`), and treat a prompt within the margin of a tier line as the dearer tier; the margin is
a third-party fact and needs an evidence row, or a measured figure in `docs/research/`.

**P3 (medium, REQ-TECH-53, REQ-TECH-24). A reply whose usage cannot be read loses the record of a billed call.**
`assertUsage` runs after the send and throws; `budget.add` is never reached, so the call is in neither `calls` nor
the cost, and the gate throws instead of returning a failure. The Messages API documents `cache_read_input_tokens`
and `cache_creation_input_tokens` as "number or null" and `cache_creation` as "CacheCreation or null"
(https://platform.claude.com/docs/en/api/messages/create, response `usage`, read 2026-12-04), so a runner that
passes them through unmapped hits this. Reproduction: a client returning `cacheReadTokens: null`. Fix: on an
unreadable usage, record the call at its worst case (as for a call whose answer never came) and return a failure.

**P4 (low, REQ-TECH-52). Errors are thrown, not reported.** `runner.ts`: "Errors inside the run are reported as a
`failure`, not thrown." A counting call that fails (`count_tokens` has its own rate limit), a `beforePaidCall` that
throws, a bad tool path (the Implementer's own test expects that rejection) all reject `run()`. Nothing is lost
in money (a count is free and nothing was sent), but the pipeline gets an exception, not an outcome. Reproduction:
`ScriptedRunner` with `countTokens` that throws.

**P5 (low, REQ-TECH-52). Resume state is trusted as given.** `ScriptedRunner` reads `roundsPlayed` with `Number(...)`
and no check: `99` or `"NaN"` skip every round and end in `result` with no call; `-1` or `1.5` throw. The interface's
`ResumeState` has no integrity or validation contract. Today the pipeline never passes `resume` (no call site sets
it) and the money cannot be affected (each attempt is gated afresh), so this is a contract gap for the real runner:
a resumed conversation must be validated (shape, model, stage, a hash of what produced it) before it is trusted.

**P6 (low, REQ-TECH-54). A valid timeline can be refused at a bound.** The total is `reduce((s, b) => s + b.seconds)`
in floating point: hook 0.1 + body 59.7 + cta 0.2 is 60 seconds and sums to 60.00000000000001, refused against a
60-second maximum ("runs 60.00000000000001 seconds"); 0.1 + 13.2 + 1.7 sums to 14.999999999999998, refused against
15. The same lengths in another order pass. Fix: compare in whole milliseconds (round each beat), or allow a
tolerance of a microsecond. The fuzz found no case where the validator accepts something the requirement forbids.

### Interface gaps (no failing test; for the real runner's design)

- **I1. No image or document block.** `request.ts` allows only `text`, `tool_use` and `tool_result` with string
  content. The check stage's agent is meant to look at the draft (REQ-PROD-55, "look-and-fix rounds"); it cannot be
  shown a frame. Images are tokens and `count_tokens` counts base64 images ("Send images and PDFs as base64 to
  count them"), so an `image` block with a base64 source would stay inside the bound; a `url` or `file` source would
  not be countable ("returns an `invalid_request_error` for ... `image` or `document` blocks with a `url` or `file`
  source") and must stay refused.
- **I2. A send that fails is always recorded at its worst case.** Right when the outcome is unknown, but an
  overloaded or rate-limited answer (no tokens billed) also burns the reservation, so a retry policy will run a
  stage out of budget after one or two retries. The `ModelClient` has no way to say "the provider refused before
  billing". Not a bound fault; a usability one.
- **I3. The round ceiling is on the runner's honour.** `gatedModelCall` does not check rounds; a runner that never
  calls `beginRound` makes calls with `rounds` at 0. Money is still bounded by tokens.
- **I4. No provider request id in `CallRecord`**, so a call cannot be reconciled with the provider's usage report.

### What a real Claude runner must implement

1. A `ModelClient`: `countTokens` through `POST /v1/messages/count_tokens` with exactly the request that will be
   sent (system, tools, messages, `cache_control` where `cache` is set), with a safety margin until P2 is fixed;
   "Token counting is **free to use** but subject to requests per minute rate limits", separate from message limits.
   `send` through `POST /v1/messages` with `max_tokens` = the gate's `maxOutputTokens` and nothing the shape does
   not hold (no `thinking`, `speed`, `inference_geo`, `service_tier`, server tools, `mcp_servers`, `container`),
   passing the signal to the SDK. Usage mapped: `input_tokens`, `output_tokens`,
   `cache_read_input_tokens ?? 0`, `cache_creation.ephemeral_5m_input_tokens` and `ephemeral_1h_input_tokens`; when
   `cache_creation` is null but `cache_creation_input_tokens` is not, count those at the 1-hour rate; a non-zero
   `server_tool_use` reported as a non-token cost.
2. The loop: `beginRound`/`endRound` per look-and-fix round; calls one at a time (P1); each `tool_use` run through
   `AgentTools` (`run` with a time limit, `readFile`, `writeFile`) and answered as a `tool_result`; stop reasons
   handled: `end_turn` (parse the result; the timeline through `validateTimelineText`), `tool_use`, `max_tokens`
   (the ceiling), `refusal` (the API's is "when streaming classifiers intervene"; an idea the model declines in
   text must be detected separately to give REQ-PROD-52's reason), `model_context_window_exceeded`.
3. Every error caught and returned as a `failure` with a cause (P4); `resume` state that it validates (P5).
4. The interface is sufficient for a text-and-tools loop. It is **not** sufficient for an agent that looks at
   rendered frames (I1).

## Mutation testing

Harness: a script in my scratch folder, outside the repo. Each mutant changes one exact string in one file
(refused unless it occurs exactly once), runs the Implementer files (`req-tech-52`, `53`, `54`,
`agent-verify-bound`) and my two files with vitest's JSON reporter, counts tests that fail beyond the baseline, then
`git checkout`s the file. Baseline: Implementer 0 failing, mine 6 (the FAULT tests).

| # | Mutant | Implementer tests | agent-verify2 |
|---|---|---|---|
| M1 | Haiku tier line `<=` to `<` | survived | killed |
| M2 | reachable-tier off by one | killed | killed |
| M3 | prompt checked at plain input rate | killed | killed |
| M4 | 1-hour write left out of the dearest prompt rate | killed | killed |
| M5 | ceiling check `prompt + 1` to `prompt` | killed | killed |
| M6 | output not clamped to tokens left | killed | killed |
| M7 | no 128K per-call limit | killed | survived |
| M8 | no money clamp | survived | survived (equivalent: never binds while reservation >= worst case) |
| M9 | in-flight aborted call costs 0 | killed | killed |
| M10 | a send error not recorded | survived | killed |
| M11 | no check of output over the limit | survived | killed |
| M12 | no check of prompt over the count | killed | survived |
| M13 | mismatched call priced at the counted tier | survived | killed |
| M14 | `beforePaidCall`'s no ignored | killed | survived |
| M15 | no reachable-tier check in the gate | survived | survived (equivalent: the ceiling check already keeps every sent prompt in a reachable tier) |
| M16 | cost summed from rounded calls | killed | killed |
| M17 | round ceiling `>=` to `>` | killed | survived |
| M18 | reservation below the worst case accepted | killed | survived |
| M19 | stage worst case at output rate only | killed | survived |
| M20 | extra top-level request field allowed | killed | survived |
| M21 | hook-first check removed | killed | killed |
| M22 | maximum made exclusive | killed | survived |
| M23 | body requirement removed | killed | killed |
| M24 | whitespace text accepted | killed | killed |
| M25 | abort check after `beforePaidCall` removed | survived | killed |
| M26 | context-window clamp removed | survived | killed |
| M27 | `..` allowed in a tool path | killed | survived |

Implementer tests: 19 of 27 killed. With my tests: 25 of 27; the 2 left are equivalent. `git diff --stat -- lib`
after the run: empty.

## Requirement rows that are themselves wrong or short

- **`REQ-PROD-44`**: "for an LLM call, input tokens plus `max_tokens` at the provider's rates". Input at the input
  rate is not a worst case: a prompt token written to the 1-hour cache costs 2x input (evidence 1.1), and a Haiku 5.5
  prompt over 100,000 tokens moves every token to the dearer tier. The row should say "each input token at the
  dearest rate it can be billed at (including cache writes and the prompt-size tier) plus `max_tokens` at the
  output rate". The code does this; the row does not say it.
- **`REQ-TECH-52`'s RTM row** tests only the stand-in, but the requirement says the real Claude runner is an
  implementation too. No free test can show that; the row should name what will (a recorded-reply test of the
  real runner's mapping, with no provider call), or the requirement should say the real runner is a later row.
- **`REQ-TECH-53`** says "a maximum number of tokens" without saying which. The code counts all billed tokens
  (every prompt kind plus output, over all calls). That is the reading that makes the worst case a bound; the row
  should say so.

## Commands run

- `npx vitest run tests/req-tech-52.spec.ts tests/req-tech-53.spec.ts tests/req-tech-54.spec.ts tests/agent-verify-bound.spec.ts`:
  48 passed (`req-tech-53` uses its own database `tech53` in the local Postgres, as written by the Implementer).
- `npx vitest run tests/agent-verify2-gate.spec.ts tests/agent-verify2-timeline.spec.ts`: 18 tests, 6 FAULT tests
  fail as named, 12 pass; fuzz line "20000 agree, 0 differ only by a float total at a bound, 1653 valid by the requirement".
- `npx tsc --noEmit`: no error in `lib/agent` or my files.
- `node tools/check-rtm.js`: "All 132 live requirements have an RTM row."

## Not checked

- No real provider call; the API behaviour cited is from the two documentation pages named above, read through a
  summarising fetch tool on 2026-12-04, not byte-exact. The count's error size ("a small amount") is not measured.
- The real Claude runner does not exist, so nothing about its mapping was tested.
- `lib/pipeline`'s stage runners were read for how they call the runner, not tested (they need Docker and the
  database, which other Verifiers are using). Read only: the check stage's fix rounds pass a shrinking token
  ceiling and sum the calls once, which keeps the stage inside its worst case (P1 and P2 aside); the fallback
  `agentCost` for a runner that reports no calls prices all cache writes at the 5-minute rate, which under-prices
  1-hour writes (only a runner written before `calls` existed reaches it).
- The ledger's cap behaviour on an over-reservation cost was read in `lib/ledger/ledger.ts` and `lib/jobs/jobs.ts`,
  not re-tested here.
- `localFolderTools` symbolic-link races and `containerTools` against a real container were not attacked beyond the
  Implementer's tests.
