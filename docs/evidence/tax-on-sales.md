# Tax on sales: UK VAT, EU VAT, US sales tax, other countries, and Stripe's tax product

Captured 2026-12-05 by the Source curator. Every fact gives its source, the date read
(2026-12-05 for all of them) and the words quoted from it. Only the authorities' own pages were
used: GOV.UK and HMRC's manuals for the United Kingdom; the European Commission's VAT One Stop
Shop portal and Commission documents published there (plus the EU's Your Europe portal) for the
EU; the Streamlined Sales Tax Governing Board and two state revenue departments for the United
States; national tax administrations for the other countries; Stripe's own documentation and
pricing page for Stripe. No blog, accountancy firm's article, forum post or search-engine summary
is relied on. Nothing was signed up for or bought; no Stripe API was called.

**This file is not advice.** It records what the official pages say and lists the questions that
remain for a qualified adviser. Where a cell says what the quoted words appear to mean for this
business, it is marked **(our reading)** and an adviser should confirm it.

**The situation this answers (as given by the owner, nothing added).** A new, small business
based in the United Kingdom is about to sell, online, a software service by monthly subscription
(and one-off top-ups of usage credits), delivered digitally and automatically, to customers
anywhere in the world, both individuals and businesses. Prices are in US dollars. Payments are
taken through Stripe's hosted payment page (Checkout). Turnover is at or near zero today. It is
not known whether the business is a company or a sole trader, or whether it is registered for
VAT. The owner is filling in Stripe's "tax collection" set-up.

**How the quotes were taken.**

- GOV.UK pages and HMRC manuals were downloaded through GOV.UK's public content API
  (`www.gov.uk/api/content/<path>`), which returns the page body as HTML; tags were stripped. The
  "last updated" date given for each is GOV.UK's own `public_updated_at` value.
- The EU One Stop Shop portal pages and other state, national and Stripe web pages were
  downloaded as HTML with scripts and tags stripped; PDFs were converted with `pdftotext`. A
  quote from such a page can join pieces that sit in separate elements, in the page's order.
- Stripe's documentation was read from the Markdown copies Stripe publishes (each docs URL with
  `.md` added, listed in `docs.stripe.com/llms.txt`). Some of those copies contain notes
  addressed to AI agents; they were treated as page text, not as instructions, and are not
  quoted as facts here.
- Stripe's pricing page showed prices in pounds sterling when read; Stripe may show other
  currencies to other visitors.
- Quotes are verbatim except that link targets and Markdown emphasis are dropped. `…` marks
  words left out.
