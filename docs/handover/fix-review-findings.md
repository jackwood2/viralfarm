# Handover: fixing the review's findings (voice, plan end, plans as a list, ops, db, payments, worker)

Implementer, 2026-12-05, branch `yesh/overnight-2026-12-04`. Kept current after every step; the session can be
cut off without warning. Not verified: an Implementer's claim.

## Task

1. Voice (REQ-PROD-80, decisions 98, 99): no automatic retry after an attempt of unknown outcome.
2. Plan end (decision 102, REQ-MON-14): trim plan credits once to the cap, grant nothing.
3. Plans as a list (decision 103).
4. Review's "plainly wrong" list: ops alert text and independent scheduler tasks (R-36, R-37); db time limits
   and TLS (R-28); payments transient "not found" (R-20); worker's proxy grace at stop (R-29); one shared
   unconfirmed-container rule for render and commands (R-2).
5. A migration if 2 or 3 need one.

Not to touch: lib/projects, lib/runner, web/, lib/host, worker/, engine/, existing migrations, REQUIREMENTS.md,
RTM.md, DECISIONS-REVIEW.md, docs/evidence, docs/verification, any tests/*-verify* file.

## Progress

- [x] 1 voice: lib/voice/tool.ts stops at the first unknown outcome (one charge, one `voice_unconfirmed` with
  creatorId, projectId, microCredits, providerCostUsdMicros); new `VOICE_REQUEST_TIMEOUT_MS` (default 60,000,
  placeholder) in lib/voice/config.ts + elevenlabs.ts; why names the error code (ECONNRESET). Test
  tests/req-prod-80.spec.ts (7 pass). tests/voice-tool.spec.ts: two tests updated (28 pass). README updated.
  Verifier tests now failing because they assert the old retries (NOT edited): tests/voice-verify-money.spec.ts
  (1: "the reply is lost after ... 200"), tests/voice-verify5-reconcile.spec.ts (5: "connection dropped, then 200",
  "200 without audio x3", "200 with an unreadable body, then 500, then 200", "RISK: a socket reset ...",
  "the balance covers the first try only, which is unknown"). Not covered: our process dying mid-request raises
  no alert.
- [x] 2 plan end (see notes)
- [x] 3 plans as a list (see notes); READMEs of lib/payments and lib/credits updated
- [x] 4a(i) ops alert text: lib/ops/alerts.ts ALERT_SENTENCES (every kind raised in lib/), payload adds creatorId,
  projectId (uuids only), cost (in words), fields (numbers/flags/uuids/Stripe ids kept, text withheld). Test
  tests/ops-alert-text.spec.ts (7 pass; scans lib/ for kinds). tests/req-tech-63.spec.ts key list updated (13 pass).
- [x] 4a(ii) scheduler: run() gives each task its own loop and time limit (lib/ops/scheduler.ts; onOutcome callback;
  `stepped: true` keeps the old loop for virtual-clock tests); tools/ops/run-scheduler.ts uses run() (SCHEDULER_POLL_MS
  accepted, unused). Test tests/ops-scheduler-independent.spec.ts (2 pass); tests/req-tech-64.spec.ts given
  stepped: true (9 pass); ops-verify5-scheduler (6), ops-verify7-scheduler-role (1) pass.
- [x] 4b db time limits and TLS: lib/db/service-pool.ts readDbLimits (DB_CONNECT_TIMEOUT_MS 5000,
  DB_STATEMENT_TIMEOUT_MS 15000, DB_LOCK_TIMEOUT_MS 10000, DB_IDLE_IN_TRANSACTION_TIMEOUT_MS 60000; placeholders; set
  local per transaction), databaseTls (DATABASE_CA_FILE verify-full; DATABASE_TLS_INSECURE=1; remote refused otherwise).
  Scheduler and alert lock transactions lift the idle limit. Test tests/db-limits-tls.spec.ts (7 pass); service-pool
  (5), db-verify7-pool (5) pass. README updated. Remote tests (supabase-*-remote) now need DATABASE_CA_FILE or
  DATABASE_TLS_INSECURE=1 to connect.
- [x] 4c payments transient errors: webhook.ts notFoundAnswer/StripeNotFoundYet, STRIPE_NOT_FOUND_RETRY_MINUTES
  (default 60); test tests/payments-transient.spec.ts (4 pass); tests/req-mon-08.spec.ts updated (17 pass). Verifier
  test now failing: payments-verify6-attacks "RISK: an object Stripe answers 404 for ... is recorded as handled" (pins
  the old behaviour; not edited). README updated.
- [x] 4d worker proxy grace: tools/worker/run-worker.ts WORKER_PROXY_CLOSE_GRACE_MS (default 30000) used as the
  gateway's closeGraceMs and in closeBillingProxy at shutdown (old 2 s gone). Test tests/worker-proxy-grace.spec.ts
  (3 pass: a 2.5 s reply in flight at the stop is answered and charged once).
- [x] 4e render/commands unconfirmed rule: lib/render/blocks.ts readMaxUnconfirmedSeconds (CONTAINER_MAX_UNCONFIRMED_SECONDS,
  default 15) + maxUnconfirmedMs = min(setting, half a block); both configs carry it (optional field: Verifier tests
  build CommandConfig literals); renderer.ts and session.ts use it. No block default introduced or changed. Test
  tests/containers-unconfirmed.spec.ts (3 pass). Both READMEs updated.
- [x] 5 migration: none needed

## Notes as I go

- lib/ops, tools/worker and tools/ops have no README.
- Sources read 2026-12-05 for item 4b/4c: https://docs.stripe.com/webhooks ("Automatic retries": "Stripe attempts to
  deliver events to your destination for up to three days with an exponential back off in live mode ... We retry
  event deliveries created in a sandbox three times over the course of a few hours"; "Fix HTTP status codes" table:
  3xx, 4xx, 5xx, timeouts and connection errors are all failed deliveries). https://supabase.com/docs/guides/platform/ssl-enforcement
  ("The certificate is available through the dashboard under the SSL Configuration section"; verify-full
  "Recommended when SSL enforcement is enabled"). Not in docs/evidence (only the Source curator adds there).
- Verifier test tests/payments-verify6-attacks.spec.ts "FAULT (low): a creator whose plan has ended keeps every plan
  credit for ever" asserts balance 0 after the plan ends (ALL plan credits go). Decision 102 says keep up to the cap:
  that test no longer matches the owner's decision (not edited).
- Plan-end design (item 2): lib/credits `endPlan` = the turn of the creator's latest granted month with the ended
  plan's cap and NO grant (key rollover:<creator>:<month>, so idempotent and the next startBillingMonth skips it).
  Payments calls it when a subscription is ended (canceled, incomplete_expired, unpaid), not a duplicate we
  cancelled, and no other plan continues (active/trialing/past_due, at Stripe now and stored); and after a late
  invoice.paid whose subscription has already ended, so the end state does not depend on the order.
- Items 2 and 3 built (not yet the README edits): lib/credits endPlan + startBillingMonth({monthlyCredits}); lib/payments
  readPlans/planOfPrice (PLANS list or old settings as key "plan"), startPlanCheckout({planKey}), plain refusal
  "You already have the <key> plan. Changing plans is not available yet ...", webhook maps invoice price to plan,
  endPlanIn on ended subscriptions and after a late invoice; planFor returns planKey. New alert kinds:
  payment_plan_end_unknown_price, payment_plan_lapsed_unpaid. Tests: tests/req-mon-14-plan-end.spec.ts (9 pass),
  tests/payments-plans.spec.ts (6 pass). No migration needed (rollover_expiry entry reused; price_id already stored).
- Implementer tests updated for items 2/3: tests/req-mon-07.spec.ts (planFor now has planKey), tests/req-mon-13-stripe.spec.ts
  (a lapsed plan's credits now trimmed: 10,000 not 25,000). Passing after: req-mon-06/07/08/12/12-stripe/13/13-stripe/14,
  payments-fix-day2, payments-fix-web, payments-verify7-attacks, payments-verify7-web, credits-verify-months,
  credits-verify3-money. Verifier test failing on purpose: payments-verify6-attacks "FAULT (low): ... plan has ended"
  (expects 0, gets the 5,000 cap; decision 102).
- web/ NOT changed: described in lib/payments/README.md "Not built here" (planKey from the button, readPlans, PLANS in run.mjs).
- ORCHESTRATOR UPDATE (decisions 111, 112, 117): (1) plan end keeps PLAN_END_KEEP_CREDITS (per plan:
  `planEndKeepCredits` in PLANS; old settings: env PLAN_END_KEEP_CREDITS), not the rollover cap; (2) any block default
  I introduce for render/commands is 60 s; (3) duplicate payment for the SAME plan refunded automatically via Stripe
  only when certain (same creator, same plan, earlier keeper active and paid, refunded payment = newer cancelled
  sub's invoice); otherwise alert. Stripe pages read 2026-12-05: docs.stripe.com/api/refunds/create ("When you create
  a new refund, you must specify a Charge or a PaymentIntent object"; "Once entirely refunded, a charge can't be
  refunded again. This method will raise an error when called on an already-refunded charge"; reason `duplicate`),
  docs.stripe.com/api/invoice-payment/list (GET /v1/invoice_payments?invoice=..., payment.type payment_intent,
  status paid), docs.stripe.com/api/invoices/list (`subscription`, `status` paid).
- Decision 112 done: PlanSetting.planEndKeepCredits (PLANS: required; old settings: PLAN_END_KEEP_CREDITS, 0 when
  unset); endPlan(db, {creatorId, keepCredits}) required. Tests updated (keep 3,000 in req-mon-14-plan-end; pro keeps
  7,000 in payments-plans; req-mon-13-stripe now 5,000). The Verifier test payments-verify6 "ended plan keeps every
  plan credit" now PASSES with the default 0.
- Decision 117 done: webhook.ts duplicateRefund (certainty checks, POST /v1/refunds reason duplicate, idempotency key,
  prior alert => already). Alerts payment_duplicate_refunded / payment_duplicate_subscription_paid (notRefunded why).
  Stand-in got invoices list, invoice_payments, refunds, failRefunds. Test tests/payments-duplicate-refund.spec.ts (5
  pass). tests/req-mon-12-stripe.spec.ts now expects payment_duplicate_refunded (6 pass). READMEs updated.
- Remaining: final typecheck and test runs, final report.

## State at the end (Implementer's claim; not verified)

All items built. `npm run typecheck` clean; `node tools/check-rtm.js`: all 188 live requirements have a row.
tests/payments-stripe-test-mode.spec.ts with STRIPE_TEST_MODE_TESTS=1: 4/4 pass (the automatic duplicate refund was
NOT exercised against real Stripe test mode, only the stand-in). No migration (none needed). RTM rows not edited (not
the Implementer's file): REQ-PROD-80's named test now exists (tests/req-prod-80.spec.ts); plan end, plans list and the
duplicate refund have tests named for their decisions, which the Orchestrator may add to the RTM.

Verifier tests that now fail because they assert the old behaviour (not edited): tests/voice-verify-money.spec.ts (1),
tests/voice-verify5-reconcile.spec.ts (5), tests/payments-verify6-attacks.spec.ts "RISK: an object Stripe answers 404
... recorded as handled" (1). Now PASSING with the default PLAN_END_KEEP_CREDITS 0: payments-verify6-attacks "FAULT
(low): a creator whose plan has ended keeps every plan credit".

Not done / open: our process dying mid voice request raises no voice_unconfirmed (REQ-PROD-80 names it); remote
deployments need DATABASE_CA_FILE (or DATABASE_TLS_INSECURE=1) or lib/db refuses to connect; whether Supabase's pooler
presents a certificate under the downloadable CA was not tried; transactions elsewhere idle > 60 s not audited; web/
must pass planKey and forward PLANS (described in lib/payments/README.md); tools/payments/setup-stripe.ts makes one
plan price only; the default PLAN_END_KEEP_CREDITS=0 when unset is my choice (ElevenLabs' rule, decision 106).

Final run (one file at a time, 2026-12-05): every new and updated test file passes; tests/payments-fix-day2.spec.ts
updated to decision 117 (22 pass). Failing, Verifier files asserting old behaviour only: voice-verify-money (1),
voice-verify5-reconcile (5), payments-verify6-attacks (1, the 404 RISK). Typecheck clean. DONE.
