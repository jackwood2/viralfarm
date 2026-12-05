# Tax on sales: the routes a new UK seller has, and what each takes off his hands

Captured 2026-12-05 by the Source curator. Every fact gives its source, the date read
(2026-12-05 for all of them) and the words quoted from it. Only the providers' and authorities'
own pages were used: Stripe's documentation, pricing pages, support pages and service terms;
Paddle's and Lemon Squeezy's own pages; GOV.UK; Ireland's Revenue Commissioners. No blog,
accountancy firm's article, forum post or search-engine summary is relied on. Nothing was signed
up for or bought; no Stripe API was called.

This file **adds to** [`tax-on-sales.md`](tax-on-sales.md) (same day). Facts already quoted there
are cited by its section numbers (for example "tax-on-sales §1.1") and not repeated.

**This file is not advice.** It records what the pages say. Where a cell says what the quoted words
appear to mean, it is marked **(our reading)**. Nothing here says which route the law requires or
which one the owner should take; §7 gives one opinion, labelled as the curator's own.

**The situation (as given, nothing added).** A new, very small UK business, no accountant, zero
turnover today, about to sell a software subscription (monthly plans plus one-off credit top-ups,
priced in US dollars, delivered digitally and automatically) to individuals and businesses
worldwide through Stripe's hosted payment page (Checkout, subscription and payment mode) and
Stripe's customer portal.

**How the quotes were taken.**

- Stripe documentation: the Markdown copy Stripe publishes for each docs page (the docs URL with
  `.md` added). Some copies contain notes addressed to AI agents; they were treated as page text,
  not instructions, and are not quoted as facts.
- Stripe, Paddle, Lemon Squeezy and Revenue web pages: downloaded as HTML, scripts and tags
  stripped. A quote can join pieces that sit in separate elements, in the page's order.
- Stripe support pages (`support.stripe.com`) are drawn by script; they were read through the
  WebFetch tool, whose summarising step returned the sentences quoted. Those quotes are as close
  as that tool allows and are marked **(via WebFetch)**.
- GOV.UK: the public content API (`www.gov.uk/api/content/<path>`).
- Web search (restricted to the provider's or authority's own domain) was used only to find page
  addresses.
- Stripe's UK pricing page showed most prices in pounds and pence but some (Checkout's
  post-payment invoices) in US dollars; quoted as shown.
- `…` marks words left out. "Not found" means the pages read do not say it; it does not mean the
  thing does not exist.

---

## 1. Route 1a: Stripe Managed Payments (Stripe's affiliate as merchant of record)

