# How ElevenLabs charges credits, read as a model for ViralFarm's own credits

Captured 2026-12-04 by the Source curator. The question behind it: how does an established
AI-generation product price and deduct its credits — what a credit is, what is shown before a
generation, what happens at zero, whether failed or repeated generations are free — so ViralFarm
can compare its own credit balance against it. Nothing was signed up for, bought or generated.
Every fact gives its source, the date read (2026-12-04 for all of them) and the words quoted from
it.

**How the quotes were taken.**

- **Help centre**: plain downloads (`curl`) of the Markdown copies of the articles (append `.md`
  to the article URL), found through the index at
  [help-center/llms.txt](https://elevenlabs.io/docs/help-center/llms.txt) and its section indexes.
  Quotes are cut from that raw text, so they are verbatim. Links below point at the article page
  without `.md`.
- **Pay As You Go**: the Markdown copy of the product documentation page
  [Pay As You Go](https://elevenlabs.io/docs/overview/administration/pay-as-you-go), same method.
- **Pricing pages**: plain downloads of [elevenlabs.io/pricing](https://elevenlabs.io/pricing),
  [elevenlabs.io/pricing/agents](https://elevenlabs.io/pricing/agents) and
  [elevenlabs.io/pricing/api](https://elevenlabs.io/pricing/api), with scripts and tags stripped.
  The pages split sentences across elements (a product name is often its own link), so a quote
  from them may join pieces that sit in separate elements; the words and their order are the
  page's own. Table figures are quoted as the page shows them, row by row.
- Markdown emphasis (`**`), blockquote markers (`>`) and escape backslashes (`\$`, `\~`) are
  dropped from quotes; a spaced-out comma from a split pricing-page element ("API , Eleven") is
  written closed up. `…` marks
  words left out.

Short names used for sources in the tables (all under `https://elevenlabs.io/docs/help-center/`
unless a full URL is given):
`CREDITS` = [What are credits?](https://elevenlabs.io/docs/help-center/account/general/what-are-credits),
`QUOTA` = [Do I use quota on every generation?](https://elevenlabs.io/docs/help-center/account/general/do-i-use-quota-on-every-generation),
`RUNOUT` = [What happens when I run out of credits?](https://elevenlabs.io/docs/help-center/account/general/what-happens-when-i-run-out-of-credits),
`UBB` = [What is usage based billing?](https://elevenlabs.io/docs/help-center/account/general/what-is-usage-based-billing),
`UBBPRICE` = [What is the price for usage based billing?](https://elevenlabs.io/docs/help-center/account/general/what-is-the-price-for-usage-based-billing),
`UBBON` = [How do I enable usage based billing for my account?](https://elevenlabs.io/docs/help-center/account/general/how-do-i-enable-usage-based-billing-for-my-account),
`UBBCAP` = [How do I change the usage based billing threshold for my account?](https://elevenlabs.io/docs/help-center/account/general/how-do-i-change-the-usage-based-billing-threshold-for-my-account),
`ATONCE` = [Is there a limit to how many credits I can use at once?](https://elevenlabs.io/docs/help-center/account/general/is-there-a-limit-to-how-many-credits-i-can-use-at-once),
`SEEUSE` = [How can I see information about credit usage for my account?](https://elevenlabs.io/docs/help-center/account/general/how-can-i-see-information-about-credit-usage-for-my-account),
`PAYGPLAN` = [What happens to my PAYG credits if I change subscription plans?](https://elevenlabs.io/docs/help-center/account/general/what-happens-to-my-payg-credits-if-i-change-subscription-plans),
`NOTIFY` = [Can I be notified when I'm running low on credits?](https://elevenlabs.io/docs/help-center/account/general/can-i-be-notified-when-im-running-low-on-credits),
`AGENTS` = [How much does ElevenAgents cost?](https://elevenlabs.io/docs/help-center/product/eleven-agents/how-much-does-eleven-agents-cost),
`IMGVID` = [How much does Image & Video cost?](https://elevenlabs.io/docs/help-center/product/flows-image-video/image-video/how-much-does-image-video-cost),
`V3` = [How much does it cost to generate using Eleven v3?](https://elevenlabs.io/docs/help-center/product/core-capabilities/text-to-speech/how-much-does-it-cost-to-generate-using-eleven-v3-alpha),
`PREVIEW` = [Is there a way to preview audio without losing quota before downloading?](https://elevenlabs.io/docs/help-center/product/core-capabilities/text-to-speech/is-there-a-way-to-preview-audio-without-losing-quota-before-downloading),
`REFUND` = [What is your refund policy?](https://elevenlabs.io/docs/help-center/account/cancellation-refunds/what-is-your-refund-policy),
`REFUNDHOW` = [How can I request a refund?](https://elevenlabs.io/docs/help-center/account/cancellation-refunds/how-can-i-request-a-refund),
`ERR` = [API - Error Code 400 or 401](https://elevenlabs.io/docs/help-center/technical/api-error-code-400-or-401),
`PAYG` = [Pay As You Go](https://elevenlabs.io/docs/overview/administration/pay-as-you-go),
`PRICE` = [elevenlabs.io/pricing](https://elevenlabs.io/pricing),
`PRICEAG` = [elevenlabs.io/pricing/agents](https://elevenlabs.io/pricing/agents),
`PRICEAPI` = [elevenlabs.io/pricing/api](https://elevenlabs.io/pricing/api).

---

## 1. What a credit is

| Fact | Source | Quoted words |
|---|---|---|
| Credits replaced "characters" | CREDITS | "Credits were previously referred to as \"characters.\" We updated this terminology to streamline pricing and make it easier to understand, though the value remains unchanged." |
| One unit across products; the rate varies | CREDITS | "Credits can be used across our platform. The number of credits used depends on your plan, whether you're generating via the website or API, the product you're using, and the model." |
| Shared across products | PRICE (FAQ) | "Credits are shared across all products." |
| Monthly allocation, resets, rollover | CREDITS | "For self-serve monthly and annual plans, and Enterprise monthly plans: you will receive a set amount of credits each month, which reset monthly. Up to two months' worth of unused credits can roll over to the next month." "If you downgrade or cancel your subscription, this does not take effect until the end of your current billing cycle, and unused credits are not rolled over." |
| Rollover cap | PRICE (FAQ) | "Credits reset each billing cycle, starting the day you subscribed. On paid plans, unused credits roll over for up to two months, up to 2x your quota (balance capped at 3x). Rollover ends if you downgrade or cancel and does not apply to Free." |
| Pay-as-you-go credits are a dollar balance | PAYGPLAN; PAYG | PAYGPLAN: "Your Pay As You Go credit balance is stored as a dollar value, not a fixed number of credits. Each plan has its own credit-to-dollar rate, so when you top up, that dollar amount is converted into credits using your *current* plan's rate." PAYG: "Your balance is displayed in USD or INR in [Developer settings] → Top Up, but is converted to credits and displayed as credits elsewhere in the platform." |
| Dollar prices fixed, credit rate per plan (API) | PRICEAPI (FAQ) | "Dollar prices are the same on every plan. Self-serve plans deduct credits at a plan-specific rate." |
| A cap on credits used at once | ATONCE | "Yes, to prevent abuse there is a limit on the number of credits that can be used at once. This limit is twice the usual monthly quota for your subscription plan." |

## 2. Plans and what a credit buys, by product and model

**Plans (website, "ElevenCreative" tab).** PRICE (FAQ): "Free is $0 with 10,000 credits. Starter
is $6 per month with 30,000 credits, Creator $22 with 121,000, Pro $99 with 600,000, Scale $299
with 1,800,000 credits, and Business $990 with 6,000,000 credits." "Prices exclude all taxes,
levies and duties."

| Fact | Source | Quoted words |
|---|---|---|
| Credits per product (website) | PRICE (FAQ "How many credits does each ElevenCreative product use?") | "Text to Speech uses 1 credit per character." "Speech to Text uses 330 per minute." "Eleven Music uses about 900 per minute, and the exact cost varies by plan and is shown before you generate." "Sound Effects use 200 per generation or 40 per second with manual duration." "Voice Changer and Voice Isolator use 1,000 per minute." "Dubbing uses 2,000 to 13,500 per minute depending on the product". "Image & Video cost is shown before you generate." |
| Text to Speech, website vs API | PRICE (FAQ) | "On the website, every model costs 1 credit per character. Through the API, Eleven v4, v3, and Multilingual v2 also cost 1 credit, while Turbo, Flash, and v3 Conversational models cost 0.5. In the web app, a single generation can run to 10,000 characters on Eleven v4 and 5,000 on other models." |
| Eleven v3 specifically | V3 | "The cost of generating with Eleven v3 is 1 credit per character on the website. API generations are discounted - see [API pricing] for details." (Disagrees with the PRICE FAQ on v3 through the API; see "Where sources disagree".) |
| API list prices in dollars | PRICEAPI (FAQ) | "The Text to Speech API costs $0.08 per 1,000 characters on Eleven v4, v3, and Multilingual v2, and $0.04 on Eleven v4 Turbo, v3 Conversational, and Flash and Turbo models." "Via ElevenAPI, Eleven Music is $0.15 per minute plus $1.50 per finetune. Sound Effects, Voice Changer and Voice Isolator are each $0.12 per minute." |
| Speech to Text billed per second | PRICEAPI (FAQ) | "Batch transcription with Scribe v3, Scribe v2 or Scribe v2 Medical costs $0.20 per hour. … Billing is per second with no minimum." |
| Dubbing | PRICE (FAQ) | "Dubbing is billed per source minute for each target language. In the app, automatic dubbing uses 2,000 credits per minute with a watermark or 3,000 without. Dubbing in ElevenCreative uses 5,000 or 10,000, and Dubbing v2 uses 13,500." |
| Image & Video: depends on model and settings; every generation charged | IMGVID | "The cost of each generation depends on the model and the settings you choose, such as resolution and, for video, duration. You are charged for every generation. Choosing 4 generations costs four times as much as choosing 1 generation." |
| Image & Video availability | IMGVID; PRICE (FAQ) | IMGVID: "If you're on our free plan, you will only be able to submit three Image generations each day. Video generation is only available on our paid subscriptions." PRICE: "Image & Video is included from Starter upward and uses shared credits. … API use needs Pro or above." |

## 3. What is shown before generating

| Fact | Source | Quoted words |
|---|---|---|
| Text to Speech button shows the cost | QUOTA | "Once your free regenerations have been used, the button will return to 'Generate speech', and the number of credits that will be used for the generation will be displayed". |
| Image & Video shows remaining generations; hover shows credits | IMGVID | "Before you submit your generation, you will be shown how many generations you have remaining, based on the model and settings you've chosen. To see how many credits will be deducted for the generations you selected, hover over the remaining generations." |
| Music and Image & Video costs shown before generating | PRICE (FAQ) | Music: "the exact cost varies by plan and is shown before you generate." Image & Video: "Cost varies by model, resolution, and length and is shown before you generate." |
| Agent LLM cost is an estimate from past behaviour | AGENTS | "you can access estimated costs for each agent, based on its past behaviour and knowledge base, from the Detailed costs button in the Primary LLM selector in your agents settings." |
| Plan-change effect on a PAYG balance is shown first | PAYGPLAN | "Before you confirm a downgrade, we show you how your existing PAYG credit balance will be affected." |
| Usage-based-billing price shown before enabling | UBB | "The cost of these credits depends on your plan, and will be displayed when you enable usage based billing for your account, prior to confirmation." |
| After the fact: usage analytics | SEEUSE | "Credit usage, which you can break down and filter (for example, by voice, product, or API key)". |
| Low-balance warning | NOTIFY | "You can enable a feature that will send you an automated email when you've used a specified percentage of your credits." |

## 4. Agents: call duration, text messages, and LLM costs "passed through"

| Fact | Source | Quoted words |
|---|---|---|
| Creating an agent is free; calls cost by type | AGENTS | "There is no cost to create your agent. The cost of calls depends on whether your agent is voice only, multimodal or text only." |
| Voice: by duration, silence discounted | AGENTS | "Voice only calls are charged based on the call duration, with a 95% discount for periods of silence longer than 10 seconds." |
| Duration means connection time | AGENTS | "The length of the call is measured based on the connection duration. This includes the time from when you begin the call, to when you end the call or the window is closed. This is why the call itself may be shorter than the duration you are charged for." |
| Multimodal and text: per message, LLM separate | AGENTS | "Multimodal calls are charged based on the call duration, with a 95% discount for periods of silence longer than 10 seconds. You're also charged for each text message … LLM costs are passed through separately". "In text only calls you're charged for each text message". |
| LLM costs passed through | AGENTS | "LLM costs are passed through separately - you can access estimated costs for each agent, based on its past behaviour and knowledge base, from the Detailed costs button". |
| LLM costs come out of credits | PRICEAG (FAQ) | "Choose a supported third-party model or connect your own. LLM fees are billed separately from call minutes, vary by model and are deducted from your credits. Rates are shown in the platform." Table row "LLM": "Based on usage and varies by model." |
| What one call adds up to | PRICEAG (FAQ) | "Four things add up on each call: the minute itself ($0.08 once your quota is used), the LLM you select, telephony billed at cost, and $0.010 for each text message. Call length, chosen LLM, and telephony setup drive the total." |
| Minutes included per plan | PRICEAG (FAQ) | "plans include a credit quota expressed as call minutes, plus concurrent calls: Free 15 and 4, Starter 75 and 6, Creator 275 and 10, Pro 1,238 and 20, Scale 3,738 and 30, Business 12,375 and 40. Calls use credits at $0.08 per minute." |
| Burst calls cost double | PRICEAG (FAQ) | "Burst lets agents exceed your concurrency limit, up to 3x. It is a toggle that is on by default on every plan. Burst calls cost $0.16 per minute, double the standard rate, and run at lower processing priority." |
| Telephony at cost | PRICEAG (FAQ) | "ElevenLabs doesn't add a telephony fee. Telephony is billed at cost". |
| Going past the quota needs prepaid credits | AGENTS | "You need to have purchased Pay As You Go credits, or enabled usage based billing (only available on legacy subscriptions), before you can exceed your credit quota." |
| Realtime speech-to-speech LLM billed per token | PRICEAPI (FAQ) | "(Speech to Speech) costs $0.08 per minute of connected audio plus LLM usage, billed per token." |
| Silence discount on the pricing page | PRICEAG | Not stated. The 95% silence discount appears only in the help-centre article. |

## 5. Running out: zero balance, negative balance, mid-way cut-off

| Fact | Source | Quoted words |
|---|---|---|
| Order of spending | PAYG | "If you have both a subscription plan and a PAYG balance, your subscription plan's included credits are consumed first. Once your subscription credits are exhausted, usage is then drawn from your PAYG balance." |
| At $0 the service pauses at once | PAYG (warning box) | "If your balance hits $0 and Auto Top Up is off (or fails), your service will pause immediately. This is by design. PAYG is a prepaid model with no overage charges." |
| No debt | PAYG (FAQ "What happens when my balance hits $0?") | "Your usage pauses immediately. There is no postpaid billing or debt incurred. Top up manually to resume, or enable Auto Top Up to avoid this." |
| Without auto top-up the balance runs down to zero | PAYG | "With Auto Top Up off, your balance can run down to $0. Once depleted, your usage will be paused until you manually top up." |
| Auto top-up keeps a $5 floor | PAYG | "With Auto Top Up on, a minimum balance of $5 USD / ₹500 INR is required to ensure service continues in the event of a payment failure. If an Auto Top Up attempt fails, your service will pause until you top up manually." |
| The API refusal | ERR | "quota_exceeded" — "You have insufficient quota to complete the request." |
| Legacy plans without PAYG wait for the reset | RUNOUT | "If you run out of credits on a legacy Starter plan, you'll need to wait until your current billing cycle renews for your credits to reset." |
| Whether a request already running is stopped mid-way when the balance reaches zero | — | Not stated. No page says whether an in-flight generation, or an agent call in progress, is cut off, finished, or allowed to take the balance below zero. (ERR's wording, "insufficient quota to complete the request", suggests a check before the request runs, but the page does not say when the check happens.) |
| Whether the balance can go negative | PAYG | Not stated directly. PAYG says "There is no postpaid billing or debt incurred" and that the balance "can run down to $0". |

## 6. Pay-as-you-go and usage-based billing

| Fact | Source | Quoted words |
|---|---|---|
| What PAYG is | PAYG | "Pay As You Go (PAYG) allows you to prepay for usage without committing to a monthly subscription." "When you activate PAYG, you add a payment method and add funds to your account balance. That balance is drawn down as you use ElevenLabs APIs and products." |
| Who gets it | PAYG | "PAYG Top Ups are available to all self-serve tiers, including free, Starter, Creator, Pro, Scale, and Business." "Enterprise contracts remain on overage-based billing and are not affected by this change." |
| API cheaper than UI | PAYG | "PAYG pricing varies depending on whether you're generating content using the API or the UI. API usage has lower rates than UI usage." |
| Top-up limits | PAYG | "Minimum Top Up: $5 USD / ₹500 INR". "Maximum Top Ups per month: 250". Without 2FA a monthly purchase cap applies: "Free, Starter, Creator \| $100", "Pro \| $200", "Scale \| $600", "Business \| $2,000". |
| Optional spend cap | PAYG (FAQ) | "You can optionally set a monthly spend cap in the Top Up settings. This is off by default." |
| Expiry | PAYG | "PAYG credits expire 12 months after purchase. Any unused credits will be removed from your balance after this period." |
| Auto top-up defaults | PAYG | "Set your Top Up amount … Default is $20 USD / ₹2,000 INR". "Set your low balance threshold … Default is $10 USD / ₹1,000 INR". "Auto Top Up can occasionally be delayed or fail due to payment processing issues." |
| PAYG replaced usage-based billing | PAYG (FAQ) | "Usage based billing was a postpaid mechanism that allowed users to spend beyond their plan limits and be charged later. PAYG replaces this with a prepaid model, where you load funds in advance." |
| Usage-based billing is legacy | UBB | "Usage based billing is a legacy feature, and is not available on new self-serve subscriptions. Enterprise contracts remain on overage-based billing and are not affected by this change." |
| How it charged | UBB; RUNOUT | UBB: "The additional credits are either billed at the end of your billing cycle, or when the outstanding balance exceeds twice your usual subscription payment." RUNOUT: "if your usage based charges exceed twice your monthly subscription fee, we will charge you immediately for the outstanding balance." |
| Its cap | UBB; UBBON | UBB: "To allow for more control over charges, usage based billing has a maximum number of credits that can be used. You can set this threshold yourself". UBBON: "You can either set the number of credits that can be used to Unlimited, or enter your own maximum." |
| Its price | UBBPRICE | "Usage based billing offers a fixed price for each additional 1,000 credits used over your limit. The cost of these credits depends on your plan, and will be displayed when you enable usage based billing for your account, prior to confirmation." The figure itself: not stated on the page. |

## 7. Refunds, failed generations and free regenerations

| Fact | Source | Quoted words |
|---|---|---|
| Refund policy | REFUND; REFUNDHOW | "You are eligible for a refund if a request is filed within 14 days of payment and no credit quota was used in the period for which you are seeking the refund." REFUNDHOW: "please contact Support by emailing … and someone from the team will get back to you shortly." |
| Top-ups are not refundable | PAYG (FAQ) | "Are Top Ups refundable? No. All Top Up purchases are non-refundable." |
| Charged per generation, not per download | QUOTA; PREVIEW; PRICE | QUOTA: "When you press 'Generate' on the website, you will be deducted credits since the audio needs to be generated in order for you to hear it. This includes if you change the text and then regenerate". PREVIEW: "we do not offer download-based deduction as an alternative to generation-based deduction. There is currently no way to preview generations without deducting quota." PRICE (FAQ): "Credits are charged per generation and not per download." |
| Credits back for a failed generation | — | Not stated. None of the pages read says whether credits are returned when a generation fails or errors. |
| Free regenerations, Text to Speech and Voice Changer | QUOTA | "In the Text to Speech playground, you're eligible for two free generations in the following circumstances:" "You're generating on the website." "The prompt (for Text to Speech) or file (for Voice Changer), voice and model remain the same. You can change the voice setting sliders." "The first generation was made less than two hours ago." "You haven't refreshed or left the page since generating the original audio." |
| Free regenerations shown on the button | QUOTA | "you will see 'Regenerate speech', and the number of free regenerations remaining will be displayed if you hover over the 'Regenerate speech' button". |
| Not through the API | QUOTA; PRICE | QUOTA: "Free regenerations for Text to Speech and Speech to Speech are only available via the website. They are not available in via the API." PRICE (FAQ): "On the website, you're able to get 2 free regenerations within 2 hours if the text, voice, and model stay the same. This does not apply to ElevenAPI or Enterprise workspaces." |
| v3: two outputs, one charge | QUOTA | "This works differently with the v3 model. Each time you click Generate, you'll get two alternative outputs, but you're only charged for one. If you click Generate again, you'll get two new alternatives and you'll be charged again." |
| Studio | QUOTA | "We also offer two free regenerations in Studio, provided:" "You haven't changed the text." "You haven't changed the voice." |
| Dubbing Studio allowance | QUOTA | "In Dubbing Studio, you get an allowance of free credits when creating a dubbing project that you can use to regenerate some of the clips. Once these credits are exhausted, you will be charged credits from your monthly quota for any additional generations." |
| Why previews are not free | PREVIEW | "When you press 'Generate' on the website, you will be deducted credits since the servers need to spin up and the audio needs to be generated." |

---

## Where sources disagree

- **Eleven v3 through the API.** V3: "API generations are discounted". PRICE (FAQ): "Through the
  API, Eleven v4, v3, and Multilingual v2 also cost 1 credit, while Turbo, Flash, and v3
  Conversational models cost 0.5." The two may mean different things (V3 may mean the dollar
  price per character, which PRICEAPI gives as "$0.08 per 1,000 characters"), but neither page
  says so.
- **Free regenerations: "generations" or "regenerations", and Enterprise.** QUOTA's Text to
  Speech section says "two free generations"; its own heading and PRICE say "free regenerations".
  PRICE adds "This does not apply to ElevenAPI or Enterprise workspaces"; QUOTA and PREVIEW
  mention only the API. PREVIEW's conditions leave out "You're generating on the website" as a
  bullet but say the same thing later ("only available in Text to Speech via the website"), and
  it says "You haven't refreshed the page" where QUOTA says "refreshed or left the page".
- **LLM costs for agents.** AGENTS: "passed through separately". PRICEAG: "billed separately from
  call minutes … and are deducted from your credits". Not a contradiction, but AGENTS does not say
  the pass-through comes out of credits.
- **Silence discount.** In AGENTS only; PRICEAG's tables and FAQ do not mention it.

## Not found / not stated

- Whether credits are returned for a failed generation.
- Whether a generation or agent call already in progress is cut off when the balance reaches
  zero, finished at a loss, or allowed to take the balance negative.
- When the "insufficient quota" check runs relative to a request (before, during, or after).
- The per-1,000-credit price of usage-based billing on any plan.
- The credit-to-dollar rate for each plan (PAYG says each plan has its own rate; no page read gives
  the numbers).
