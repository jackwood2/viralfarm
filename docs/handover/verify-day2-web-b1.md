# Handover: fork B1 (payments part of e07c0b8 and web's payment routes)

Parent: docs/handover/verify-day2-web.md. Tests: tests/payments-verify7-*.spec.ts. Mutation copy: tmp/v7-b1/.

## Steps done
- Read the lib/payments diff of e07c0b8, web/server/payments.ts, routes.
- payments-verify6-attacks: 20/21; faults 1, 2, 4 now pass; fault 3 (ended plan keeps credits) still fails (README: owner decides).
- Each alone, all pass: payments-fix-day2 22, req-mon-06 4, 07 8, 08 17, 12-stripe 6, 13-stripe 7, req-mon-12 5, 13 6, 14 26.
- Leads: web errorResponse does not map `plan_needs_payment` (500 generic; portal URL lost); webhook route buffers a
  chunked body with no length before any limit; Stripe calls inside open DB txn + creator advisory lock; retry of apply
  after a cancel could lose the duplicate marker (low).

- tests/payments-verify7-attacks.spec.ts: 10 tests, 1 FAULT fails (medium: plan-page clicks of one creator hold the
  pool; another's `select 1` waited 7.2 s, pool 4, Stripe 250 ms), 9 pass (fails closed on list/expire/create errors;
  RISK: an uncancellable duplicate blocks the creator's notices with 500, no alert row; RISK: keeper by age keeps an
  ending sub; equal-created deterministic; older past_due cancelled; first sale OK; incomplete -> portal).
- tests/payments-verify7-web.spec.ts (built app): 2 FAULT fail: overdue Subscribe -> 500 generic (low); 16 scripted
  Subscribe requests of creator A -> creator B's /api/credits took 17.7 s (alone 16 ms) (medium).

- Stripe test mode (STRIPE_TEST_MODE_TESTS=1): 4/4, including the duplicate cancelled with the marker and a second page
  expiring the first at real Stripe.
- Retitled the three closed day-2 FAULTs in tests/payments-verify6-attacks.spec.ts (old titles in comments); fault 3
  (ended plan keeps credits) kept failing.
- Mutation: tmp/v7-b1/ (base copy, mutants.mjs, mutate.mjs), running; results in tmp/v7-b1/mutate.log.
- Leads not tested (W1's area): web routes read the whole body (`req.arrayBuffer()`) before any size check, also the
  webhook route when no content-length is sent. One creator's clicks multiply Stripe calls (up to ~14 per click):
  Stripe's rate limit is shared by all creators (read only).

- Mutation done: 25 of 36 killed. Survivors: C5 (recorded pages not re-checked when Stripe's list lags), C8, C10/C11
  (a plan page would expire the creator's open PACK page), C12, S1 (has_more), S2 (equivalent), S3 (incomplete vs
  past_due rank), S6/S7 (a duplicate Stripe did not cancel taken as cancelled; each masks the other).
- No leftover roles or databases; no containers used.

## DONE: handed back to the parent.
