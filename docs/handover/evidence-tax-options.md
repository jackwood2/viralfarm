# Handover: tax options evidence (Source curator, 2026-12-05)

Task: write `docs/evidence/tax-options.md`: three routes for a new UK seller of a US-dollar
software subscription through Stripe Checkout. Route 1 merchant of record (Stripe Managed
Payments in full: obligations, eligibility incl. credits, price, switching on, limitations,
receipt/statement name, payouts, availability; Paddle and Lemon Squeezy briefly). Route 2 direct
with Stripe Tax (table from `tax-on-sales.md`; add gov.uk VAT registration time, EU non-Union
OSS registration + Ireland's page, Stripe filing price). Route 3 restrict countries (Checkout
setting). Then comparison table (fees on $19, as arithmetic), code facts vs `lib/payments/README.md`,
questions per route, Not found, Could not be read. Official/provider pages only; no advice.
Only that file and this one may be written. No commits.

## Done

- Read role (ORCHESTRATION §4), `tax-on-sales.md` in full, `provider-costs.md` §5 (US page:
  Managed Payments "3.5% per successful Managed Payments transaction in addition to Payments
  fees"), `lib/payments/README.md`.

- Read (scratchpad `opt/pages/`): Stripe MP docs `.md` (overview, how-it-works, eligibility,
  tax-compliance, set-up, update-checkout, changelog: GA 2026-04-22, AIaaS codes 2026-06-02,
  subscription schedules 2026-02-09); Stripe Services Agreement service terms, MP section
  (SMP = "Sold through Link, LLC", merchant of record, "not the seller of record", §4 tax);
  stripe.com/pricing (UK page: MP 3.5% on top; Billing 0.7%; card fees) and stripe.com/managed-payments
  FAQ; support pages (payout 5-7 business days; three monthly invoices incl. self-billed; block
  tax-unsupported countries / Radar `billing_address_country` rule); API ref Checkout create
  (endive lists `managed_payments`), subscriptions update (`default_payment_method` note);
  Adaptive Pricing (presentment_details); Radar rules; Paddle pricing/help/dev pages; Lemon
  Squeezy pricing + home (WINDING DOWN, sign-ups closed, stops 2027-03-31); GOV.UK register-for-vat
  "How to register" part + Notice 700/1 §4.5 (40 working days); Revenue.ie non-Union page
  (published 19 June 2026); Stripe tax filing docs (outside-US filing: Tax Complete, "Contact Stripe").
- Read repo `lib/payments/checkout.ts` session params (none on MP's remove list).

- WROTE `docs/evidence/tax-options.md` (§1 Managed Payments 1.1-1.9; §2 Paddle/Lemon Squeezy;
  §3 Route 2 table + VAT registration (40 working days) + Ireland OSS + Stripe filing price;
  §4 Route 3; §5 comparison ($19 arithmetic), code facts vs `lib/payments`, questions 1-18;
  §6 Not found; §7 Could not be read + conflicts + curator's own view). Arithmetic re-checked.
  `node tools/check-rtm.js` passes (194). Nothing committed. No absolute paths in either file.

## State: DONE

Optional extras if resumed: a test-mode trial of `managed_payments[enabled]=true` against the
"not stated" rows in §5.2 (needs owner's go-ahead; it is an implementer's job, not curation);
Paddle's seller terms; Stripe's "Sold through Link" entity location.
