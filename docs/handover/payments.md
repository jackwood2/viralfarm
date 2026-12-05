# Handover: lib/payments (Stripe, test mode), 2026-12-05

Implementer (ORCHESTRATION.md role 2). Owner's decisions: `docs/DECISIONS-PENDING.md` 92. Kept current after every
step; the session can be cut off without warning.

## State

- [x] Read: CLAUDE.md, BUILD-PLAN rules, REQUIREMENTS 3.1.5 / 3.2 / 3.2.1, RTM REQ-MON rows, DECISIONS 69 to 93,
      lib/credits (README, index, startBillingMonth, purchaseCredits).
- [x] Stripe docs fetched 2026-12-05 (pages: docs.stripe.com/webhooks [manual signature check, ordering,
      duplicates, retries], /billing/subscriptions/webhooks, /checkout/fulfillment?ui=full-page,
      /api/invoices/object, /api/invoices/line_item, /api/subscriptions/object, /api/checkout/sessions/create,
      /api/customer_portal/sessions/create, /keys, /api/idempotent_requests, /api/prices/list, /testing,
      /billing/testing/test-clocks/api-advanced-usage). Quotes go in the final report as a PROPOSED evidence note.
      Docs' current API version in samples: 2026-11-18.endive (we pin it as Stripe-Version).
- [x] Migration `supabase/migrations/20261205020000_payments.sql` (written; applied only by tests' throwaway databases)
- [x] lib/payments/errors.ts, config.ts, signature.ts, stripe.ts, checkout.ts, plan.ts written (not yet typechecked)
- [x] lib/payments/webhook.ts, index.ts written; `tsc` clean for lib/payments (2026-12-05)
- [x] lib/payments/README.md
- [x] `npm run typecheck` clean. Each file run alone (2026-12-05): req-mon-07 8/8, req-mon-08 17/17, req-mon-06 4/4,
      req-mon-13-stripe 7/7, req-mon-12-stripe 6/6, payments-stripe-test-mode 3/3 (with STRIPE_TEST_MODE_TESTS=1;
      skipped otherwise), and unchanged suites still green: ledger-verify-rls, jobs-verify2-grants, req-mon-12/13/14,
      credits-verify5-view, projects-db, req-tech-16/17/20/30/62/67/77, req-prod-57/59, jobs-verify4-events.
- Remaining: the final report to the Orchestrator. NOT done: no web route mounts the handler; no endpoint is
  registered with Stripe; the migration is NOT applied to the remote Supabase project; RTM.md and evidence untouched
  (proposed evidence quotes are in the report).

## Notes as I go

- startBillingMonth has no idempotency-key input: it is idempotent per creator and billing month. The billing month
  is derived from the invoice (its subscription line's period start, UTC). Our own table records the invoice id,
  unique, in the same transaction as the grant.
- `creators.has_active_plan` (existing column, "REQ-MON-08 (the Stripe webhook) is what will set this") is set by the
  webhook from the subscription's status.
