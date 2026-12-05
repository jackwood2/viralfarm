# Handover: tax on sales evidence (Source curator, 2026-12-05)

Task: write `docs/evidence/tax-on-sales.md`: UK VAT (threshold, measurement, voluntary
registration, digital services definition, place of supply for UK/abroad consumers and
businesses, evidence, invoices, price display); EU (non-EU seller, EUR 10,000 rule, non-Union
OSS, reverse charge, evidence); US (economic nexus, two or three states); other places briefly;
Stripe Tax (what it does, price, Checkout parameter, tax behaviour, product tax codes,
registrations, no-registration behaviour, threshold monitoring, customer details). Then table,
reversible answers, questions for an adviser. Official sources only; no advice. Only that file
and this one may be written. No commits.

## Done

- Read role and house style (`email-sending.md`).

- UK read (gov.uk content API, plain text in scratchpad `tax/pages/`): register-for-vat (GBP
  90,000; last 12 months; next 30 days; voluntary); Notice 700/1 (§2.3 taxable supply = made in
  UK; §3.3 test; §3.4 taxable turnover = supplies made in UK or IoM; §3.9 voluntary, backdate 4
  years, start date cannot change; §2.9 only-overseas supplies may register voluntarily) +
  supplement (current GBP 90,000); VATREG02550 ("value of supplies with a place of supply outside
  the UK must be disregarded"); VATREG18100/18200 backward/forward look; digital services page
  (definition, examples incl. "supplies of software", "electronically supplied" = automatic, UK
  consumers liable, non-UK consumers not; evidence list; 2 pieces; PSP approach; no VAT number =>
  B2C; page still names Non-Union VAT MOSS, updated 2022); 741A §2.1, 2.2, 2.4, 6.2, 6.3, 14, 16
  (MOSS ended for UK 31 Dec 2020); Notice 700/21 §3.1, 4.1, 4.5 (invoice contents, simplified
  under GBP 250); Notice 700 §7.6 (sterling), 14.3 continuous supplies, 16.2.1, 16.4; CMA207
  (total price incl. taxes in invitation to purchase).

- EU read: EC taxation site refused (429 to curl, 404 to fetch) -> used the OSS portal: home
  (EUR 10 000 text), one-stop-shop_en (non-Union: business not established in EU; quarterly),
  register-oss_en (non-Union: any taxable person not established in EU supplying services to
  non-taxable persons; choose any Member State; EU number; start first day of next quarter or
  from first supply if told by 10th of following month), declare-and-pay (quarterly return, end
  of following month, nil returns); OSS Guide July 2026 (revised for 1 Jan 2027) PDF §9 threshold
  conditions incl. "established ... in only one Member State"; 2014 Explanatory notes PDF (Art 7
  definition, Annex II "supply of software", Annex I list, VAT number => B2B reverse charge, two
  items of non-contradictory evidence, evidence list); Your Europe cross-border page (last
  checked 13/07/2026): TBE always taxed in customer's country; B2B reverse charge.

- US read: SST remote-seller state guidance (economic nexus principle; chart "as of January 11,
  2023"; general guidance not legal advice); Texas remote sellers ($500,000 preceding twelve
  months safe harbor) + Pub 96-259 (01/2026: "sellers of software as a service" are data
  processing providers; 20% exempt); New York nexus page (updated July 29, 2026: >$500,000 AND
  >100 sales of TPP, four quarters) + Computer Software bulletin (prewritten software by "remote
  access" taxable; updated Oct 16, 2026).
- Other: Norway VOEC register page (NOK 50,000, 12 months, B2C only); Switzerland FTA foreign
  companies (CHF 100 000 worldwide turnover); India CBIC 2017 OIDAR flier (supplier liable,
  simplified registration REG-10; threshold not found); Australia ATO: 403 to curl and fetch,
  a further attempt via ATO API was refused by the permission system -> "Could not be read".

- Stripe read (docs `.md` copies + stripe.com/tax/pricing HTML, shown in GBP): how-tax-works
  (cycle; you register, Stripe tracks; filing via Stripe US / IE non-Union OSS / CA, partners
  elsewhere; fee only where registered; no fee for monitoring/settings), set-up (head office,
  preset code, default tax behaviour Exclusive/Inclusive/Automatic; "Without a registration in
  the customer's location, the calculation returns zero tax"; disable steps), registering
  (schedule, expire permanent, no pause; oss_non_union type), zero-tax (`not_collecting`),
  monitoring (tracks Stripe sales vs thresholds; NOT for home country; assumes destination),
  tax behaviour (can't change once set on a Price), tax codes (txcd_10103001 business /
  txcd_10103000 personal; Gift Card txcd_10502000 "multi-purpose"), checkout/page
  (`automatic_tax[enabled]=true`, address from session), tax-ids (`tax_id_collection`, GB/EU
  VAT validation, reverse charge on format), customer-locations (country only OK outside
  US/CA/IN), UK page (non-UK sellers; "UK businesses can register for the non-Union OSS"),
  pricing (Basic 0.5% no-code / 40p API; Complete from GBP 70/month, 1-year contract), Managed
  Payments (merchant of record; GB eligible; price not found).

- WROTE `docs/evidence/tax-on-sales.md` (sections 1-6, Not found, Could not be read). Section
  numbers in the 2014 EU notes checked (§5.2, §5.3-5.4, §7.4.2.4, §7.5.1, §13.1-13.2).
  `node tools/check-rtm.js` still passes (192 rows). Nothing committed.

## State: DONE

Nothing else to do. If resumed: optional extras only (Australia ATO page by another route the
owner allows; Managed Payments price; HMRC voucher notice 700/7 for usage credits). (gov.uk content API, HMRC manuals, EC taxation pages, state revenue
  pages, Stripe docs) to the session scratchpad and cut quotes.
