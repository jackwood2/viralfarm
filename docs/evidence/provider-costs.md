# Every way each provider can bill us, and how to read the bill by program

Captured 2026-12-04 by the Source curator. The owner's rule is that ViralFarm absorbs no provider
cost: everything a provider bills for a customer's video comes out of that customer's credits. Our
pricing today covers Anthropic tokens (our own price table), ElevenLabs characters and Modal render
seconds. This file lists every billable dimension each provider's own pages name that our use could
touch, the plan limits that constrain us, how each bill can be read by program (for
`REQ-TECH-78`), and whether each provider publishes documentation meant for programs. Nothing was
signed up for, bought, generated or called with our keys. Every fact gives its source and the words
quoted from it; the date read is given per section (the session crossed midnight: §1 was read
2026-12-04, §2 on 2026-12-04 and 2026-12-05, §3 to §6 on 2026-12-05).

**How the quotes were taken.**

- **Raw downloads** (`curl`, no login) of each provider's own pages: Markdown copies where the
  provider publishes them (Anthropic `…/page.md`, ElevenLabs `…/page.md`, Modal `llms-full.txt`,
  Supabase `…/page.md`, Stripe `…/page.md`, Vercel `…/page.md`), otherwise the HTML page with
  scripts and tags stripped. Quotes are cut from that raw text, so they are verbatim, except that
  Markdown emphasis, link targets and escape backslashes are dropped, and a pricing page that splits
  one sentence across several elements is quoted with the pieces joined in the page's own order.
  `…` marks words left out.
- Where a tool other than a raw download was used (a search engine's result list, or the Supabase
  documentation search tool), the row says so.
- "Not found" means the pages read do not say it; it does not mean the charge cannot exist.

**What the product uses, for reading this file.** An agent on Anthropic's Agent SDK
(`claude-sonnet-5-5`; `claude-haiku-5-5` for a content check; prompt caching; frames sent as images;
web search possibly on); a Modal Sandbox (one GPU, 8 CPU cores, network blocked, a 4.9 GB named
Image built on Modal) renders a vertical video of up to 60 seconds and files (the video, tens of
megabytes; PNG frames) are copied out to our storage; ElevenLabs text to speech with timestamps;
Supabase for Postgres, sign-in and file storage, from which customers stream or download videos;
Stripe for plan payments and credit purchases; a web host (Vercel likely) for the site; an
always-on worker and scheduler (host not chosen).

---

## 1. Anthropic (Claude API)

Read 2026-12-04.

