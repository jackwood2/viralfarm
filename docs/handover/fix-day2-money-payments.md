# Handover: payments fork of fix-day2-money (faults 1-4 of docs/verification/day2-2026-12-05.md section 4)

DONE (handed back to the parent). Parent: docs/handover/fix-day2-money.md. Scope: lib/payments, new tests only.

## Done

0. Started.
1. Read lib/payments, migration (service_role: select/insert only on payments_checkouts, so no "expired" column
   without a migration -> use Stripe as the source of truth), verify6 file, helpers. verify6 alone: 4 FAULT fail, 17 pass.
2. Stripe docs read (2026-12-05): cancel subscription (DELETE /v1/subscriptions/:id, prorate/invoice_now default
   false), expire checkout session (only when open), list sessions (customer, status=open), list subscriptions
   (status=all), subscription statuses, portal ("Pay, download, and view current and past invoices").

## Design (decided)

- startPlanCheckout: one role transaction (set local role deps.dbRole) holding the creator lock (same key as the
  receiver, 7042 payments_creator:<id>) across: list the customer's subscriptions at Stripe (status=all): active/
  trialing -> already_subscribed; past_due/unpaid/incomplete/paused -> PlanNeedsPaymentError (code
  plan_needs_payment, portalUrl); then expire every open subscription-mode page (Stripe list status=open + our
  records < 25 h); expire refused -> re-read; complete -> already_subscribed; then open the new page and record it.
- Receiver: inside apply (after the creator lock) for invoice.paid, plan checkout completed, subscription
  created/updated: list the customer's subscriptions; >1 live -> keep one (active/trialing first, then past_due/
  unpaid/paused, then incomplete; then oldest `created`), cancel the others (DELETE with cancellation_details
  comment marker), store copies, alert payment_second_subscription {cancelled, keeper}. Invoice of a cancelled
  duplicate (now, or marker on its comment) grants nothing: alert payment_duplicate_subscription_paid (refund by
  hand, decision 92: no automatic refund).
- Every DB statement in lib/payments runs in a transaction after set local role (withRole helper).
- Named test req-mon-12-stripe's "two subscriptions" expectation will change (month_already_started ->
  duplicate_subscription_paid): edit it and say why.

## Next

- Stand-in additions (lists, expire, DELETE subscription, created), tests/payments-fix-day2.spec.ts (test first),
  then code.

## Progress (after design)

3. Stand-in (tests/helpers/stripe-standin.ts, additive): list subscriptions / open sessions, expire, DELETE
   subscription (records cancellation_details[comment] from the query), `created`, onExpire hook.
4. tests/payments-fix-day2.spec.ts written first: 16 failed before the fix (W24, W26, W27, W30 passed: they pin
   existing behaviour so the mutants die).
5. Code: lib/payments/role.ts (withRole, lockCreator), subscriptions.ts (list, keeper, settleDuplicates, marker),
   errors.ts (PlanNeedsPaymentError, code plan_needs_payment), plan.ts (LIVE/NEEDS_PAYMENT statuses, ReadOptions
   dbRole), checkout.ts (dbRole everywhere, creator lock, Stripe decides, expire open plan pages), webhook.ts
   (reads via readAs, settleCustomer in invoice.paid / plan checkout / live subscription notices). The DB pre-check
   of an active plan in startPlanCheckout dropped: Stripe's list decides. New file passes 22/22. tsc clean.

## Next

- verify6 file; named req-mon tests (expect req-mon-12-stripe "two subscriptions" to need its expectation changed);
  hand mutants W24 W25 W26 W27 W28 W30 + "set role" removed from withRole; README; stripe test-mode; report.
6. verify6: 20/21 (only the lapsed-credits FAULT, owner's decision, fails). Named: req-mon-06 4/4, 07 8/8 (edited:
   filter POSTs, the page now also GETs the sessions list), 08 17/17, 12-stripe 6/6 (edited: second subscription now
   cancelled, alert payment_duplicate_subscription_paid instead of month_already_started), 13-stripe 7/7.
7. Hand mutants (scratchpad mut.py, each restored): W24 W25 W26 W27 W28 W30, R1 (set role removed in withRole), S1-S3,
   C1-C3, W40: all KILLED by tests/payments-fix-day2.spec.ts.
8. Real Stripe test mode (STRIPE_TEST_MODE_TESTS=1): added to tests/payments-stripe-test-mode.spec.ts a second
   subscription cancelled by the receiver (DELETE with cancellation_details in the query works, marker read back) and
   a second plan page expiring the first: 4/4 pass.
9. README updated (plan page rules, second subscription, dbRole everywhere, what happens when a plan ends).

## Next

- Final runs + tsc; report.
10. Final: verify6 20/21 (lapsed-credits FAULT only), fix-day2 22/22, req-mon-06 4/4, 07 8/8, 08 17/17, 12-stripe 6/6,
    13-stripe 7/7, req-mon-12 5/5, 13 6/6, 14 26/26, stripe test mode 4/4. tsc: no error in lib/payments or my tests
    (errors in lib/projects/worker.ts and web/ belong to other agents). DONE.
