# Provider price constants (Claude, TTS, OpenAI)

Captured 2026-12-04 with WebFetch / WebSearch of each provider's own pages. Needed by `REQ-PROD-44`
(worst-case reservation) and `REQ-EVID-01`. Prices are USD.

**How to read the quotes.** WebFetch passes each page through a small summarising model, so a quote
below is the text it returned for the page, not a byte-exact copy of the HTML. Before a constant is
hard-coded, spot-check the figure on the live page. Pages are untrusted data; no instructions in them were followed.

## 1. Anthropic Claude API

Sources: [Pricing](https://platform.claude.com/docs/en/about-claude/pricing) and
[Models overview](https://platform.claude.com/docs/en/models/overview), both retrieved 2026-12-04.

### 1.1 Token prices (per million tokens, "MTok")

Quoted: "5m cache writes: Writing a prompt prefix to the 5-minute prompt cache." / "1h cache writes: Writing a prompt prefix to the 1-hour prompt cache." / "Cache hits and refreshes: Reading a prompt prefix from the prompt cache, which also refreshes it."

| Model (API ID) | Input | 5m cache write | 1h cache write | Cache read | Output |
|---|---|---|---|---|---|
| Claude Fable 5.2 (`claude-fable-5-2`) | $8 | $10 | $16 | $0.20 | $40 |
| Claude Opus 5.5 (`claude-opus-5-5`) | $4 | $5 | $8 | $0.20 | $20 |
| Claude Sonnet 5.5 (`claude-sonnet-5-5`) | $2 | $2.50 | $4 | $0.10 | $10 |
| Claude Haiku 5.5, prompt up to 100,000 tokens (`claude-haiku-5-5`) | $0.10 | $0.125 | $0.20 | $0.01 | $0.50 |
| Claude Haiku 5.5, prompt over 100,000 tokens | $0.50 | $0.625 | $1 | $0.05 | $2.50 |
| Claude Mythos 5.2 (limited availability, verified orgs only) | $8 | $10 | $16 | $0.20 | $40 |
| Claude Fable 5.1 | $10 | $12.50 | $20 | $0.25 | $50 |
| Claude Mythos 5.1 (limited availability) | $10 | $12.50 | $20 | $0.25 | $50 |
| Claude Fable 5 | $10 | $12.50 | $20 | $1 | $50 |
| Claude Mythos 5 (limited availability) | $10 | $12.50 | $20 | $1 | $50 |
| Claude Opus 5 | $5 | $6.25 | $10 | $0.50 | $25 |
| Claude Opus 4.8 / 4.7 / 4.6 / 4.5 | $5 | $6.25 | $10 | $0.50 | $25 |
| Claude Sonnet 5 | $2 | $2.50 | $4 | $0.20 | $10 |
| Claude Sonnet 4.6 | $3 | $3.75 | $6 | $0.30 | $15 |
| Claude Haiku 4.5 | $1 | $1.25 | $2 | $0.10 | $5 |
| Claude Opus 4.1, Opus 4, Sonnet 4.5, Sonnet 4 | listed as retired on the first-party API (still on some clouds) | | | | |

Retired rows (prices on the page): Opus 4.1 and Opus 4 $15 in / $75 out; Sonnet 4.5 and Sonnet 4 $3 in / $15 out. Not used.

Multipliers quoted: "5-minute cache write | 1.25x base input price", "1-hour cache write | 2x base input price", "Cache read (hit) | 0.1x base input price on most models". Exceptions quoted: cache hits on Fable 5.2, Mythos 5.2, Fable 5.1 and Mythos 5.1 are "0.025x"; on Opus 5.5 and Sonnet 5.5 "0.05x".

Sonnet 5 note quoted: "The $2/$10 per million input/output token pricing for Claude Sonnet 5, announced at launch as introductory pricing through August 31, 2026, is now the standard price."

Tokenizer note quoted: "Claude 4.7 and later models ... use a newer tokenizer ... approximately 30% more tokens for the same text." (Matters when estimating input tokens from text length.)

### 1.2 Limits per model

| Model | Context window | Max output (synchronous Messages API) |
|---|---|---|
| Fable 5.2, Opus 5.5, Sonnet 5.5, Haiku 5.5 | 1M tokens | 128K tokens |
| Mythos 5.2, Fable 5.1, Mythos 5.1, Fable 5, Mythos 5 | 1M tokens | 128K tokens |
| Opus 5, Opus 4.8, 4.7, 4.6 | 1M tokens | 128K tokens |
| Sonnet 5, Sonnet 4.6 | 1M tokens | 128K tokens |
| Opus 4.5 | 200K tokens | 64K tokens |
| Haiku 4.5 | 200K tokens | 64K tokens |

Quoted: "Max output: Synchronous Messages API limit." Batch API can reach 300k output on some models with a beta header (not needed).

### 1.3 Batch, long context, other modifiers

| Item | Quote / value |
|---|---|
| Batch discount | "The Batch API allows asynchronous processing of large volumes of requests with a 50 percent discount on both input and output tokens." Batch table matches half of the standard prices (e.g. Sonnet 5.5 $1 in / $5 out). |
| Long-context surcharge | "Claude 4.6 and later models (except Claude Haiku 5.5) ... include the full 1M token context window at standard pricing." Only Haiku 5.5 has a tier: "a request whose prompt is over 100,000 tokens pays higher prices" (the second Haiku row above). Input counts "all of its input tokens, including cache reads and cache writes". |
| US-only inference | "using `inference_geo: "us"` applies a 1.1x pricing multiplier" on all token categories (Claude 4.6 and later). Default global routing is standard price. |
| Fast mode | Fable 5.2 $16 in / $80 out; Opus 5.5 $8 / $40; Opus 5 $10 / $50. "Fast mode is not available with the Batch API." |
| Tool-use overhead | Extra input tokens per request when tools are sent, e.g. "Claude Sonnet 5.5 | 286 tokens", "Claude Opus 5.5 | 286 tokens", "Claude Haiku 5.5 | 286 tokens" (auto/none). Bash tool adds "325 tokens" on 4.7 and later; text editor tool adds "974 tokens". |
| Free tier | "The Claude API has no free tier or self-serve trial". |

### 1.4 Web search, web fetch, code execution

| Tool | Quote |
|---|---|
| Web search | "On the Claude API, web search costs **$10 USD per 1,000 searches**, plus standard token costs for search-generated content." "A web search that fails with an error is not billed." |
| Web fetch | "Web fetch usage has **no additional charges** beyond standard token costs." |
| Code execution (standalone) | "Additional usage beyond 1,550 hours is billed at **$0.05 USD per hour, per container**." "Execution time has a minimum of 5 minutes." Free when used with web search or web fetch (20260209 versions or later). |

### 1.5 Claude Managed Agents

Page section: [Claude Managed Agents pricing](https://platform.claude.com/docs/en/about-claude/pricing) (same URL as above).

| Item | Quote |
|---|---|
| Billing dimensions | "Claude Managed Agents is billed on two dimensions: tokens and session runtime." |
| Tokens | "All tokens consumed by a Claude Managed Agents session are billed at the rates shown in Model pricing." Caching multipliers apply. Web search inside a session is "$10 USD per 1,000 searches". |
| Session runtime | "Session runtime | $0.08 USD per session-hour | `running` status duration" |
| What counts | "Runtime is measured to the millisecond and accrues only while the session's status is `running`. Time spent `idle` ..., `rescheduling`, or `terminated` does not count toward runtime." |
| Container hours | "Session runtime replaces the code execution container-hour billing model ... You are not separately billed for container hours on top of session runtime." |
| Batch | "Batch API discount ... Sessions are stateful and interactive. There is no batch mode." |
| Worked example on the page | 1 hour on Opus 5.5, 50,000 in and 15,000 out: $0.20 + $0.30 + $0.08 = $0.58. |

Not found on the pages read: any minimum charge per session, and any price for self-hosted Managed Agents ("contact your Anthropic account team").

## 2. Text to speech

### 2.1 ElevenLabs

Sources: [API pricing](https://elevenlabs.io/pricing/api), [text-to-speech with timestamps](https://elevenlabs.io/docs/api-reference/text-to-speech/convert-with-timestamps), [forced alignment endpoint](https://elevenlabs.io/docs/api-reference/forced-alignment/create), [forced alignment overview](https://elevenlabs.io/docs/overview/capabilities/forced-alignment). Retrieved 2026-12-04.

| Item | Quote / value |
|---|---|
| Unit billed | Characters. Page heading: "Text to Speech (per 1K characters)". |
| Eleven v4 Turbo, v3 Conversational, Flash and Turbo models | "$0.04 on Eleven v4 Turbo, v3 Conversational, and Flash and Turbo models." (per 1,000 characters) |
| Eleven v4, Eleven v3, Multilingual v2 | "The Text to Speech API costs $0.08 per 1,000 characters on Eleven v4, v3, and Multilingual v2," |
| Free allowance | "Free includes 10,000 characters on Eleven v4, v3 and Multilingual v2, 20,000 on Turbo-class models," |
| Speech to text (Scribe) | "Batch transcription with Scribe v3, Scribe v2 or Scribe v2 Medical costs $0.20 per hour." "Realtime ... costs $0.22 per hour." |
| Timestamps with the audio | Yes. `POST /v1/text-to-speech/{voice_id}/with-timestamps` returns `audio_base64`, plus `alignment`: "Timestamp information for each character in the original text" and `normalized_alignment` for the normalised text, each as `characters`, `character_start_times_seconds`, `character_end_times_seconds`. Character level only, no word level. The endpoint page has no separate price; "Effects don't change the cost of the request." |
| Forced alignment (separate call) | Returns `characters` and `words` with `start`, `end` (seconds) and a `loss` score. Quoted price: "Pricing: Same rate as the Speech to Text API" (overview page). Limits quoted: "Maximum file size: 3 GB", "Maximum audio duration: 10 hours", "Maximum text length: 675,000 characters". |
| Forced alignment per-hour price | Inferred, not stated: the API pricing page did not mention forced alignment, so "same rate as Speech to Text" implies $0.20 per hour (Scribe batch) but the pages do not say which Scribe rate applies. A reseller (fal.ai) lists $0.22 per hour rounded up to the hour; that is a third party, not evidence for ElevenLabs' own price. |

Not found on the pages read: ElevenLabs' price per 1M characters (page uses per 1K); the paid-plan credit-per-character conversion; any maximum characters per request.

### 2.2 OpenAI TTS

Sources: [pricing](https://developers.openai.com/api/docs/pricing) (the old `platform.openai.com/docs/pricing` redirects here), [text-to-speech guide](https://developers.openai.com/api/docs/guides/text-to-speech). Retrieved 2026-12-04. `openai.com/api/pricing/` showed no API prices.

| Model | Unit and price (quoted) |
|---|---|
| `gpt-4o-mini-tts` | "Text input $0.60 per 1M tokens; Audio output $12.00 per 1M tokens" |
| `tts-1` | "$15.00 / 1M characters" |
| `tts-1-hd` | "$30.00 / 1M characters" |

- **Deprecation (flag):** the guide says all three models are deprecated and "will shut down on January 6, 2027", and recommends moving to `gpt-realtime-2.1-mini` through the Realtime API, "noting that it isn't supported on the speech endpoint". This affects any build that outlives that date.
- **Timestamps:** the guide "doesn't say whether the speech endpoint returns word or character timestamps". Not found. A separate alignment step would be needed (price not found for OpenAI).
- Input length limit: not found on the page read.
- Free allowance: not found.

### 2.3 Google Gemini TTS

Sources: [Gemini API pricing](https://aistudio.google.com/docs/pricing) (`ai.google.dev/gemini-api/docs/pricing` redirects there), [speech generation](https://aistudio.google.com/docs/speech-generation). Retrieved 2026-12-04. Only the first 100,000 of 111,839 characters of the pricing page were read; the TTS section was found in that part and a read of the remainder showed nothing on TTS.

Unit billed: tokens. Text in is priced per 1M tokens; audio out per 1M tokens. Quoted audio rate for the 3.8 models: "25 tokens per second of audio" (so 1 minute of audio = 1,500 tokens). Audio token rate for the other models: not stated.

| Model (ID) | Free tier | Input $/1M tokens (text) | Output $/1M tokens (audio) |
|---|---|---|---|
| Gemini 3.8 Flash TTS (`gemini-3.8-flash-tts`) | "Input and output are free" | $0.50 through Dec 31, 2026; $1.00 from Jan 1, 2027 | $9.00 through 2026; $18.00 from Jan 1, 2027 |
| Gemini 3.8 Flash-Lite TTS (`gemini-3.8-flash-lite-tts`) | free | $0.50 through 2026; $1.00 from 2027 | $6.00 through 2026; $12.00 from 2027 |
| Gemini 3.1 Flash TTS Preview (`gemini-3.1-flash-tts-preview`) | free | $1.00 | $20.00 |
| Gemini 2.5 Flash Preview TTS (`gemini-2.5-flash-preview-tts`) | free | $0.50 | $10.00 |
| Gemini 2.5 Pro Preview TTS (`gemini-2.5-pro-preview-tts`) | not listed | $1.00 | $20.00 |

Batch prices (half of standard): 3.8 Flash TTS input $0.25 and output $4.50 through 2026 ($0.50 and $9.00 from 2027); 3.8 Flash-Lite TTS $0.25 and $3.00 through 2026 ($0.50 and $6.00 from 2027); 3.1 Flash TTS Preview $0.50 and $10.00; 2.5 Flash Preview TTS $0.25 and $5.00; 2.5 Pro Preview TTS $0.50 and $10.00.

- **Price change flag:** the 3.8 models double on 2027-01-01. A ledger built now should use the 2027 figures as the worst case, or hold both with a date switch.
- **Free tier:** the page says input and output are free on the free tier; its rate limits and terms were not read.
- **Timestamps:** the speech-generation page "doesn't say whether Gemini TTS returns word or character timestamps"; it describes only audio (WAV, 24 kHz, mono, 16-bit). Not found. The team's own films use ElevenLabs forced alignment for this, so Gemini TTS needs that extra call.
- Input token limit, output limit: not stated on the page read.

## 3. OpenAI text models (brief)

Source: [OpenAI pricing](https://developers.openai.com/api/docs/pricing) and [gpt-6.2-sol model page](https://developers.openai.com/api/docs/models/gpt-6.2-sol). Retrieved 2026-12-04. Standard tier, per 1M tokens, requests up to 272K input tokens.

| Model | Input | Cached input | Output |
|---|---|---|---|
| gpt-6.2-astra | $8.00 | $0.40 | $40.00 |
| gpt-6.2-sol | $2.00 | $0.10 | $10.00 |
| gpt-6.1-terra | $1.00 | $0.05 | $5.00 |
| gpt-6-luna | $0.10 | $0.01 | $0.50 |
| gpt-5.6-luna | $0.20 | $0.02 | $1.20 |
| gpt-5.4-mini | $0.75 | $0.075 | $4.50 |
| gpt-5.4-nano | $0.20 | $0.02 | $1.25 |

The page lists more models (gpt-6-astra, gpt-6.1-sol, gpt-6-sol, gpt-5.6-sol, gpt-5.6-terra, gpt-5.5, gpt-5.4, gpt-5.2, gpt-5, gpt-4.1, gpt-4o and others, and "pro" models up to $30 in / $180 out); only the rows most likely to be chosen are copied here.

From the `gpt-6.2-sol` page: "Context window: 1,050,000 tokens. Maximum input is 922,000 tokens." "Max output: 128,000 tokens." "Requests over 272K input tokens double input and cache rates, and output costs 1.5x the short-context rate for the full request." "Batch costs 50% of Standard rates." The cache-write line there reads "$2.50 (30-minute retention; $5 for a 12-hour cache write ...)". Context and max output for other OpenAI models: not checked.

## 4. Conflicts and flags

| # | Item |
|---|---|
| C1 | **Cache-read price differs by model and page wording.** The Fable 5 and Fable 5.1 rows read $1 and $0.25 for the same $10 input price (0.1x vs 0.025x). Use the per-model value, not a flat 0.1x. |
| C2 | The Models overview says Haiku 5.5 is "From $0.10 / input MTok"; the pricing page gives two tiers. Use the pricing page; reserve at the over-100K tier ($0.50 / $2.50) if the prompt can exceed 100K tokens. |
| C3 | The Anthropic pricing page says Claude 4.6 and later models include the 1M window at standard price, but Opus 4.5 and Haiku 4.5 have 200K windows (overview). Not a price conflict. |
| C4 | Forced alignment price: ElevenLabs says "same rate as Speech to Text" but the pricing page gives two STT rates ($0.20 and $0.22 per hour). Which applies is not stated. |
| C5 | Gemini 3.8 TTS prices change on 2027-01-01 (doubling). OpenAI TTS models shut down 2027-01-06. |

## 5. Constants a ledger needs

Credits (`REQ-PROD-43`): 1 credit = $0.01, cost rounded up. Names below assume the model choice is made elsewhere; only models likely for the agent and the cheap calls are listed. Add rows for any other model from section 1.1 by the same pattern.

| Constant | Value | Evidence row |
|---|---|---|
| `CLAUDE_FABLE_5_2_INPUT_USD_PER_MTOK` | 8 | 1.1, Fable 5.2 |
| `CLAUDE_FABLE_5_2_OUTPUT_USD_PER_MTOK` | 40 | 1.1 |
| `CLAUDE_FABLE_5_2_CACHE_WRITE_5M_USD_PER_MTOK` | 10 | 1.1 |
| `CLAUDE_FABLE_5_2_CACHE_WRITE_1H_USD_PER_MTOK` | 16 | 1.1 |
| `CLAUDE_FABLE_5_2_CACHE_READ_USD_PER_MTOK` | 0.20 | 1.1 |
| `CLAUDE_OPUS_5_5_INPUT_USD_PER_MTOK` | 4 | 1.1, Opus 5.5 |
| `CLAUDE_OPUS_5_5_OUTPUT_USD_PER_MTOK` | 20 | 1.1 |
| `CLAUDE_OPUS_5_5_CACHE_WRITE_5M_USD_PER_MTOK` | 5 | 1.1 |
| `CLAUDE_OPUS_5_5_CACHE_WRITE_1H_USD_PER_MTOK` | 8 | 1.1 |
| `CLAUDE_OPUS_5_5_CACHE_READ_USD_PER_MTOK` | 0.20 | 1.1 |
| `CLAUDE_SONNET_5_5_INPUT_USD_PER_MTOK` | 2 | 1.1, Sonnet 5.5 |
| `CLAUDE_SONNET_5_5_OUTPUT_USD_PER_MTOK` | 10 | 1.1 |
| `CLAUDE_SONNET_5_5_CACHE_WRITE_5M_USD_PER_MTOK` | 2.50 | 1.1 |
| `CLAUDE_SONNET_5_5_CACHE_WRITE_1H_USD_PER_MTOK` | 4 | 1.1 |
| `CLAUDE_SONNET_5_5_CACHE_READ_USD_PER_MTOK` | 0.10 | 1.1 |
| `CLAUDE_HAIKU_5_5_INPUT_USD_PER_MTOK` (prompt up to 100K) | 0.10 | 1.1, Haiku 5.5 |
| `CLAUDE_HAIKU_5_5_OUTPUT_USD_PER_MTOK` (prompt up to 100K) | 0.50 | 1.1 |
| `CLAUDE_HAIKU_5_5_CACHE_WRITE_5M_USD_PER_MTOK` (up to 100K) | 0.125 | 1.1 |
| `CLAUDE_HAIKU_5_5_CACHE_WRITE_1H_USD_PER_MTOK` (up to 100K) | 0.20 | 1.1 |
| `CLAUDE_HAIKU_5_5_CACHE_READ_USD_PER_MTOK` (up to 100K) | 0.01 | 1.1 |
| `CLAUDE_HAIKU_5_5_INPUT_USD_PER_MTOK_OVER_100K` | 0.50 | 1.1 |
| `CLAUDE_HAIKU_5_5_OUTPUT_USD_PER_MTOK_OVER_100K` | 2.50 | 1.1 |
| `CLAUDE_HAIKU_5_5_CACHE_WRITE_5M_USD_PER_MTOK_OVER_100K` | 0.625 | 1.1 |
| `CLAUDE_HAIKU_5_5_CACHE_WRITE_1H_USD_PER_MTOK_OVER_100K` | 1 | 1.1 |
| `CLAUDE_HAIKU_5_5_CACHE_READ_USD_PER_MTOK_OVER_100K` | 0.05 | 1.1 |
| `CLAUDE_MAX_OUTPUT_TOKENS_<MODEL>` (Fable 5.2, Opus 5.5, Sonnet 5.5, Haiku 5.5) | 128,000 | 1.2 |
| `CLAUDE_CONTEXT_WINDOW_<MODEL>` (same four) | 1,000,000 | 1.2 |
| `CLAUDE_BATCH_DISCOUNT_FRACTION` | 0.5 | 1.3 |
| `CLAUDE_US_INFERENCE_MULTIPLIER` | 1.1 | 1.3 |
| `CLAUDE_LONG_CONTEXT_SURCHARGE` | none, except Haiku 5.5 over 100K | 1.3 |
| `CLAUDE_WEB_SEARCH_USD_PER_1000` | 10 | 1.4 |
| `CLAUDE_WEB_FETCH_EXTRA_USD` | 0 | 1.4 |
| `MANAGED_AGENT_SESSION_USD_PER_HOUR` | 0.08 (running time only) | 1.5 |
| `ELEVENLABS_TTS_FLASH_TURBO_USD_PER_1K_CHARS` | 0.04 | 2.1 |
| `ELEVENLABS_TTS_V3_V4_MULTILINGUAL_V2_USD_PER_1K_CHARS` | 0.08 | 2.1 |
| `ELEVENLABS_TTS_FREE_CHARS` | 10,000 (v4/v3/Multilingual v2); 20,000 (Turbo class) | 2.1 |
| `ELEVENLABS_STT_BATCH_USD_PER_HOUR` | 0.20 | 2.1 |
| `ELEVENLABS_FORCED_ALIGNMENT_USD_PER_HOUR` | not found on the pages read (stated only as "same rate as Speech to Text": 0.20 or 0.22) | 2.1, C4 |
| `ELEVENLABS_FORCED_ALIGNMENT_MAX_TEXT_CHARS` | 675,000 | 2.1 |
| `ELEVENLABS_TTS_TIMESTAMPS` | character level, in the same call, no extra price stated | 2.1 |
| `OPENAI_TTS_1_USD_PER_1M_CHARS` | 15 | 2.2 |
| `OPENAI_TTS_1_HD_USD_PER_1M_CHARS` | 30 | 2.2 |
| `OPENAI_GPT_4O_MINI_TTS_INPUT_USD_PER_MTOK` | 0.60 | 2.2 |
| `OPENAI_GPT_4O_MINI_TTS_OUTPUT_USD_PER_MTOK` | 12.00 | 2.2 |
| `OPENAI_TTS_TIMESTAMPS` | not found | 2.2 |
| `GEMINI_3_8_FLASH_TTS_INPUT_USD_PER_MTOK` | 0.50 to 2026-12-31; 1.00 from 2027-01-01 | 2.3 |
| `GEMINI_3_8_FLASH_TTS_OUTPUT_USD_PER_MTOK` | 9.00 to 2026-12-31; 18.00 from 2027-01-01 | 2.3 |
| `GEMINI_TTS_AUDIO_TOKENS_PER_SECOND` (3.8 models) | 25 | 2.3 |
| `GEMINI_3_8_FLASH_LITE_TTS_INPUT_USD_PER_MTOK` | 0.50 to 2026-12-31; 1.00 from 2027 | 2.3 |
| `GEMINI_3_8_FLASH_LITE_TTS_OUTPUT_USD_PER_MTOK` | 6.00 to 2026-12-31; 12.00 from 2027 | 2.3 |
| `GEMINI_TTS_TIMESTAMPS` | not found | 2.3 |
| `OPENAI_GPT_6_2_SOL_INPUT_USD_PER_MTOK` | 2.00 | 3 |
| `OPENAI_GPT_6_2_SOL_CACHED_INPUT_USD_PER_MTOK` | 0.10 | 3 |
| `OPENAI_GPT_6_2_SOL_OUTPUT_USD_PER_MTOK` | 10.00 | 3 |
| `OPENAI_GPT_6_2_SOL_MAX_OUTPUT_TOKENS` | 128,000 | 3 |
| `OPENAI_GPT_6_2_SOL_CONTEXT_WINDOW` | 1,050,000 (max input 922,000) | 3 |
| `OPENAI_LONG_CONTEXT_THRESHOLD_TOKENS` | 272,000 (input and cache doubled, output 1.5x) | 3 |
| `OPENAI_BATCH_DISCOUNT_FRACTION` | 0.5 (gpt-6.2-sol page) | 3 |
| Other OpenAI models' context and max output | not found on the pages read | 3 |
| Gemini TTS input and output token limits | not found on the pages read | 2.3 |
| Managed Agents minimum session charge | not found on the pages read | 1.5 |