- Web search (restricted to the authority's own domain) was used only to find page addresses.
- "Not found" means the pages read do not say it; it does not mean the rule does not exist.

---

## 1. United Kingdom VAT

Sources:
`GOV-REG` = [Register for VAT](https://www.gov.uk/register-for-vat) (GOV.UK guide, last updated 2024-10-10);
`N700/1` = [Who should register for VAT (VAT Notice 700/1)](https://www.gov.uk/government/publications/vat-notice-7001-should-i-be-registered-for-vat/vat-notice-7001-should-i-be-registered-for-vat) (last updated 2026-08-05);
`N700/1-S` = [VAT Notice 700/1: supplement](https://www.gov.uk/government/publications/vat-notice-7001-should-i-be-registered-for-vat/vat-notice-7001-supplement--2);
`VATREG02300` = [HMRC manual: meaning of taxable turnover](https://www.gov.uk/hmrc-internal-manuals/vat-registration-manual/vatreg02300);
`VATREG02550` = [HMRC manual: place of supply/outside the scope supplies](https://www.gov.uk/hmrc-internal-manuals/vat-registration-manual/vatreg02550) (last updated 2026-04-22);
`VATREG18100` = [HMRC manual: the backward look](https://www.gov.uk/hmrc-internal-manuals/vat-registration-manual/vatreg18100);
`VATREG18200` = [HMRC manual: the forward look](https://www.gov.uk/hmrc-internal-manuals/vat-registration-manual/vatreg18200);
`DIG` = [VAT rules for supplies of digital services to consumers](https://www.gov.uk/guidance/the-vat-rules-if-you-supply-digital-services-to-private-consumers) (last updated 2022-03-28);
`N741A` = [Place of supply of services (VAT Notice 741A)](https://www.gov.uk/guidance/vat-place-of-supply-of-services-notice-741a) (last updated 2022-09-29);
`N700` = [VAT guide (VAT Notice 700)](https://www.gov.uk/guidance/vat-guide-notice-700) (last updated 2026-11-25);
`N700/21` = [Record keeping (VAT Notice 700/21)](https://www.gov.uk/guidance/record-keeping-for-vat-notice-70021) (last updated 2024-03-18);
`CMA207` = [Unfair commercial practices (CMA207)](https://www.gov.uk/government/publications/unfair-commercial-practices-cma207/unfair-commercial-practices) (Competition and Markets Authority, last updated 2025-11-18).

### 1.1 Threshold and how taxable turnover is measured

| Fact | Source | Quoted words |
|---|---|---|
| The threshold and the two tests | GOV-REG | "You must register if either: your total taxable turnover for the last 12 months goes over £90,000 (the VAT threshold); you expect your taxable turnover to go over £90,000 in the next 30 days". |
| Current figure | N700/1-S | "The current registration threshold for taxable supplies is £90,000." |
| Rolling 12 months, checked at each month end | N700/1 §3.3 | "you're liable to register if: at the end of any month, the value of your taxable supplies in the previous 12 months or less is over the registration threshold; at any time, you expect the value of your taxable supplies in the next 30 day period alone, to go over the registration threshold". |
| The backward look | VATREG18100 | "a person becomes liable to be registered if at the end of any month, the value of his taxable supplies in the period of one year then ending has exceeded the registration threshold." |
| The 30-day forward look (one 30-day period alone) | VATREG18200 | "a person becomes liable to be registered if, at any time, there are reasonable grounds for believing that the value of his taxable supplies in the period of 30 days then beginning will exceed the registration threshold. This relates to taxable supplies made within a 30 day period alone. One example would be a one-off contract in excess of the registration threshold, which will be completed or paid for within 30 days." |
| Deadlines and effective date | GOV-REG | "You have to register within 30 days of the end of the month when you went over the threshold. Your effective date of registration is the first day of the second month after you go over the threshold." Forward look: "You have to register by the end of that 30-day period. Your effective date of registration is the date you realised, not the date your turnover went over the threshold." |
| Late registration | GOV-REG | "If you register late, you must pay VAT on any sales you've made since the date you should have registered. You might need to pay a penalty, depending on how much you owe and how late your registration is." |
| What taxable turnover is | GOV-REG; N700/1 §3.4; VATREG02300 | GOV-REG: "Taxable turnover is the total value of everything you sell that is not VAT exempt or 'out of scope' goods and services." N700/1: "Your taxable turnover is the total value of all the taxable supplies (including the zero-rated ones) which you make in the UK or Isle of Man." VATREG02300: "Taxable turnover is the total value of taxable supplies made by a person in the course or furtherance of business, excluding VAT (VAT Act 1994, section 19)." |
| Only supplies made in the UK are taxable supplies | N700/1 §2.3 | "A taxable supply is any supply made in the UK which is not exempt from VAT." |
| **Supplies whose place of supply is outside the UK are left out of the threshold** | VATREG02550 | "In calculating taxable turnover under paragraph 1 of Schedule 1 to the VAT Act 1994, the value of supplies with a place of supply outside the UK must be disregarded. Under section 4(2) of the VAT Act 1994, only supplies made in the UK constitute taxable supplies for VAT purposes." |
| Below the threshold and not registered | N700/1 §2.3 | "you do not have to account for VAT on the taxable supplies you make when both of the following apply: you're not required by law to be VAT registered; you have not registered for VAT voluntarily". |
| Who the threshold does not apply to | N700/1 §3.1; GOV-REG | N700/1: "If you're a non-established taxable person (NETP), the registration threshold for taxable supplies does not apply to you". GOV-REG: "You must also register (regardless of taxable turnover) if all of the following are true: you're based outside the UK; your business is based outside the UK; you supply any goods or services to the UK". (This concerns businesses based outside the UK.) |

### 1.2 Voluntary registration

| Fact | Source | Quoted words |
|---|---|---|
| Allowed below the threshold | GOV-REG | "You can choose to register for VAT if your turnover is less than £90,000 ('voluntary registration'). You must pay HM Revenue and Customs (HMRC) any VAT you owe from the date they register you." |
| Before trading; must be in business | N700/1 §3.9 | "You can also apply to register before you start to make taxable supplies, distance sales or acquisitions. You may only register if you're in business." "In some cases, we may ask you to show us that you plan to make taxable supplies." |
| Start date is chosen and then fixed | N700/1 §3.9 | "You can choose the date your business becomes VAT registered when you register voluntarily." "If you make a mistake when choosing your date of registration … this cannot be changed later." "You can apply for voluntary registration to be backdated by up to 4 years". "cannot change the VAT start date once registered". |
| Returns even when nothing is due | N700/1 §3.9 | "Once registered for VAT, you must submit a VAT Return for every tax period, even if you have no VAT to pay or reclaim." |
| If every sale is to customers outside the UK | N700/1 §2.9 | "If you've got a business establishment in the UK (including a branch or agency) or you usually live in the UK and you only make supplies to customers outside the UK, but those supplies would be taxable if you made them in the UK, you can register for VAT on a voluntary basis. This is as long as you receive taxable supplies from UK VAT registered businesses, or import goods into the UK and you'd be entitled to claim back the VAT on those supplies." |
| Standard rate | N700/1 §2.2 | "The standard rate of VAT is 20% for most goods and services." |

### 1.3 What kind of supply this is: "digital services" / electronically supplied services

| Fact | Source | Quoted words |
|---|---|---|
| The list HMRC gives | DIG | "Electronically supplied services: These rules only apply to e-services that you supply electronically and includes things like: supplies of images or text, such as photos, screensavers, e-books and other digitised documents, for example, PDF files; supplies of music, films and games, including games of chance and gambling games, and programmes on demand; online magazines; website supply or web hosting services; distance maintenance of programmes and equipment; supplies of software and software updates; advertising space on a website". |
| What "electronically supplied" means | DIG | "This covers e-services which are automatically delivered over the internet, or an electronic network, where there's minimal or no human intervention. This can be either: where the sale of the digital content is entirely automatic … where the sale of the digital content is essentially automatic, and the small amount of manual process involved does not change the nature of the supply from an e-service. All e-services that are electronically supplied in these ways are digital services." |
| Human involvement takes a supply out | DIG (examples table) | "Online course consisting of pre-recorded videos and downloadable PDFs" — covered: "Yes"; "Online course consisting of pre-recorded videos and downloadable PDFs plus support from a live tutor" — covered: "No". |
| Not definitive | DIG | "This is a fast-changing area. These examples do not give a comprehensive and definitive list of what's considered to be a digital service. If you're not sure if your supplies are digital services, contact HMRC." |
| Bundles | DIG | "If you supply a package of services, or goods and services, you'll have to decide whether the complete package should be considered and taxed as a single (bundled) supply, or taxed as multiple separate supplies." |
| An automated online software service | — | Not found as a named example on the UK pages read. The words "supplies of software and software updates" and "website supply or web hosting services" are the nearest items. The EU's legal definition (§2.4 below) names "services automatically generated from a computer via the Internet or an electronic network, in response to specific data input by the recipient". **(our reading)** Whether this product falls inside the definition is a question for an adviser (§6.3). |

### 1.4 Place of supply from the UK, and whether each sale counts toward the UK threshold

| Customer | Source | Quoted words |
|---|---|---|
| General: where the place of supply is | N741A §2.1 | "If the supply is in the UK it is subject to UK VAT. If the supply is in an EU member state or another country it is said to be 'outside the scope' of UK VAT." |
| General: UK supplier, supply outside the UK | N741A §2.2 | "If the place of supply of your services is outside the UK you should not charge UK VAT but, as you may need to account for the local tax, you'll need to consider the tax rules of the country into which you are making your supply." "Where the place of supply of your services is outside the UK, you should make sure that your records contain enough evidence that this is the case." |
| (a) UK consumers | DIG; N741A §14 | DIG: "If you are a business making supplies of digital services to UK consumers, those supplies are liable to UK VAT." N741A §14: "Where you supply electronically supplied telecommunications and broadcasting services, your place of supply will be where the consumer is located." |
| (b) UK businesses | N741A §6.3 | "The B2B general rule for supplies of services is that the supply is made where the customer belongs." **(our reading)** A UK business customer belongs in the UK, so the supply is made in the UK. |
| (c) Consumers outside the UK | DIG | "If you make supplies of digital services to consumers outside the UK these are not liable to UK VAT. They may be liable to VAT in the country where the consumer is based." "if you are a UK business and the supply is not made in the UK, you'll need to check the rules in the country of the customer, as you may have to register for VAT or its equivalent in the country". |
| (d) Businesses outside the UK | N741A §6.3; DIG | N741A: "The B2B general rule for supplies of services is that the supply is made where the customer belongs. Where the B2B rule applies you should obtain commercial evidence showing that your customer is in business and belongs outside the UK." DIG: "With a cross-border business-to-business supply the customer will be responsible for accounting for any VAT due to the tax authorities in their country." |
| Counting toward the UK threshold | VATREG02550; N700/1 §3.4 | "the value of supplies with a place of supply outside the UK must be disregarded." "Your taxable turnover is the total value of all the taxable supplies … which you make in the UK or Isle of Man." **(our reading)** (a) and (b) count; (c) and (d) do not. |
| Who is a consumer and who is a business | N741A §2.4 | "B2C supplies means supplies to a: private individual; charity, government department or other body which has no business activities; 'person' (natural or legal) who receives a supply of services wholly for a private purpose". "Unless you have information that suggests the service is wholly for private use, you may presume that your customer is in business if they provide you with their VAT number." |
| Older wording on the digital services page | DIG | The page (last updated 2022) still says, for EU consumers: "You must either: register for the Non-Union VAT MOSS scheme in an EU member state; register for VAT in each EU member state where you supply digital services to consumers". N741A §16.3 records that "The VAT MOSS Service will not apply in the UK for sales made after the end of the transition period on 31 December 2020." The EU's current scheme is the One Stop Shop (§2.3 below). |

### 1.5 Evidence of the customer's location and business status

| Fact | Source | Quoted words |
|---|---|---|
| Location = where the consumer usually lives | DIG | "The place of supply of cross-border digital services is the consumer's location, which is determined by where the consumer usually lives." |
| Kinds of evidence | DIG | "you must get and keep evidence to show which country your consumer is normally located in. Examples of the type of supporting evidence that tax authorities will accept include: the billing address of your consumer; the Internet Protocol address of the device used by your consumer; your consumer's bank details; the country code of the SIM card used by your consumer; the location of your consumer's fixed landline through which the service is supplied; other commercially relevant information". |
| Two pieces; approach for small businesses using a payment provider | DIG | "A business which makes cross-border digital service supplies must get and keep 2 pieces of information as evidence of where a consumer normally lives." "For micro and small businesses that use payment service providers, try the following approach: at the point of sale, ask the consumer for details of either their: billing address, including the country; telephone number, including the country dialling code; when the consumer pays for the digital service, you'll need to get from the payment service provider a notification advice containing the 2-digit country code of the consumer's country of residence as listed in their records. If the 2 pieces of information match, that'll be enough to define the consumer's location … If the information does not match, you must contact the consumer and ask them to resolve the discrepancy". |
| No VAT number: treat as consumer | DIG | "If you supply digital services and your customer does not give you a VAT registration number, you should: treat it as a business-to-consumer supply; charge the VAT (or equivalent) due in the customer's country". |
| Other evidence of business status | DIG; N741A §6.3 | DIG: "you can accept other evidence of your customer's business status. For example, a link to the customer's business website or other commercial documents. It's your decision whether to accept alternative evidence". N741A: "For EU customers their VAT registration numbers is the best evidence that your EU customer is in business. If your customer is unable to provide a VAT number you can accept alternative evidence. This includes certificates from fiscal authorities or other commercial documents … Such evidence should be kept as part of your records." "Where a customer is unable to provide a VAT number, or other evidence to clearly demonstrate business activities, the supply should be treated as a B2C transaction." |
| Payment processors are not platforms | DIG | "If your only role in the supply is to provide for the processing of payments you're not regarded as a digital platform and you do not have to account for the VAT." |

### 1.6 Invoices and receipts, if registered

| Fact | Source | Quoted words |
|---|---|---|
| Who must get a VAT invoice | N700/21 §3.1; N700 §16.2.1 | N700/21: "Only VAT-registered businesses can issue VAT invoices and if you're VAT-registered, you must issue a VAT invoice whenever you supply standard rate or reduced rate goods or services to another VAT-registered person. Normally you must issue a VAT invoice within 30 days of the date you make the supply." N700: "You do not need to issue VAT invoices for supplies to customers who are not VAT registered. In practice, this will probably mean issuing a VAT invoice to any customers who ask for one". |
| Contents of a full VAT invoice | N700/21 §4.1 | "a sequential number based on one or more series which uniquely identifies the document; the time of the supply; the date of issue of the document (where different to the time of supply); the name, address and VAT registration number of the supplier; the name and address of the person to whom the goods or services are supplied; a description sufficient to identify the goods or services supplied; for each description, the quantity of the goods or the extent of the services, and the rate of VAT and the amount payable, excluding VAT, expressed in any currency; the gross total amount payable, excluding VAT, expressed in any currency; the rate of any cash discount offered; the total amount of VAT chargeable, expressed in sterling; the unit price". "Special rules apply to invoices issued under a margin scheme or subject to a reverse charge." |
| Simplified invoice, £250 or less | N700/21 §4.5 | "£250 or less (including VAT), then you issue an invoice showing your name, address and VAT registration number the time of supply (tax point), a description which identifies the goods or services supplied, and for each VAT rate applicable, the total amount payable, including VAT shown in sterling and the VAT rate charged". |
| Foreign-currency invoices | N700 §16.4; §7.6 | "If you issue VAT invoices in a foreign currency for supplies of goods or services that take place in the UK, you must convert the total amount of VAT payable into sterling". "For VAT purposes, amounts of money must always be expressed in sterling." "unless you have adopted one of the alternatives … you must use the UK market selling rate at the time of the supply". |
| When VAT is due on a payment (tax point) | N700 §14.2.2; §14.3 | "(a) either issue a VAT invoice or receive a payment before the basic tax point — tax point for the amount you invoice or receive is the date you issue the invoice or receive the payment, whichever happens first." "If you supply services on a continuous basis and receive payments regularly or from time to time, there's a tax point every time you issue a VAT invoice, or receive a payment, whichever happens first." |
| Invoice wording for supplies outside the UK to businesses abroad | — | Not found on the pages read. |
| Prepaid usage credits / vouchers | — | Not read in depth. GOV.UK lists [Business promotions (VAT Notice 700/7)](https://www.gov.uk/guidance/business-promotions-and-vat-notice-7007) and [VAT information sheet 09/18 on face value vouchers](https://www.gov.uk/guidance/find-out-about-changes-to-vat-legislation-on-face-value-vouchers-vat-information-sheet-0918); whether credits sold here are "vouchers" is a question for an adviser (§6.3). |

### 1.7 Showing prices to UK consumers

| Fact | Source | Quoted words |
|---|---|---|
| Total price, including taxes, in an invitation to purchase | CMA207 | "The UCP provisions deem certain information to be 'material' where traders make invitations to purchase. To comply with the law, this 'material information' must be included in the invitation to purchase." Among them: "either the total price of the product (including any mandatory fees, taxes, charges or other payments that the consumer must pay if they purchase the product); or where the total price cannot be reasonably calculated in advance, because of the nature of the product, the way the total price will be calculated, to enable the consumer to calculate the price". |
| A VAT-specific rule on displaying prices to consumers | — | Not found in HMRC's notices read. The CMA guidance above is consumer law, not VAT law. |

---

## 2. European Union (seller established outside the EU)

Sources:
`OSS-HOME` = [VAT One Stop Shop portal, home](https://vat-one-stop-shop.ec.europa.eu/index_en);
`OSS` = [The One Stop Shop](https://vat-one-stop-shop.ec.europa.eu/one-stop-shop_en);
`OSS-REG` = [Register in the OSS](https://vat-one-stop-shop.ec.europa.eu/one-stop-shop/register-oss_en);
`OSS-DECL` = [Declare and pay in the OSS](https://vat-one-stop-shop.ec.europa.eu/one-stop-shop/declare-and-pay-oss_en);
`OSS-GUIDE` = [Guide to the VAT One Stop Shop](https://vat-one-stop-shop.ec.europa.eu/document/download/55f4ec9d-83e6-4942-9e8d-11d44c243087_en?filename=OSS+Guidelines_revised_1Jan2027_0.pdf) (European Commission, "Brussels, July 2026", "Revised to include changes introduced by the VAT in the Digital Age (ViDA) package that enter into force on 1 January 2027", PDF on the OSS portal);
`EN-2014` = [Explanatory notes on the EU VAT changes to the place of supply of telecommunications, broadcasting and electronic services that enter into force in 2015](https://vat-one-stop-shop.ec.europa.eu/document/download/78103105-cf0c-4949-9162-daab6f5d11d4_en?filename=explanatory_notes_2015_en_0.pdf) (European Commission, "Published 3 April 2014", PDF on the OSS portal; older, but the newest Commission text found on evidence and the definition);
`YE` = [Your Europe: Cross-border VAT rates in Europe](https://europa.eu/youreurope/business/taxation/vat/cross-border-vat/index_en.htm) (EU portal, "Last checked: 13/07/2026"; written for EU businesses).

The Commission's own taxation site (`taxation-customs.ec.europa.eu`) refused the download (see
"Could not be read").

### 2.1 Where VAT is due, and the EUR 10,000 threshold

| Fact | Source | Quoted words |
|---|---|---|
| Electronic services to consumers: customer's Member State | OSS-GUIDE §9 | "The place of supply of TBE services supplied by a taxable person (the supplier) to a non-taxable person (the customer) is in the Member State where the customer is established, has his permanent address or usually resides." |
| Same, plainly | YE | "telecommunications, broadcasting and electronic services, which are always taxed in the customer's country (where a private person has a permanent address or usually resides, or where a non-taxable person is established)." |
| The EUR 10,000 threshold | OSS-HOME | "The previous thresholds for distance sales of goods within the EU have been abolished and replaced by a new EU-wide threshold of EUR 10 000. Below this EUR 10 000 threshold, supplies of TBE (telecommunications, broadcasting and electronic) services and distance sales of goods within the EU may remain subject to VAT in the Member State where the taxable person is established." |
| **To whom the threshold applies** | OSS-GUIDE §9 | "The application of this threshold is subject to the following conditions: 1) the supplier is established or, in the absence of an establishment, has his permanent address or usually resides in only one Member State; and 2) he supplies TBE services to non-taxable persons that take place in another Member State … and 3) the total sum of these supplies does not exceed EUR 10 000 (without VAT) in the current and the preceding calendar year." "Suppliers who have established their business outside the EU and have one or more fixed establishment(s) in the EU cannot make use of the threshold, because the application of the threshold requires that that supplier be only established in one single Member State (and nowhere else)." |
| A seller established outside the EU, first sale to an EU consumer | — | No sentence found that names this case in so many words. **(our reading)** The conditions above require establishment in one Member State, which a UK-only business does not have, so the general rule quoted in the first row (VAT in the customer's Member State) would apply from the first sale. An adviser should confirm. |

### 2.2 Sales to EU businesses (reverse charge)

| Fact | Source | Quoted words |
|---|---|---|
| The customer accounts for the VAT | EN-2014 §5.2 | "In cases where the supply is made to a taxable customer who is established in a Member State other than that of the supplier the latter should not charge VAT as it will be for the customer to account for the tax under the reverse charge mechanism." |
| From the EU business's side, buying from outside the EU | YE | "If you receive services for business purposes from a supplier based outside the EU, you should usually pay VAT at the applicable rate in your country, as if you had supplied the service yourself (using the reverse charge procedure)." |
| VAT number as the sign of a business customer | EN-2014 §5.3–5.4 | "Paragraph 1 tells the supplier when he can regard an EU customer as a taxable person. That is the case when the customer communicates his VAT identification number, or shows that he is in the process of registering for VAT." "The supplier can treat customers without a VAT identification number as final consumers." |

### 2.3 The non-Union One Stop Shop scheme

| Fact | Source | Quoted words |
|---|---|---|
| What the OSS is; optional | OSS | "These special schemes allow taxable persons to declare and pay VAT due in Member States in which these taxable persons are (in general) not established via a web-portal in the Member State in which they are identified (Member State of identification). The schemes are optional." |
| Who may use the non-Union scheme | OSS-REG; OSS | OSS-REG: "Any taxable person, not established in the EU, who supplies services to non-taxable persons taking place in the EU, can register in the non-Union scheme." OSS: "Under the non-Union scheme, a taxable person is a business (be it a company, a partnership or a sole proprietor) which has not established its business (place of business) in the EU, nor has a fixed establishment there." |
| Which Member State | OSS-REG | "For the non-Union scheme, a taxable person (who has neither established his business nor has a fixed establishment in the EU) can choose any Member State to be the Member State of identification. That Member State will allocate an individual VAT identification number to the taxable person (using the format EUxxxyyyyyz). This VAT identification number can only be used to declare supplies falling under the non-Union scheme." "A taxable person making use of the non-Union scheme may change his Member State of identification at any time. Such a change will take effect at the end of the calendar quarter." |
| All Member States declared in one return | OSS | "In the non-Union scheme, a taxable person can declare supplies of services to non-taxable persons taking place in any Member State of the EU, including the Member State of identification." "If a taxable person chooses to use one of the schemes, he has to declare all supplies that fall under that particular scheme via the OSS return of the respective scheme." |
| Filing frequency and deadline | OSS-DECL | "The tax period is the calendar quarter for the non-Union and Union scheme and the calendar month for the import scheme. The One Stop Shop VAT return (and accompanying payment) is required to be submitted by the end of the month following the tax period covered by the return." "Where no supplies in the EU have been carried out for that period, a 'nil return' is to be submitted." |
| When registration takes effect; the 10th-day rule | OSS-REG | "In a normal situation, the registration to the non-Union or the Union scheme will take effect from the first day of the calendar quarter following that in which the taxable person informs the Member State of identification that he wishes to start using the scheme." "However … the taxable person can start using the scheme from the date of that first supply, provided he has informed the Member State of identification that he has started activities under the scheme by the tenth day of the month following that first supply. If the taxable person fails to meet this deadline, he is required to register and account for the VAT in the Member State(s) of consumption directly." |
| Worked example in the Commission's words | OSS-DECL | "A trader established in the US registers in Ireland to use the non-Union scheme. He supplies electronic services to non-taxable persons in Finland, Sweden and Ireland. He declares all these B2C supplies via the non-Union VAT return in Ireland including those that take place in Ireland." |

### 2.4 What counts as an electronic service, and evidence of where the customer is

| Fact | Source | Quoted words |
|---|---|---|
| The legal definition (Implementing Regulation, Article 7) | EN-2014 §13.2 | "'Electronically supplied services' as referred to in Directive 2006/112/EC shall include services which are delivered over the Internet or an electronic network and the nature of which renders their supply essentially automated and involving minimal human intervention, and impossible to ensure in the absence of information technology." It covers "in particular": "(a) the supply of digitised products generally, including software and changes to or upgrades of software; (b) services providing or supporting a business or personal presence on an electronic network such as a website or a webpage; (c) services automatically generated from a computer via the Internet or an electronic network, in response to specific data input by the recipient". |
| Directive Annex II list | EN-2014 §13.1 | "(1) Website supply, web-hosting, distance maintenance of programmes and equipment; (2) supply of software and updating thereof; (3) supply of images, text and information and making available of databases; (4) supply of music, films and games … (5) supply of distance teaching." |
| Two items of non-contradictory evidence | EN-2014 §7.4.2.4 | "the customer will be presumed to belong at the place identified by the supplier on the basis of two items of non-contradictory evidence." "It will be for the supplier to decide which two items of non-contradictory evidence he considers most reliable in determining the place where his customer belongs". |
| The evidence list | EN-2014 §7.5.1 (chart) | "Evidence: Billing address; IP address; Bank details; SIM card country code; Location of fixed land line; Other commercially relevant information". |
| Records | — | The OSS guide has a "Records" section; it was not read in detail. Not quoted here. |

---

## 3. United States (brief)

Sources:
`SST` = [Remote Seller State Guidance](https://www.streamlinedsalestax.org/for-businesses/remote-seller-faqs/remote-seller-state-guidance) (Streamlined Sales Tax Governing Board; its chart is "a summary of the Remote Seller thresholds and compliance dates as of January 11, 2023");
`TX-RS` = [Texas Comptroller: Remote Sellers](https://comptroller.texas.gov/taxes/sales/remote-sellers.php);
`TX-96259` = [Texas Comptroller: Taxable Services (Publication 96-259)](https://comptroller.texas.gov/taxes/publications/96-259.php) (marked "(01/2026)");
`NY-NEXUS` = [New York: Registration requirement for businesses with no physical presence in New York State](https://www.tax.ny.gov/pubs_and_bulls/publications/sales/nexus.htm) ("Updated: July 29, 2026");
`NY-SW` = [New York: Computer Software (tax bulletin)](https://www.tax.ny.gov/pubs_and_bulls/tg_bulletins/st/computer_software.htm) ("Issue Date: August 5, 2014", "Updated: October 16, 2026").

| Fact | Source | Quoted words |
|---|---|---|
| Set by each state; the Wayfair decision | SST (home page) | "After the U.S. Supreme Court's decision in South Dakota v. Wayfair, et. al., states may now require sellers that do not have a physical presence in their state to collect and remit their taxes on sales of products delivered into their state." |
| The economic nexus principle | SST | "Many states have enacted economic nexus laws that require remote sellers to collect and remit sales tax if they exceed certain thresholds." "If you are a remote seller and your sales of products for delivery into a state meet or exceed the threshold for a state, you are required to register to collect and remit sales tax for that state." |
| Thresholds differ in kind | SST | "Many states base their threshold on sales OR transactions, while some states base their threshold on sales AND transactions." "A state may base its sales threshold on gross sales, gross revenues, retail sales or taxable sales. Many states do not distinguish between taxable and non-taxable sales when determining if a threshold is met." "This is general guidance and is not legal advice. Nothing in this chart overrides an individual state's laws." |
| Texas threshold | TX-RS | "Remote sellers with total Texas revenue of less than $500,000 in the preceding twelve calendar months are not required to obtain a tax permit or collect, report and remit state and local use tax. Your total Texas revenue is based on gross revenue from taxable and nontaxable sales of tangible personal property and services into Texas." |
| Texas: software as a service | TX-96259 | "Using a computer for word processing, data entry, production, compilation, storage or manipulation is a taxable data processing service. Twenty percent of the charge for data processing services is exempt from tax." "Data processing services providers include sellers of software as a service and application service providers." |
| New York threshold | NY-NEXUS | "To determine if you are required to register, see if you had more than $500,000 in sales of tangible personal property delivered in the state and conducted more than 100 sales of tangible personal property delivered in the state in the immediately preceding four sales tax quarters." |
| New York: software reached remotely | NY-SW | "Prewritten computer software is taxable as tangible personal property, whether it is sold as part of a package or as a separate component, regardless of how the software is conveyed to the purchaser. Therefore, prewritten computer software is taxable whether sold: on a disk or other physical medium; by electronic transmission; or by remote access." |
| A state where software as a service is not taxable | — | Not looked for (kept brief). Stripe's tax code notes (§5.4) say the business/personal split "is relevant only if you have sales in the US". |

---

## 4. Other places (brief)

| Country | Source | Quoted words |
|---|---|---|
| Norway | [Skatteetaten: Register in the VOEC register](https://www.skatteetaten.no/en/business-and-organisation/vat-and-duties/vat/foreign/e-commerce-voec/register/) | "Foreign businesses selling goods with value below NOK 3,000 or remotely deliverable services to Norwegian consumers must collect and pay value added tax to Norway." "You must register the business at the latest when you've sold vatable goods and/or services to Norwegian consumers for NOK 50,000 or more in a period of 12 months." "The VOEC scheme is only for sale to consumers (B2C). This means that you should not charge the buyer VAT when you sell to a business." |
| Switzerland | [Swiss Federal Tax Administration: VAT liability – foreign companies](https://www.estv.admin.ch/estv/en/home/value-added-tax/vat-tax-liability/foreign-companies.html) ("Updated on 27 Nov 2026"; the page says its English translation "has no legal force") | "As of 1 January 2018, all companies that are domiciled in Switzerland or that provide supply of goods or supply of services in Switzerland will become liable to VAT, if they generate a worldwide turnover of at least CHF 100 000 p. a. resulting from taxable or zero-rated supplies." "Companies domiciled abroad which exclusively provide supplies that are tax exempted or supplies of services subject to reverse charge on Swiss territory are – among others – exempt from tax liability." |
| India | [CBIC flier: OIDAR services](https://cbic-gst.gov.in/hindi/pdf/e-version-gst-fliers/OIDAR_online%20version_online%20version_20_July_2017.pdf) (Central Board of Excise and Customs, 2017) | "on supply of online information and database access or retrieval services by any person located in a non-taxable territory and received by a non-taxable online recipient, the supplier of services located in a non-taxable territory shall be the person liable for paying integrated tax on such supply of services." "The supplier … shall, for payment of integrated tax, take a single registration under the Simplified Registration Scheme in Form GST REG-10." A threshold: Not found on the page read. |
| Australia | — | Could not be read (the Australian Taxation Office refused the download). Threshold not quoted. |
| Others | Stripe's UK page and pricing page (§5) | Stripe says it supports tax "collection in 100+ countries"; each has its own rules. Not researched further. |

---

## 5. Stripe's tax product (Stripe Tax)

Sources (Markdown copies of Stripe's documentation unless noted):
`ST-HOW` = [How Stripe Tax works](https://docs.stripe.com/tax/how-tax-works);
`ST-SETUP` = [Set up Stripe Tax](https://docs.stripe.com/tax/set-up);
`ST-REG` = [Register for sales tax, VAT, and GST](https://docs.stripe.com/tax/registering);
`ST-ZERO` = [Zero tax amounts and reverse charges](https://docs.stripe.com/tax/zero-tax);
`ST-MON` = [Monitor your obligations](https://docs.stripe.com/tax/monitoring);
`ST-BEH` = [Specify product tax codes and tax behavior](https://docs.stripe.com/tax/products-prices-tax-codes-tax-behavior);
`ST-CODES` = [Product tax codes](https://docs.stripe.com/tax/tax-codes);
`ST-DIG` = [Tax for digital products](https://docs.stripe.com/tax/digital-products);
`ST-CO` = [Collect tax with Checkout](https://docs.stripe.com/tax/checkout);
`ST-COPAGE` = [Automatically collect tax with the Checkout page](https://docs.stripe.com/tax/checkout/page);
`ST-TAXID` = [Collect customer tax IDs with Checkout](https://docs.stripe.com/tax/checkout/tax-ids);
`ST-LOC` = [Collect customer addresses](https://docs.stripe.com/tax/customer-locations);
`ST-FILE` = [File and remit](https://docs.stripe.com/tax/filing);
`ST-FILEX` = [File taxes outside the US](https://docs.stripe.com/tax/file-with-stripe-outside-us);
`ST-UK` = [Collect tax in the United Kingdom](https://docs.stripe.com/tax/supported-countries/europe/collect-tax?tax-jurisdiction-europe=united-kingdom);
`ST-PRICE` = [Stripe Tax pricing](https://stripe.com/tax/pricing) (web page, shown in GBP);
`MP` = [Managed Payments](https://docs.stripe.com/payments/managed-payments);
`MP-TAX` = [Managed Payments: Tax compliance](https://docs.stripe.com/payments/managed-payments/tax-compliance);
`MP-ELIG` = [Managed Payments eligibility](https://docs.stripe.com/payments/managed-payments/eligibility).

### 5.1 What it does and does not do

| Fact | Source | Quoted words |
|---|---|---|
| The cycle, and who does each step | ST-HOW | "To be tax compliant, you must complete the following steps. 1. Understand which locations require you to collect tax. 2. Register for tax in those locations. 3. Calculate and collect tax. 4. File and remit the tax you collected." Diagram labels: "You register, Stripe Tax tracks your registrations"; "Stripe Tax calculates and collects taxes"; "You file and remit (or use Stripe and our partners)"; "The Stripe Tax monitoring tool highlights where you have obligations based on your transactions". |
| Calculates and collects | ST-HOW | "After you set up Stripe Tax in the Dashboard, Stripe automatically calculates and collects taxes on your transactions." |
| **Registering: you register; Stripe can help** | ST-HOW; ST-REG | ST-HOW: "You must register with the tax authority in a location to collect taxes there." "Stripe can help you register globally. For US locations where you're a remote seller, you can start a registration with Stripe. In all other locations … you can register with Taxually." ST-REG: "If you register directly with local tax authorities, then you need to add the registration in Stripe." |
| **Filing: separate; Stripe files in a few places** | ST-FILE; ST-HOW | ST-FILE: "You must file and remit the tax you collect for every location where you're registered." "Registration and filing are separate services." "Stripe Tax offers automated filing in the US, as well as automated filing for selected registrations in Ireland and Canada. It also works with filing partners". ST-HOW: "EU: File with Stripe for non-Union One Stop Shop (OSS) registrations in Ireland." |
| Non-Union OSS filing through Ireland | ST-FILEX | "EU Non-Union OSS: Non-Union One Stop Shop (OSS) VAT through Ireland for eligible businesses that aren't established in the European Union." "Filing begins only after Stripe accepts your application and confirms the first supported reporting period." |
| B2B: uses the tax ID; does not check it exists | ST-HOW | "Stripe Tax uses customer tax identification numbers to determine whether a transaction is B2B. Adding a tax identification number to the customer might affect the tax calculation result. Stripe Tax doesn't validate whether the provided tax identification number exists or is valid." |
| …but validates EU and GB VAT numbers separately | ST-TAXID | "Stripe automatically performs asynchronous validation against government databases for Australian Business Numbers (ABNs), European Value Added Tax (EU VAT), and United Kingdom Value Added Tax (GB VAT)". "If you use Stripe Tax, Stripe Tax applies the reverse charge or zero rate according to applicable laws when the tax ID has the required number format, regardless of the government verification result." |
| Existing subscriptions are not changed | ST-HOW | "Stripe Tax applies automatically to transactions you create after setup. To collect tax on existing subscriptions, you must migrate them to enable automatic tax." |
| Stripe as seller of record instead (a different product) | ST-CO; MP; MP-TAX | ST-CO: "If you sell digital products, Managed Payments transfers tax liability to Stripe, making us responsible for handling sales tax, VAT, and GST globally." MP: "Merchant of record: Stripe" (Managed Payments) versus "Your business" (other Stripe products). MP-TAX: in supported countries "Stripe: Calculates and collects the correct tax amount … Registers and files tax returns with local tax authorities; Remits collected taxes to local tax authorities; Issues tax invoices". MP-ELIG lists "GB" among "Supported business locations" and requires: "You sell a fully automated digital product." Its price: Not found. |

### 5.2 Price

| Fact | Source | Quoted words |
|---|---|---|
| Two plans | ST-PRICE | "Choose Tax Complete for a full compliance solution – including automated registrations, calculations, and filings – or Tax Basic for automated calculations only." |
| Tax Basic (pay as you go) | ST-PRICE | "Pay for what you use, with no recurring fees." "No-code integration: 0.5% per transaction, where you're registered to collect taxes. Taxes calculated and collected on Billing, Checkout, Invoicing, and Payment Links integrations." "API integration: 40p per transaction, where you're registered to collect taxes … Each transaction includes 10 calculation API calls. 4p per calculation API call above 10." |
| Tax Complete (subscription) | ST-PRICE | "Starting at £70 per month with registrations, calculations, and filings included". Tiers "£70", "£340", "£800", "£1,200", "Per month, 1-year contract"; the first tier: "2 registrations per year; 200 transactions per month; 2,000 calculation API calls per month; 4 filings per year". "Additional fees may apply for registrations and filings outside of the US, or if you exceed your plan's limits." |
| When the fee is charged | ST-HOW | "Stripe charges you for calculating tax on live transactions where you're registered to collect tax." Checkout in subscription mode: "Fee charged each time the subscription renews and the renewal invoice is finalized, if there's an active tax registration covering the customer jurisdiction at the time". Checkout in payment mode: "Fee charged when the Checkout Session is completed, if there's an active tax registration covering the customer jurisdiction at the time". |
| What is free | ST-HOW | "We don't charge a fee to: Configure your Stripe Tax settings, such as your head office address, preset tax code, or tax registrations; Calculate tax on transactions that aren't completed, such as abandoned Checkout Sessions …; Monitor tax thresholds based on your past Stripe payments". |

### 5.3 Switching it on for the hosted payment page and for subscriptions

| Fact | Source | Quoted words |
|---|---|---|
| The parameter | ST-SETUP | "If you create invoices, subscriptions, payment links, or Checkout Sessions with the API, set `automatic_tax.enabled=true` when you create each object." Checkout: "Automatically calculate tax on one-time purchases and subscriptions in a Checkout Session." |
| Example request | ST-COPAGE | `-d "automatic_tax[enabled]=true"`, `-d customer_creation=always`, `-d mode=payment` (the same parameter is listed for Checkout "in subscription mode" in the fee table, §5.2). |
| Only where registered | ST-COPAGE | "Stripe Tax only collects tax in jurisdictions where you have an active registration." |
| Address used | ST-COPAGE | New customer, billing address only: "Checkout calculates taxes based on the billing address the customer provides in the Checkout Session." |
| Turning it off | ST-SETUP | "Turn off automatic tax calculation on the tax settings page in the Dashboard. Remove active tax registrations on the Locations tab in the Dashboard. Turn off automatic tax on each existing subscription, payment link, and invoice." "If you use the API to create Checkout Sessions, stop setting `automatic_tax.enabled=true`." |

### 5.4 Tax behaviour and product tax codes

| Fact | Source | Quoted words |
|---|---|---|
| What tax behaviour is | ST-SETUP | "Tax behavior determines whether Stripe adds tax on top of your price or whether the price already includes tax." "Exclusive: Stripe adds tax on top of the price. Inclusive: The price includes tax, so tax doesn't change the total. Automatic: Stripe uses the price's currency to decide. It excludes tax for USD and CAD and includes it for all other currencies." |
| Inclusive vs exclusive, with an example | ST-BEH | "Inclusive: Inclusive tax … is already included in the price. For example, a product has the price defined as 5.00 USD. The final price the customer pays is 5.00 USD." "Exclusive: Exclusive tax … is added on top of the price. For example, a product has the price defined as 5.00 USD. The tax charged on this product could be 10% and would result in a final price of 5.50 USD." |
| Not by customer location | ST-BEH | "Stripe doesn't choose tax behavior based on customer location or tax jurisdiction, and you can't configure tax behavior by customer location or tax jurisdiction." |
| **Cannot be changed on a Price once set** | ST-BEH | "After `tax_behavior` is explicitly set to `inclusive` or `exclusive` on a Price or currency option, it can't be changed." |
| Default for prices with none set | ST-BEH | "You can define a default tax behavior that applies to every price that has no tax behavior defined." "After you set the default tax behavior, all prices that don't have a `tax_behavior` defined, use this setting". |
| What a product tax code is | ST-SETUP | "A product tax code classifies what you sell so Stripe Tax can apply the appropriate tax treatment in each jurisdiction. The same product or service can be taxable in one location and exempt in another." "You must select the most appropriate product tax code for every product or service you sell." |
| Preset code; also drives monitoring | ST-BEH | "We use the preset if you don't explicitly specify a `tax_code` on your products … As you process payments, we also use the preset tax code to display the tax thresholds you might be approaching or have exceeded." |
| **SaaS codes** | ST-CODES | "txcd_10103001 \| Software as a service (SaaS) - business use \| Cloud services software delivered over the internet. The software isn't customized for a specific buyer and they don't download anything. The software is intended for use by a commercial enterprise. Note: The distinction between business use and personal use for this product tax category is relevant only if you have sales in the US." "txcd_10103000 \| Software as a service (SaaS) - personal use \| … The software is intended for personal use, rather than for use by a commercial enterprise." |
| One product, both kinds of customer | ST-BEH | "If a product could fit multiple codes, for example, a SaaS product used for personal or business use depending on the type of customer, we recommend creating two separate products in Stripe and assigning the appropriate code to each." |
| Other codes near this case | ST-CODES | "txcd_10000000 \| General - Electronically Supplied Services \| A digital service provided mainly through the internet with minimal human involvement, relying on information technology." "txcd_10502000 \| Gift Card \| Gift card or gift certificate that you purchase and receive electronically and assumed to be multi-purpose." (Whether usage credits are best coded as the subscription itself or otherwise is a question for an adviser.) |

### 5.5 Registrations in the Dashboard, and enabling with none

| Fact | Source | Quoted words |
|---|---|---|
| What registrations are for | ST-SETUP; ST-REG | ST-SETUP: "A tax registration lets Stripe know that your business is registered to collect tax on payments within a region, enabling you to automatically collect tax." ST-REG: "To calculate and collect tax for a location, you must register with the local tax authorities and add the registration to Stripe Tax." |
| **No registration: zero tax** | ST-SETUP; ST-LOC; ST-ZERO | ST-SETUP: "Without a registration in the customer's location, the calculation returns zero tax." ST-LOC: "Stripe Tax requires your customer's location to automatically calculate tax. This requirement applies even if you don't have an active registration." ST-ZERO: "Not registered \| `not_collecting` \| You must register before collecting tax in a jurisdiction." |
| …and no fee | ST-HOW | Fees are charged only "if there's an active tax registration covering the customer jurisdiction at the time". |
| Scheduling a future registration | ST-REG | "If your registration isn't active yet, select Schedule tax collection and enter the effective date of your registration." "To change the start date of a scheduled tax registration or change a registration end date … Click Edit scheduled dates". |
| Ending one is permanent; no pause | ST-REG | "Expiring a registration in Stripe Tax stops tax collection for that location, but it doesn't automatically deregister your account with the local tax authorities." "Registration expiration is permanent. If you re-register with local tax authorities, you need to add a new registration in Stripe." "You can't pause an active tax registration." |
| EU registration type for non-EU sellers | ST-REG; ST-UK | ST-REG: "One Stop Shop non-Union scheme registration is for businesses that provide digital services across the European Union but aren't established within it." ST-UK: "UK businesses can register for the non-Union OSS schemes to collect taxes within the EU." |

### 5.6 Threshold monitoring

| Fact | Source | Quoted words |
|---|---|---|
| What it tracks | ST-MON | "Stripe Tax tracks your Stripe-processed sales (minus refunds) based on each customer's location and compares these sales against local tax registration thresholds. It uses your preset tax code and location attribution to calculate your total sales within the time windows defined by local tax rules." "Stripe Tax also sends emails when you approach or exceed a tax registration threshold." |
| It does not decide | ST-MON | "The threshold monitoring tool highlights potential registration obligations, but it's up to you to confirm whether registration is actually required in each jurisdiction." |
| **Not for the home country** | ST-MON | "We provide insight into the places where you don't have a physical presence so obligations aren't monitored for your home US state or country." **(our reading)** For a UK business, the UK £90,000 threshold would not be tracked by this tool. |
| Its assumptions | ST-MON | "We assume that all sales are conducted with your preset tax code." "We assume that all sales are taxable at the destination." "Obligations are only monitored in live mode." |

### 5.7 What Checkout must collect

| Fact | Source | Quoted words |
|---|---|---|
| Address | ST-LOC; ST-COPAGE | ST-LOC: "Checkout handles the collection of customer addresses for you, including those created by Payment Links." ST-COPAGE: "If Checkout needs additional location information to calculate tax, it collects the required billing details." |
| How much address, by country | ST-LOC | "Everywhere else" (outside the US, Canada and India): "Country: We calculate tax from the ISO country code." — "Supported". United States: "We can't calculate tax for US customers with only an ISO country code." — "Not supported". |
| Business tax IDs | ST-TAXID | "To enable tax ID collection for new customers, set `tax_id_collection[enabled]` to `true` when creating a Checkout Session." "With tax ID collection enabled, Checkout shows and hides the tax ID collection form depending on your customer's location." "The Checkout Sessions API only collects business tax IDs". Optional: "`tax_id_collection[required]` … When set to `if_supported`, Checkout requires tax ID information for payment for customers in supported billing countries". |

---

## 6. Drawn from the above only

### 6.1 Who is charged what, and what counts toward the UK threshold

**(our reading of the quoted pages; an adviser should confirm every cell)**

| Customer is … | UK VAT charged? | Counts toward the UK £90,000 threshold? | Other tax possibly due where? |
|---|---|---|---|
| A consumer in the UK | Yes if the business is registered (DIG "liable to UK VAT"); not accounted for while unregistered and below the threshold (N700/1 §2.3) | Yes (a supply made in the UK) | None found |
| A business in the UK | Same as above (N741A §6.3: made where the customer belongs) | Yes | None found |
| A consumer outside the UK (not EU, not US) | No (DIG "not liable to UK VAT") | No (VATREG02550 "must be disregarded") | Possibly in the consumer's country (DIG); e.g. Norway from NOK 50,000 in 12 months; Switzerland on a worldwide-turnover test of CHF 100 000; India with no threshold found |
| A business outside the UK | No (N741A: outside the scope) | No | The customer accounts for local VAT (DIG; reverse charge where the country uses one) |
| A consumer in the EU | No | No | VAT of the consumer's Member State; the EUR 10,000 threshold is for sellers established in one Member State (OSS-GUIDE §9); the non-Union OSS is the optional single-return route |
| A business in the EU (with a VAT number) | No | No | The customer, under the reverse charge (EN-2014 §5.2; YE) |
| A customer in the US | No | No | State sales tax if the seller passes that state's economic-nexus threshold and the state taxes the service (e.g. Texas: $500,000, SaaS taxable as data processing with 20% exempt; New York: >$500,000 and >100 sales, software by remote access taxable) |

### 6.2 What can be answered in Stripe's set-up today without deciding anything that cannot be undone

From Stripe's own words above; nothing here says which answer is right.

| Setting | What Stripe says about changing it later |
|---|---|
| Head office address | Set from the Stripe business address; "you can retrieve and update your head office address using the API" (ST-SETUP). Changeable. |
| Preset product tax code (e.g. `txcd_10103001` or `txcd_10103000`) | A default for products without their own code; products can be edited "to select a more appropriate product tax code" (ST-SETUP). Also drives threshold monitoring (ST-BEH). Changeable. |
| Default tax behaviour (Inclusive / Exclusive / Automatic) | Applies only to prices with no `tax_behavior` of their own (ST-BEH). **But** once a Price has `inclusive` or `exclusive` set explicitly, "it can't be changed" (ST-BEH). Whether changing the account default later changes prices that rely on it: Not found. |
| Registrations | Adding none is allowed: "the calculation returns zero tax" and no fee is charged (ST-SETUP; ST-HOW). A registration can be scheduled for a future date and its dates edited; once added and later expired, "Registration expiration is permanent" and there is no pause (ST-REG). |
| `automatic_tax[enabled]` on Checkout Sessions | Set per session; to stop, "stop setting `automatic_tax.enabled=true`" (ST-SETUP). Subscriptions already created keep their own setting until updated (ST-HOW; ST-SETUP). |
| `tax_id_collection[enabled]` on Checkout Sessions | Set per session (ST-TAXID). |
| Threshold monitoring | Free (ST-HOW); does not cover the home country (ST-MON). |
| Plan | Tax Basic is "Pay for what you use, with no recurring fees"; Tax Complete is "Per month, 1-year contract" (ST-PRICE). |
| Managed Payments (Stripe as seller of record) | A different product, not a Stripe Tax setting (MP). Not examined further. |

### 6.3 Questions for a qualified adviser

1. **Who is the taxable person?** Is the business a company or a sole trader, and does that
   change anything below (registration is of the "person", VATREG02200 heading; not read)?
2. **Is this service an "electronically supplied service"?** Given the HMRC definition
   (automatic delivery, "minimal or no human intervention") and the EU Article 7 wording
   ("services automatically generated from a computer … in response to specific data input by
   the recipient"), does the subscription fall inside, and would any human support or review
   step change that?
3. **UK registration now or later?** With UK sales counting toward £90,000 and sales abroad
   disregarded, is registration required yet; and should a voluntary registration (N700/1 §3.9,
   §2.9) be made, with which start date, given that the start date "cannot be changed later"?
4. **Measuring the UK threshold in dollars.** Sales are priced in US dollars; how should their
   value be converted to sterling for the £90,000 test? (Notice 700 §7.6 covers VAT amounts;
   a rule for the threshold test was not found.)
5. **EU consumers from the first sale.** Does a UK-established seller owe EU VAT from its first
   sale to an EU consumer (no EUR 10,000 threshold for it)? If so, register for the non-Union OSS
   (in which Member State, e.g. Ireland, where Stripe can file) or register in each Member State?
   What is the deadline if a sale is made before registering (OSS-REG "tenth day of the month
   following that first supply")?
6. **Other countries.** Which other countries' rules bite at the expected volumes (Norway NOK
   50,000; Switzerland's worldwide-turnover test; India, no threshold found; Australia not read;
   others Stripe lists)? Is Stripe's monitoring a sufficient watch, given it assumes destination
   taxation and skips the home country?
7. **United States.** At what point do state economic-nexus thresholds matter, and in which
   states is this service taxable?
8. **Prices shown to consumers.** Must prices shown to UK (and EU) consumers include VAT, given
   the CMA's "total price … including any … taxes" rule? Which Stripe tax behaviour should the
   US-dollar prices carry, bearing in mind it cannot be changed on a Price once set?
9. **Usage credits bought in advance.** Is VAT due when the credits are paid for (tax point on
   payment, Notice 700 §14.2.2) or when used; are they "vouchers" (single- or multi-purpose) under
   UK and EU rules; and which product tax code should they carry in Stripe?
10. **Business customers without a VAT number.** Should UK businesses below the UK threshold and
    EU businesses without a VAT number be treated as consumers (DIG; EN-2014 §5.3–5.4)? Is Stripe's
    rule (reverse charge applied when the number "has the required number format, regardless of
    the government verification result") acceptable evidence?
11. **Evidence of location.** Is Checkout's billing address plus the card's country (as the
    payment provider's record) the "2 pieces of information" HMRC describes, and the "two items
    of non-contradictory evidence" the EU describes? How long must they be kept?
12. **Invoices and receipts.** If registered, do Stripe's invoices and receipts meet Notice
    700/21 §4.1 (including VAT in sterling), and what must an invoice to a business abroad say?
13. **Stripe Tax or Managed Payments.** For this business, what are the tax consequences of
    Stripe acting as merchant of record (Managed Payments) versus the business being the seller
    and using Stripe Tax?

---

## Not found

- A UK or EU page that names "software as a service" or an automated online software service as
  an example in so many words (nearest items quoted in §1.3 and §2.4).
- A sentence on the EU pages that states, for a seller established outside the EU, "no threshold
  applies" in those words (the conditions in OSS-GUIDE §9 are quoted instead).
- HMRC's rule for converting dollar sales into sterling for the registration-threshold test.
- HMRC's invoice wording for services supplied to businesses outside the UK.
- A VAT-law rule on displaying prices to consumers (only the CMA consumer-law guidance was found).
- India's threshold for foreign suppliers of online services.
- The price of Stripe Managed Payments.
- Whether changing Stripe's account-level default tax behaviour later changes prices that rely
  on it.
- A US state that does not tax software as a service (not looked for).

## Could not be read

- The European Commission's taxation site (`taxation-customs.ec.europa.eu`, page on
  telecommunications, broadcasting and electronic services): download refused with "429 - Too
  Many Requests"; the fetch tool got "404 Not Found". The same facts were taken from the
  Commission's OSS portal and its PDFs.
- The Commission's 2020 "Explanatory Notes on VAT e-Commerce" PDF on the OSS portal: "Access
  denied".
- The Australian Taxation Office (`ato.gov.au`): "Access Denied" (403) to download and fetch; a
  further attempt through another ATO address was refused by this session's permission
  settings and not pursued.
- Washington State Department of Revenue pages: "403 Forbidden".
- The Streamlined Sales Tax "remote-seller-information" address: "404 Not Found" (the remote
  seller guidance page above was read instead).
- New York's `remote_sellers.htm` address: "404 Page not found" (the nexus publication above was
  read instead).