Sources. `PRICE` = [Pricing](https://platform.claude.com/docs/en/about-claude/pricing) (`.md`);
`CACHE` = [Prompt caching](https://platform.claude.com/docs/en/build-with-claude/prompt-caching);
`VISION` = [Vision](https://platform.claude.com/docs/en/build-with-claude/vision);
`RATE` = [Rate limits](https://platform.claude.com/docs/en/api/rate-limits);
`ERR` = [Errors](https://platform.claude.com/docs/en/api/errors);
`UCA` = [Usage and Cost Analytics API](https://platform.claude.com/docs/en/manage-claude/usage-cost-analytics-api);
`UCL` = [Usage and Cost API (legacy)](https://platform.claude.com/docs/en/manage-claude/usage-cost-api);
`PAY` = [How do I pay for my Claude API usage?](https://support.claude.com/en/articles/8977456-how-do-i-pay-for-my-claude-api-usage);
`INV` = [Understanding your Claude API invoices](https://support.claude.com/en/articles/16608069-understanding-your-claude-api-invoices);
`TAX` = [Add or update your paid Claude account's tax or VAT ID](https://support.claude.com/en/articles/9889408-add-or-update-your-paid-claude-account-s-tax-or-vat-id);
`LLMS` = [platform.claude.com/llms.txt](https://platform.claude.com/llms.txt).

### 1.1 Billable dimensions

| Dimension | Unit and price | Source | Quoted words |
|---|---|---|---|
| Input, output, cache tokens: Sonnet 5.5 | per million tokens | PRICE | "Claude Sonnet 5.5 \| $2 / MTok \| $2.50 / MTok \| $4 / MTok \| $0.10 / MTok \| $10 / MTok" (columns: base input, 5m cache writes, 1h cache writes, cache hits and refreshes, output). |
| Same: Haiku 5.5, two prompt-length tiers | per million tokens | PRICE | "Claude Haiku 5.5 (for prompts up to 100,000 tokens) \| $0.10 / MTok \| $0.125 / MTok \| $0.20 / MTok \| $0.01 / MTok \| $0.50 / MTok"; "Claude Haiku 5.5 (for prompts over 100,000 tokens) \| $0.50 / MTok \| $0.625 / MTok \| $1 / MTok \| $0.05 / MTok \| $2.50 / MTok". |
| Long-context surcharge (Haiku 5.5 only) | whole request repriced | PRICE | "A request's prompt length counts all of its input tokens, including cache reads and cache writes. Each request is priced on its own: a request over the threshold pays the higher prices even when part of its prompt is a cache hit". Other 4.6-and-later models: "include the full 1M token context window at standard pricing." |
| Cache writes and reads, lifetimes | multiplier on input | PRICE; CACHE | "5-minute cache write \| 1.25x base input price \| Cache valid for 5 minutes"; "1-hour cache write \| 2x base input price \| Cache valid for 1 hour". "Cache hits and refreshes on Claude Opus 5.5 and Claude Sonnet 5.5 are priced at 0.05x the base input price." CACHE: "The cache is refreshed for no additional cost each time the cached content is used." "The lifetime is measured from the start of the request that writes or reads the cache entry, not from the end of its response." |
| Minimum cacheable length | tokens | CACHE | "512 tokens for … Claude Opus 5.5, Claude Opus 5, Claude Sonnet 5.5, … and Claude Haiku 5.5". "Any requests to cache fewer than this number of tokens are processed without caching, and no error is returned." |
| Images (frames) | billed as input tokens | VISION | "An image, therefore, costs `⌈width / 28⌉ × ⌈height / 28⌉` visual tokens." "High-resolution \| Claude 4.7 and later models \| 2,576 px \| 4,784" (max long edge, max visual tokens). "1000x1000 px (1 megapixel) \| Not resized \| 1,296 \| Not resized \| 1,296". "To estimate cost, multiply the token count by the per-token price of the model". |
| Tool definitions | input tokens | PRICE | "When you use `tools`, the API also automatically includes a special system prompt"; "Claude Sonnet 5.5 \| 286 tokens"; "Claude Haiku 5.5 \| 286 tokens \| 406 tokens". "These token counts are added to your normal input and output tokens". |
| Web search | per search, plus tokens | PRICE | "On the Claude API, web search costs $10 USD per 1,000 searches, plus standard token costs for search-generated content. Search results count as input tokens, both while Claude keeps searching within a turn and in later conversation turns." "Each web search counts as one use, regardless of the number of results returned. A web search that fails with an error is not billed." |
| Web fetch | tokens only | PRICE | "The web fetch tool is available on the Claude API at no additional cost. You only pay standard token costs for the fetched content". |
| Code execution (server tool; we do not use it) | per container-hour | PRICE | "Code execution is free when used with web search or web fetch." Otherwise: "Execution time has a minimum of 5 minutes." "Each organization receives 1,550 free hours of usage per month." "Additional usage beyond 1,550 hours is billed at $0.05 USD per hour, per container." "If files are included in the request, execution time is billed even if the tool is not called". |
| US-only inference | 1.1x on everything | PRICE | "For Claude 4.6 and later models, specifying US-only inference through the `inference_geo` parameter incurs a 1.1x multiplier on all token pricing categories, including input tokens, output tokens, cache writes, and cache reads." "Global routing (the default) uses standard pricing." |
| Fast mode | premium per token | PRICE | Available for "Claude Fable 5.2, Claude Mythos 5.2, Claude Opus 5.5, and Claude Opus 5" only (not Sonnet 5.5 or Haiku 5.5). |
| Batch | 50% off | PRICE | "a 50 percent discount on both input and output tokens"; "Claude Sonnet 5.5 \| $1 / MTok \| $5 / MTok". Not usable for an interactive agent. |
| Priority Tier | commitment fee | UCA | "Requests served under a Priority Tier commitment … contribute zero token cost …; the commitment fee is billed separately and isn't in this data." Price: not found. |
| Failed and interrupted requests | billed or not | PAY | "You're billed only for successful API calls and completed tasks. Failed requests aren't charged. Note: If your client disconnects or times out in the middle of a request that was on track to succeed, that request is still charged." |
| Seat, plan or minimum fee | none | PRICE (FAQ) | "The Claude API has no free tier or self-serve trial, and new accounts don't include free credits." "The minimum purchase is $5 USD." No monthly fee found. |
| Prepaid credits: expiry, refunds | — | PAY | "Credits expire one year from the purchase date, and the expiration date can't be extended." "All credit purchases are non-refundable." "If you run out of credits, you can no longer call the API or use the playground until you add more." |
| Taxes | added to purchases | PAY; TAX | PAY (auto-reload): "you're charged right away to bring your balance up to the target, plus applicable taxes." TAX: "Your billing address determines your tax jurisdiction." Rates: not found. |
| Small invoices | rolled forward | INV | "Invoices below $0.50 aren't charged on their own. The amount rolls forward and appears as an applied balance on your next invoice." |
| Data transfer, storage, logging | — | — | **Not found.** No page read lists a charge for data transfer, request size or logs. Files API storage price: not found on PRICE. |
| Currency | USD | PRICE | "All payments are in USD." |

### 1.2 Limits that constrain us

| Fact | Source | Quoted words |
|---|---|---|
| Monthly spend cap per tier | RATE | "Start \| $500 USD"; "Build \| $1,000 USD"; "Scale \| $200,000 USD". "Once you reach your tier's spend cap, API usage pauses until 00:00 UTC on the first day of the next month, unless you request a higher limit sooner." |
| Lower starting limits | RATE | "New organizations and organizations with limited usage history may start in the Evaluation tier, with limits below the standard limits shown on this page". |
| Start tier rate limits | RATE | "Claude Sonnet 5.5 \| 4,000 \| 2,000,000 \| 400,000"; "Claude Haiku 5.5 \| 4,000 \| 2,000,000 \| 400,000" (requests, input tokens, output tokens per minute). |
| Cache reads do not use the input limit | RATE | "`cache_read_input_tokens` (tokens read from cache) ✗ Do NOT count toward ITPM". |
| Image and request size | VISION | "600 for each request on the API, for all other models" (models with more than a 200k window); "10 MB (base64-encoded) on the Claude API"; request limit "128 MB on the first-party Claude API". |

### 1.3 Reading the bill by program

| Means | Source | Quoted words |
|---|---|---|
| Per request: the response's `usage` | PRICE | Example `usage` holds `input_tokens`, `output_tokens`, `cache_read_input_tokens`, `cache_creation_input_tokens` and `"server_tool_use": { "web_search_requests": 1 }`. |
| Per request: an id | ERR | "Every API response includes a unique `request-id` header." |
| Organisation usage and cost API | UCA | "`GET /v1/organizations/analytics/cost` reports cost in USD." Grouping "by workspace, API key, model, service tier, or the identity that made each request"; "Set `time_bucket_width` to `1m`, `1h`, or `1d`". Cost rows: "`amount` (the cost after discounts and before any credits are applied), `list_amount` (the cost at list prices), `currency` (always `"USD"`), and `requests`. Amounts are decimal strings in cents with six decimal places". `group_by[]=cost_type` gives rows "for `web_search`, `code_execution`, and `session_usage`" beside the token rows. Beta header in the examples: `anthropic-beta: analytics-usage-cost-2026-08-24`. |
| Who may call it | UCA | "The Admin API isn't available to organizations on the claude.ai Team plan, and an individual Claude Console account can't create an Admin API key." An individual account "must first set up an organization". |
| Delay and finality | UCA | "Data typically refreshes within 4 hours of the underlying usage and can take up to 24 hours. Values can change later, and there's no fixed date after which a month's values are final." Ranges: "A request can span at most 31 days"; "with `time_bucket_width=1m` a request can span at most 24 hours". |
| Tie to one request | UCA | **Not possible from the API**: the finest grouping is by API key, workspace, model or actor, per minute; no request-id dimension was found. Per-request figures come only from each response's `usage`. A dedicated API key per purpose (for example, agent versus content check) is the finest tie the API offers. |
| Legacy endpoints | UCL | "`/v1/organizations/usage_report/messages` and `/v1/organizations/cost_report`) is a legacy API … For new integrations, use the Usage and Cost Analytics API". |
| Invoices | INV | Emailed and downloadable under "Invoice history" in the Console. An invoice API: not found. |
| Agent SDK's own cost figure | see `agent-sdk.md` §1 | "client-side estimates, not authoritative billing data". |

### 1.4 Documentation for programs

[llms.txt](https://platform.claude.com/llms.txt) (index of `.md` pages; every docs page has a
`.md` copy). LLMS: "Connect an MCP client to https://platform.claude.com/docs/mcp (Streamable HTTP
transport) to search and read these docs."

---

## 2. ElevenLabs (text to speech)

Read 2026-12-04 and 2026-12-05 (the session crossed midnight; every page was read on one of those
two days). Earlier ElevenLabs evidence is in `elevenlabs-credits.md` (credits, PAYG, refunds) and
`elevenlabs-api.md` (limits, headers, keys); this section adds what those lack and repeats only
what the closing table needs.

Sources. `PRICEAPI` = [elevenlabs.io/pricing/api](https://elevenlabs.io/pricing/api) (HTML, tags
stripped; its plan table is laid out in columns Free/PAYG, Starter, Creator, Pro, Scale, Business);
`CHARLEN` = [How is character length calculated?](https://elevenlabs.io/docs/help-center/account/general/how-is-character-length-calculated);
`CHANGED` = [Have characters changed?](https://elevenlabs.io/docs/help-center/account/general/have-characters-changed);
`BILLING` = [Billing](https://elevenlabs.io/docs/overview/administration/billing);
`TS` = [Create speech with timing](https://elevenlabs.io/docs/api-reference/text-to-speech/convert-with-timestamps);
`WSUSAGE` = [Get workspace usage](https://elevenlabs.io/docs/api-reference/analytics/workspace/usage);
`WSREQ` = [List API requests](https://elevenlabs.io/docs/api-reference/analytics/workspace/requests);
`ANALYTICS` = [Usage analytics](https://elevenlabs.io/docs/overview/administration/usage-analytics);
`EXPORT` = [Can I export usage data for my account?](https://elevenlabs.io/docs/help-center/account/general/can-i-export-usage-data-for-my-account);
`INVOICES` = [Where can I find my invoices?](https://elevenlabs.io/docs/help-center/account/payment-billing/where-can-i-find-my-invoices);
`PAYMENT` = [What kind of payment is accepted?](https://elevenlabs.io/docs/help-center/account/payment-billing/what-kind-of-payment-is-accepted);
`LLMS` = [elevenlabs.io/docs/llms.txt](https://elevenlabs.io/docs/llms.txt);
`CREDITS-EV` / `API-EV` = our files `elevenlabs-credits.md` / `elevenlabs-api.md`.

### 2.1 Billable dimensions

| Dimension | Unit and price | Source | Quoted words |
|---|---|---|---|
| Text to speech characters (the charge we cover) | per 1,000 characters | PRICEAPI (FAQ) | "The Text to Speech API costs $0.08 per 1,000 characters on Eleven v4, v3, and Multilingual v2, and $0.04 on Eleven v4 Turbo, v3 Conversational, and Flash and Turbo models." "Dollar prices are the same on every plan. Self-serve plans deduct credits at a plan-specific rate." |
| What counts as a character | — | CHARLEN | "Every letter, number, punctuation mark, and space in your input text counts toward the total." "Pronunciation dictionaries: Custom pronunciation rules applied to your text can affect the final character count." "Tags: SSML and audio tags count toward the request's character total." |
| Voice multiplier | multiplies credits | CHANGED | "Note that some shared voices in our Voice Library have a custom rate that applies a multiplier to your credit consumption." The multiplier's size: not stated. (WSUSAGE lists `voice_multiplier` as a grouping.) |
| Timestamps | no separate price found | TS | The timed endpoint returns "`alignment` … Timestamp information for each character in the original text". No sentence prices it differently from plain text to speech; whether it costs more: not stated. TS also says "Effects don't change the cost of the request." |
| Plan fee (fixed, monthly) | per month | PRICEAPI (plan table) | "Starter \| $6 \| per month \| , \| first month $1 \| Creator \| $22 \| per month \| , \| first month $11 \| Pro \| $99 \| per month \| Scale \| $299 \| per month \| Business \| $990 \| per month". |
| Characters included in the plan fee (v4, v3, Multilingual v2) | per month | PRICEAPI (plan table, v4 row) | "$0.08 \| ~$0.08/minute \| 10,000 \| ~10 min" (Free/PAYG), "75,000" (Starter), "275,000" (Creator), "1,238,000" (Pro), "3,738,000" (Scale), "12,375,000" (Business). Flash/Turbo rows: "20,000", "150,000", "550,000", "2,475,000", "7,475,000", "24,750,000". |
| Past the included amount | prepaid PAYG, else stopped | PRICEAPI (FAQ); CREDITS-EV §5–6 | "Self-serve plans can buy pay-as-you-go credits, which convert at your plan's rate and expire 12 months after purchase." PAYG: "If your balance hits $0 and Auto Top Up is off (or fails), your service will pause immediately." "Minimum Top Up: $5 USD". |
| Rollover and loss of unused credits | — | BILLING | "Up to two months' worth of unused credits can roll over to the next month." On cancelling: "your account will be transferred onto our free plan, and you will lose any unused credits on your account." |
| Failed or retried requests | — | CREDITS-EV §7 | **Not stated** whether a failed generation is charged. Free regenerations are "only available via the website. They are not available in via the API." So a retry through the API is a new charge. |
| Refunds | — | CREDITS-EV §7 | "All Top Up purchases are non-refundable." Subscription refund only "within 14 days of payment and no credit quota was used". |
| Taxes | excluded from prices | PRICEAPI | "Prices exclude all taxes, levies and duties." Rates: not found. |
| Payment methods | — | PAYMENT | "Credit Card", "Apple Pay", "Google Pay", "UPI (India only)". Card or currency-conversion fees: not found. |
| Concurrency (a limit, not a charge) | per plan | API-EV (HTTSREQ) | Text to speech, models other than Flash: "Starter \| 6 \| 3", "Creator \| 10 \| 5", "Pro \| 20 \| 10" (Flash column, other-models column). |
| Data transfer, storage of generated audio, logs | — | — | **Not found.** No page read charges for downloading audio, for the history of generations, or for logs. |

### 2.2 Reading the bill by program

| Means | Source | Quoted words |
|---|---|---|
| Per request: a cost header | API-EV | A guide's code comment: "'character-cost'," "which shows the cost of the generation in characters." The API reference documents it only on sound effects; on the timed text-to-speech endpoint a cost header is "Not stated". |
| Per request: `request-id` and history | API-EV | History records carry "`character_count_change_from`", "`character_count_change_to`" and "`request_id`". |
| Usage over time, by program | WSUSAGE | "`POST https://api.elevenlabs.io/v1/workspace/analytics/query/usage-by-product-over-time`" — "Returns credit usage broken down by product type over time, for workspaces billed in credits." "`interval_seconds` (integer, optional, default: 60) — Bucket size in seconds." Group-by values include "`model`, `voice_id`, … `hashed_xi_api_key`, … `voice_multiplier`". Units include "`credits`, `usd`". |
| Request log, by program | WSREQ | "`POST https://api.elevenlabs.io/v1/workspace/analytics/requests`" — "Returns a list of API requests. Supports filtering by time range, column filters, and search terms." Its columns are returned at run time ("a tabular structure with columns, column_types, column_units, and rows"); which columns (request id, credits per request) it holds: **not stated** on the page. |
| Enterprise variant | ANALYTICS | "use `POST /v1/workspace/analytics/usage` for enterprise workspaces, or Get workspace usage … for self-serve workspaces." |
| Balance | API-EV | `GET /v1/user/subscription`: "`character_count` … The number of characters used by the user." |
| CSV export (by hand) | EXPORT | "Usage analytics lets you export the data from your current view as a CSV file." |
| Invoices | INVOICES | "We email copies of your invoices and receipts to your account email address." Downloadable as PDF from the Subscription page. An invoice API: not found. |
| Delay before usage appears | — | Not stated. |

### 2.3 Documentation for programs

LLMS: "This file is an index of indexes." "For clean Markdown of any page, append `.md` to the page
URL". A documentation MCP server: not found in the index.

---

## 3. Modal (the job container)

Read 2026-12-05. Earlier Modal evidence is `modal-sandboxes.md` (Sandbox controls, JS SDK, prices
read 2026-12-04); the figures below were re-read and match it.

Sources. `PRICE` = [modal.com/pricing](https://modal.com/pricing) (HTML, tags stripped; each price
is the page's own "$0.000150 / sec"-style string, with the label beside it). All other sources are
sections of [llms-full.txt](https://modal.com/llms-full.txt), Modal's single-file copy of its
docs, named by the guide page Modal links for them: `BILLING` =
[Billing](https://modal.com/docs/guide/billing); `EGRESS` =
[Network egress billing](https://modal.com/docs/guide/network-egress-billing); `BUDGETS` =
[Budgets](https://modal.com/docs/guide/budgets); `SBRES` =
[Sandbox resources and pricing](https://modal.com/docs/guide/sandbox-resources); `RES` =
[Resources](https://modal.com/docs/guide/resources); `PREEMPT` =
[Preemption](https://modal.com/docs/guide/preemption); `VOLUMES` =
[Volumes](https://modal.com/docs/guide/volumes); `COLD` =
[Cold start performance](https://modal.com/docs/guide/cold-start); `RESTRICT` =
[Restricted Functions](https://modal.com/docs/guide/restricted-access); `FUNCREF` = the
`@app.function` reference; `SECURITY` = [Security](https://modal.com/docs/guide/security);
`SANDBOXES` = [Sandboxes](https://modal.com/docs/guide/sandboxes); `STATS` = the
`App.sandboxes.stats` reference; `ENVBILL` = the `Environment.billing` reference; `JSGO` =
[JS and Go SDKs](https://modal.com/docs/guide/sdk-javascript-go); `IMAGES` =
[Using existing images](https://modal.com/docs/guide/existing-images).

### 3.1 Billable dimensions

| Dimension | Unit and price | Source | Quoted words |
|---|---|---|---|
| GPU time | per second, by card | PRICE | "Nvidia B300 \| $0.002497 / sec", "Nvidia B200 \| $0.002081", "Nvidia H200 SXM \| $0.001386", "Nvidia H100 SXM5 \| $0.001192", "Nvidia RTX PRO 6000 \| $0.000942", "Nvidia A100, 80 GB \| $0.000747", "Nvidia A100, 40 GB \| $0.000608", "Nvidia L40S \| $0.000553", "Nvidia A10 \| $0.000275", "Nvidia L4 \| $0.000206", "Nvidia T4 \| $0.000150" (per second). |
| CPU, Function (list) rate | per physical core per second | PRICE | "CPU \| $0.0000131 / core / sec \| Physical core (2 vCPU equivalent) \| *minimum of 0.125 cores per container". |
| Memory, Function (list) rate | per GiB per second | PRICE | "Memory \| $0.00000222 / GiB / sec \| *minimum of 128 MiB per container". |
| CPU and memory, Sandbox rate | 3x list | PRICE | "Sandboxes are billed at non-preemptible rates of 3x list price." "CPU (non-preemptible) \| Physical core (2 vCPU equivalent) \| $0.00003942 / core / sec"; "Memory (non-preemptible) \| $0.00000667 / GiB / sec"; "GPU \| See standard pricing". (For GPU Sandboxes see §3.4.) |
| Billed on request or use | — | PRICE (FAQ); RES | "You'll be charged based on whichever is higher: the amount you request or the amount you actually use." RES: "Disk requests are billed by increasing the memory request at a 20:1 ratio." |
| Load time and idle time | billed | PRICE (FAQ) | "Modal bills you during application load time and during the time your container is processing inputs. By default, we keep containers alive for 60 seconds after the last inputs before we shut them down, which we also bill for. However, this timeout length is configurable." (This FAQ is about Functions; a Sandbox is billed until it is terminated or times out: SANDBOXES, `modal-sandboxes.md` §2.) |
| Network egress | per GiB past an allowance | EGRESS; PRICE | "Starting October 1, 2026, Modal charges for network egress. Network egress is outbound network traffic measured from your Modal tasks. This includes traffic sent through a container's network interface, private network traffic sent directly to other Modal containers, and uploads through Cloud Bucket Mounts." Table: "Starter \| 1 TiB \| $0.04 per GiB"; "Team \| 10 TiB \| $0.04 per GiB"; "Enterprise \| 100 TiB \| $0.04 per GiB". "The allowance applies once to total egress across the entire Workspace." PRICE: "Network Egress \| $0.04 / GiB \| *See plan for included usage / mo". |
| Ingress | not charged | EGRESS | "Because downloads are ingress, this does not by itself reduce metered egress." No price for ingress is listed. |
| Files copied out of a Sandbox by the SDK | — | — | **Not found.** No page says whether `copyToLocal`/`readBytes` (which run through an `exec` inside the box, see `modal-sandboxes.md` §3) are measured as egress. With `blockNetwork: true` the container's network interface sends nothing, but the pages do not say how the file API's bytes are metered. |
| Volumes | per GiB-month | PRICE; VOLUMES | "Volumes \| $0.09 / GiB / mo \| *includes 1 TiB / mo free". VOLUMES: "We calculate usage by snapshotting your total storage once a day. When you delete data, you may still be billed for that storage for up to four days". |
| Image storage (our 4.9 GB named Image) | — | PRICE | Plan table: "Custom images \| Unlimited". **No storage price for Images was found.** |
| Image builds | billed as compute | — | No page prices a build. Our own measurement (`docs/research/modal-probe-2026-12-04.md`) found a build on the bill as CPU, memory and egress. |
| Region pinning | multiplier | PRICE | "Region selection \| 1.15 - 1.75x base prices". |
| Plan fee and included credit | per month | PRICE | "Starter: $0 + compute / month"; "$30 / month free credits"; "Team: $250 + compute / month"; "$100 / month free credits". "Included usage applies to compute: Functions and Sandboxes, billed by the second for CPU, memory, and GPU time." |
| Seats | per plan | PRICE | "Number of seats \| Up to 3 \| Unlimited". |
| Logs and metrics | included | PRICE | "Log retention \| 1 day \| 30 days \| Custom"; "Real-time metrics \| Included". No log charge found. |
| Billing schedule | monthly plus thresholds | BILLING | "All Workspaces are billed monthly." "In addition to monthly billing, you will be auto-charged for incremental usage the first time you exceed certain thresholds." |
| Taxes, card and currency fees | — | — | **Not found** in llms-full.txt or on PRICE. BILLING: payment details are on "a Stripe-hosted page". |
| Spend caps | stop | BUDGETS | "When the spend limit is reached, Modal stops workloads that would incur additional out-of-pocket charges." "The maximum budget you can set depends on prior successful charges for the Workspace." |

### 3.2 Plan limits

| Fact | Source | Quoted words |
|---|---|---|
| **Owner's fact 1: 250 containers, 10 GPUs at once (Starter): confirmed** | PRICE | Starter card: "250 containers + 10 GPU concurrency". Table: "Containers \| 250 \| 10,000 \| Custom"; "GPU concurrency \| 10 \| 50 \| Custom". Team card: "10,000 containers + 50 GPU concurrency". |
| **Owner's fact 2: about 4 cents per GB past a free amount: confirmed, with exact units** | EGRESS; PRICE | "$0.04 per GiB" (a GiB, 1,073,741,824 bytes) past "1 TiB" a billing cycle on Starter, "10 TiB" on Team. Charged "Starting October 1, 2026". |
| Deployed apps, crons | PRICE | "Deployed apps \| 200 \| 1000"; "Cron jobs \| 5 deployed crons \| Unlimited". |
| Card required | BILLING | "Note that you must have a payment method on file in order to use Modal." |

### 3.3 Reading the bill by program

| Means | Source | Quoted words |
|---|---|---|
| Per Sandbox (by tag), any plan as far as the page says | SBRES; STATS | "use `App.sandboxes.stats()` to query costs over a time range, grouped by the values of Sandbox tags". JS: `app.sandboxes.stats({ since, groupByTags: [...] })`. "Each group has a total cost in USD and a breakdown by billed resource, such as `CPU`, `Memory`, and GPU type." "`since`, and `until` if you pass it, must be on a UTC hour boundary, and a query can span at most 7 days." "Costs don't account for credits or reservations, so your invoice may be lower." No plan restriction is stated for this API. Tagging each Sandbox with our job id makes the figure per job. Whether egress appears in `cost_by_resource`: not stated (listed resources: "`CPU`, `Memory`, and GPU types"). |
| Workspace and Environment reports | BILLING; ENVBILL | "We also offer programmatic APIs for exporting billing reports to Workspaces at the Team and Enterprise plan levels. Use the APIs in `Workspace.billing` or the `modal billing` CLI". `report(self, *, start, end=None, resolution="d", tag_names=None)`: "Resolution, e.g. "d" for daily or "h" for hourly." "Cost is further broken down by the resource type that generated it (e.g. CPU, Memory, specific GPU usage)." **On Starter, the billing-report API is not offered** by that sentence (our probe nonetheless ran `modal billing summary` on its account; see `modal-probe-2026-12-04.md`). |
| Before credits | BILLING | "the granular billing reports generated by these interfaces show a cost breakdown before factoring in credits, reservations, or the network egress allowance, so the total invoiced cost may be less". |
| Delay | BILLING | "In most cases, billing data will be available in the database that the API queries within minutes, although there may be collection delays. If completeness is important for your use case, we recommend leaving a buffer after the end of the query interval." |
| Egress | EGRESS | "`modal billing summary`: Workspace spend, including egress and the allowance"; "`modal billing report --for "this month" --show-resources`: egress cost per App"; "`modal billing rates`: your plan's egress rate". OpenTelemetry and Datadog "export `modal.network.egress.bytes` and `modal.network.ingress.bytes` per container, from the same counters used for billing." |
| Invoices | BILLING | "click on "View invoices" in the Usage & Billing section of Settings." An invoice API: not found. |

### 3.4 Sandbox or Function for the render

Added at the owner's request: Sandboxes cost about 3x Functions for CPU and memory. Which is meant
for hostile code (our film code is written by an AI agent from a customer's text), and what each
costs.

**(1) Rates.**

| Resource | Function | Sandbox | Source and quoted words |
|---|---|---|---|
| CPU, per physical core per second | $0.0000131 | $0.00003942 | PRICE: "CPU \| $0.0000131 / core / sec"; "CPU (non-preemptible) \| $0.00003942 / core / sec". |
| Memory, per GiB per second | $0.00000222 | $0.00000667 | PRICE: "Memory \| $0.00000222 / GiB / sec"; "Memory (non-preemptible) \| $0.00000667 / GiB / sec". |
| GPU, per second | same list | same list | PRICE, Sandbox section: "GPU \| See standard pricing". The 3x is not applied to the GPU: PRICE (FAQ) "a 3x multiplier is applied to the CPU and Memory list price for non-preemptible resources". GPU list prices are in §3.1 (T4 "$0.000150", L4 "$0.000206", A10 "$0.000275", …). |
| Function made non-preemptible | 3x CPU and memory | — | PREEMPT: "a 3x multiplier will be applied to the list price for CPU and Memory usage when `nonpreemptible` is set to `True`." "The `nonpreemptible` parameter is not supported for GPU Functions." |
| **CPU and memory inside a GPU Sandbox** | — | **not stated outright; the pages point both ways** | For list rate: PRICE (FAQ) "Modal Functions are subject to preemption by default …. CPU Sandboxes, on the other hand, are not subject to preemption. On Modal, a 3x multiplier is applied to the CPU and Memory list price for non-preemptible resources." and PREEMPT "Modal Sandboxes are not subject to preemption, except in the case where a `gpu` requirement is specified." SBRES: "Unlike CPU Sandboxes, GPU Sandboxes are subject to preemption." For 3x: PRICE "Sandboxes are billed at non-preemptible rates of 3x list price" (no exception written). **Our bill-based inference (`modal-probe-2026-12-04.md`) that GPU Sandboxes paid list rates for CPU and memory is consistent with the FAQ's reasoning and with the preemption pages, and contradicted by no page; but no page states it in so many words.** |

**(2) What each gives for hostile code.**

| Need | Function | Sandbox | Source and quoted words |
|---|---|---|---|
| Isolation technology | "gVisor or microVMs" platform-wide; which one a Function gets: **not stated** | gVisor (default) or VM, chosen per Sandbox; **GPU Sandboxes gVisor only** | SECURITY: "Each container runs in its own sandbox, isolated from the host, using primitives like gVisor or microVMs." SBRES: "GPU Sandboxes are only supported with `runtime="gvisor"`." |
| Access to our Modal workspace | blocked only with `restrict_modal_access=True` | blocked by default | RESTRICT: "When `restrict_modal_access` is enabled, the Function cannot - access Modal resources (Queues, Dicts, etc.) - call other Functions - access Modal's internal APIs". `modal-sandboxes.md` §2: Sandboxes "are not authorized to access other resources in your Modal workspace the way that Modal Functions are by default." |
| Network blocked | yes, `block_network=True` | yes, `blockNetwork: true`, plus domain/CIDR allow-lists | FUNCREF: "`block_network` … Whether to block network access." Domain or CIDR policies for Functions: **not found**. |
| Network blocked **together with a GPU** | **not stated** either way | yes (our probe ran it: `modal-probe-2026-12-04.md`) | No page says `block_network` is refused with `gpu`; no page says it is allowed. |
| One job per container | `single_use_containers=True` | one Sandbox per job by construction | RESTRICT: "Use `single_use_containers=True` to ensure each container only handles one request. Containers that get reused could cause information leakage between users." |
| Unpickling hostile output | must set `allow_pickle=False` | not applicable (bytes and files) | RESTRICT: "unpickling the output of untrusted code can run that code in the caller's process. Set `allow_pickle=False`". Then "Arguments and return values must then be basic types". |
| Our source visible to the code | yes | no (only the image) | RESTRICT: "A restricted Modal Function will have read access to its source files in the container". |
| CPU and memory limits | yes | yes | FUNCREF: `cpu` "pass (request, limit) to additionally specify a hard limit"; `memory` "pass (request, limit) to additionally specify a hard limit in MiB." Sandbox: `cpuLimit`, `memoryLimitMiB` (`modal-sandboxes.md` §2). |
| Lifetime | 1 s to 24 h per input | up to 24 h | PREEMPT/Timeouts: "default execution timeout of 300 seconds (5 minutes), but users may specify timeout durations between 1 second and 24 hours." Sandboxes: "a `timeout` of up to 24 hours" (`modal-sandboxes.md` §2). |
| Non-root user | no | no | IMAGES: "Modal containers always run as root (uid 0)." Applies to both. |
| Image from a Dockerfile | yes (Python `Image.from_dockerfile`); a Function's image "needs to have `python` and `pip` installed" | yes (named Image, any language image) | `modal-sandboxes.md` §1 and §9. |
| Files in and out | call arguments and return values (basic types if `allow_pickle=False`), or a Volume | per-file filesystem API, `exec` streams | RESTRICT (above); `modal-sandboxes.md` §3. |
| Concurrency and GPUs at once | same workspace limits | same | PRICE: "250 containers + 10 GPU concurrency" (Starter) covers both; no separate Sandbox or Function limit found. |
| Cold start and idle billing | billed during load; idle kept 60 s by default and billed (`scaledown_window`); `min_containers` keeps warm containers, billed | billed from create to terminate or timeout | PRICE (FAQ) on load and the 60 s; COLD: "you will be billed for any resources used while the container is idle (e.g., GPU reservation or residual memory occupancy)." FUNCREF: "`min_containers` … Minimum number of containers to keep warm, even when Function is idle." |
| Preemption | yes by default; restarted on the same input; GPU Functions cannot opt out | CPU Sandboxes no; **GPU Sandboxes yes** | PREEMPT: "If a preemption event interrupts a running Function, Modal will gracefully terminate the Function and restart it on the same input." "Modal Sandboxes are not subject to preemption, except in the case where a `gpu` requirement is specified." |

**(3) From TypeScript.** JSGO: "defining Modal Functions will likely remain exclusive to Python."
A deployed Function can be called from the `modal` npm package: `const f = await
modal.functions.fromName("my-app", "f"); result = await f.remote();` (llms-full.txt example). So
the Function itself (decorator, image, limits) must be written in Python and deployed with
Modal's Python CLI; the call can be TypeScript. Sandboxes are created entirely from TypeScript.

**(4) What Modal says is meant for untrusted code.** RESTRICT: "Modal provides two primitives for
running untrusted code: Restricted Functions and Sandboxes." "Sandboxes provide a process
interface, while Restricted Functions provide a function-calling interface." Table: Restricted
Function "Stateless", "Function-like", "Quick, isolated code execution"; Sandbox "Stateful",
"Container-like", "Interactive development, long-running sessions". SECURITY (shared
responsibility): "Provides isolation primitives for running untrusted code through Restricted
Functions and Sandboxes." / "Run untrusted code, such as LLM-generated or end-user-submitted code,
using those primitives and with guardrails such as egress restrictions, resource limits, and
timeouts." PRICE (product menu): "Sandboxes \| Isolated environments for coding agents, RL
rollouts, and untrusted code". So Modal names both; neither is said to be the only safe choice.

### 3.5 Documentation for programs

[llms.txt](https://modal.com/llms.txt) (index) and
[llms-full.txt](https://modal.com/llms-full.txt) (all guides, reference and examples in one
file). A documentation MCP server: not found in either.

---

## 4. Supabase (database, sign-in, file storage, video delivery)

Read 2026-12-05. Earlier Supabase evidence is `supabase.md` (§11 has the plan cards).

Sources. `PRICE` = [supabase.com/pricing](https://supabase.com/pricing) (HTML, tags stripped; the
comparison table is read in column order Free, Pro, Team, Enterprise); `EGRESS` =
[Manage Egress usage](https://supabase.com/docs/guides/platform/manage-your-usage/egress) (`.md`,
and the same text through the read-only `search_docs` tool); `STSIZE` =
[Manage Storage size usage](https://supabase.com/docs/guides/platform/manage-your-usage/storage-size);
`COST` = [Control your costs](https://supabase.com/docs/guides/platform/cost-control);
`FAQ` = [Billing FAQ](https://supabase.com/docs/guides/platform/billing-faq);
`BW` = [Bandwidth & Storage Egress](https://supabase.com/docs/guides/storage/serving/bandwidth);
`AGENTS` = [Automate with agents: usage](https://supabase.com/docs/guides/observability/automate-with-agents/usage);
`MGMT` = the Management API's published OpenAPI document,
[api.supabase.com/api/v1-json](https://api.supabase.com/api/v1-json) (paths listed by program);
`LLMS` = [supabase.com/docs/llms.txt](https://supabase.com/docs/llms.txt).

### 4.1 Billable dimensions (Pro plan unless stated)

| Dimension | Unit and price | Source | Quoted words |
|---|---|---|---|
| Plan fee | per month, up front | PRICE; FAQ | "Pro … From $ 25 / month"; "First project included. Additional from $10/mo." FAQ: "The subscription plan fee is charged upfront, whereas usage-charges, including compute, are charged in arrears". |
| Compute (the Postgres server) | per hour by size | PRICE; FAQ | "Compute instances are billed hourly"; "Paid Plans come with $10 /month in compute credits to cover one Micro instance". Sizes: "$10 … Shared compute … 1 GB", "$15 … 2 GB", "$60 … 4 GB", "$110 … 8 GB" (per month). FAQ: "Additional projects start at ~$10 a month (billed hourly)." |
| **Uncached egress** (database, auth, storage downloads, functions, realtime, log drains) | per GB past 250 GB | EGRESS | "You are charged for the network data transmitted out of the system to a connected client. Egress is incurred by all services - Database, Auth, Storage, Edge Functions, Realtime and Log Drains." Storage egress: "Data sent from Supabase Storage to the client when retrieving assets. This includes actions like downloading files". "$0.09 per GB per month for uncached egress". "Pro \| 250 GB / 250 GB \| $0.09 per GB / $0.03 per GB". |
| **Cached egress** (served from the CDN) | per GB past 250 GB | EGRESS | "Cached and uncached egress have independent quotas and independent pricing. Cached egress is egress that is served from our CDN via cache hits." "$0.03 per GB per month for cached egress". |
| Ingress (our worker uploading the video) | — | EGRESS | Charged is data "transmitted out of the system to a connected client". **No charge for uploads was found; no sentence says ingress is free either.** |
| **File storage size** | per GB-hour past 100 GB | STSIZE | "You are charged for the total size of all assets in your buckets." "Storage size is charged by Gigabyte-Hours (GB-Hrs)." "$0.00002919 per GB-Hr ($0.0213 per GB per month)." "Pro \| 100 \| $0.0213 \| 74,400 \| $0.00002919". "your Storage size for quota and billing is effectively the average across the billing period, not the live size." |
| Database disk | per GB past 8 GB | PRICE | "8 GB disk size per project then $0.125 per GB". |
| Monthly active users (sign-in) | per user past 100,000 | PRICE | "100,000 monthly active users then $0.00325 per MAU". |
| Image transformations (not planned) | per 1,000 origin images | PRICE | "100 origin images included then $5 per 1000 origin images". |
| Realtime (if used for job status) | connections, messages | PRICE | "500 included then $10 per 1000" (peak connections); "5 Million included then $2.50 per Million" (messages). |
| Edge Functions (if used) | per million invocations | PRICE | "2 Million included then $2 per 1 Million". |
| Logs | per GB ingested | PRICE | "Log Ingestion … 20 GB included then $0.50 per GB"; "Log Query … Log Ingestion Usage x 100"; "Log retention (API & Database) \| 1 day \| 7 days \| 28 days"; "Log Drain … $60 per drain per month + $0.20 per million events + $0.09 per GB egress". |
| Add-ons (opt-in) | per month | PRICE | "Point in time recovery … $100 per month per 7 days retention"; "Branching … $0.01344 per branch, per hour"; "Custom Domains … $10 per domain per month per project add on"; "Spend Cap … Flat fee $10/month" (the page lists this beside the spend cap; its exact subject is not clear from the stripped text). |
| Upload size limit | — | PRICE | "Max file upload size \| 50 MB \| 500 GB" (Free, Pro). |
| Taxes | by billing address | PRICE (FAQ) | "Supabase applies sales tax, VAT, GST, and other indirect taxes where required by law, based on your billing address." |
| Currency | USD | FAQ | "All our invoices are issued in USD, but you can pay in any currency so long as the credit card provider allows charging in USD after conversion." "We accept credit card payments only." |
| Refunds | as credits | FAQ | "We can transfer the amount as credits to another organization of your choice." |
| Paused projects | free | FAQ | "No, we do not charge for paused projects." |

### 4.2 Past the allowance: billed or stopped

| Fact | Source | Quoted words |
|---|---|---|
| Spend cap on by default (Pro) | PRICE; COST | "Spend caps are on by default on the Pro Plan." COST: "After exceeding the quota for a usage item, further usage of that item is disallowed until the next billing cycle. You don't get charged for over-usage but your services will be restricted according to our Fair Use Policy if you consistently exceed the quota." "only certain usage items are covered by the Spend Cap." "Usage items that are predictable and explicitly opted into by the user are excluded." |
| Cap off | COST | "Any additional usage will be charged based on the item's cost per unit". |
| What restriction means | FAQ | "Responding with a 402 status code for all API requests". "Restrictions due to usage limits are lifted once your quota refills at the start of the next billing cycle." |
| Egress restriction | EGRESS | "If your organization is restricted for egress, the restriction clears at the start of the next billing cycle, or immediately if you upgrade your plan or disable your Spend Cap." |
| Overdue invoice | FAQ | "When an invoice becomes overdue, we will pause your projects and downgrade your organization to the Free Plan." |

### 4.3 Reading the bill by program

| Means | Source | Quoted words |
|---|---|---|
| Usage page and invoice (by hand) | EGRESS; FAQ | "You can view Egress usage on the organization's usage page." "Usage is shown as "Egress GB" and "Cached Egress GB" on your invoice." Invoices: "organization's invoices page". |
| Management API | MGMT | The published paths include `GET /v1/projects/{ref}/analytics/endpoints/usage.api-counts` ("Gets project's usage api counts"), `usage.api-requests-count`, `functions.combined-stats`, `metrics`, logs, and `billing/addons`. **No path for egress bytes, storage GB-hours, invoices or billed amounts was found.** |
| Logs | BW; EGRESS | BW gives a log query counting storage GET requests per file ("`num_requests`", cached or not). EGRESS: "These logs currently do not include response byte data. That data will be available in the future too." So a download cannot be tied to its bytes by program from the logs today. |
| Request counts are not bills | AGENTS | "Request counts do not establish billing totals." |
| Our own record | — | (Inference, not a Supabase statement.) Each video's size times the number of times it is served is the only per-customer egress figure we can build; Supabase's org total is visible only on the usage page and invoice. |

### 4.4 Documentation for programs

LLMS ("Note for AI agents: For other pages, see llms.txt"); full text at
[supabase.com/llms-full.txt](https://supabase.com/llms-full.txt) (named in the docs index); every
guide has a `.md` copy. Supabase runs an MCP server
([Supabase MCP](https://supabase.com/docs/guides/ai-tools/mcp), named by AGENTS: "project-scoped
Supabase MCP"), whose `search_docs` tool searches the documentation (used read-only for this file).

---

## 5. Stripe (plan payments and credit purchases)

Read 2026-12-05. **Stripe's prices depend on the country of the Stripe account**, which no file in
the repo states. `stripe.com/pricing` answers by the reader's location; the United States page was
read by requesting [stripe.com/us/pricing](https://stripe.com/us/pricing) (it sets a country
cookie and redirects), and the UK page is what the plain address served. Both are quoted; use the
one matching the account. Prices on the US page are in US dollars, on the UK page in pounds and
pence.

Sources. `US` = [stripe.com/us/pricing](https://stripe.com/us/pricing); `UK` =
[stripe.com/gb/pricing](https://stripe.com/gb/pricing) (both HTML, tags stripped); `REFUNDS` =
[Refund and cancel payments](https://docs.stripe.com/refunds) (`.md`); `DISPUTES` =
[How disputes work](https://docs.stripe.com/disputes/how-disputes-work); `INVPRICE` =
[Stripe Invoicing pricing](https://support.stripe.com/questions/stripe-invoicing-pricing) (read
through WebFetch's summarising step, so the quotes are as close as that tool allows; the page is
drawn by script and a raw download held no text); `BT` =
[The Balance Transaction object](https://docs.stripe.com/api/balance_transactions/object);
`REPORTS` = [How the Reports API works](https://docs.stripe.com/reports/api); `MCP` =
[Model Context Protocol](https://docs.stripe.com/mcp); `LLMS` =
[docs.stripe.com/llms.txt](https://docs.stripe.com/llms.txt).

### 5.1 Billable dimensions

| Dimension | US page | UK page | Quoted words |
|---|---|---|---|
| Card payment, domestic | 2.9% + 30¢ | 1.5% + 20p standard, 2.8% + 20p premium | US: "2.9% + 30¢ \| per successful transaction for domestic cards". UK: "1.5% + 20p \| for \| standard UK cards \| 2.8% + 20p \| for \| premium UK cards". |
| Card entered by hand | +0.5% | — | US: "+ \| 0.5% \| for \| manually entered cards". |
| International card | +1.5% | 2.5% + 20p (EEA), 3.15% + 20p (other) | US: "+ \| 1.5% \| for international cards". UK: "2.5% + 20p \| for European Economic Area cards"; "3.15% + 20p \| for international cards". |
| Currency conversion | +1% | +2% | US: "+ \| 1% \| if \| currency conversion \| is required". UK: "+ \| 2% \| if currency conversion is required". |
| Subscriptions (our $19 plan) | 0.7% of Billing volume | 0.7% | US/UK: "Pay as you go \| Pay for what you use. No recurring fees. … \| 0.7% \| of Billing volume \| Includes Billing transactions processed on and off Stripe. Excludes one-off invoices." INVPRICE: "Subscription invoices are covered by Stripe Billing." "That subscription's invoices are covered by Stripe Billing, so Billing fees apply in addition to payment processing fees." |
| One-off credit purchases through Checkout | card fee only | card fee only | No Billing fee is stated for a one-time Checkout payment (Billing volume "Excludes one-off invoices"). An automatic receipt-invoice after a one-time purchase: US "Post-payment invoices … 0.4% … per paid invoice" (Invoicing Starter); whether Checkout turns that on by default: not stated. |
| Tax calculation (if Stripe Tax is used) | 0.5% or $0.50 per transaction | — | US: "Tax Basic … No-code integration \| 0.5% \| per transaction, where you're registered to collect taxes"; "API integration \| $0.50 \| per transaction, where you're registered to collect taxes". |
| Merchant of record (if Managed Payments is used) | +3.5% | — | US: "3.5% \| per successful Managed Payments transaction in addition to Payments fees". |
| Adaptive Pricing (local currency shown to the buyer) | paid by the buyer | — | US: "Customers will be presented a conversion fee starting at \| 2%". |
| Failed payments | none | none | US: card fees are "per successful transaction". |
| **Refunds: fees not returned** | — | — | REFUNDS: "You can cancel a payment before it's completed at no cost. Or you can refund all or part of a payment after it succeeds, which might incur a fee. Stripe's processing fees from the original transaction aren't returned." Exception: "Some refunds—those issued shortly after the original charge—appear in the form of a reversal (A reversal is the cancellation of a transaction. Stripe doesn't withhold any fees for payment reversals)". |
| Disputes (chargebacks) | $15 received, $15 countered | £20 received, £20 countered | US: "Dispute received fee \| $15.00 \| for each dispute you receive. \| In rare cases, network fees also apply."; "Dispute countered fee \| $15.00 \| … You get this fee back for won disputes. You don't get this fee back for lost disputes."; "Dispute appealed fee \| $15.00 \| … You don't get this fee back, even if you win." "Smart Disputes fee \| 30% \| of the disputed amount for each dispute you win." DISPUTES: "For businesses outside Mexico, the dispute received fee is non-refundable." |
| Payouts | free on the standard schedule | — | US: "pay out your funds on our standard schedule for free." Instant: "1.5% \| of Instant Payouts volume \| Minimum fee of 50¢". |
| Fraud screening | included | included | US: "Get AI-powered fraud protection for card payments with Radar Lite." (listed with what standard pricing includes). |
| 3D Secure | included | — | US: "Included \| with Payments \| Included at no additional charge for businesses on standard payments pricing". |
| Monthly or seat fee | none on pay-as-you-go | — | US (Billing): "Pay as you go \| … No recurring fees." |
| VAT or sales tax on Stripe's own fees | — | — | **Not found** on the pages read. |

### 5.2 Reading the fees by program

| Means | Source | Quoted words |
|---|---|---|
| Per payment: the balance transaction | BT | "`fee` (integer) Fees (in the smallest currency unit) paid for this transaction." "`fee_details` (array of objects) Detailed breakdown of fees". "`net` … You can calculate the net impact of a transaction on a balance by `amount` - `fee`". "`exchange_rate` … The exchange rate used for this transaction, if applicable." Types include "`stripe_fee`", "`stripe_fx_fee`", "`tax_fee`". Each charge, refund and dispute has its own balance transaction, so every fee ties to one of our payments. |
| Billing (0.7%) fee | — | How the Billing fee appears (per invoice or as a monthly `stripe_fee` line) was **not found** on the pages read. |
| Reports | REPORTS | "The financial reports in the Dashboard provide downloadable reports in CSV format for a variety of accounting and reconciliation tasks. These reports are also available through the Reports API." Report types include "Balance", "Payout reconciliation", "Fees". |
| Delay | — | A balance transaction exists when the charge succeeds; `available_on` is "The date that the transaction's net funds become available". Report delay: not read. |

### 5.3 Documentation for programs

LLMS (`docs.stripe.com/llms.txt`; every page has a `.md` copy). MCP: "The Stripe Model Context
Protocol (MCP) server provides tools that AI agents can use to interact with the Stripe API and
search the Stripe knowledge base, including documentation and support articles."

---

## 6. Vercel (the web site; the likely host)

Read 2026-12-05. The always-on worker and scheduler need a host not yet chosen; Vercel's own limits
on that are quoted below.

Sources. `PRICE` = [vercel.com/pricing](https://vercel.com/pricing), read twice: the Markdown copy
[pricing.md](https://vercel.com/pricing.md) and the HTML page (tags stripped), which differ in one
place (see 6.1); `PRO` = [Pro plan](https://vercel.com/docs/plans/pro-plan); `HOBBY` =
[Hobby plan](https://vercel.com/docs/plans/hobby); `TERMS` =
[Terms of Service](https://vercel.com/legal/terms) (HTML, tags stripped); `FLAT` =
[Flat Rate CDN](https://vercel.com/docs/pricing/flat-rate-cdn); `LIMITS` =
[Limits](https://vercel.com/docs/limits); `SPEND` =
[Spend Management](https://vercel.com/docs/spend-management); `CLIUSAGE` =
[vercel billing usage](https://vercel.com/docs/cli/usage); `FOCUS` =
[List FOCUS billing charges](https://vercel.com/docs/rest-api/billing/list-focus-billing-charges);
`LLMS` = [vercel.com/llms.txt](https://vercel.com/llms.txt). All `.md` copies.

### 6.1 Billable dimensions

| Dimension | Unit and price | Source | Quoted words |
|---|---|---|---|
| Plan, commercial use | Pro needed | TERMS; PRICE | TERMS: "You shall only use the Services under a Hobby plan for your personal or non-commercial use." PRICE: "Pro \| $20/mo." |
| Platform fee and seats | per month | PRO | "$20/month Pro platform fee"; "1 deploying team seat included"; "$20/month in usage credit". "Additional paid seats (Owner or Member roles) for $20/month each". Viewer seats free: "Free viewer seats". |
| Data transfer to visitors (Fast Data Transfer) | per GB past 1 TB | PRICE (`.md`); FLAT | `.md`: "Fast Data Transfer … 100 GB / month included \| 1TB / month included; then starting at $0.15 per GB \| Custom" (Hobby, Pro, Enterprise). HTML: "Fast Data Transfer \| 100 GB / month included \| Included in Flat Rate CDN". FLAT: "Pro includes the lowest tier at no additional cost." "Included with Pro \| 1M \| 1 TB" (CDN requests, data transfer). So with Flat Rate CDN on, 1 TB is in the plan; on demand, $0.15 per GB past 1 TB ("starting at": regional prices differ). |
| CDN requests | per million | PRICE (`.md`) | "1M / month included \| 10M / month included; then starting at $2 per 1M". (Flat Rate CDN's included tier: "1M".) |
| Past the Flat Rate tier | next month's tier | FLAT | "If your total usage for a billing cycle exceeds your monthly capacity, Vercel moves you to a higher tier at the start of the next cycle. Occasional spikes don't trigger an upgrade." Tiers: "$20/mo \| 10M \| 50 TB"; "$100/mo \| 50M \| 50 TB"; "$300/mo \| 150M \| 50 TB". |
| Origin transfer | per GB | PRICE (HTML) | "Fast Origin Transfer \| 10 GB / month included \| Starting at $0.06 per GB". |
| Functions (server code of the site) | CPU-hour, GB-hour, invocations | PRICE (`.md`) | "Fluid Active CPU \| 4 hours / month included \| Starting at $0.128 per hour"; "Fluid Provisioned Memory \| 360 GB-hrs / month included \| Starting at $0.0106 per GB-hr"; "Function Invocations \| 1M / month included \| $0.60 per 1M". |
| Function lifetime (rules out the worker on Vercel Functions) | limit | LIMITS | "Maximum duration \| 300s (5 minutes) default and max \| 300s default, 800s max, up to 1800s (30 minutes) in beta" (Hobby, Pro). |
| Daemons (beta; a possible always-on process) | CPU-hour, GB-hour | PRICE (`.md`) | "Daemons Active CPU \| 5 hours / month included \| Starting at $0.128 per hour"; "Daemons Provisioned Memory \| 420 GB-hrs / month included \| Starting at $0.0212 per GB-hr". "Daemons Active CPU: Time your code is actively executing in an instance". |
| Build minutes | per minute | PRICE (HTML) | "Basic machines \| Included \| $0.007 per minute"; "Standard machines \| — \| $0.014 per minute". |
| Deployment storage | per GB-month | PRICE (HTML) | "Deployment Storage \| 10 GB included \| $0.10 per GB-month". |
| Taxes | added | PRICE (HTML) | "All prices shown are in USD and exclude value-added tax (VAT), goods and services tax (GST), and other applicable taxes. Taxes are calculated based on your billing address and added to your invoice where required by law." |
| Spend stop | opt-in pause | SPEND; PRO | SPEND: "Setting a budget does not stop usage on its own." "While paused, your production deployments stop serving traffic". "notifications, webhooks, and project pausing can trigger several minutes after your spend reaches the budget amount." PRO: "By default, Vercel enables spend management notifications for new customers at a spend amount of $200 per billing cycle." |
| Hobby past its limits | waits | HOBBY | "if you exceed your usage limits on the Hobby plan, you will have to wait until 30 days have passed before you can use the feature again." |

### 6.2 Reading the bill by program

| Means | Source | Quoted words |
|---|---|---|
| Daily charges, FOCUS format | FOCUS | "`GET /v1/billing/charges`" — "Returns the billing charge data in FOCUS v1.3 JSONL format for a specified Vercel team, within a date range specified by `from` and `to` query parameters. Supports 1-day granularity with a maximum date range of 1 year." Fields include "`BilledCost`", "`ChargeDescription`", "`ChargePeriodStart`/`End`". |
| CLI | CLIUSAGE | "The `vercel billing usage` command displays billing usage for the current billing period or a custom date range." "Cost: The cost accrued before credits and discounts, in USD or legacy MIUs. It isn't the amount on your invoice." |
| Tie to one request or customer | — | Not possible from these: the finest grain is one day per charge line (per project where the line carries one). |

### 6.3 Documentation for programs

LLMS: "This file indexes vercel.com for AI agents. Most vercel.com pages are available as Markdown.
Add `.md` to the URL". "Vercel MCP server: OAuth-authenticated tools for docs, projects,
deployments, and logs, at `https://mcp.vercel.com`."

---

## 7. Charges nothing in our pricing covers today

Our pricing covers: Anthropic tokens by our own price table (input, output, both cache-write
lifetimes, cache reads, Haiku's long-prompt tier, and, in `lib/gateway/usage.ts`, web searches and
the US-only multiplier), ElevenLabs characters, and Modal render seconds at a placeholder rate. The
rows below are what the providers' pages say they can also bill.

**Assumptions for the worked examples (assumptions, not facts):**

- **A1.** One finished 60-second video file is 30 MB (0.03 GB; 0.028 GiB).
- **A2.** 30 PNG frames of 3 MB each (90 MB) are also copied out of the Sandbox per video, and
  copy-out happens once each.
- **A3.** The customer and the posting step together download or stream the video 3 times, uncached
  (90 MB of Supabase egress).
- **A4.** The video and frames stay in Supabase Storage for one month.
- **A5.** The Sandbox runs a T4 with 8 cores and 16 GiB, and is alive 30 seconds longer than the
  render seconds we charge (image start, copy-in, copy-out).
- **A6.** One creator pays the $19 plan by a domestic US card and makes 10 videos a month; a
  credit purchase is $10.
- **A7.** Fixed monthly fees are spread over 300 videos a month across all customers.
- **A8.** Plans: Modal Starter, Supabase Pro, ElevenLabs Creator, Vercel Pro, Stripe US standard
  pricing.
- **A9.** The free allowances (Modal 1 TiB egress, Supabase 250 GB egress and 100 GB storage,
  Vercel 1 TB) are already used up, so the marginal price applies. While they are not used up the
  marginal cost of these rows is zero, but the allowance is shared by all customers.
- **A10.** An indirect tax of 20 % applies where a provider adds tax and it cannot be reclaimed
  (whether it can depends on the business's own tax registration, which no file states).

Rows 1–5 are fees per payment or per month (spread per video under A6–A7); rows 6–9 are per-video
charges nothing covers, largest first; rows 10–12 are covered only if our records are complete
(a Verifier should check); rows 13–15 are negligible at our scale.

| # | Provider and charge | Quoted price (section) | Worked example for one video | Notes |
|---|---|---|---|---|
| 1 | **Stripe: card fee and Billing fee on the plan payment** | "2.9% + 30¢ … for domestic cards"; "0.7% … of Billing volume"; "+ 1.5% for international cards"; "+ 1% if currency conversion is required" (§5.1) | $19 × 2.9% + $0.30 = $0.851; + $19 × 0.7% = $0.133; **$0.984 a month, $0.098 a video** (A6). International card: + $0.285. | Not per video, per payment; must be recovered in the plan or credit price. A refund keeps the fee: "Stripe's processing fees from the original transaction aren't returned." |
| 2 | **Stripe: card fee on a credit purchase** | "2.9% + 30¢" (§5.1) | $10 × 2.9% + $0.30 = **$0.59 per purchase** (A6) | The fixed 30¢ makes small purchases dear (5.9 % on $10). |
| 3 | **Taxes added by providers** | Anthropic "plus applicable taxes"; ElevenLabs "Prices exclude all taxes, levies and duties."; Supabase "applies sales tax, VAT, GST … based on your billing address"; Vercel "exclude value-added tax (VAT) …"; Modal and Stripe: not found (§1–§6) | 20 % (A10) on every provider dollar of the video; e.g. on $0.50 of model tokens, **$0.10** | Rate and reclaimability not stated anywhere read. |
| 4 | **Fixed monthly fees** | ElevenLabs Creator "$22 … per month"; Supabase "Pro … From $ 25 / month" (+ compute beyond the $10 credit); Vercel "$20/month Pro platform fee", "$20/month each" extra seat; Modal Starter "$0"; Anthropic none (§1–§6) | $22 + $25 + $20 = $67 a month ÷ 300 (A7) = **$0.223 a video** | Not tied to any one video. |
| 5 | **Stripe: disputes** | "Dispute received fee $15.00"; "Dispute countered fee $15.00 … You don't get this fee back for lost disputes" (§5.1) | One dispute a month ÷ 300 videos = **$0.05 a video** (assumption: one dispute a month) | Non-refundable outside Mexico. |
| 6 | **Modal: Sandbox time outside render seconds** | T4 "$0.000150 / sec"; CPU "$0.0000131 / core / sec" (list) or "$0.00003942" (Sandbox); memory "$0.00000222" or "$0.00000667 / GiB / sec"; billed `max(request, actual)` (§3.1) | 30 s (A5) × ($0.000150 + 8 × $0.0000131 + 16 × $0.00000222) = 30 × $0.000290 = **$0.0087**; at the Sandbox (3x) CPU and memory rates 30 × $0.000574 = $0.0172 | Covered only if our render seconds are measured create-to-terminate and the placeholder rate is set to the real one. GPU Sandbox CPU/memory rate: §3.4 (pages point both ways). A preempted GPU Sandbox's paid time is lost. |
| 7 | **Supabase: egress of video downloads** | "$0.09 per GB" past 250 GB uncached; "$0.03 per GB" cached (§4.1) | 0.09 GB (A3) × $0.09 = **$0.0081** (cached: $0.0027) | Grows with every view; Supabase's logs carry no response bytes, so we must count it ourselves. |
| 8 | **Modal: network egress** | "$0.04 per GiB" past "1 TiB" (§3.1) | If the copied-out 120 MB (A1 + A2; 0.112 GiB) is metered as egress: **$0.0045** | Whether SDK file copy-out is egress: **not found**. Uploads from a Sandbox to Supabase, if ever allowed, are egress. |
| 9 | **Supabase: storage size** | "$0.00002919 per GB-Hr ($0.0213 per GB per month)" past 100 GB (§4.1) | 0.12 GB (A1 + A2, A4) × $0.0213 = **$0.0026 per month kept** | Repeats every month the files are kept. |
| 10 | **ElevenLabs: voice multiplier, retries** | "some shared voices in our Voice Library have a custom rate that applies a multiplier to your credit consumption"; free regenerations "are not available in via the API" (§2.1) | Multiplier size not stated; a retried narration of ~900 characters (assumption) on v4 costs again: 0.9 × $0.08 = **$0.072 per retry** | Covered if our character count includes every attempt and uses premade voices. Whether a failed request is charged: not stated. |
| 11 | **Anthropic: web search** | "$10 USD per 1,000 searches" (§1.1) | 5 searches (assumption) = **$0.05** | Priced in `lib/gateway/usage.ts`; listed here so the Verifier can confirm it reaches the customer's deduction. |
| 12 | **Anthropic: interrupted requests** | "If your client disconnects or times out in the middle of a request that was on track to succeed, that request is still charged." (§1.1) | One lost 20,000-token Sonnet 5.5 turn (assumption: 15,000 input, 5,000 output) = $0.03 + $0.05 = **$0.08** | `lib/pipeline/costs.ts` charges a call that never answered at its worst case, which covers it if every such call is recorded. |
| 13 | Vercel: data transfer and functions for the site | "$0.15 per GB" past 1 TB; "$0.128 per hour" active CPU; "$0.60 per 1M" invocations (§6.1) | Site pages only (videos are served from Supabase): under **$0.001** a video (assumption: 5 MB of pages per video) | Larger if a video is ever proxied through Vercel. |
| 14 | Modal: image builds and image storage | Builds: no price; storage: not found (§3.1) | Our measured build: about $0.0017 per build (`modal-probe-2026-12-04.md`); **$0 per video** | Per image version, not per video. |
| 15 | Supabase: monthly active users, logs | "$0.00325 per MAU" past 100,000; logs "$0.50 per GB" past 20 GB (§4.1) | **$0** at our scale (assumption: under the allowances) | Per creator, not per video. |

## 8. Not found, could not be read, and where sources disagree

**Not found on the pages read:**

- Anthropic: any charge for data transfer or logs; a request-level cost in the usage API (no
  request-id grouping); the Priority Tier fee; tax rates.
- ElevenLabs: whether a failed request is charged; the size of voice multipliers; whether the timed
  (with timestamps) endpoint costs more; which columns the request-log API returns; the delay
  before usage appears; any data-transfer or storage charge; card or currency fees.
- Modal: whether SDK file copy-out from a Sandbox counts as egress; whether `cost_by_resource` in
  `sandboxes.stats` includes egress; a price for image storage or image builds; any tax; whether a
  Function may combine `block_network` with a GPU; which isolation runtime a Function gets; an
  explicit statement of the CPU and memory rate inside a GPU Sandbox.
- Supabase: an explicit statement that uploads (ingress) are free; any Management API path for
  billed usage, egress bytes or invoices.
- Stripe: VAT or sales tax on Stripe's own fees; how the 0.7 % Billing fee shows in balance
  transactions; whether Checkout adds a paid post-payment invoice to one-time purchases by default.
- Vercel: a way to tie a charge to one request (finest grain is a day).
- No provider documents a per-request tie for storage or egress; only Anthropic (`usage` in each
  response), ElevenLabs (cost header, history) and Stripe (balance transaction per charge) tie a
  charge to one of our requests, and Modal ties cost to one Sandbox through tags.

**Could not be read:** none of the pages tried failed outright. The Stripe support article on
Invoicing pricing is drawn by script; a raw download held no text, so it was read through
WebFetch's summarising step (§5).

**Where sources disagree:**

- **Modal, CPU and memory in a GPU Sandbox**: PRICE "Sandboxes are billed at non-preemptible rates
  of 3x list price" against PRICE (FAQ) "a 3x multiplier is applied to the CPU and Memory list
  price for non-preemptible resources" plus PREEMPT "Modal Sandboxes are not subject to preemption,
  except in the case where a `gpu` requirement is specified" (§3.4). Our bill-based measurement
  fits the second reading.
- **Vercel, Pro data transfer**: the Markdown pricing page says "1TB / month included; then starting
  at $0.15 per GB"; the HTML page says "Included in Flat Rate CDN". FLAT reconciles them only if
  Flat Rate CDN is on (§6.1).
- **Modal, billing reports on Starter**: BILLING says the report APIs are for "Team and Enterprise
  plan levels"; our own probe ran `modal billing summary` on its account (§3.3).
