# Handover: fourth Verifier pass over credits and gateway (commit 4a63054)

## The task

A Verifier (`docs/ORCHESTRATION.md`, role 3) is judging commit 4a63054 ("fix(credits,gateway,ops): the third
Verifier's four faults; the sweeps put on a timer") on branch `yesh/overnight-2026-12-04`, against the current words of
`docs/REQUIREMENTS.md` §3.1.5 (REQ-PROD-57 to 64), REQ-MON-12 to 14, §5.2 (REQ-TECH-69 to 73), REQ-TECH-77 and
`docs/DECISIONS-PENDING.md` items 82 to 85, and the owner's rule that ViralFarm absorbs no provider cost. Deliverables:
re-run the named tests, judge whether the third report's faults (C3-1, C3-2, G3-1, G3-2) are closed, attack the new
code, mutation-test on copies under `tmp/`, re-judge six earlier Verifier tests that fail on purpose, write new tests
(`tests/credits-verify4-*.spec.ts`, `tests/gateway-verify4-*.spec.ts`; "FAULT (severity) ..." fails now, "RISK ..."
passes), set Status cells in `docs/RTM.md` for judged rows only, and write
`docs/verification/credits-gateway-4-2026-12-04.md` (style of the three earlier reports), answering at the top: trust
with customers' money, yes or no. Rules: no change to `lib/` or `supabase/`; no commit, push, stash, branch switch,
`npm install`; do not touch or judge `lib/render`, `lib/runner/tools.ts`, `tests/render-*` (another agent's); no Docker
job containers, no render/pipeline tests; no `.env`; no absolute machine paths or keys in files.

## Split of work

- Parent Verifier: credits side (lib/credits, the migration, lib/ops scheduler/health, lib/screening's charger),
  `docs/RTM.md`, the report.
- A fork of the Verifier: gateway side (lib/gateway: bounded JSON scan, error handling, per-creator buffers and
  `clientStallMs`, spill file, `issueRunCredential({kind})`, gateway mutation under `tmp/gw4-mut/`, the two failing
  tests in `tests/gateway-verify3-requests.spec.ts`, retitling G3-1/G3-2 in `tests/gateway-verify3-money.spec.ts`).
  Its files: `tests/gateway-verify4-money.spec.ts`, `tests/gateway-verify4-requests.spec.ts`,
  `tests/helpers/gateway-verify4-child.ts`. It was asked to `touch tmp/cv4/fork-done` just before handing back. If it
  never reports, read its test files and run them; its findings are otherwise unknown to the parent.

## Finished (with evidence)

1. Baseline: the 28 files (`req-prod-57..62`, `req-mon-12..14`, `req-tech-69,70,72,73,77`, `credits-*`, `gateway-*`):
   4 files failed, 6 tests failed / 323 passed (329) — exactly the six named. Log: `tmp/cv4/baseline.log`. The third
   report's four FAULT tests pass. `npm run typecheck`: 0 errors. `node tools/check-rtm.js`: 162 rows.
2. Implementer's changed tests read: none weakened (req-mon-12, req-mon-14, req-prod-58, req-prod-62).
3. The four credits tests of the six rewritten (all judged right; pass): `credits-verify-months` (two tests: the old
   order now refused `out_of_order`), `credits-verify2-money` (F2 late turn), `credits-verify3-money` (TZ RISK →
   UTC-calendar test). Also retitled in `credits-verify3-money`: C3-1 and C3-2 FAULT → "closed in 4a63054 (was FAULT…)",
   and the BOUGHT_CREDITS_MONTHS RISK → "narrowed in 4a63054". The three files: 51/51 pass.
4. New file `tests/credits-verify4-money.spec.ts` (20 tests; 2 fail by design: C4-1, C4-2). Last full run: 18 pass,
   2 fail.
5. Credits mutation: `tmp/cv4/mutants.mjs` (30 mutants + BASE), runner `tmp/cv4/mutate.mjs` (slots) and
   `tmp/cv4/mutate2.mjs` (single, dir via env DIR), logs `tmp/cv4/mutate-*.log`. 27 caught; survivors P3 (sweep recheck
   removed; guard backs it), T2 and B3 (`<` for `<=`, equivalent to the µs/ms).
6. RTM cells set already: REQ-PROD-57 failing (reason re-pointed to report 4), REQ-MON-13 failing (re-pointed),
   REQ-MON-14 → passing. NOT yet set: REQ-PROD-58, 59, 60, 62, REQ-MON-12, REQ-TECH-69, 70, 72, 73, 77 (see below).
7. Report draft written with placeholders (GATEWAY_VERDICT, ANSWER_PARAGRAPH, FORK_*, G31_ROW, G32_ROW, GW_*,
   FAULTS_HERE, VERDICTS_TABLE, FINAL_RUN) to fill once the fork reports.

## The fork's findings so far (read from its test files, not yet from its report)

- `gateway-verify4-requests`: FAULT (medium) request bodies still arriving held in memory with no per-creator or total
  bound (24 connections × 63 MiB ≈ +1.5 GiB); FAULT (low) eight 62 MiB bodies of escaped quotes hold the event loop
  2–4 s for another creator's stream.
- `gateway-verify4-money`: RISKs — DB down past pendingRetryMs leaves the call open until restart/replay or hand
  settlement; a spill line is trusted as written (charges an open call's creator at any cost); an unfinished replay
  orphans lines in `<spill>.replaying-<pid>-<time>`; clientStallMs does not fire while the provider streams; the real
  Agent SDK 0.3.336 re-sends a request whose streamed reply was cut (a second charge).
- G3-1, G3-2 retitled as closed; both `gateway-verify3-requests` RISKs rewritten as closed.

## In the middle of

The fork has reported (findings now in the report). All RTM cells set (PROD-57, 58, 62, MON-13, 14, TECH-70, 72).
Report filled except FINAL_RUN. Running the final run of 31 files into `tmp/cv4/final.log`.

## Remaining, in order

1. Get the fork's findings (or read/run its `tests/gateway-verify4-*.spec.ts` yourself).
2. Fill the report placeholders; remove "IN PROGRESS".
3. Set remaining RTM cells. Parent's intended verdicts (credits side): REQ-PROD-58 failing (C4-1, C4-2 screening;
   voice/renderer/crash rerun not all built; plus any gateway fault); REQ-PROD-59, 60, REQ-MON-12, REQ-TECH-77 passing
   (re-run); REQ-PROD-62 passing unless the fork found a fault in the gateway's refusal path; REQ-TECH-70 failing (C4-2:
   an open screening call is never raised; plus gateway faults if any); REQ-TECH-69 stays planned; REQ-TECH-72 and 73
   per the fork.
4. Final run of the 28 files plus `credits-verify4-money` and the fork's two new files; typecheck; check-rtm; confirm
   `git diff -- lib supabase` shows only the other agent's `lib/runner/tools.ts`.
5. Final message to the coordinator (under 500 words).

## Findings not yet fully in the report (all have tests in `tests/credits-verify4-money.spec.ts`)

- C4-1 (medium): lib/screening's `ScreeningCharger` (own table `project_screening_calls`) — a screening call abandoned
  with its measured cost is never charged: the sweep reads only `credit_model_calls`; a late or replayed closeCall is
  routed to the inner charger (`not_found`), which the gateway drops as settled; the table refuses hand settlement.
  lib/screening does not use the new `kind: 'screening'` credential.
- C4-2 (low): an open screening call is never raised (`raiseOpenModelCalls`/health read only `credit_model_calls`);
  a spill replay after restart drops it.
- RISKs: a pending charge is not in the balance until swept (≤1 min); a pending call whose key is taken fails every
  sweep for ever and holds one of the 500 places per run; service_role can write off a pending call at 0 by SQL; the
  `credit_balances` view shows expired lots until the sweep; no process starts a scheduler and `health()`'s default
  task list omits the credit tasks; `spillFile` has no default; `replaySpill` renames to `.replaying-<pid>-<ts>` and a
  kill before unlink orphans those lines (noticed by reading; the fork may have tested it).
- Timings (median, local Postgres): at 100,000 entries charge 1.3 ms, gateway call DB work 35–37 ms, canSpend 27–30 ms,
  upfront 71 ms, balanceParts 275–325 ms, startBillingMonth 300–366 ms; while a purchase is due and unswept canSpend
  305–350 ms, upfront 360–400 ms. At 10,000: all under 40 ms. expireDuePurchases over 2,000 creators 5.1–5.6 s;
  chargePendingModelCalls 500 calls 1.1–1.3 s. Linear balance sum ≈ 0.27 µs/entry.
- The migration was edited in place (no new migration file): a database built from the old version would not get the
  new columns/outcome/trigger branch.

## Files created or changed by this pass

- `tests/credits-verify4-money.spec.ts` (new), `tests/credits-verify-months.spec.ts`,
  `tests/credits-verify2-money.spec.ts`, `tests/credits-verify3-money.spec.ts` (rewrites/retitles).
- `docs/RTM.md` (three cells, above), `docs/verification/credits-gateway-4-2026-12-04.md` (draft), this file.
- The fork: `tests/gateway-verify4-*.spec.ts`, `tests/helpers/gateway-verify4-child.ts`, edits to
  `tests/gateway-verify3-money.spec.ts` and `tests/gateway-verify3-requests.spec.ts`.
- Scratch (git-ignored): `tmp/cv4/`, `tmp/gw4-mut/`.

## Background and clean-up

- Test databases are created per test file as `vf_ledger_<label>_<pid>_<n>` on port 54329 and dropped at the end; a
  killed run leaves one behind: list with `psql` on the admin URL and drop those matching `vf_ledger_cverify4%` or
  under `tmp/cv4/mut/run-*` runs.
- Mutation work dirs `tmp/cv4/mut/run-*` can be deleted. No mutation process should still be running (all logs
  complete); check with `pgrep -f mutate` and kill if any.
- The fork may still be running gateway tests or mutants (`tmp/gw4-mut/`); `pgrep -f gw4` to find them.

## Traps

- The global sweeps (`expireDuePurchases`, `chargePendingModelCalls`) act on every creator in the test database:
  tests in one file affect each other (a sweep at a future `now` expires other tests' purchases; a stuck pending call
  makes `charge_pending_model_calls` heartbeats fail).
- `boughtAt` fixtures skip the insert trigger (`session_replication_role = replica`); without `expires_after_months`
  a row follows the current setting and is ignored by the trigger's due check.
- Bulk `model` entries must satisfy the shape check: `-micro_credits = ceil(cost × 1e6 / covers)` (cost 1, covers
  500 → −2000).
- The mutation runner copies `lib`, `supabase`, `tests/helpers` and the credits tests at the start of each mutant;
  editing tests mid-run changes later mutants' runs.
