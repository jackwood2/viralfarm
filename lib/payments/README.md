# lib/payments — Stripe, test mode only for now

Built to the owner's decisions of 2026-12-05 (`docs/DECISIONS-PENDING.md` 92): Stripe's hosted payment page
(Checkout) and hosted customer portal, no card form of ours; a monthly plan and one-off credit packs; refunds and
disputes by hand, raised to the team. Rows: `REQ-MON-02`, `06`, `07`, `08`, `12`, `13`, `14` (the payment's side).
Tables: `supabase/migrations/20261205020000_payments.sql`. No npm dependency: Stripe's REST API over `fetch`,
form-encoded; webhook signatures checked here with HMAC-SHA256.

**Test mode only.** `StripeClient` refuses any key that is not `sk_test_...`, and any object Stripe returns with
`livemode: true`; the receiver refuses live-mode and Connect events. Going live is a code change, on purpose.

## Settings (none has a product value; the owner sets them)

| Setting | Meaning |
|---|---|
| `STRIPE_SECRET_KEY` | A TEST secret key (`sk_test_...`). Never logged, printed or written |
| `STRIPE_WEBHOOK_SECRET` | The webhook endpoint's signing secret (`whsec_...`), from Stripe's dashboard once the endpoint is registered |
| `PLANS` | The plans on sale, a JSON list (decision 103): `[{"key","priceId","priceCents","currency","monthlyCredits","rolloverCapCredits","planEndKeepCredits"}]`, every field required. The first is the default. Keys and price ids unique; at most 20 |
| `PLAN_END_KEEP_CREDITS` | With the single-plan settings only: plan credits a creator keeps, with no time limit, when the plan ends (decisions 102, 112). **0 when unset** (ElevenLabs' rule, decision 106: unused plan credits are lost on cancelling); the owner sets it |
| `STRIPE_PLAN_PRICE_ID`, `PLAN_PRICE_CENTS`, `PLAN_CURRENCY` (with lib/credits' `PLAN_MONTHLY_CREDITS`, `ROLLOVER_CAP_CREDITS`) | The old single-plan settings, still accepted: without `PLANS` they are read as a list of one plan, key `plan`. Setting `PLANS` and any of the first three is refused (`config`) |
| `CREDIT_PACKS` | JSON list: `[{"key","credits","priceCents","currency","priceId"}]`; the set-up script prints it with ids |
| `CHECKOUT_SUCCESS_URL`, `CHECKOUT_CANCEL_URL`, `PORTAL_RETURN_URL` | Where Stripe's pages send the creator back |
| `PLAN_MONTHLY_CREDITS`, `ROLLOVER_CAP_CREDITS`, `BOUGHT_CREDITS_MONTHS`, ... | lib/credits' own (its README) |

**Adding a second plan.** Make its recurring monthly price in Stripe's dashboard (test mode), then replace the
single-plan settings by the list, the existing plan first so it stays the default, for example:

    PLANS='[{"key":"basic","priceId":"price_...","priceCents":1900,"currency":"usd","monthlyCredits":20000,"rolloverCapCredits":5000,"planEndKeepCredits":0},
            {"key":"pro","priceId":"price_...","priceCents":4900,"currency":"usd","monthlyCredits":60000,"rolloverCapCredits":15000,"planEndKeepCredits":5000}]'

and unset `STRIPE_PLAN_PRICE_ID`, `PLAN_PRICE_CENTS`, `PLAN_CURRENCY` (lib/credits' `PLAN_MONTHLY_CREDITS`,
`ROLLOVER_CAP_CREDITS` and `PLAN_END_KEEP_CREDITS` may stay: a call that passes a plan's own amounts does not read them). A creator already on the
old plan keeps it only if its price id is in the list (give it the key you like). Every value is a test value until the
owner sets prices (R-13 of `docs/DECISIONS-REVIEW.md`). The web app must pass the plan's key to `startPlanCheckout`
(see "Not built here").

**Changing plan** (`REQ-MON-16`, decision 106: as ElevenLabs does it) is `changePlan` (`change.ts`, below). A creator
with an active plan who asks for the plan page is still refused (`already_subscribed`: "To move to another plan, use
\"Change plan\" on the credits page"): a second subscription is never opened.

Set-up, once per Stripe account (idempotent; prints ids, never the key):

    PLAN_PRICE_CENTS=... PLAN_CURRENCY=usd CREDIT_PACKS='[{"key":"small","credits":...,"priceCents":...,"currency":"usd"}]' \
      node --import tsx tools/payments/setup-stripe.ts

## Functions

- `startPlanCheckout(deps, {creatorId, planKey?})` → `{url, sessionId}`: the hosted page of the plan named by
  `planKey` (may be left out while one plan is on sale; otherwise `invalid`, naming the keys), subscription mode, that
  plan's price, quantity one. **A creator never holds two subscriptions that charge.** Under the creator's claim (below; the
  receiver takes the same one when it settles a second subscription, so two calls at once run one after the other),
  Stripe's own list of the creator's subscriptions
  (`status=all`, read now, so a notice that has not arrived yet changes nothing) decides:
  - an `active` or `trialing` one: refused, `PaymentsError` code `already_subscribed`, in plain words naming their plan
    (changing plans is not built);
  - a `past_due`, `unpaid`, `incomplete` or `paused` one: refused with `PlanNeedsPaymentError` (code
    `plan_needs_payment`, `portalUrl`: Stripe's hosted portal, where the creator changes the card and pays the open
    invoice; `subscriptionStatus`). Send the creator's browser to `portalUrl`;
  - otherwise every plan page of theirs still open at Stripe (Stripe's list of open pages, plus the pages we recorded
    in the last 25 hours) is expired first, so two tabs or a double click leave exactly one page that can be paid. A
    page that cannot be expired because it was paid that very moment: `already_subscribed`.
- `startPackCheckout(deps, {creatorId, packKey})`: a pack's hosted page, payment mode, quantity one. Refused
  (`no_paid_plan`) without an active plan (`REQ-MON-13`). The pack's credits and price are recorded with the page.
- `startPortal(deps, {creatorId})` → `{url}`: Stripe's customer portal (cancel, change card, pay an open invoice).
- `changePlan(deps, {creatorId, planKey})` → `{kind: 'upgrade' | 'downgrade' | 'downgrade_cancelled' | 'unchanged', from, to,
  payment?, takesEffectAt?}` (`REQ-MON-16`; `change.ts` quotes the Stripe pages it rests on). The plan paid for now is the
  price on the subscription's latest PAID invoice (asked of Stripe). **Dearer** (by `priceCents`): one request, the one
  item's price with `billing_cycle_anchor[type]=now`, `proration_behavior=none`, `payment_behavior=pending_if_incomplete`:
  Stripe invoices the new price IN FULL now (`billing_reason` `subscription_update`) and a new billing period starts
  today; if the payment fails nothing changes (Stripe keeps it pending). **Cheaper or equal**: the item's price with
  `proration_behavior=none` and no anchor reset: nothing is invoiced now; the next renewal (`subscription_cycle`) is at
  the new price, and its notice turns the month with the NEW plan's cap and grants the new plan's credits. **The paid plan
  again** while a downgrade waits: the item's price set back, nothing charged. One subscription throughout: two plans are
  never held. Subscription schedules were not used (two requests and a phase list to carry whole for what one price
  change does). Measured in test mode with a test clock (`tests/req-mon-16-stripe-test-mode.spec.ts`).
- What an upgrade's invoice grants (the receiver): only a `paid` invoice, `billing_reason` `subscription_update`, exactly
  one line of a plan's price, quantity one, `amount_paid` = that plan's FULL price: lib/credits' `grantPlanChange` (the
  new plan's monthly credits ADDED, no trim), recorded in `payments_grants` as kind `plan_change` with its `price_id`.
  Anything else (a proration amount, two lines, a price not on sale) is raised and grants nothing. Its notice arriving
  after a later month already started is raised (`payment_late_invoice`), not granted. Every plan grant now records the
  price it was paid at (`payments_grants.price_id`), so `planFor` tells the plan paid for (`paidPlanKey`) and when a
  waiting downgrade takes effect (`changesAt`).
- `ensureCustomer`, `customerOf`: the creator's Stripe customer, made once (Stripe idempotency key per creator), no
  name or email sent.
- `planFor(db, creatorId, {dbRole?, env?})` → `{active, status, renewsAt, cancelAtPeriodEnd, planKey}` (`planKey`: our
  key of the shown subscription's price in the plans setting; null when none, or not in the setting); `hasActivePlan(db, creatorId,
  {dbRole?})`; `customerOf(db, creatorId, {dbRole?})`. A creator's own
  database session reads the same from the `creator_plans` view (own row only, no Stripe id).
- `createStripeWebhookHandler(deps)` → `(req, res) => Promise<void>`: mount it at one path of any Node http server
  (read the raw body: do not put a JSON body parser in front of it). `handleStripeEvent(deps, event)` for a server
  that verified the signature itself.
- `deps.dbRole` (PaymentsDeps and WebhookDeps), `{dbRole}` (the read functions): see "Database role" below.

The caller establishes who the creator is (their session); these functions never take the creator from a request body.
Returning to `CHECKOUT_SUCCESS_URL` changes nothing (`REQ-MON-08`): only the webhook grants or activates.

## No connection or lock held while Stripe is asked (`claim.ts`)

Every piece of work that talks to Stripe for a creator (opening a plan or pack page, settling a second subscription
in the receiver) first CLAIMS the creator: one short transaction sets `payments_creator_claims.holder` to its token
until an expiry (`CLAIM_HOLD_SECONDS`, 60), then it asks Stripe with no database connection held, then a second short
transaction checks the claim is still its own and records what Stripe answered, and the claim is given back. A second
request of the same creator waits for the claim by asking again now and then (nothing held between tries) for
`CHECKOUT_WAIT_MS` (15 s; a notice `NOTICE_WAIT_MS`, 10 s), then is refused: `ClaimBusyError` (code `busy`; the
receiver answers 500 and Stripe delivers again). A holder that died is replaced once its claim expires. A page Stripe
made whose claim ran out before it was recorded is expired again at Stripe and nothing is recorded.

Timeouts: each Stripe request 10 s (`StripeClient` `timeoutMs`); all the requests of one piece of work share a deadline
of `STRIPE_WORK_MS` (30 s, `StripeClient.within`), shorter than the claim, so a claim never runs out under work still
talking to Stripe.

How often a page may be opened: `CHECKOUT_LIMIT` (default 10) plan and pack pages together per
`CHECKOUT_LIMIT_WINDOW_SECONDS` (default 600) per creator; beyond it `CheckoutLimitError` (code `rate_limited`,
`retryAfterSeconds`) before anything is asked of Stripe. Neither default is a product value.

The receiver's event transaction still takes the creator's advisory lock (`lockCreator`) to order a creator's
payment WRITES, but nothing inside it calls Stripe any more. Migration: `20261205070000_payments_creator_claims.sql`.

## The receiver

Events acted on (register exactly these on the endpoint): `invoice.paid`, `invoice.payment_failed`,
`checkout.session.completed`, `checkout.session.async_payment_succeeded`, `checkout.session.async_payment_failed`,
`customer.subscription.created`, `.updated`, `.deleted`, `charge.refunded`, `charge.dispute.created`. Others are
recorded as `ignored`.

- **Signature**: `t` and every `v1` of `Stripe-Signature`, HMAC-SHA256 of `t.rawbody`, constant-time compare, 300 s
  tolerance both ways. Anything else is 400 and writes nothing. Body limit 1 MiB (413).
- **Repeated or out-of-order notices**: every handled event id is stored (`payments_events`); a second delivery does
  nothing, and two at once are serialized on a transaction lock on the event id. Every object is fetched again from
  Stripe with our key, so the order notices arrive in does not matter, and nothing in the notice beyond its id, type and
  object id is used. A subscription's stored copy is replaced only by one fetched later (`fetched_at`). Each grant is
  unique by the payment (`payments_grants.source_id`: the invoice id, or the payment's id), so two different events for
  one payment grant once.
- **One transaction**: the credits (through lib/credits, which runs under a savepoint in the caller's transaction),
  the grant's record, the subscription's state, `creators.has_active_plan`, alerts and the event's record commit
  together. A crash before the commit leaves nothing; Stripe's next delivery does it all. 500 on any failure, so Stripe
  delivers again.
- **A transient answer from Stripe is not a handled notice** (R-20 of `docs/DECISIONS-REVIEW.md`). Any failure while
  fetching (no answer, a time limit, 429, 5xx) is thrown: 500, nothing recorded. A 404 for the object a notice names,
  after the notice's own account and mode were checked, is taken as Stripe's lag while the event is younger than
  `STRIPE_NOT_FOUND_RETRY_MINUTES` (default 60, a placeholder: Stripe's lag is seconds and its retries last hours):
  500, nothing recorded. Once older, the object does not exist for our account: recorded and raised
  (`payment_unknown_object`). An event without `created` is judged as old. Stripe (docs.stripe.com/webhooks, read
  2026-12-05; not yet in `docs/evidence/`): "Fix HTTP status codes" lists a 3xx ("We consider redirect responses to
  webhook requests as failures"), a 4xx, a 5xx, a time-out and no connection as failed deliveries; "Automatic retries":
  "Stripe attempts to deliver events to your destination for up to three days with an exponential back off in live
  mode ... We retry event deliveries created in a sandbox three times over the course of a few hours." Tested:
  `tests/payments-transient.spec.ts`.
- **What a plan invoice grants**: only a `paid` invoice, `billing_reason` `subscription_create` or `subscription_cycle`,
  exactly one line, whose price is a plan's in the plans setting, quantity one, `amount_paid` = that plan's price in its
  currency. Then `startBillingMonth` for the UTC month of the line's period start, with that plan's `monthlyCredits`
  and `rolloverCapCredits` (the month before turned to that cap first). Not granted, and raised: a month already started (a second subscription; a new subscription in a
  month already paid), and a month earlier than one already started (granting it would turn the month before and trim
  the current month's credits).
- **What a pack grants**: only for a session WE opened (`payments_checkouts`), for the same customer and creator, mode
  `payment`, `payment_status` `paid`, one line of the recorded price, quantity one, the recorded amount and currency:
  the recorded credits, by `purchaseCredits` keyed `stripe_payment:<payment id>`. `unpaid` (a delayed method) waits
  for a later notice. A plan checked when the page was opened is honoured if it lapsed before the payment landed.
- **A second subscription** (two pages paid before this rule existed, one made in Stripe's dashboard, a race we did not
  foresee): on `invoice.paid`, a plan's `checkout.session.completed` and a live subscription's `created`/`updated`, the
  receiver lists the customer's subscriptions at Stripe, before the event's transaction and under the creator's claim.
  If more than one is live, one is kept (good standing first: active or trialing, then past_due, unpaid or paused, then
  incomplete; then the oldest by Stripe's `created`) and every other is cancelled at Stripe at once (`DELETE
  /v1/subscriptions/:id`, no proration, no final invoice, `cancellation_details.comment` set to `DUPLICATE_MARKER`),
  stored as cancelled and raised (`payment_second_subscription`, with `keeper` and `cancelled`). The paid invoice of a
  cancelled duplicate grants nothing, now or on any later notice (the marker is read back); its payment is returned
  automatically only when certain (next point, decision 117), else raised for a person.
- **A second payment for the same plan is returned** (decision 117). When the paid invoice belongs to a subscription
  we cancelled as a creator's second one, its payment is refunded through Stripe **only when it is certain which is the
  duplicate**: exactly one other subscription of the customer is `active`, for the same plan (by price id), created
  before the cancelled one, with a paid invoice (`GET /v1/invoices?subscription=...&status=paid`); the invoice is a paid
  invoice of the cancelled subscription with exactly one payment (`GET /v1/invoice_payments?invoice=...`, whose
  `payment.payment_intent` names it). Then `POST /v1/refunds` with that `payment_intent`, `reason=duplicate`, an
  idempotency key per invoice, and alert `payment_duplicate_refunded` (the refund id, amount, the kept subscription).
  In any other case (another plan: a change of plan, not built; the order uncertain; the kept one not paid; not exactly
  one payment; the refund request failing) nothing is refunded and `payment_duplicate_subscription_paid` says why
  (`notRefunded`) for a person. Nothing is granted for it either way. A later notice for the same invoice finds our
  `payment_duplicate_refunded` alert and asks Stripe nothing (`already: true`); Stripe itself refuses to refund a charge
  twice: "Once entirely refunded, a charge can't be refunded again. This method will raise an error when called on an
  already-refunded charge" (docs.stripe.com/api/refunds/create, read 2026-12-05; the invoice-payment and invoice-list
  pages read the same day; not yet in `docs/evidence/`). Tested: `tests/payments-duplicate-refund.spec.ts`.
- **Raised, nothing taken back**: failed first payment and failed renewal, cancellation, refund, dispute, unknown
  customer, unknown object, amount or price mismatch, second subscription, delayed payment failed. Alerts are `alerts`
  rows of kind `payment_*`, `operation_key` `stripe_event:<id>`.
- **Database role**: `dbRole` (e.g. `'service_role'`) is set with `set local role` as the first statement of a
  transaction around EVERY statement this module runs (`role.ts`): the receiver's reads before the event's transaction
  each run in a short transaction of their own; the checkout, portal and plan functions likewise. Supabase's session
  pooler ignores a `-c role=` connection option (`docs/research/supabase-first-apply-2026-12-05.md`). Tested with a
  login that may only become `service_role` and can read nothing without the switch
  (`tests/payments-fix-day2.spec.ts`), so removing the switch fails the test. A caller that passes no `dbRole` runs as
  the connection's own role (the web app must pass it to `paymentsDeps()` and to `planFor`/`customerOf`).

## When a plan ends (decisions 102, 112, REQ-MON-14)

A plan has ended when Stripe says its subscription is `canceled` (cancelled at once, or at the period's end after a
cancellation in the portal), `incomplete_expired` (never paid), or `unpaid` (lapsed after Stripe's retries, if the
account's setting marks it unpaid rather than cancelling it); `past_due` is still being retried and is not an end. A
subscription we cancelled as a duplicate is not an end. When a notice (`customer.subscription.deleted` or `.updated`)
says a plan has ended, and Stripe (asked now) and our stored copies hold no other subscription of the creator that is
`active`, `trialing` or `past_due`, the receiver calls lib/credits' `endPlan` in the event's transaction, with the
ended plan's `planEndKeepCredits` (found by its price id; `PLAN_END_KEEP_CREDITS` with the single-plan settings, 0
when unset; NOT the rollover cap, decision 112): the plan credits above it expire once, nothing is granted, and what
remains stays with no time limit. Bought credits are untouched (they keep their own 12 months). The
result is in the alert (`payment_subscription_cancelled`, or `payment_plan_lapsed_unpaid` for `unpaid`) as
`planEnd`. An ended plan whose price is no longer in the setting is raised (`payment_plan_end_unknown_price`) and not
trimmed.

What happens to the credits, by the order the notices arrive (`tests/req-mon-14-plan-end.spec.ts`):

- **In order** (last invoice granted, then the end): the end trims the plan credits to what the plan keeps.
- **Twice, or once as `.updated` and once as `.deleted`**: the second finds the month already turned; nothing more.
- **Before the last invoice's notice** (cancelled just after a renewal was paid, the notices crossing): the end trims
  the month before; the late invoice is then granted, and because its subscription has ended it is trimmed at once:
  the same balance as in order.
- **Late, after the creator subscribed again**: another plan runs, so nothing is trimmed (the new plan's months turn as
  usual).
- **Lapsed unpaid, then paid in the portal**: trimmed at the lapse; the paid invoice then grants its month as usual.

The creator can no longer buy a pack (`no_paid_plan`). The plan credits kept can still be spent (lib/credits' charges
do not ask for a plan). Spending still draws plan credits before bought ones (R-11 of `docs/DECISIONS-REVIEW.md`, not
changed here): after a plan ends, that spends the credits that never expire first.

## Not built here

For plans as a list, the web app (not changed here, another agent's area) should: pass the plan's key from the
plan button to `startPlanCheckout` (`web/app/api/payments/checkout/route.ts`: `{creatorId, planKey: b.plan}`); show each
plan from `readPlans` (name, price, monthly credits) and the creator's `planFor(...).planKey`
(`web/server/views.ts` uses `readPlan`, the default plan, and `ROLLOVER_CAP_CREDITS` directly); and forward `PLANS` in
`web/scripts/run.mjs`' list of settings. `tools/payments/setup-stripe.ts` still makes one plan price.

A web route that mounts the handler; the pages; gating posting/generation on the plan (`REQ-MON-02`, `04`, `10`);
registering the endpoint with Stripe; going live.
