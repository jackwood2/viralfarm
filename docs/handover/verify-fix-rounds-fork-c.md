# Handover: fork C (credits, credits migration, run-scheduler) of the fix-rounds Verifier pass

DONE (reported to the parent).

## Task
Re-run credits/ops/req files; attack the credit_balances view, credits_read, charger.raise,
tools/ops/run-scheduler.ts (fe411a6); mutation on a copy under tmp/fr5-cr/. Tests:
tests/credits-verify5-*.spec.ts, tests/ops-verify5-*.spec.ts.

## Done
- Re-runs, one per invocation, all pass: credits-return 4, -verify2-money 16, -verify3-buckets 3, -verify3-money 17,
  -verify-fuzz 3, -verify-guards 19, -verify-months 18, req-mon-12 5, -13 6, -14 26, req-prod-57 5, -58 21, -59 4,
  -60 9, -62 15, -64 7, req-tech-77 15, ops-verify2-watch 5, ops-verify-costs 5, ops-verify-log-worker 1,
  ops-verify-watch 3, screening-gateway 11. (credits-verify4-money was run by the parent: 20/20.) No earlier test to re-judge.
- tests/credits-verify5-view.spec.ts (7 tests pass): view = balance() = own model on 60 random histories as owner,
  service_role, creator; stranger no row; anon 42501; due_unexpired at expiry-1ms/at/+1ms = model; RLS inside
  due_unexpired for another creator at any instant; granted columns exact, no cost/rate/giver/key; credits_read has
  only two INVOKER functions, no API role can create/replace/alter; charger.raise filters detail.
- FINDING (RISK, measured): view read while a purchase is due is quadratic in voice charges+returns that drew on a lot
  (arrays grown by concatenation, each return scans all draws): 10k voice entries 1.7 s, 20k 6.9 s, 40k 26 s
  (model-only 100k: 0.27 s). Money checks use JS derive (linear); only the creator's displayed row is slow, and only
  while a purchase is due and unswept.

- tests/ops-verify5-scheduler.spec.ts (6 pass): six tasks + heartbeats, no password printed, SIGTERM exit 0; a task
  throwing each run (BOUGHT_CREDITS_MONTHS bad) -> error + heartbeat, others go on; two copies: 1500 due purchases
  expired once each, no overlapping runs, busy seen; SIGTERM mid-run finishes (exit 0); second signal exit 1 at once;
  short grace exit 1, next start finishes, no double expiry; DB reset/refused 5 s -> failures reported, recovers.
- RISK (scheduler): DB silent (accepts, never answers) -> NO result line for 8 s even with a 2 s task timeout: connect
  hangs outside the timeout, tick waits for all tasks, pool has no connect/query timeout or keepalive.
- RISK: purchase with null expires_after_months (only trigger-skipped writes) -> view uses 12, balance() uses env.
- Mutation (tmp/fr5-cr/mutate-sql.log): killed D3 D4 D7 D9 D12 D13 V1 E1 G1 G3 B1 R1 R2 R3; survived D1 D5 D14
  (edge tests added, re-running), D2 D6 D8 D10 D11 G2 (judged equivalent for well-formed data / defence in depth).

- Mutation round 2 (tmp/fr5-cr/mutate-2.log): D1 D5 D14 killed by the new edge tests; S1-S5 (second signal, grace
  exit code, pool error handler, abort, credits tasks dropped) all killed by ops-verify5-scheduler.
- Final: credits-verify5-view 11/11, ops-verify5-scheduler 6/6; tsc clean for both files.

## Remaining
(none)

## Files changed
- docs/handover/verify-fix-rounds-fork-c.md
- tests/credits-verify5-view.spec.ts (new)
- tests/ops-verify5-scheduler.spec.ts (new)
- tmp/fr5-cr/ (git-ignored: copy, mutants.mjs, mutate.mjs)
