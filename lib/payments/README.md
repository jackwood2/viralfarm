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
  price, quantity one. Refused (`already_subscribed`) when the creator has an active plan.
- `startPackCheckout(deps, {creatorId, packKey})`: a pack's hosted page, payment mode, quantity one. Refused
  (`no_paid_plan`) without an active plan (`REQ-MON-13`). The pack's credits and price are recorded with the page.
- `startPortal(deps, {creatorId})` → `{url}`: Stripe's customer portal (cancel, change card).
- `ensureCustomer`, `customerOf`: the creator's Stripe customer, made once (Stripe idempotency key per creator), no
  name or email sent.
- `planFor(db, creatorId)` → `{active, status, renewsAt, cancelAtPeriodEnd}`; `hasActivePlan`. A creator's own
  database session reads the same from the `creator_plans` view (own row only, no Stripe id).
- `createStripeWebhookHandler(deps)` → `(req, res) => Promise<void>`: mount it at one path of any Node http server
  (read the raw body: do not put a JSON body parser in front of it). `handleStripeEvent(deps, event)` for a server
  that verified the signature itself.

The caller establishes who the creator is (their session); these functions never take the creator from a request body.
Returning to `CHECKOUT_SUCCESS_URL` changes nothing (`REQ-MON-08`): only the webhook grants or activates.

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
- **Raised, nothing taken back**: failed first payment and failed renewal, cancellation, refund, dispute, unknown
  customer, unknown object, amount or price mismatch, second subscription, delayed payment failed. Alerts are `alerts`
  rows of kind `payment_*`, `operation_key` `stripe_event:<id>`.
- **Database role**: `deps.dbRole` (e.g. `'service_role'`) is set with `set local role` in each transaction: Supabase's
  session pooler ignores a `-c role=` connection option (`docs/research/supabase-first-apply-2026-12-05.md`). The
  grants in the migration are what it needs (tested). The checkout functions run plain statements on `deps.db`.

## Not built here

A web route that mounts the handler; the pages; gating posting/generation on the plan (`REQ-MON-02`, `04`, `10`);
registering the endpoint with Stripe; going live.