Sources (Stripe docs `.md` unless noted):
`MP` = [Managed Payments](https://docs.stripe.com/payments/managed-payments);
`MP-HOW` = [How Managed Payments works](https://docs.stripe.com/payments/managed-payments/how-it-works);
`MP-ELIG` = [Managed Payments eligibility](https://docs.stripe.com/payments/managed-payments/eligibility);
`MP-TAX` = [Tax compliance](https://docs.stripe.com/payments/managed-payments/tax-compliance);
`MP-SETUP` = [Build a Checkout integration with Managed Payments](https://docs.stripe.com/payments/managed-payments/set-up);
`MP-UPD` = [Update a Stripe Checkout integration to use Managed Payments](https://docs.stripe.com/payments/managed-payments/update-checkout);
`MP-LOG` = [Managed Payments changelog](https://docs.stripe.com/payments/managed-payments/changelog);
`MP-API` = [Changelog: Introduces Managed Payments](https://docs.stripe.com/changelog/clover/2026-02-25/managed-payments);
`MP-TERMS` = [Stripe Services Agreement — Service Terms](https://stripe.com/legal/ssa-service-terms), section "Stripe Managed Payments" ("Last modified: September 28, 2026");
`MP-WEB` = [stripe.com/managed-payments](https://stripe.com/managed-payments) (marketing page and its FAQ);
`PRICE-UK` = [stripe.com/gb/pricing](https://stripe.com/gb/pricing) (the US address served the same page);
`SUP-PAYOUT` = [Understand Managed Payments payout speed](https://support.stripe.com/questions/understand-managed-payments-payout-speed) (via WebFetch, no date shown);
`SUP-INV` = [Which invoices will I receive for Managed Payments transactions?](https://support.stripe.com/questions/which-invoices-will-i-receive-for-managed-payments-transactions) (via WebFetch, no date shown);
`SUP-BLOCK` = [Block payments from tax-unsupported countries](https://support.stripe.com/questions/block-payments-from-tax-unsupported-countries-using-radar) (via WebFetch, no date shown);
`API-CS` = [Create a Checkout Session](https://docs.stripe.com/api/checkout/sessions/create) (API reference, shown for version `2026-11-18.endive`);
`API-SUBUPD` = [Update a subscription](https://docs.stripe.com/api/subscriptions/update);
`AP` = [Adaptive Pricing, hosted page](https://docs.stripe.com/payments/currencies/localize-prices/adaptive-pricing?payment-ui=stripe-hosted).

### 1.1 What it is, and who is the seller

| Fact | Source | Quoted words |
|---|---|---|
| What it is | MP | "Sell digital products globally with the Stripe merchant of record solution for tax, fraud, disputes, and support." "Use Managed Payments to sell digital products such as SaaS, software, and digital content or downloads. The Stripe merchant of record solution handles sales tax, VAT, and GST compliance in more than 80 countries, along with fraud prevention, dispute management, and transaction-level customer support." |
| Merchant of record, compared with other Stripe products | MP (table) | "Merchant of record \| Stripe \| Your business"; "Manage indirect tax compliance \| Included1 \| Available with Tax"; "Protect against fraud \| Included \| Available with Radar"; "Respond to disputes \| Included \| Available with Payments"; "Transaction-level customer support \| Included \| - Unsupported"; "Support for subscriptions \| Available with Billing \| Available with Billing". |
| **The legal entity, and "not the seller of record"** | MP-TERMS §1, §2.1 | "The Stripe Managed Payments Service is provided by Stripe's Affiliate, Sold through Link, LLC ("SMP")." "SMP is the merchant of record for Transactions using the Stripe Managed Payments Service. User appoints and authorizes SMP to facilitate the sale of User's Product on User's behalf … User agrees that SMP is not the seller of record, SMP does not have or receive possession of the Product, and SMP will not book the revenue from User's sale of the Product to Customer. User acknowledges and agrees that, for Indirect Tax purposes only … SMP should be treated under applicable Laws as making or deemed to make the supply of the Product to the Customer, as an electronic interface operator, marketplace operator, commissionaire, agent or deemed supplier, or as the person responsible for determining, collecting, reporting and remitting Indirect Taxes in respect of that supply." |
| Undisclosed agent | MP-TERMS §4.1(e) | "User acknowledges that SMP will communicate with and invoice the customer in SMP's own name, without disclosing that SMP is acting as User's agent. If User does not want SMP to act as its agent, User must not use Stripe Managed Payments Service for those transactions." |
| Name on documents | MP-HOW; MP-LOG (22 Apr 2026) | MP-HOW: "Onelink acts as the merchant of record"; "The customer sees Onelink as the merchant of record, and sees purchases as Sold through Onelink." MP-LOG: "Your business name now shows on Managed Payments invoices along with the details of the products sold. Invoices are now issued by Sold through Onelink". (The terms name the entity "Sold through Link, LLC"; the docs say "Onelink". Both are quoted as written.) |
| Where the entity is located | — | Not found on the pages read. |

### 1.2 Which obligations Stripe takes on

| Obligation | Source | Quoted words |
|---|---|---|
| **Indirect tax: calculate, collect, register, file, remit, issue tax invoices** | MP-TAX | "Managed Payments handles indirect tax compliance (sales tax, VAT, and GST) in more than 80 countries. In these countries, Stripe: Calculates and collects the correct tax amount for sales of digital products where required; Registers and files tax returns with local tax authorities; Remits collected taxes to local tax authorities; Issues tax invoices for sales of digital products where required". "No action is required from you to satisfy indirect tax compliance requirements on the sale of digital products in these countries." |
| The same, in the terms | MP-TERMS §4.1(a) | "By using the Stripe Managed Payments Service, User agrees SMP will calculate, collect, hold, and remit to the relevant Government Authorities Indirect Taxes on the sale of Seller's Product in the countries identified in the Documentation." |
| **Domestic sales (here: UK customers)** | MP-TAX | "Managed Payments handles indirect tax compliance for domestic sales of digital goods in all countries where Managed Payments is available, except Singapore (B2B domestic transactions specifically) and Japan (all domestic transactions)." |
| …but the terms reserve "certain jurisdictions" | MP-TERMS §4.1(a), (b) | "For Sellers located in certain jurisdictions, SMP will only calculate, collect, and remit Indirect Taxes on the cross-border sales of Seller's Product … and SMP will have no responsibility for Indirect Taxes on the domestic sales of Seller's Product". "For Sellers located in jurisdictions where SMP only supports Indirect Taxes for cross-border sales … Seller is solely responsible … on domestic sales". **(our reading)** The docs name only Singapore and Japan as such places; the terms do not list them. The UK is not named in either. |
| Countries covered (cross-border) | MP-TAX | The list includes "GB" (Europe), all 27 EU Member States, "CH", "NO", "US", "CA", "AU", "NZ", "IN", "JP", "KR", "SG", "TR", "ZA", "MX", among others (82 codes counted). |
| **Countries NOT covered: the seller is responsible** | MP-TAX; MP-TERMS §4.1(b) | MP-TAX: "For sales to customers in countries where Managed Payments can't assume liability for tax compliance, you're responsible for handling all compliance requirements for indirect taxes (sales tax, VAT, and GST). This includes registering your business locally, calculating and collecting tax on transactions, and filing and remitting taxes to local tax authorities." "You can use Stripe Tax to manage these compliance requirements, with no additional charge for Stripe Tax calculation fees on Managed Payments transactions." MP-TERMS: "For Sellers with Customers located in jurisdictions not identified in the Documentation, SMP is not responsible … and Seller is solely responsible for the calculation, collection, and remittance of all taxes as required by Law." |
| Customers can buy from more places than are covered | MP-ELIG | "Customers can purchase from more than 195 countries and territories, except for the restricted countries below." Restricted: "Ascension Island; China; Cuba; Iran; Kosovo; North Korea; Russia; Syria; Tristan da Cunha". **(our reading)** About 195 buying countries against about 80 covered for tax; for example "BR" (Brazil) is not in the coverage list read. |
| Blocking uncovered countries | SUP-BLOCK (via WebFetch) | To block these purchases, contact Support and ask them to turn on the block for "Managed Payments Checkout Sessions and Payment Links." The block "applies only at checkout"; a later billing address change, "for example through the Customer Portal or from your own backend," is not blocked; the page says to turn off billing address updates in the Customer Portal. |
| Tax authority letters | MP-TERMS §4.3 | "If User receives any correspondence from a Governmental Authority in connection with SMP's Indirect Tax responsibilities … User must (i) contact Stripe Support by the earlier of (a) five calendar days after receipt of that correspondence or (b) five business days before the response deadline." "User will respond to the Government Authority only after engaging in discussion with Stripe." |
| Tax rate is Stripe's call | MP-TERMS §4.2 | "For each Product that User elects to sell via the Stripe Managed Payments Service the Stripe Managed Payments Service will determine the appropriate product taxability and tax rate." "User acknowledges and agrees that any change Stripe makes to a tax rate does not constitute tax advice." |
| Fraud | MP-HOW | "Stripe uses AI and real-time monitoring to manage fraud. No action is needed from you because Stripe configures the rules and maintains blocklists." |
| Disputes | MP-HOW | "With Managed Payments, Stripe handles disputes for you. … If we decide to counter a dispute, we submit evidence on your behalf and won't contact you for additional evidence. If we determine that you're unlikely to win a dispute, we might accept it instead of countering it." "Received disputes incur a dispute received fee." "When Stripe submits evidence to counter a dispute, we cover the evidence submission fee." |
| Customer support and order management | MP-HOW | "Stripe handles payment and subscription-related support requests through Onelink support. Stripe might contact you if we need product-specific input from you. If you don't respond within 48 hours, Stripe might issue a refund without your approval." Customers get the Onelink website to "View order history; Cancel or update subscriptions; Update payment methods; Update billing address". |
| Receipts and emails | MP-HOW | "Stripe always sends receipts, invoices, and any refund or credit note notifications directly to the customer after payment. PDF versions of receipts and invoices are always attached. These emails are sent from Onelink. Your receipt settings in the Dashboard don't affect these emails." Renewal reminders: even with the setting off, "Before the subscription's 6-month and 12-month anniversary to customers in Australia and the United Kingdom". |
| Refunds Stripe may make itself | MP-HOW; MP-TERMS §3 | MP-HOW: "Stripe can issue refunds within 60 days of the original transaction in certain cases. Your eligible refund requests are automatically approved without contacting you." MP-TERMS: "SMP reserves the right to issue refunds within 60 days of a Customer's purchase … regardless of any more restrictive refund policy User has set with its Customers." |

### 1.3 What stays with the business

| Fact | Source | Quoted words |
|---|---|---|
| **Disputes, refunds and reversals are paid by the business** | MP-TERMS §3 | "User, as Seller, is liable to SMP and its Affiliates for the full amount of any Disputes, refunds, and Reversals resulting from User's sale of Products using the Stripe Managed Payments Service. SMP or its Affiliates will debit the amount of any Disputes, refunds, and Reversals from User's Stripe Account balance or, where permitted by Law, User's User Bank Account." |
| Tax on refunded sales, in some places | MP-HOW; MP-TERMS §4.1(c) | MP-HOW: "Although the customer is refunded the full amount, Stripe is required to retain and remit the original sales tax amount on refunded transactions in certain jurisdictions. As a result, in these jurisdictions, your account balance will be reduced by the amount that corresponds to the original sales tax amount." |
| **Other taxes** | MP-TERMS §4.4 | "User is responsible for payment of other Tax liabilities that arise from User's sale of a Product via the Stripe Managed Payments Service." (Income tax or corporation tax on the business's own profit is not named in those words on any Stripe page read.) |
| Uncovered countries; ineligible products | MP-TAX; MP-TERMS §4.2 | See §1.2. "SMP is not responsible for the calculation, collection, or remittance of Indirect Taxes on the sale of any product that does not meet the eligibility requirements … and Seller is solely responsible". |
| Invoices issued in the seller's name where Stripe is not responsible | MP-TERMS §4.1(b); MP-TAX | "SMP will issue an invoice to Customer on behalf of Seller in Seller's name. Seller, and not SMP or its Affiliates, is responsible for ensuring that invoices issued by SMP in Seller's name meet Seller's legal and tax requirements." |
| Subscription terms shown to customers | MP-TERMS §3 | "User must clearly and conspicuously disclose the terms of the subscription to Customers before or at checkout, including subscription amount and frequency of the charge, term length, whether the subscription automatically renews, the subscription amount upon renewal, any additional fees and costs related to the subscription, and a method for cancellation." |
| Product-level support; keep the support email current | MP-HOW | "You retain full visibility and control for product-level support." "Make sure your support email address is accurate and up to date in your Dashboard settings. Stripe uses this email address for all customer support escalations." |
| The seller's own deemed supply to Stripe's entity | MP-TERMS §4.1(d); SUP-INV (via WebFetch) | MP-TERMS: "In any jurisdiction where, User is deemed to make a supply of the Product to SMP and SMP is deemed to make a supply of the Product to User's Customer: (i) the amounts payable by SMP to the User for the Product are inclusive of any Indirect Taxes that apply to the deemed supply of the Product to SMP; and (ii) User will not charge or recover any additional amount from SMP for that Indirect Tax." SUP-INV: each month Stripe generates "Stripe tax invoice" ("Stripe's payment processing fees"), "Managed Payments tax invoice" ("The 3.5% Managed Payments service fee") and "Self-billed tax invoice (reverse invoice)" ("The gross proceeds from your SMP sales, minus tax amounts withheld"). |
| Ongoing eligibility | MP-ELIG | "Dispute rate monitoring: For continued eligibility, Stripe requires a low historical dispute rate and no prior risk issues." MP-TERMS §2.3: "SMP reserves the right to suspend or terminate User's use of the Stripe Managed Payments Service at any time." |

### 1.4 Eligibility: countries, business types, products

| Fact | Source | Quoted words |
|---|---|---|
| **UK businesses** | MP-ELIG | "Geographic eligibility: Your business must be based in one of the supported business locations." Supported business locations, Europe: "AT, BE, BG, CH, CY, CZ, DE, DK, EE, ES, FI, FR, GB, GR, HR, HU, IE, IT, LI, LT, LU, LV, MT, NL, NO, PL, PT, RO, SE, SI, SK" (plus "CA, US", "AU, HK, JP, SG"). |
| Review by Stripe | MP-ELIG | "Business eligibility: Stripe determines access to Managed Payments based on an eligibility review that considers factors such as business type and geography." |
| Business type | MP-ELIG | "Managed Payments supports direct integrations only. It doesn't support the following account configurations: Connect platforms; Express accounts; Accounts controlled by a platform". |
| **Software / SaaS** | MP-ELIG | "Managed Payments supports the sale of digital products. Supported categories are determined by the eligible tax codes listed below and include: Software; Video games; Digital media …; Online courses and training; Electronically supplied business and web services". Not supported: "Physical goods; Professional services, such as consulting, marketing, design, development, or tech support; Live in-person events". |
| **Fully automated** | MP-ELIG | "You sell a fully automated digital product. If your service involves human intervention (such as live 1-1 coaching), it doesn't qualify as a digital product that Managed Payments supports. If Stripe determines that your product is ineligible for Managed Payments, we'll notify you that you're responsible for any indirect tax liability for the product and you must discontinue the use of Managed Payments for that product." |
| Eligible tax codes near this product | MP-ELIG | "`txcd_10103000` \| Software as a service (SaaS) - personal use"; "`txcd_10103001` \| Software as a service (SaaS) - business use"; "`txcd_10105001` \| Artificial Intelligence as a Service (AIaaS) - Cloud Based - Personal Use \| Access to artificial intelligence tools (such as LLMs, image generators, or chatbots) hosted entirely on the provider's servers and accessed via a web browser or mobile app."; "`txcd_10105002` \| … Cloud Based - Business Use"; "`txcd_10000000` \| General - Electronically Supplied Services". "You must assign an eligible tax code from the supported digital goods categories below for each product sold with Managed Payments." |
| **Subscriptions** | MP; MP-UPD | MP: "Support for subscriptions \| Available with Billing". MP-UPD gives a `mode=subscription` example with `managed_payments[enabled]=true`. |
| **One-off purchases** | MP-LOG (22 Sep 2025); MP-UPD | MP-LOG: "You can accept one-time payments for digital products using Managed Payments." MP-UPD's one-time example product is named "1000 tokens": `line_items[0][price_data][product_data][name]=1000 tokens`, `mode=payment`. |
| **Prepaid usage credits as a product** | — | **Not stated.** No rule on the eligibility page names prepaid credits, usage credits, vouchers or top-ups, either to allow or to exclude them. The Gift Card code `txcd_10502000` (tax-on-sales §5.4) is **not** in the eligible list. The only mention found is the "1000 tokens" example above. |
| Usage-based (metered) billing | — | Not stated on the Managed Payments pages read. |
| Unsupported integrations | MP | "Managed Payments doesn't support: Stripe Connect …; Payment flows that use Elements with the Checkout Sessions API or advanced integrations with the Payment Intents API; Attaching invoice items on a Customer object to a Managed Payments subscription; Generating a one-off invoice on a Customer object or for a subscription outside the billing period; Creating a subscription outside of Checkout or Payment Links; Third-party tax integrations". |
| Note: the changelog widens one of those | MP-LOG (22 Apr 2026) | "Add Invoice Items and Invoice Line Items with eligible product categories to invoices for Managed Payments subscriptions." "Add Subscription Items with eligible product categories to Managed Payments subscriptions." **Conflict flagged:** the overview page still lists "Attaching invoice items on a Customer object" as unsupported. Both quoted. |

### 1.5 Price

| Fact | Source | Quoted words |
|---|---|---|
| **The fee** | PRICE-UK | "Merchant of record services … Includes indirect tax compliance (sales tax, VAT, GST) and remittance in more than 75 countries, along with fraud prevention, dispute management, invoicing, and customer support globally." "3.5% per successful Managed Payments transaction in addition to Payments fees". (The pricing page says "more than 75 countries"; the docs say "more than 80". Both quoted.) |
| What it includes; Billing separate | MP-WEB (FAQ) | "Managed Payments adds 3.5% per successful transaction to your standard Stripe processing fees. This fee includes global indirect tax (sales, VAT, GST), fraud prevention, dispute responses and transaction-level support through Onelink. Optional products like Billing and local payment methods are separate. There are no setup fees or monthly minimums – pay only for what you use." |
| Card fees it adds to (UK account) | PRICE-UK | "1.5% + 20p for standard UK cards"; "2.8% + 20p for premium UK cards"; "2.5% + 20p for European Economic Area cards"; "3.15% + 20p for international cards"; "+ 2% if currency conversion is required". |
| Billing (subscriptions) | PRICE-UK | "Pay as you go … 0.7% of Billing volume. Includes Billing transactions processed on and off Stripe. Excludes one-off invoices." |
| Stripe Tax for uncovered countries | MP-TAX | "with no additional charge for Stripe Tax calculation fees on Managed Payments transactions." |
| Dispute fee still applies | MP-HOW | "Received disputes incur a dispute received fee." (UK amount: £20, per [provider-costs §5.1](provider-costs.md).) |
| Whether 3.5% is taken on the price before or after tax | — | Not found. |

### 1.6 Switching it on for Checkout Sessions and subscriptions

| Fact | Source | Quoted words |
|---|---|---|
| **The parameter** | MP-UPD | "Set the `managed_payments[enabled]` parameter by updating your server's call to the Checkout Session API." Example: `-d "managed_payments[enabled]=true"`, `-d mode=subscription` (and `mode=payment`). |
| Dashboard and terms | MP-UPD; MP-API | MP-UPD: "Enable Managed Payments in your Dashboard." MP-API: "To enable Managed Payments, you must accept the Terms of Service". |
| API version | MP-UPD; API-CS | MP-UPD: "Use an API version of `2025-03-31.basil` or later." API-CS (shown for `2026-11-18.endive`) lists "`managed_payments` (object, optional) Settings for Managed Payments for this Checkout Session and resulting PaymentIntents, Invoices, and Subscriptions." |
| Existing Checkout integrations | MP-UPD | "Your hosted page or embedded page integration must accept payments by creating Checkout Sessions … in `payment` or `subscription` mode." |
| **Existing subscriptions** | MP-UPD; MP-TERMS §3 | MP-UPD: "You can only enable Managed Payments for new subscriptions purchased through a Managed Payments Checkout Session. Existing subscriptions aren't eligible." MP-TERMS: "If User elects to manage its existing Customer subscriptions for Products through Stripe Managed Payments Service, User will …" (conditions follow). **Conflict flagged:** the docs say existing subscriptions are not eligible; the terms contemplate moving them. Both quoted. |
| Per transaction | MP-WEB (FAQ) | "Yes, you can enable Managed Payments at the transaction level, choosing exactly when and where to use it. Many businesses keep direct processing in their home market and use Managed Payments for international expansion, or apply it only to specific product lines." |
| Tax codes on products | MP-UPD | "To calculate taxes, you must select a tax code that's eligible for Managed Payments." |
| **Parameters that must be removed** (subscription mode) | MP-UPD | "`adaptive_pricing`" ("Adaptive Pricing is always enabled for Managed Payments."); "`automatic_tax`", "`tax_id_collection`", "`subscription_data.default_tax_rates`" ("Managed Payments handles tax calculation and withholding for you."); "`payment_method_configuration`", "`payment_method_types`"; "`customer_update[name]`", "`customer_update[address]`" ("Managed Payments requires that your customer has a name and a valid billing address to calculate sales tax. If you provide the ID of an existing customer_account or customer when you create the Checkout Session, that object is updated with any changes to the customer's name or billing address."); "`shipping_address_collection`", "`shipping_options`"; Connect fields; "`subscription_data.invoice_settings`", "`invoice_creation`" ("Managed Payments handles post-sale actions, such as invoicing and confirmation emails."). |
| Removed in payment mode, in addition | MP-UPD | "`excluded_payment_method_types`"; "`payment_intent_data.shipping`"; "`payment_intent_data.statement_descriptor`", "`payment_intent_data.statement_descriptor_suffix`", "`payment_intent_data.receipt_email`"; Connect fields. |
| **Tax added on top unless set otherwise** | MP-UPD | "Managed Payments uses the tax behavior specified on your price. If you don't specify the price's tax behavior, Managed Payments adds tax on top of the price you set, by default. To change the default, go to the Tax settings page in the Dashboard, and update the **Include tax in prices** setting." |
| Card changes | API-SUBUPD; MP-HOW | "For subscriptions created by Checkout Sessions with Managed Payments enabled, you can't update this field [`default_payment_method`] directly through the API. Customers can update it through the Customer Portal." |
| Charging the card outside Managed Payments | MP-UPD; MP-TERMS §3.7(b) | MP-UPD: "When a customer purchases a subscription through Managed Payments, it only authorizes Managed Payments to charge their payment method." MP-TERMS: "User must not charge a Customer's stored Payment Method if the original authorization was obtained by SMP, unless User obtains its own authorization from Customer in accordance with Law." |
| Custom domain | MP-HOW | "Custom domains aren't supported on Managed Payments checkouts." |
| Currency shown to the buyer | MP-HOW; AP | MP-HOW: "Adaptive Pricing is enabled by default, so customers can pay in their local currency". AP: "If a customer pays in their local currency, the checkout.session.completed and payment_intent.succeeded event contains a `presentment_details` hash that includes the `presentment_amount` and `presentment_currency`." AP's example: `"amount_total": 1000` with `"presentment_amount": 1370, "presentment_currency": "cad"`. |
| Data deletion by customers | MP-HOW | "If a customer requests deletion, Stripe: Cancels any subscriptions sold to them through Managed Payments. Deletes their data from any data objects (including objects in your Stripe account) … This includes the … Customer, PaymentMethod, Invoice, PaymentIntent, Subscription, and Charge objects." |

### 1.7 Supported and unsupported features (as stated)

| Feature | Stated? | Source and words |
|---|---|---|
| Checkout (hosted), Payment Links | Supported | MP: "Checkout page compatible with Checkout, Payment Links". |
| Elements, Payment Intents direct | Not supported | MP (list in §1.4). |
| Customer portal | Supported | MP-HOW: "You can also offer additional subscription management from your own website using the Customer Portal or your own solution." |
| Updating subscriptions and refunds through the API | Supported (general words) | MP-HOW: "You can issue refunds and update subscriptions in the Dashboard or with the API." "You can still respond directly to customers, issue refunds, update subscriptions, and handle product-related issues yourself." |
| `payment_behavior` on subscription updates | Supported | MP-LOG (9 Feb 2026): "You can use the `payment_behavior` parameter when updating Managed Payments subscriptions." |
| Subscription schedules | Supported | MP-LOG (9 Feb 2026): "You can use subscription schedules with Managed Payments subscriptions." |
| One-off invoices outside the billing period | Not supported | MP-LOG (9 Feb 2026): "You can't generate one-off invoices on Managed Payments subscriptions that are outside of the billing period." |
| Free trials, with or without a card | Supported | MP-LOG (9 Feb 2026). |
| Pay an invoice by API | Supported | MP-LOG (5 Oct 2026): "You can now use the Pay Invoice endpoint … The endpoint uses the payment method already associated with the invoice". |
| Changing a subscription's price mid-cycle; `billing_cycle_anchor` reset; proration settings | **Not stated** | — |
| Coupons, promotion codes, discounts | **Not stated** | — |
| Usage-based (metered) billing | **Not stated** | — |
| Webhook event types | Partly stated | MP-SETUP "Handle post-payment events": "checkout.session.completed"; "checkout.session.async_payment_succeeded"; "checkout.session.async_payment_failed". No list of events that are *not* sent was found. |
| Radar custom rules | Supported | MP-LOG (15 Aug 2025): "Managed Payments supports Radar for Fraud Teams … such as blocking card payments from certain countries". |
| Third-party tax tools | Not supported | MP-TAX: "Stripe Tax is the only tax solution that's compatible with Managed Payments." |

### 1.8 What the customer sees, and payouts

| Fact | Source | Quoted words |
|---|---|---|
| **Card statement** | MP-HOW | "The customer's statement displays `LINK.COM* [Your statement descriptor]`". |
| Checkout and receipts | MP-HOW | "For Managed Payments transactions, customers interact with Onelink at checkout, on receipts, and for post-purchase support. The customer sees Onelink as the merchant of record, and sees purchases as Sold through Onelink." "The checkout page footer displays standardized payment terms. You can add a custom terms of service and privacy policy in your Checkout settings." |
| Payment methods | MP-HOW | Cards, Apple Pay, Google Pay and Onelink: "Global", one-time and recurring "✓ Supported". "Klarna and Afterpay are disabled by default for Managed Payments." |
| **Payout timing** | SUP-PAYOUT (via WebFetch) | "Funds from Managed Payments transactions will be disbursed in line with your payout schedule." "Payout speed, also referred to as transactional availability, may vary from your default settings." "Generally, Managed Payments funds will be available within 5-7 business days from the transaction date." |
| Tax withheld from the balance | MP-HOW | "When the payment completes, Stripe withholds the indirect taxes (sales tax, VAT, and GST) when applicable." Reports have "optional `withheld_tax` and `fee_net_of_withheld_tax` columns". |
| Who processes the card payment | MP-HOW | "either Stripe Payments Company, Stripe Technology Europe, Limited, Stripe Payments Canada, Ltd., Stripe Payments Singapore Pte. Ltd., or Stripe Payments Australia Pty Ltd. (Stripe acquiring affiliates) processes your transactions." |

### 1.9 Generally available or preview; how to get access

| Fact | Source | Quoted words |
|---|---|---|
| **Generally available** | MP-LOG (22 Apr 2026) | "General availability: Managed Payments is now generally available to businesses in 39 countries, including new support for Australia." |
| An earlier API entry carries a preview version | MP-API | The parameter's changelog entry links the API reference with `?api-version=2026-02-25.preview`. **(our reading)** This is the history of the API field; the April 2026 changelog entry above states general availability. |
| How to get access | MP-UPD; MP-ELIG | "Enable Managed Payments in your Dashboard." (Dashboard path given as `dashboard.stripe.com/settings/managed-payments`.) Access is subject to "an eligibility review". |
| Some payment methods still in preview | MP-HOW | "ACH Direct Debit and SEPA Direct Debit are in Private Preview." |
| Leaving | MP-WEB; MP-TERMS §3 | MP-WEB: "Enable or disable Managed Payments with just a few clicks, without disrupting existing payment flows." MP-TERMS: "If User elects to stop managing Customer subscriptions … User will … give timely notice to the affected Customers that SMP will no longer charge and collect subscription amounts owed". |

---

## 2. Route 1b: Paddle and Lemon Squeezy (brief)

| Provider | Source | Quoted words |
|---|---|---|
| **Paddle** — fee | [paddle.com/pricing](https://www.paddle.com/pricing) | "Pay-as-you-go. Start selling globally with Paddle as your Merchant of Record." "5% + 50¢ per Checkout transaction". "If you're selling product with under 10$ value you can contact us for bespoke pricing." |
| Paddle — tax | [paddle.com/pricing](https://www.paddle.com/pricing); [developer.paddle.com: Supported countries](https://developer.paddle.com/concepts/sell/supported-countries-locales) | Pricing FAQ: "Do you take care of tax remittance? We collect the correct rate of tax, track the filing deadlines, prepare our records, submit sales tax returns with all the other necessary documentation & payments to stay compliant, so you don't have to." Developer page: "As a merchant of record, Paddle calculates, collects, and remits taxes for you." |
| Paddle — subscriptions and one-off charges | [paddle.com/pricing](https://www.paddle.com/pricing); [developer.paddle.com: Create a one-time charge for a subscription](https://developer.paddle.com/api-reference/subscriptions/create-subscription-charge) | "Subscriptions: Manage subscriptions and grow revenue from recurring billing". "Creates a new one-time charge for a subscription. Use to bill non-recurring items to a subscription." "You can't create one-time charges for subscriptions that are `past_due`." |
| Paddle — UK sellers | [Paddle help: Which countries are supported](https://www.paddle.com/help/start/intro-to-paddle/which-countries-are-supported-by-paddle) | "Paddle works with software businesses anywhere in the world with the exception of the unsupported countries listed below." The United Kingdom is not in the list read. |
| **Lemon Squeezy** — status | [lemonsqueezy.com](https://www.lemonsqueezy.com/) | "**Lemon Squeezy is winding down.** The team behind it built Stripe Managed Payments". "Can I still sign up for Lemon Squeezy? No. Lemon Squeezy sign-ups are now closed. If you're looking for a merchant of record, we recommend exploring Stripe Managed Payments." "Lemon Squeezy will stop processing transactions for all businesses on March 31, 2027." |
| Lemon Squeezy — fee and tax (as still published) | [lemonsqueezy.com/pricing](https://www.lemonsqueezy.com/pricing) | "5% + 50¢". "Lemon Squeezy is your merchant of record. We take on tax collection and calculation liability across all jurisdictions". "you can charge on a weekly, monthly, or yearly basis. Moreover, you have complete control over charging one-time or recurring fees within the same product." |
| Lemon Squeezy — UK sellers | [Lemon Squeezy docs: Supported countries](https://docs.lemonsqueezy.com/help/getting-started/supported-countries) | "United Kingdom" is in the payout-country list. (Moot for a new seller: sign-ups are closed.) |

---

## 3. Route 2: sell directly and handle tax yourself, with Stripe Tax calculating

### 3.1 What the seller does himself (from tax-on-sales.md; not re-researched)

| Task | What the earlier file quotes | Where |
|---|---|---|
| Watch the UK £90,000 threshold (rolling 12 months, and the 30-day forward look); UK sales count, sales abroad are disregarded | GOV-REG, N700/1 §3.3–3.4, VATREG02550 | tax-on-sales §1.1, §1.4 |
| Stripe's monitoring does not watch the home country | "obligations aren't monitored for your home US state or country" | tax-on-sales §5.6 |
| Decide about voluntary UK registration (start date fixed once chosen) | N700/1 §3.9 | tax-on-sales §1.2 |
| EU consumers: VAT of the consumer's Member State; the EUR 10,000 threshold is for sellers established in one Member State; non-Union OSS optional single return | OSS-GUIDE §9, OSS, OSS-REG | tax-on-sales §2.1, §2.3 |
| EU and other businesses with a VAT number: reverse charge; collect tax IDs | EN-2014 §5.2–5.4; ST-TAXID | tax-on-sales §2.2, §5.7 |
| Other countries (Norway NOK 50,000; Switzerland; India; US states by economic nexus) | national pages | tax-on-sales §3, §4 |
| Register where required, then add the registration to Stripe (Stripe collects nothing without one) | ST-REG, ST-SETUP "Without a registration in the customer's location, the calculation returns zero tax." | tax-on-sales §5.5 |
| Keep two pieces of location evidence | DIG; EN-2014 §7.4.2.4 | tax-on-sales §1.5, §2.4 |
| File returns and pay (UK VAT returns even when nil; OSS quarterly with nil returns) | N700/1 §3.9; OSS-DECL | tax-on-sales §1.2, §2.3 |
| Issue VAT invoices if registered; show prices including tax to consumers | N700/21; CMA207 | tax-on-sales §1.6, §1.7 |
| Choose tax codes and tax behaviour (fixed on a Price once set) | ST-BEH | tax-on-sales §5.4 |
| Handle disputes, fraud and refunds himself | Stripe pricing and dispute pages | provider-costs §5.1 |

### 3.2 Registering for UK VAT, and how long it takes

Sources: `GOV-REG-HOW` = [Register for VAT: How to register for VAT](https://www.gov.uk/register-for-vat/how-register-for-vat) (guide last updated 2024-10-10);
`N700/1` = [VAT Notice 700/1](https://www.gov.uk/government/publications/vat-notice-7001-should-i-be-registered-for-vat/vat-notice-7001-should-i-be-registered-for-vat) (last updated 2026-08-05).

| Fact | Source | Quoted words |
|---|---|---|
| Online | GOV-REG-HOW | "You can usually register for VAT online." "You need to sign in to register for VAT. If you do not already have sign in details, you'll be able to create them when you sign in for the first time." "You do not have to complete your registration in one go." |
| What a limited company needs | GOV-REG-HOW | "your company registration number; your business's bank account details; your Unique Taxpayer Reference (UTR); details of your annual turnover; an estimate of your taxable turnover for the next 12 months". |
| What an individual or partnership needs | GOV-REG-HOW | "your National Insurance number; an identity document, like a passport or driving licence; your bank account details; your Unique Taxpayer Reference (UTR), if you have one; details of your annual turnover; an estimate of your taxable turnover for the next 12 months". |
| What arrives afterwards | GOV-REG-HOW | "a 9-digit VAT registration number which you must include on all invoices you raise; information about how to set up your business tax account …; information about when to submit your first VAT return and payment; confirmation of your registration date … You'll get this information by post. HMRC will sign up your business to Making Tax Digital for VAT, unless it is exempt". |
| **How long it takes** | N700/1 §4.5 | "When HMRC gets your application, we need to check all the details before we can send you your VAT registration number." "If you have not heard from us after 40 working days, contact our VAT Registration Service to make sure that they have received your application. Do not contact us before then or you might delay us processing your application. The application may take longer to process if we need more information from you." |
| While waiting | GOV-REG-HOW | "You cannot include VAT on your invoices until you get your VAT registration number, but you can increase your prices to account for the VAT you'll need to pay to HMRC." |
| An agent | GOV-REG-HOW | "You can appoint an accountant (or agent) to submit your VAT Returns and deal with HMRC on your behalf." |
| Services to the EU | GOV-REG (part "Registering for VAT in EU countries") | "If you supply services from the UK to customers in the EU, you can register for the non-union VAT OSS." |

### 3.3 Registering for the EU non-Union One Stop Shop, and in which Member State

The EU portal's own words (any Member State may be chosen; EU number `EUxxxyyyyyz`; start date;
tenth-day rule; quarterly returns) are already quoted in **tax-on-sales §2.3**. Added here:

| Fact | Source | Quoted words |
|---|---|---|
| Ireland: who may use it | [Revenue: Non-Union scheme – One-Stop Shop](https://www.revenue.ie/en/vat/vat-ecommerce/non-union-scheme/index.aspx) ("Published: 19 June 2026") | "This scheme can be availed of by suppliers who are not established, and have no fixed establishment, in the EU." "Taxable persons who register for the non-Union scheme will be able to pay EU VAT in a single Member State. This registration can be used in respect of all B2C supplies of services made to consumers across the EU. The use of the non-Union scheme is optional." |
| Ireland: how to register | same | "Registrations in Ireland for the non-Union scheme must be completed through the non-Union OSS registration portal. Certain non-EU established suppliers may register through the VAT OSS section in Revenue Online Service (ROS). This only applies where they are already registered for another scheme under the OSS in Ireland." |
| Ireland: once registered | same | "Once registered for the non-Union scheme, all supplies within the scope of that scheme must be declared through the scheme." |
| Why Ireland matters for Stripe | tax-on-sales §5.1 | Stripe files "for non-Union One Stop Shop (OSS) registrations in Ireland". |

### 3.4 Cost of Stripe's filing service

Sources: `ST-FILE` = [File and remit](https://docs.stripe.com/tax/filing); `ST-FILEX` = [File taxes outside the US](https://docs.stripe.com/tax/file-with-stripe-outside-us).

| Fact | Source | Quoted words |
|---|---|---|
| **Filing outside the US: price on request** | ST-FILEX | "Pricing: You must subscribe to Tax Complete. Contact Stripe for availability and pricing for these filings." |
| Tax Complete's published price | tax-on-sales §5.2 | "Starting at £70 per month with registrations, calculations, and filings included"; "Per month, 1-year contract"; "Additional fees may apply for registrations and filings outside of the US". |
| Partners | ST-FILE | "Pricing varies by partner and filing location. The Stripe Tax subscription plan, Tax Complete, includes a certain number of filing entitlements (credits) you can use toward TaxJar and Taxually." |
| UK VAT returns | — | Not found as a Stripe filing service (Stripe files "in the US, … Ireland and Canada"; tax-on-sales §5.1). |
| **Filing does not move the obligation** | ST-FILEX | "You remain responsible to the applicable tax authority for the completeness and accuracy of your returns and for paying tax, interest, and any penalties legally assessed against you. … Using Stripe's filing service doesn't transfer your statutory tax obligations to Stripe." |

---

## 4. Route 3: restrict where you sell at first

| Fact | Source | Quoted words |
|---|---|---|
| A Checkout Session parameter that limits **billing** countries | [API: Create a Checkout Session](https://docs.stripe.com/api/checkout/sessions/create) | **Not found.** The parameters listed include `billing_address_collection` ("`auto`" / "`required`": "Checkout will always collect the customer's billing address") and `shipping_address_collection` ("provides configuration for Checkout to collect a shipping address"); neither is described as limiting the billing country. |
| Radar block rule on the card's country | [Stripe support: Block a card based on location using Radar](https://support.stripe.com/questions/block-a-card-based-on-location-using-radar) (via WebFetch) | "You can block transactions made by cards from certain locations by creating a custom block rule in Stripe Radar." "Block if :card_country: = 'US'". "the above rules block cards based on their card_country attribute only, which is represented as the two-letter ISO country code". |
| Radar block rule on the billing country | SUP-BLOCK (via WebFetch) | "Block if is_missing(:billing_address_country:) OR NOT (:billing_address_country: IN ('AT', 'AU', 'BE',...))". "billing_address_country reflects the billing address declared by the customer at checkout" (not independently verified). Custom rules require "Radar Plus or Pro". Radar acts only when a payment is attempted, so free trials with no first charge fall outside it; the page calls the rule an additional layer of protection, not a guaranteed restriction. |
| Custom rules depend on the plan | [Fraud prevention rules](https://docs.stripe.com/radar/rules) | "If your Radar plan supports this feature, you can also create custom rules in the Dashboard." |
| Radar plan prices (UK page) | PRICE-UK | Radar: "Pay monthly … Starting at £8.00 per month, cancel any time"; "Pay as you go … Starting at £0.04 per screened transaction". Footnote: "Stripe Radar for Fraud teams … priced separately." (Which of these is the "Plus or Pro" plan the support page names: Not found.) |
| Under Managed Payments | SUP-BLOCK | Ask Support to turn on the block for "Managed Payments Checkout Sessions and Payment Links" (§1.2). |
| Later address changes in the portal | SUP-BLOCK | Turn off billing address updates in the Customer Portal (§1.2). |
| **The UK position for an unregistered seller below the threshold selling only to UK customers** | tax-on-sales §1.1, §1.4 | N700/1 §2.3: "you do not have to account for VAT on the taxable supplies you make when both of the following apply: you're not required by law to be VAT registered; you have not registered for VAT voluntarily". DIG: "If you are a business making supplies of digital services to UK consumers, those supplies are liable to UK VAT." GOV-REG: register when "your total taxable turnover for the last 12 months goes over £90,000". |

---

## 5. Drawn from the quotes only

### 5.1 The three routes side by side

Fees are **arithmetic on a $19 sale**, using the percentages on Stripe's UK pricing page as read
(§1.5) and Paddle's page (§2). Stripe's fixed card fee is in pence ("+ 20p") and is left as
pence, since no exchange rate is assumed. "If conversion" means the "+ 2% if currency conversion is
required" line; whether it applies to US-dollar prices on this account is not stated on the
pages read. Billing's 0.7% applies to the subscription (it "Excludes one-off invoices").

| | Route 1a: Stripe Managed Payments | Route 1b: Paddle | Route 2: direct + Stripe Tax | Route 3: direct, sell to UK only at first |
|---|---|---|---|---|
| **Seller does himself** | Product support; subscription terms at checkout; pays disputes, refunds and some refunded tax (§1.3); "other Tax liabilities" (§1.3); everything for countries outside Stripe's ~80 (§1.2) unless blocked; answer tax-authority letters only with Stripe (§1.2) | Not researched beyond §2 | Everything in §3.1: watch thresholds, register, file, pay, evidence, invoices, disputes, fraud | UK threshold watch (Stripe does not monitor it, tax-on-sales §5.6); keep the block working (§4); then Route 2's list once the block is lifted |
| **UK standard card, subscription** (arithmetic) | 1.5% + 0.7% + 3.5% = 5.7% → $1.083 + 20p | 5% + 50¢ → $0.95 + $0.50 = **$1.45** | 1.5% + 0.7% = 2.2% → $0.418 + 20p; + 0.5% Tax Basic only where registered → $0.513 + 20p | 1.5% + 0.7% = 2.2% → $0.418 + 20p (no Stripe Tax fee while not registered) |
| **International card, subscription** (arithmetic) | 3.15% + 0.7% + 3.5% = 7.35% → $1.397 + 20p; if conversion + 2% → 9.35% → $1.777 + 20p | $1.45 | 3.15% + 0.7% + 0.5% = 4.35% → $0.827 + 20p; if conversion → 6.35% → $1.207 + 20p | (blocked) |
| Fixed monthly costs | none stated ("no setup fees or monthly minimums") | none stated ("No monthly fees") | Tax Complete from £70/month, 1-year contract, if Stripe files; Ireland/Canada filing "Contact Stripe" | Radar custom rules from £8/month or £0.04 per screened transaction (§4) |
| **Changes in the product** | Customer sees "Sold through Onelink", statement "LINK.COM* …", receipts from Onelink; Stripe may refund within 60 days; prices shown in local currency (Adaptive Pricing always on); some Checkout parameters removed; card cannot be changed by API; untested items in §5.2 | A different checkout and billing system (not researched) | None beyond turning on `automatic_tax`, tax ID collection and tax codes (tax-on-sales §5.3–5.7) | A Radar rule; non-UK buyers refused |
| **How reversible** | Switch per Checkout Session; but subscribers' cards were authorised for Managed Payments only (§1.6), and leaving needs notice to customers (§1.9) | Not researched | A UK registration's start date "cannot be changed later"; a Stripe registration's expiry "is permanent"; a Price's tax behaviour cannot be changed (tax-on-sales §1.2, §5.4, §5.5) | Turn the rule off |

### 5.2 What each route would mean for this product's code (facts to check against the repository)

Read against `lib/payments/README.md` and the Checkout calls in `lib/payments/checkout.ts`.
"Stated" means a Stripe page read says so; nothing here was tried in test mode.

**Route 1a (Managed Payments):**

| What the product uses (README) | Managed Payments pages say | Status |
|---|---|---|
| Hosted Checkout, `mode: subscription`, existing `customer`, `line_items` price × 1, `client_reference_id`, `metadata`, `subscription_data.metadata` | Examples use `mode=subscription` with a price; none of these parameters is on the "remove" lists (§1.6) | **Supported** |
| Hosted Checkout, `mode: payment` for credit packs, `payment_intent_data.metadata` | One-time payments supported; `payment_intent_data.metadata` not on the remove list | **Supported**; credit packs as an eligible *product*: **not stated** (§1.4) |
| Parameters MP requires to be removed (`automatic_tax`, `tax_id_collection`, `invoice_creation`, `payment_method_types`, `customer_update`, statement descriptors …) | — | None is sent by `checkout.ts` today (repository fact) |
| A product tax code on every product | "You must assign an eligible tax code" | Nothing in `lib/payments` or `tools/payments` sets `tax_code` or `tax_behavior` today (repository fact) |
| Customer made with no name or email ("no name or email sent") | MP "always updates the Customer with the name and billing address collected during the Checkout Session" (MP-LOG, 22 Aug 2025) | **Stated**: Stripe will write name and address onto the customer |
| The customer portal (cancel, change card, pay an open invoice) | "using the Customer Portal or your own solution"; card changes for MP subscriptions go through the portal | **Supported** |
| Plan change upward: one item's price, `billing_cycle_anchor[type]=now`, `proration_behavior=none`, `payment_behavior=pending_if_incomplete` | Updating subscriptions by API: supported (general words); `payment_behavior`: supported; anchor reset and proration: **not stated**; "one-off invoices … outside of the billing period" not supported — whether an anchor-reset invoice counts: **not stated** | **Not stated** (test-mode check needed) |
| Plan change downward at period end: price swap, `proration_behavior=none` | Updating subscriptions: supported (general words) | **Not stated** specifically |
| Cancelling a duplicate subscription by API (`DELETE /v1/subscriptions/:id`) and refunding its payment (`POST /v1/refunds`, `reason=duplicate`) | Refunds by API: supported ("issue refunds … with the API"); cancellation by API: **not stated** in those words. Refunds may also cost the seller the tax Stripe keeps (§1.3) | Refund **supported**; cancel **not stated** |
| Receiver checks a plan invoice's `amount_paid` equals the plan's price | Default: "Managed Payments adds tax on top of the price you set" unless tax behaviour is inclusive (§1.6) | **(our reading)** Exclusive tax would make `amount_paid` differ from the plan price; check in test mode |
| Receiver checks a pack's amount and currency | Adaptive Pricing always on; `amount_total` stays in the price currency, local amount in `presentment_details` (§1.6) | **Stated** for Checkout Sessions; tax on top as above |
| Webhooks: `checkout.session.completed`, `checkout.session.async_payment_succeeded`, `checkout.session.async_payment_failed` | Listed in MP-SETUP | **Stated** |
| Webhooks: `invoice.paid`, `invoice.payment_failed`, `customer.subscription.created/.updated/.deleted`, `charge.refunded`, `charge.dispute.created` | — | **Not stated** |
| Disputes and refunds raised to a person | Stripe handles disputes and may refund within 60 days without asking (§1.2) | **Stated**: some of these will now come from Stripe's side |
| Stripe API version `2026-11-18.endive` (`lib/payments/stripe.ts`) | "`2025-03-31.basil` or later"; the endive reference lists `managed_payments` | **Stated** compatible |
| Test mode only | MP-UPD describes sandbox testing; "In sandbox mode, you won't receive receipt emails automatically" | **Stated** |
| Customer deletion requests | Stripe "Cancels any subscriptions" and deletes Customer, Invoice, Subscription and Charge data (§1.6) | **Stated**: the receiver would see cancellations it did not start |

**Route 2 (direct + Stripe Tax):** `automatic_tax[enabled]=true` and (optionally)
`tax_id_collection[enabled]=true` on both Checkout calls; a tax code and a tax behaviour on each
product and price; the same `amount_paid` question if tax is exclusive (tax-on-sales §5.3–5.7).
No other change is stated.

**Route 3 (restrict countries):** a Radar rule in the Dashboard (no code); turning off billing
address updates in the portal configuration (SUP-BLOCK). No Checkout parameter for it was found.

### 5.3 Questions that still remain for a qualified person

**Route 1a (Managed Payments):**

1. Under the terms, the business is "deemed to make a supply of the Product to SMP" in some
   jurisdictions and receives a monthly self-billed invoice for "gross proceeds". For UK VAT, is
   that supply to SMP a UK taxable supply that counts toward the £90,000 threshold, and does the
   business still need its own UK VAT registration? (Where SMP is established: Not found.)
2. Do UK domestic sales fall inside Stripe's coverage? The docs say domestic sales are covered
   everywhere except Singapore B2B and Japan; the terms reserve "certain jurisdictions". Confirm
   the UK is not one of them.
3. Income tax or corporation tax on the business's net proceeds: how to account for revenue that
   "SMP will not book", and the 3.5% and processing-fee invoices (VAT on Stripe's fees: Not found).
4. Is this product "fully automated" in Stripe's sense, and which eligible code fits (SaaS or
   AIaaS, personal or business)?
5. Are the one-off credit packs eligible products under Managed Payments (not stated either way),
   and how are they taxed by Stripe (no voucher code is eligible)?
6. Sales into buying countries outside Stripe's tax coverage (about 195 buying countries against
   82 covered codes counted on MP-TAX: arithmetic, roughly 113 not covered): block them through
   Stripe Support, or handle them with Stripe Tax?

**Route 2 (direct + Stripe Tax):** all thirteen questions in tax-on-sales §6.3 remain, plus:
14. Whether to register for UK VAT in advance, given HMRC's 40-working-day service standard.
15. Whether to register for the non-Union OSS in Ireland (Stripe can file there) or elsewhere.

**Route 3 (restrict countries):**
16. Is a Radar rule on the card's country or the declared billing country enough evidence that a
    sale was not made to a consumer outside the UK (two pieces of evidence, tax-on-sales §1.5)?
17. What must be done about a sale that gets through the block?
18. The UK threshold still has to be watched by hand (Stripe does not monitor the home country).

---

## 6. Not found

- The location (country) of Stripe's merchant-of-record entity "Sold through Link, LLC".
- Whether Managed Payments' 3.5% is charged on the price before or after tax.
- A Managed Payments product rule on prepaid or usage credits (allowed or excluded).
- Managed Payments' position on: changing a subscription's price mid-cycle, `billing_cycle_anchor`
  resets, proration, coupons and promotion codes, usage-based billing, and which webhook event
  types are or are not sent beyond the three Checkout events.
- Cancelling a Managed Payments subscription by API, in those words.
- VAT treatment of Stripe's own Managed Payments and processing fees (SUP-INV does not mention VAT).
- Which Radar plan name ("Plus or Pro") matches which price on the UK pricing page.
- A Checkout Session parameter that limits the billing countries accepted.
- Price of Stripe's filing in Ireland or Canada ("Contact Stripe").
- Whether the "+ 2% if currency conversion is required" applies to US-dollar prices on a UK account.
- A Stripe page that names income tax or corporation tax as the seller's (only "other Tax
  liabilities", MP-TERMS §4.4).
- Paddle's and Lemon Squeezy's rules on one-off top-ups beyond the lines quoted; Paddle's terms
  were not read.

## 7. Could not be read / notes on reading

- Stripe support pages (`support.stripe.com`) are drawn by script; read through WebFetch's
  summarising step (marked "via WebFetch"), not as raw text.
- `docs.stripe.com/tax/filing/pricing.md`: "Page not found".
- HMRC's "Check when you can expect a reply" tool is interactive; its VAT answer was not read
  (Notice 700/1 §4.5 was used instead).
- **Conflicts recorded, not resolved:** "more than 75 countries" (pricing page) against "more
  than 80" (docs); "Onelink" (docs) against "Sold through Link, LLC" (terms); existing
  subscriptions "aren't eligible" (docs) against terms that describe moving them; invoice items
  unsupported (overview) against "Add Invoice Items" (April 2026 changelog).

**The curator's own view (not from any page, not advice):** of the routes above, Route 1a
appears to leave the fewest tasks for a person with no accountant, because Stripe's pages say it
registers, files and remits in the covered countries, including UK domestic sales; but questions
1–3 in §5.3 (whether the business itself still needs a UK VAT registration, and its own income
tax) do not go away, and sales outside the covered countries should be blocked through Stripe
Support or they fall back on the seller.
