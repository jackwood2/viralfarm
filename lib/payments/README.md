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
| `STRIPE_PLAN_PRICE_ID` | The plan's recurring monthly price (`tools/payments/setup-stripe.ts` prints it) |
| `PLAN_PRICE_CENTS`, `PLAN_CURRENCY` | What that price charges; a paid invoice must match both or nothing is granted |
| `CREDIT_PACKS` | JSON list: `[{"key","credits","priceCents","currency","priceId"}]`; the set-up script prints it with ids |
| `CHECKOUT_SUCCESS_URL`, `CHECKOUT_CANCEL_URL`, `PORTAL_RETURN_URL` | Where Stripe's pages send the creator back |
| `PLAN_MONTHLY_CREDITS`, `ROLLOVER_CAP_CREDITS`, `BOUGHT_CREDITS_MONTHS`, ... | lib/credits' own (its README) |

Set-up, once per Stripe account (idempotent; prints ids, never the key):

    PLAN_PRICE_CENTS=... PLAN_CURRENCY=usd CREDIT_PACKS='[{"key":"small","credits":...,"priceCents":...,"currency":"usd"}]' \
      node --import tsx tools/payments/setup-stripe.ts

## Functions

- `startPlanCheckout(deps, {creatorId})` → `{url, sessionId}`: the plan's hosted page, subscription mode, the one plan
  price, quantity one. **A creator never holds two subscriptions that charge.** Under the creator's claim (below; the
  receiver takes the same one when it settles a second subscription, so two calls at once run one after the other),
  Stripe's own list of the creator's subscriptions
  (`status=all`, read now, so a notice that has not arrived yet changes nothing) decides:
  - an `active` or `trialing` one: refused, `PaymentsError` code `already_subscribed`;
  - a `past_due`, `unpaid`, `incomplete` or `paused` one: refused with `PlanNeedsPaymentError` (code
    `plan_needs_payment`, `portalUrl`: Stripe's hosted portal, where the creator changes the card and pays the open
    invoice; `subscriptionStatus`). Send the creator's browser to `portalUrl`;
  - otherwise every plan page of theirs still open at Stripe (Stripe's list of open pages, plus the pages we recorded
    in the last 25 hours) is expired first, so two tabs or a double click leave exactly one page that can be paid. A
    page that cannot be expired because it was paid that very moment: `already_subscribed`.
- `startPackCheckout(deps, {creatorId, packKey})`: a pack's hosted page, payment mode, quantity one. Refused
  (`no_paid_plan`) without an active plan (`REQ-MON-13`). The pack's credits and price are recorded with the page.
- `startPortal(deps, {creatorId})` → `{url}`: Stripe's customer portal (cancel, change card, pay an open invoice).
- `ensureCustomer`, `customerOf`: the creator's Stripe customer, made once (Stripe idempotency key per creator), no
  name or email sent.
- `planFor(db, creatorId, {dbRole?})` → `{active, status, renewsAt, cancelAtPeriodEnd}`; `hasActivePlan(db, creatorId,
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
- **What a plan invoice grants**: only a `paid` invoice, `billing_reason` `subscription_create` or `subscription_cycle`,
  exactly one line, of `STRIPE_PLAN_PRICE_ID`, quantity one, `amount_paid` = `PLAN_PRICE_CENTS` in `PLAN_CURRENCY`.
  Then `startBillingMonth` for the UTC month of the line's period start (`PLAN_MONTHLY_CREDITS`, the month before turned
  to the cap first). Not granted, and raised: a month already started (a second subscription; a new subscription in a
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
  cancelled duplicate grants nothing, now or on any later notice (the marker is read back), and is raised
  (`payment_duplicate_subscription_paid`, with the invoice, amount and currency) for a refund **by hand**: no refund is
  made automatically (decision 92).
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

## When a plan ends (today; the owner decides what should happen, REQ-MON-14)

Stripe ends the subscription (at once, or at the period's end after a cancellation in the portal) and sends
`customer.subscription.deleted` (or `.updated` with `canceled`). The receiver stores it as cancelled, sets
`creators.has_active_plan` false, and raises `payment_subscription_cancelled`. Nothing else: no credit is taken back,
nothing turns the creator's month (lib/credits' `rollover` exists but nothing calls it; a month is turned only inside
`startBillingMonth`, at the creator's next paid plan invoice), so the plan credits stay on the balance, and can still be spent
(lib/credits' charges do not ask for a plan), for as long as the creator has no plan. Bought credits still expire
after `BOUGHT_CREDITS_MONTHS` (lib/credits expires them at the next charge). The creator can no longer buy a pack
(`no_paid_plan`). If they subscribe again, that first paid invoice turns
the month before it with the plan's cap, trimming plan credits above the cap.

## Not built here

A web route that mounts the handler; the pages; gating posting/generation on the plan (`REQ-MON-02`, `04`, `10`);
registering the endpoint with Stripe; going live.
