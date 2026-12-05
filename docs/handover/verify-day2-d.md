# Handover: Verifier fork D (payments, commit 9a61378), 2026-12-05

DONE. Parent: docs/handover/verify-day2.md. This fork did not edit RTM or the report; its section was handed
back to the parent.

## Done
- Read lib/payments in full (webhook, signature, config, checkout, stripe, plan), README, migration, helpers,
  tools/payments.
- Named tests pass, each alone: req-mon-06 4/4, 07 8/8, 08 17/17, 12-stripe 6/6, 13-stripe 7/7,
  req-mon-12 5/5, 13 6/6, 14 26/26.
- Key checked to be sk_test_ (not printed). payments-stripe-test-mode 3/3 against real Stripe test mode
  (it cleans up its own customers, clock and pages; no Stripe object was made by this fork otherwise).
- tests/payments-verify6-attacks.spec.ts: 21 tests, 4 FAULT fail as titled, 17 pass:
  FAULT medium two plan pages -> two subscriptions both charging monthly; FAULT low past_due creator
  offered a second subscription; FAULT low lapsed creator keeps plan credits (REQ-MON-14); FAULT low
  login that may only become service_role -> 500 "permission denied for table payments_events".
  Test roles and databases removed (checked).
- Mutation: tmp/v6-d (base copy, mutants.mjs, mutate.mjs, mutate.log). 56 mutants: 39 killed by the
  existing tests plus this file; 3 more (W7, W11, W17) killed after three tests were added; 14 survive:
  W10, W13, W16, W24, W25, W26, W27, W28, W30, W36, C7, C8, K2, K4. Copy restored (diff clean).

## Verdicts handed back
- MON-06 planned; MON-07 failing; MON-08 failing; MON-12 passing; MON-13 passing; MON-14 failing.
