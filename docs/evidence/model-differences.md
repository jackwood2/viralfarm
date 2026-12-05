# Would Opus 5.5 and Fable 5.2 run through our agent as Sonnet 5.5 does?

Captured 2026-12-05 by the Source curator. The decision this serves (`REQ-PROD-82`, `DECISIONS-PENDING`
127 and 128): a creator chooses the model the agent uses for a project, `claude-sonnet-5-5`,
`claude-opus-5-5` or `claude-fable-5-2`, changeable between messages (never mid-turn), charged at that
model's price. Only Sonnet has run for real. The owner decided not to pay for test runs of the other two
now ("check the docs and make sure that they'd run fine, and leave it as that"). This file sets
Anthropic's own documentation against our code, so that someone can decide whether Opus and Fable would
run correctly through our system and what must change first. No model was called, no API key was used,
`.env` was not read. Every fact gives its source and the words quoted from it; all pages were read
2026-12-05.

**How the quotes were taken.**

- **Raw downloads** (`curl`, no login) of the Markdown copy of each page (`…/page.md`), found through the
  indexes [platform.claude.com/llms.txt](https://platform.claude.com/llms.txt) and
  [code.claude.com/docs/llms.txt](https://code.claude.com/docs/llms.txt). Quotes are cut from that raw
  text, so they are verbatim, except that Markdown emphasis, link targets and escape backslashes are
  dropped; a bracketed `[text]` was a link; `|` inside a quote separates table cells of one row; `…` marks
  words left out. One support article (Covered Models) was downloaded as HTML and its tags stripped.
- **The installed package's own type declarations**, `node_modules/@anthropic-ai/claude-agent-sdk/sdk.d.ts`
  of version 0.3.336 (the version `package.json` names, `"^0.3.336"`; its `package.json` says
  `"claudeCodeVersion": "2.1.336"`). This is Anthropic's published code, not documentation; it is cited
  as `D.TS` with its line number and used only where the documentation is silent or says less.
- **Our code** is cited as `file:line`. `git status` at the time of reading: `lib/gateway/server.ts`,
  `meter.ts`, `types.ts`, `index.ts`, `README.md`, `lib/credits/*` and `tools/worker/run-worker.ts` were
  **mid-change** (uncommitted edits by another agent: recording the usage a stream has reported so far,
  `docs/handover/settle-open-calls.md`). The lines quoted below (timers, request checks, usage reading)
  were read as they stand; the diff does not touch the timer or request-check lines.
- "Not found" means the pages read do not say it.

Short names for sources (all `https://platform.claude.com/docs/en/…` unless marked CC, which is
`https://code.claude.com/docs/en/…`):

`MODELS` = [models/overview](https://platform.claude.com/docs/en/models/overview),
`PRICE` = [about-claude/pricing](https://platform.claude.com/docs/en/about-claude/pricing),
`FABLE` / `OPUS` / `SONNET` = the model pages [fable-5-2](https://platform.claude.com/docs/en/models/fable-5-2/overview), [opus-5-5](https://platform.claude.com/docs/en/models/opus-5-5/overview), [sonnet-5-5](https://platform.claude.com/docs/en/models/sonnet-5-5/overview),
`MIG-F` / `MIG-O` / `MIG-S` = the migration guides [Fable 5.2](https://platform.claude.com/docs/en/models/fable-5-2/migration-guide), [Opus 5.5](https://platform.claude.com/docs/en/models/opus-5-5/migration-guide), [Sonnet 5.5](https://platform.claude.com/docs/en/models/sonnet-5-5/migration-guide),
`NEW-F` / `NEW-O` / `NEW-S` = "What's new" for [Fable 5.2](https://platform.claude.com/docs/en/models/fable-5-2/whats-new-fable-5-2), [Opus 5.5](https://platform.claude.com/docs/en/models/opus-5-5/whats-new-opus-5-5), [Sonnet 5.5](https://platform.claude.com/docs/en/models/sonnet-5-5/whats-new-sonnet-5-5),
`THINK` = [build-with-claude/thinking](https://platform.claude.com/docs/en/build-with-claude/thinking),
`EFFORT` = [build-with-claude/effort](https://platform.claude.com/docs/en/build-with-claude/effort),
`PME` = [Per-message effort](https://platform.claude.com/docs/en/build-with-claude/effort-per-message),
`PRES` = [Preserved thinking](https://platform.claude.com/docs/en/build-with-claude/preserved-thinking),
`PREFIX` = [Prefix checks on thinking blocks](https://platform.claude.com/docs/en/build-with-claude/preserved-thinking/prefix-checks),
`REF` = [Refusals and fallback](https://platform.claude.com/docs/en/build-with-claude/refusals-and-fallback),
`STOP` = [Stop reasons and fallback](https://platform.claude.com/docs/en/build-with-claude/handling-stop-reasons),
`CREDIT` = [Fallback credit](https://platform.claude.com/docs/en/build-with-claude/fallback-credit),
`CACHE` = [Prompt caching](https://platform.claude.com/docs/en/build-with-claude/prompt-caching),
`CTXED` = [Context editing](https://platform.claude.com/docs/en/build-with-claude/context-editing),
`DEFTOOLS` = [Define tools](https://platform.claude.com/docs/en/agents-and-tools/tool-use/define-tools),
`PARTOOLS` = [Parallel tool use](https://platform.claude.com/docs/en/agents-and-tools/tool-use/parallel-tool-use),
`TOOLTRBL` = [Troubleshooting tool use](https://platform.claude.com/docs/en/agents-and-tools/tool-use/troubleshooting-tool-use),
`RET` = [API and data retention](https://platform.claude.com/docs/en/manage-claude/api-and-data-retention),
`COVERED` = [Covered Models (support article)](https://support.claude.com/en/articles/15425695),
`RATE` = [Rate limits](https://platform.claude.com/docs/en/api/rate-limits),
`STREAM` = [Streaming](https://platform.claude.com/docs/en/build-with-claude/streaming);
CC: `SDK-TS` = [Agent SDK reference, TypeScript](https://code.claude.com/docs/en/agent-sdk/typescript),
`SDK-LOOP` = [How the agent loop works](https://code.claude.com/docs/en/agent-sdk/agent-loop),
`SDK-TRBL` = [Troubleshoot the Agent SDK](https://code.claude.com/docs/en/agent-sdk/troubleshooting),
`SDK-CONF` = [Configure your agent](https://code.claude.com/docs/en/agent-sdk/configuration),
`MCFG` = [Model configuration](https://code.claude.com/docs/en/model-config),
`ENV` = [Environment variables](https://code.claude.com/docs/en/env-vars),
`SETREF` = [All settings](https://code.claude.com/docs/en/settings-reference),
`GWP` = [Claude Code gateway compatibility guide](https://code.claude.com/docs/en/llm-gateway-protocol),
`NET` = [Network configuration](https://code.claude.com/docs/en/network-config),
`CC-CACHE` = [How Claude Code uses prompt caching](https://code.claude.com/docs/en/prompt-caching),
`CC-ERR` = [Errors](https://code.claude.com/docs/en/errors).
Also pages searched for the questions below without anything relevant found: agent-sdk sessions,
session-storage, hosting, cost-tracking.

---

## 0. Our system, as read

| What | Where | What it does |
|---|---|---|
| The model | `lib/runner/config.ts:73-75`, `lib/runner/runner.ts:221` | One setting, `AGENT_MODEL`, read at each turn and passed as `model` to `query()`. Nothing per project yet. |
| Thinking | `config.ts:54-59, 95`; `runner.ts:185, 241` | `AGENT_THINKING` unset: nothing passed. `adaptive`: `thinking: {type: 'adaptive'}`. `disabled`: the SDK's `thinking: {type: 'disabled'}` **and** `CLAUDE_CODE_DISABLE_THINKING=1`. Measured with the stand-in upstream (`lib/runner/README.md`, "Thinking"; probe of haiku, sonnet and opus -5-5, not Fable): unset sends `thinking: {type: "adaptive", display: "updates"}` and `output_config: {effort: "medium"}`; `disabled` sends no `thinking` field. |
| Effort | `config.ts:79-80`; `runner.ts:239` | `AGENT_EFFORT` passed as `effort` when set; unset passes nothing. |
| Output cap | `config.ts:85`; `runner.ts:182` | `AGENT_MAX_OUTPUT_TOKENS` passed as `CLAUDE_CODE_MAX_OUTPUT_TOKENS` (README: "unset it sends 128,000"; the first real video ran with 16,000). |
| Turn guard, cache | `config.ts:92-93`; `runner.ts:183, 238` | `AGENT_MAX_TURNS` (default 200) as `maxTurns`; `AGENT_PROMPT_CACHE_1H=1` as `ENABLE_PROMPT_CACHING_1H=1`. |
| Tools | `runner.ts:223-227`; `lib/runner/tools.ts:381-382` | `tools: []` (no built-in tool), only our in-process MCP server. `run_command` is offered only when the worker has a command container, `report_problem` only when a reporter is given; the system prompt keeps matching passages (`runner.ts:146-151`). |
| `tool_choice` | grep of `lib`, `tools`, `engine` | Set only in `lib/screening/screener.ts:117` (`{ type: 'auto' }`, on `SCREEN_MODEL`, not the agent). The probe of what the CLI sends (`docs/research/agent-sdk-gateway-probe-2026-12-04.md` §1) lists the body fields `model, messages, system, tools, metadata, max_tokens, thinking, context_management, output_config, stream`: no `tool_choice`. |
| Resume | `runner.ts:204-216, 242` | `resume: sessionId`, the record loaded from `lib/projects/sessions.ts`, which stores the SDK's entries and nothing about the model. |
| How a turn ends | `runner.ts:258-267, 317-342` | The runner never reads `stop_reason` (no match for `stop_reason` in `lib/runner`). A result with `subtype: 'success'` and no turn-ending tool gets one `CHOOSE_PROMPT` (`lib/runner/message.ts:141`), then `failed: no_ending … ours: true`. A result with `is_error` is `failed` with `api_error <status>`, `ours: true`. |
| What the creator sees | `lib/projects/worker.ts:937, 945, 1218` | A failed turn sets the project `failed`, keeps its `session_id`, raises `project_turn_failed`, and tells the creator "Something went wrong on our side. You can try again." Trying again resumes the same conversation. |
| Agent environment | `lib/gateway/server.ts:105-113, 121` | Anything named `ANTHROPIC_*` is never passed to the agent; `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1` is always set. Other `CLAUDE_CODE_*` names can be passed by the runner. |
| Gateway: what it forwards | `server.ts:8-16, 35, 829` | Request headers as received (so `anthropic-beta` unchanged) except hop-by-hop, host, length, credentials, accept-encoding; the body bytes unchanged; the reply's status, headers and body unchanged. |
| Gateway: what it checks | `server.ts:618-621, 627-631`; `lib/gateway/usage.ts:348-381` | The body's `model` must be in the price table, else **400**, `x-should-retry: false`, nothing forwarded. Refused too: `speed` other than standard, `service_tier` other than `standard_only`, `inference_geo` other than global or us, provider-run MCP servers, `container`, server tools other than web search and fetch, `context_management` edits other than `clear_*`. `max_tokens`, `thinking`, `output_config`, `fallbacks` and `tool_choice` are not read. |
| Gateway: usage | `lib/gateway/meter.ts:121-156`; `usage.ts:93-256, 313-323` | A stream's usage from `message_start` then each `message_delta`; read to its end only with `message_stop` and no `error` event. `stop_reason` and `stop_details` are not read. Known usage fields: the five token counts, `server_tool_use`, `service_tier`, `inference_geo`, `speed`, `output_tokens_details`, `iterations`; anything else with a count makes a **floor** (charged at the standard table, raised to the team). A reply naming a model the table lacks is priced as the requested model. An error reply with no usage closes at 0 (`server.ts:1119`). |
| Gateway: time limits | `server.ts:292-296`; `tools/worker/run-worker.ts:488-512` | Streamed reply: **60 s** for headers (`MODEL_FIRST_BYTE_TIMEOUT_MS`), **120 s** of silence after them (`MODEL_STREAM_STALL_MS`); non-streamed **10 min**; any reply **60 min**. All marked placeholders. Past one, the call is cut and abandoned. |
| Prices | `lib/agent/prices.ts:28-56, 153-159`; `usage.ts:45-49` | See §1. |

---

## 1. Identity and price

| | Claude Sonnet 5.5 | Claude Opus 5.5 | Claude Fable 5.2 | Source |
|---|---|---|---|---|
| Model id | `claude-sonnet-5-5` | `claude-opus-5-5` | `claude-fable-5-2` | MODELS: "Claude API ID \| `claude-fable-5-2` \| `claude-opus-5-5` \| `claude-sonnet-5-5` \| `claude-haiku-5-5`"; "Every Claude model ID is a pinned snapshot, including the dateless IDs used from the 4.6 generation on." |
| Input | $2 | $4 | $8 | PRICE (per MTok; columns base input, 5m cache writes, 1h cache writes, cache hits and refreshes, output): "Claude Fable 5.2 \| $8 / MTok \| $10 / MTok \| $16 / MTok \| $0.20 / MTok1 \| $40 / MTok"; "Claude Opus 5.5 \| $4 / MTok \| $5 / MTok \| $8 / MTok \| $0.20 / MTok2 \| $20 / MTok"; "Claude Sonnet 5.5 \| $2 / MTok \| $2.50 / MTok \| $4 / MTok \| $0.10 / MTok2 \| $10 / MTok". |
| 5-minute cache write | $2.50 | $5 | $10 | same rows |
| 1-hour cache write | $4 | $8 | $16 | same rows |
| Cache read | $0.10 (0.05x) | $0.20 (0.05x) | $0.20 (0.025x) | PRICE: "1 Cache hits and refreshes on Claude Fable 5.2, Claude Mythos 5.2, Claude Fable 5.1, and Claude Mythos 5.1 are priced at 0.025x the base input price." "2 Cache hits and refreshes on Claude Opus 5.5 and Claude Sonnet 5.5 are priced at 0.05x the base input price." |
| Output | $10 | $20 | $40 | same rows |
| Price by prompt size | none | none | none | PRICE: "Claude 4.6 and later models (except Claude Haiku 5.5) … include the full 1M token context window at standard pricing. (A 900k-token request is billed at the same per-token rate as a 9k-token request.)" |
| Context window / max output | 1M / 128K | 1M / 128K | 1M / 128K | MODELS: "Context window \| 1M tokens \| 1M tokens \| 1M tokens \| 1M tokens"; "Max output \| 128K tokens …"; "Max output: Synchronous Messages API limit." |
| Fast mode (we refuse it) | not offered | $8 / $40 | $16 / $80 | PRICE: "Claude Fable 5.2 \| $16 USD / MTok \| $80 USD / MTok"; "Claude Opus 5.5 \| $8 USD / MTok \| $40 USD / MTok"; available "for Claude Fable 5.2, Claude Mythos 5.2, Claude Opus 5.5, and Claude Opus 5". |
| Tool-use system prompt | 286 tokens | 286 tokens | **Not found** | PRICE: "Claude Opus 5.5 \| 286 tokens"; "Claude Sonnet 5.5 \| 286 tokens"; the table has no Fable 5.2 row. Counted in `usage` either way. |
| US-only inference | 1.1x | 1.1x | 1.1x | PRICE: "For Claude 4.6 and later models, specifying US-only inference through the `inference_geo` parameter incurs a 1.1x multiplier on all token pricing categories". |

**Against `lib/agent/prices.ts`.** Every figure agrees. The table holds (millionths of a dollar per
million tokens, `prices.ts:29-43`): Fable 8,000,000 / 10,000,000 / 16,000,000 / 200,000 / 40,000,000;
Opus 4,000,000 / 5,000,000 / 8,000,000 / 200,000 / 20,000,000; Sonnet 2,000,000 / 2,500,000 / 4,000,000 /
100,000 / 10,000,000 (input, 5-minute write, 1-hour write, cache read, output), one tier each; limits
128,000 output and 1,000,000 context for all three (`prices.ts:153-159`); fast mode Fable 16/80 and
Opus 8/40 (`usage.ts:45-49`). The file's header still says "FROM EVIDENCE, NOT YET SPOT-CHECKED"
(`prices.ts:3`): this reading of the pricing page is that spot check, and it found no difference.

**Models our table lacks that the agent can be moved to without our asking** (§3: the Agent SDK's
refusal fallback). PRICE: "Claude Opus 5 \| $5 / MTok \| $6.25 / MTok \| $10 / MTok \| $0.50 / MTok \|
$25 / MTok"; "Claude Opus 4.8 \| $5 / MTok \| $6.25 / MTok \| $10 / MTok \| $0.50 / MTok \| $25 / MTok";
"Claude Sonnet 5 \| $2 / MTok3 \| $2.50 / MTok \| $4 / MTok \| $0.20 / MTok \| $10 / MTok3", with footnote
3: "The $2/$10 … pricing for Claude Sonnet 5 … is now the standard price." None of `claude-opus-5`,
`claude-opus-4-8`, `claude-sonnet-5` is in `prices.ts`. Note that both Opus targets cost **more** than
Opus 5.5 on every kind.

---

## 2. Thinking and effort

### 2.1 What the API accepts

| Fact | Source | Quoted words |
|---|---|---|
| Per-model table | THINK | "Model \| No `thinking` field \| `"adaptive"` \| `"enabled"` with `budget_tokens` \| `"between_tools"` \| `"disabled"`"; "Claude Opus 5.5 \| Adaptive thinking \| Adaptive thinking \| 400 error \| 400 error \| 400 error"; "Claude Sonnet 5.5 \| Adaptive thinking \| Adaptive thinking \| 400 error \| Up-front thinking off at `high` effort or below \| 400 error"; "Claude Fable 5.2 \| Adaptive thinking \| Adaptive thinking \| 400 error \| 400 error \| 400 error". |
| Cannot be turned off | THINK | "Claude Fable 5.2, Claude Mythos 5.2, … Claude Opus 5.5, and Claude Mythos Preview reject `thinking: {type: "disabled"}`. Thinking can't be turned off on these models." Sonnet: "Claude Sonnet 5.5 also has thinking on by default, and it rejects `thinking: {type: "disabled"}` with a 400 error. To turn off up-front thinking, send `thinking: {type: "between_tools"}` instead." |
| `budget_tokens` | THINK; MIG-O; MIG-F | THINK table: "400 error" in the `"enabled"` column for all three. MIG-O: "`thinking: {"type": "disabled"}` and manual thinking budgets (`thinking: {"type": "enabled", "budget_tokens": N}`) are rejected." MIG-F: "Both `thinking: {type: "disabled"}` and manual extended thinking (`thinking: {type: "enabled", budget_tokens: N}`) return a 400 error." |
| `display` | THINK | "`"omitted"` … This is the default on Claude Fable 5.2, … Claude Opus 5.5, … Claude Sonnet 5.5". "`"updates"` (beta): reasoning blocks are returned with an empty `thinking` field, as with `"omitted"`, and the short progress updates … come back as readable text. Requires the beta header `thinking-display-updates-2026-08-18`." "Without the header, the API rejects the value with the same 400 `invalid_request_error` as an unknown `display` value." Progress updates: "On Claude Fable 5.2, Claude Mythos 5.2, Claude Fable 5.1, Claude Mythos 5.1, Claude Opus 5.5, Claude Sonnet 5.5, and Claude Fable 5, the model can write a progress update between tool calls." |
| Billing | THINK | "the tokens Claude spends reasoning are billed as output tokens, even when the thinking text isn't returned to you, and they count toward `max_tokens` alongside the response text." "You're still charged for the full thinking tokens. Omitting reduces latency, not cost." "The progress update counts toward `usage.output_tokens` at its full length". |
| Reported in `usage` | SDK-TS | "`thinkingTokens` counts the thinking tokens this model generated. `outputTokens` already includes them, so don't add the two together." (The API's `usage.output_tokens_details.thinking_tokens` is seen on real replies, probe §2; our gateway reads it as a breakdown of `output_tokens`, `usage.ts:193-203`.) |
| Ceiling | THINK | "You need a hard ceiling on spend: use `max_tokens`. Effort is soft guidance. `max_tokens` is a strict limit." |

### 2.2 Effort

| Fact | Source | Quoted words |
|---|---|---|
| What it is | EFFORT | "The effort parameter affects all tokens in the response, including: Text responses and explanations; Tool calls and function arguments; Thinking (when active)". "Set `output_config.effort` on the request. With no value, the model's default level applies." |
| API defaults | MODELS; EFFORT | MODELS: "Default effort \| `high` \| `medium` \| `high` \| `medium`" (Fable 5.2, Opus 5.5, Sonnet 5.5, Haiku 5.5). EFFORT: "Most Claude models default to high effort …; Claude Opus 5.5 and Claude Haiku 5.5 default to medium." |
| Levels | EFFORT | "Claude Fable 5.2 supports all five effort levels. The API default is `high`." "Claude Opus 5.5 supports all five effort levels, and `medium` is the default." "Claude Sonnet 5.5 supports all five effort levels, and `high` is the default on the Claude API." |
| Opus 5.5 | EFFORT | "Adaptive thinking is always on and can't be turned off, so effort is the primary control for how much the model reasons and what a request costs. Requests that set `thinking: {"type": "disabled"}` return a 400 error at every effort level." |
| Fable 5.2 | EFFORT | "Start with `high`. … At `high` and above, set a large `max_tokens`. It's a hard limit on total output (thinking plus response text)." |
| Effort per message | PME | Supported models include "claude-fable-5-2", "claude-opus-5-5", "claude-sonnet-5-5". GWP: "On Opus 5.5, Sonnet 5.5, Haiku 5.5, Fable 5.2, and Fable 5.1, a beta header pairs with `output_config.effort` on `role: "system"` entries." |

### 2.3 What the Agent SDK sends

| Fact | Source | Quoted words |
|---|---|---|
| `thinking` option | SDK-TS | "`thinking` \| `ThinkingConfig` \| `{ type: 'adaptive' }` for supported models \| Controls Claude's thinking/reasoning behavior". `ThinkingConfig`: "`{ type: "disabled" }; // Turn thinking off where the model and provider allow it`". |
| `effort` option | SDK-TS | "`effort` \| `'low' \| 'medium' \| 'high' \| 'xhigh' \| 'max'` \| `undefined` \| Controls how much effort Claude puts into its response." |
| Claude Code's effort default | MCFG | Resolution order, last step: "The model's default effort: Fable 5.2, Opus 5.5, Sonnet 5.5, and Haiku 5.5 default to `medium`". So with `AGENT_EFFORT` unset, Fable runs at `medium`, not the API's `high` (our probe measured `medium` sent for sonnet and opus; Fable was not probed). |
| Environment variables | ENV | `CLAUDE_CODE_EFFORT_LEVEL`: "Set it to `auto` or `unset` to have Claude Code send no effort level, so that the API applies its own default for the model." `CLAUDE_CODE_DISABLE_THINKING`: "Set to `1` to omit the `thinking` parameter … On models that think by default, the model may still think." `MAX_THINKING_TOKENS`: "Set to `0` to disable thinking on the Anthropic API, except on Opus 5.5, Sonnet 5.5, Haiku 5.5, and the Fable models, which can't have thinking turned off." MCFG: "You can't turn thinking off on Opus 5.5, Sonnet 5.5, Haiku 5.5, or the Fable models." |
| What the CLI sends to a gateway | GWP | "Claude Code sends `thinking: {"type": "adaptive"}` for Claude Opus 4.6, Claude Sonnet 4.6, Claude Haiku 5.5, Claude Fable 5, and later models". "When a `400` says the `thinking.type` value `enabled` or `adaptive` isn't supported, Claude Code retries once with the other type". |

### 2.4 Would a request built for Sonnet be rejected by Opus or Fable?

- The five settings that return 400 are the same on all three. MIG-S: "It sets an effort level and leaves
  out five settings that return a 400 error: thinking budgets, sampling parameters, assistant prefill,
  forced tool choice, and `thinking: {"type": "disabled"}`." MIG-O lists the same (thinking, tool
  choice, sampling, prefill); MIG-F: "Both models always think adaptively and return a 400 error for
  forced tool choice, so those parts of your requests carry over." A request Sonnet 5.5 accepts is
  therefore not rejected by Opus or Fable on these grounds.
- The one value Sonnet accepts and the others refuse is `thinking: {type: "between_tools"}` (THINK
  table). Our runner never asks for it and the probe did not see the CLI send it.
- `AGENT_THINKING=disabled`: the CLI sends no `thinking` field (README, measured), which THINK's table
  makes "Adaptive thinking" on all three. So it is **accepted but does nothing**: thinking stays on. If
  a later CLI honoured the SDK's `thinking: {type: 'disabled'}` that `runner.ts:241` also passes, all
  three would return 400.
- `display: "updates"`: progress updates exist on all three (above); whether each accepts the value was
  not stated per model. Probe §4: on a 400 the CLI "re-sent both requests with fewer betas (dropped
  `thinking-token-count`, `thinking-display-updates`, then `thinking.display`)", so a refusal of it
  would cost a few unbilled 400s, not the turn.
- Data retention (§7) is the one condition that rejects **every** Fable request regardless of its shape.

---

## 3. Stop reasons and refusals

| Fact | Source | Quoted words |
|---|---|---|
| The values | STOP | "`end_turn`", "`max_tokens`", "`stop_sequence`", "`tool_use`", "`pause_turn`" ("A server-tool loop reached its iteration limit."), "`refusal`" ("Claude declined to respond."), "`model_context_window_exceeded`" ("The response filled the model's context window."). No per-model list; nothing found that one of the three returns and another does not. |
| Which models refuse | REF | "Claude Fable 5.2, Claude Fable 5.1, Claude Fable 5, Claude Opus 5.5, Claude Opus 5, Claude Sonnet 5.5, and Claude Haiku 5.5 include safety classifiers that can decline a request. When that happens, you receive a normal response, not an error, with `stop_reason: "refusal"`." So Sonnet, which runs today, can refuse too. |
| What accompanies it | REF | "`category`: names the policy area"; "`explanation`: a human-readable description. The text is not stable, so display it rather than parse it." "`stop_details` itself is `null` for every stop reason other than `refusal`." Categories: `"cyber"`, `"bio"`, `"frontier_llm"`, `"reasoning_extraction"`, `"general_harms"`. "A refusal can arrive before any output, or mid-stream after partial output." |
| Billing | REF | "a refusal that arrives before any output is billed when its `stop_details.category` is `"bio"`, `"frontier_llm"`, or `"reasoning_extraction"`. … A refusal before any output in any other category, or with a `null` category, is not billed. Either way, `content` is empty and token counts appear in `usage`." "A mid-stream refusal bills the input tokens and the output already streamed at normal rates." |
| `reasoning_extraction` | REF | "A `reasoning_extraction` refusal usually comes from a prompt that asks the model to put its thinking or reasoning in the output". Listed for Fable 5.2, Opus 5.5 and Sonnet 5.5 alike. (A grep of `lib/runner/instructions.md`, `engine/GUIDE.md` and `lib/runner/tools.ts` for reasoning, thinking, scratchpad found nothing asking for it.) |
| Fallbacks: what they are, default | REF | "set `fallbacks` to `"default"`, and the API retries a declined request on the fallback model Anthropic recommends for its refusal category." It is opt-in and in beta: "Set the `fallbacks` parameter to the string `"default"` and send the `server-side-fallback-2026-07-01` beta header." The probe saw no such beta from the CLI. |
| Fallback targets | CREDIT; MIG-F | CREDIT: "For Claude Fable 5.2, Claude Fable 5.1, Claude Fable 5, and Claude Opus 5.5, those are Claude Opus 4.8 (`claude-opus-4-8`) and Claude Opus 5 (`claude-opus-5`). … For Claude Sonnet 5.5, it is Claude Sonnet 5 (`claude-sonnet-5`)." MIG-F: "Server-side fallback doesn't retry a request declined with `"reasoning_extraction"`." |
| **The Agent SDK switches model on its own** | MCFG | "Fable models and Opus 5.5: biology-flagged requests re-run on Opus 5, and cybersecurity-flagged requests re-run on Opus 4.8." "Sonnet 5.5: cybersecurity-flagged requests re-run on Sonnet 5. Biology-flagged requests end with a refusal instead". "After a fallback, the session continues on the fallback model." |
| On by default | SETREF; ENV | `switchModelsOnFlag`: "Default: unset. Claude Code switches automatically, though it may ask first in an interactive session"; `false`: "where no dialog can show, such as a `-p` run, the flagged request ends as an error". ENV: "`CLAUDE_CODE_DISABLE_REFUSAL_FALLBACK` \| Set to `1` to turn off the automatic model switch when a safety classifier flags a request". Our runner sets neither (`settingSources: []`, `runner.ts:224`; env `runner.ts:178-186`). |
| How the SDK tells the host | SDK-TS; D.TS | SDK-TS: "`SDKModelRefusalFallbackMessage`, `subtype: "model_refusal_fallback"`: emitted when the model ends the stream with a refusal and the turn is retried on a fallback model. Carries `original_model` and `fallback_model`." "`SDKModelRefusalNoFallbackMessage`, `subtype: "model_refusal_no_fallback"`: emitted when … no retry runs". D.TS:6230: "the turn is retried once on a fallback model … When `scope` is "session" …, the swap is made persistent for the session". |
| Result of a refused turn | SDK-LOOP; SDK-TRBL | SDK-LOOP: "The result also includes a `stop_reason` field … `refusal` (the model declined the request)." "To detect refusals, check `stop_reason === "refusal"`". SDK-TRBL, under "structured_output is None but the result says success": "A request that Claude declined: to detect this case in your code, check the result message's `stop_reason` for `"refusal"`." So a refused turn can end with `subtype: "success"`. |
| Trying again | CC-ERR | "The check evaluates the full conversation, not only your latest prompt, so sending a new message in the same session usually re-triggers the same refusal. The same applies after exiting and reopening the session with `--continue` or `--resume`, since the transcript on disk still contains the triggering content." |
| Retries | — | Nothing found saying the SDK retries a refusal on the **same** model. |

**What our code does on a refusal (read, not run).**

1. *Fallback request.* With the default, the CLI re-sends the refused request on `claude-opus-5`,
   `claude-opus-4-8` or `claude-sonnet-5` (by model and category, above). None is in the price table, so
   the gateway answers **400** "model … has no price, so a call to it cannot be charged; nothing was
   forwarded" with `x-should-retry: false` (`server.ts:618-621`). Probe §4 saw the CLI re-send a 400 up
   to five times with fewer betas, each refused at no cost. What the CLI then does after a failed
   fallback is **not found**. This applies to Sonnet as it runs today (cyber category), not only to
   Opus and Fable; Opus and Fable add the bio category.
2. *The turn.* The runner does not read `stop_reason` or the two refusal messages. A result with
   `is_error` becomes `failed: api_error 400 …, ours: true` (`runner.ts:335-339`); a `success` result
   with no turn-ending tool gets one more model request (`CHOOSE_PROMPT`, `runner.ts:263-266`), likely
   refused again, then `failed: no_ending …` (`runner.ts:341`).
3. *The creator* is told "Something went wrong on our side. You can try again." (`worker.ts:1218`); the
   team gets `project_turn_failed` (`worker.ts:945`). Nothing says the content was declined.
4. *Stuck.* Trying again resumes the same conversation (`worker.ts:937-943` keeps `session_id`), which
   "usually re-triggers the same refusal" (CC-ERR). Only `resume_failed` starts a new conversation from a
   recap (`worker.ts:574-584`). So the project stays stuck until the conversation is replaced.
5. *Charges.* The gateway prices every reply's `usage` whatever its `stop_reason` (`meter.ts:121-156`).
   A refusal before any output in `cyber`, `general_harms` or a null category is **not billed by
   Anthropic** but still carries "token counts … in `usage`" (REF), so the creator is charged for it.
   Nothing is charged twice by the gateway itself: each request is one call. The extra `CHOOSE_PROMPT`
   request is a second, separately charged request.
6. *If `fallbacks` were ever sent* (the CLI was not seen sending it; the gateway does not refuse it,
   `usage.ts:381`): REF says "The top-level `model` field reports the model that produced the returned
   message" and "The `usage.iterations` array is the per-attempt record of what you're billed. The
   top-level `usage` counts describe only the attempt that produced the returned message. Tokens from
   different models are never summed into one field." Our gateway would price the fallback model's
   tokens at the requested model's rate (`usage.ts:313-323`) and add iteration sums beyond the totals at
   that rate (`usage.ts:204-234`): a floor, raised to the team; for Opus 5.5 falling back to Opus 4.8 or
   Opus 5 that is **less** than Anthropic bills ($4 vs $5 input, $20 vs $25 output).

---

## 4. Tools

| Fact | Source | Quoted words |
|---|---|---|
| Forced tool choice | DEFTOOLS | "Claude Fable 5.2, Claude Mythos 5.2, Claude Opus 5.5, Claude Sonnet 5.5, Claude Fable 5.1, and Claude Mythos 5.1 \| `any` and `tool` return a 400 error." Same on all three. NEW-O and NEW-S quote the error: "tool_choice: type "tool" and "any" are not supported for this model." |
| Our code | grep; probe §1 | No `tool_choice` in `lib/runner`; none in the body the CLI sends (§0). Nothing found in the Claude Code pages read about the SDK forcing a tool. |
| Parallel tool calls | PARTOOLS | "Parallel tool use is on by default." A note on fewer parallel calls names only "Claude Fable 5.1 in long agent loops". No difference among the three found. |
| JSON escaping | TOOLTRBL | "String comparison on tool inputs fails with newer models \| Unicode and forward-slash escaping differs between model versions \| Parse with `json.loads()` or `JSON.parse()`. Never do raw string matching on serialized input." Our tools receive parsed arguments from the SDK's MCP server (`lib/runner/tools.ts`). |
| Strict tools | MIG-F | "In an organization with customer-managed encryption keys (CMEK), Claude Opus 5.5 supports structured outputs and Claude Fable 5.2 doesn't." Our tools set no `strict` (grep). |
| Text between tool calls | NEW-O | "Text between tool calls comes back in thinking blocks. … At the default `display: "omitted"`, an application that streams them to its users goes quiet between tool calls, with no error." NEW-F: "Long runs of tool calls can pass with little user-facing text." Our runner reads tool calls, not text. |
| Subagents | MIG-F | "In an agentic coding product at higher effort levels, such as `xhigh` and `max`, Anthropic observed Claude Fable 5.2 using subagents to review its own work." Our runner offers no built-in tool (`tools: []`), so no subagent tool. |

---

## 5. The conversation across a model switch

| Fact | Source | Quoted words |
|---|---|---|
| Switching works, no error | PRES | "Change `model` and keep sending the whole conversation. A thinking block that the new model or account can't use never causes an error. The API drops it for that request and doesn't bill it, and Claude answers without that reasoning." |
| Who reads whom (Claude API) | PRES | Rows "Model you move from \| To Claude Fable 5.2 … \| To Claude Fable 5.1 … \| To Claude Opus 5.5 \| To Claude Sonnet 5.5 \| To Claude Haiku 5.5": "Claude Sonnet 5.5 \| ✅ \| — \| ✅ \| ✅ \| —"; "Claude Opus 5.5 \| ✅ \| ✅ \| ✅ \| — \| —"; "Claude Fable 5.2 or Claude Mythos 5.2 \| ✅ \| — \| — \| — \| —". |
| Going back | PRES | "Claude Opus 5.5 can't read Claude Fable 5.1's blocks, so the API drops them for its request. Back on Claude Fable 5.1, they're read again, because the API never changes your `messages`. On a switch, reasoning is lost permanently only if your code removes it." |
| Fable to Opus | MIG-F | "A conversation that moves from Claude Fable 5.2 to Claude Opus 5.5 keeps its text and tool calls, but the turns after the switch run without Claude Fable 5.2's reasoning. … Expect higher cost and latency on the first turn after the switch." |
| Preserved-thinking models | PRES | "The models with preserved thinking are Claude Fable 5.2, Claude Mythos 5.2, Claude Fable 5.1, Claude Mythos 5.1, Claude Opus 5.5, Claude Sonnet 5.5, and Claude Haiku 5.5." |
| The check on edited history | PREFIX | "A prefix check fails if `system`, `tools`, or an earlier message changed after Claude produced a block." Outcome when it fails: "Claude Fable 5.2 \| 400 error"; "Claude Opus 5.5 \| Possible 400 error"; "Claude Sonnet 5.5 \| Possible 400 error". "A change can be as small as one word of a tool description." Not counted: "`model`, `effort`, `max_tokens`, `tool_choice`, `metadata`, `thinking.display`, and other parameters". |
| Who it affects | PREFIX | "You have nothing to change if one of these is true: … The Claude Agent SDK manages the history, and the system prompt you give the SDK stays the same." |
| What the SDK does on that 400 | GWP | "When the upstream rejects a thinking signature, including with a `400` whose message says the block is `bound to a different conversation`, Claude Code removes earlier thinking blocks from the request, retries, and keeps them out of every later request. New responses still include thinking". "Most of this retry logic matches on the upstream's error wording, so forward error response bodies unmodified." Our gateway forwards them unmodified (`server.ts:15-16, 921`). |
| Things the SDK itself edits | CC-CACHE | "When the next request would pass either limit, Claude Code removes a batch of the oldest images and PDFs from what it sends". (Our agent is sent frames as images.) |
| Summaries and compaction | PREFIX; CTXED | PREFIX: "Compaction at a token threshold and context editing change only what Claude reads, so they never count." CTXED: "On models with preserved thinking, server-side context management never invalidates thinking blocks. Client-side edits to earlier turns can invalidate the thinking blocks in every later assistant turn." `context_management` (which the CLI sends, `clear_*` edits only allowed by `usage.ts:391-407`) lists all three models as supported. |
| Account binding | PRES | "Thinking blocks from Claude Fable 5.2, Claude Mythos 5.2, Claude Sonnet 5.5, and Claude Haiku 5.5 work only in the account that produced them or a linked one. In any other account, the API drops them, with no error." |
| After a refusal fallback | PRES | "None of the permitted fallback models can read the refusing model's thinking, so the fallback model answers without it." |
| Resuming an SDK session on another `model` | SDK-TS; SDK-CONF; sessions pages | **Not found** for `resume` with a different `model`. What is documented: `setModel()` "Changes the model (only available in streaming input mode)" (SDK-TS); in Claude Code, "Switching with `/model` means the next request reads the entire conversation history with no cache hits, even though the content is identical" (CC-CACHE). Our session record stores no model (`lib/projects/sessions.ts`). |

**Our code against this.** Within one deployment our `system` and `tools` are the same every turn: the
prompt depends only on whether the worker has commands and a reporter (`runner.ts:146-151`), both fixed
per worker (`worker.ts:537-547`). They change when a deploy changes `lib/runner/instructions.md`,
`engine/GUIDE.md`, a tool's description (some embed settings, e.g. `commands.maxSeconds`,
`tools.ts:481`) or the SDK version. After such a change, every resumed conversation's earlier thinking
fails the prefix check: on Fable 5.2 a 400 each time, on Opus and Sonnet possibly; per GWP the CLI then
drops earlier thinking and goes on.

**Verdict.** Switching Sonnet → Opus → Fable and back between turns is **documented to work, with
losses**: no error from the switch itself; Sonnet → Opus, Sonnet → Fable and Opus → Fable keep the
earlier reasoning; Opus → Sonnet and Fable → anything run without the earlier model's reasoning (dropped,
not billed) until the conversation returns to a model that reads it. Whether the Agent SDK accepts
`resume` with a different `model` is not stated anywhere read.

---

## 6. Prompt caching across a switch

| Fact | Source | Quoted words |
|---|---|---|
| Caches are per model | CREDIT; CC-CACHE | CREDIT: "Prompt caches are per-model. When a model declines a request and you retry on another model, the conversation prefix already cached for the first model must be written into the new model's cache in full." CC-CACHE: "Model: each model has its own cache. Switching models recomputes the entire request even when the content is identical." |
| Minimum cacheable prefix | CACHE | "512 tokens for Claude Fable 5.2, … Claude Opus 5.5, Claude Opus 5, Claude Sonnet 5.5, … and Claude Haiku 5.5". Same for all three. |
| Effort and thinking changes | THINK | "On models that support per-message effort, an effort change carried in a `role: "system"` message inside `messages` leaves the cached prefix intact." "A thinking block the API drops under any preserved-thinking condition changes the cached prefix from that block's position onward." |
| Cache writes and rate limits | RATE | "`cache_creation_input_tokens` (tokens being written to cache) ✓ Count toward ITPM"; "`cache_read_input_tokens` … ✗ Do NOT count toward ITPM". |

**What a switch costs once** (arithmetic on the quoted prices, 5-minute cache, as `AGENT_PROMPT_CACHE_1H`
is off by default): the first request on the new model writes the whole conversation into its cache.
For a conversation of 100,000 tokens: on Sonnet the next turn would read it for 100,000 × $0.10/M =
$0.01; switched to Opus it writes it for 100,000 × $5/M = $0.50; to Fable, 100,000 × $10/M = $1.00; back
to Sonnet after its 5-minute cache expired, 100,000 × $2.50/M = $0.25. Thinking blocks the new model
cannot read are dropped and not billed, which makes the prefix smaller but also moves the cache boundary
from the first dropped block on.

---

## 7. Limits and conditions

### 7.1 Rate limits

| Fact | Source | Quoted words |
|---|---|---|
| Start tier (RPM, ITPM, OTPM) | RATE | "Claude Fable 5.2 \| 4,000 \| 500,000 \| 100,000"; "Claude Opus 5.5 \| 4,000 \| 2,000,000 \| 400,000"; "Claude Sonnet 5.5 \| 4,000 \| 2,000,000 \| 400,000". |
| Build tier | RATE | "Claude Fable 5.2 \| 10,000 \| 1,500,000 \| 300,000"; "Claude Opus 5.5 \| 10,000 \| 5,000,000 \| 1,000,000"; "Claude Sonnet 5.5 \| 10,000 \| 5,000,000 \| 1,000,000". |
| Separate buckets | RATE; MIG-F | RATE: "Claude Fable 5.2 has a separate rate limit and is not part of this combined bucket." "Claude Opus 5.5 and Claude Opus 5 each have a separate rate limit". MIG-F: "Claude Fable 5.2's rate limit is separate from Claude Opus 5.5's, with lower token limits at each tier." |
| A new account | RATE | "New organizations and organizations with limited usage history may start in the Evaluation tier, with limits below the standard limits shown on this page while account history is established." Evaluation-tier figures: **not found**. Which tier our account is on: not stated by any page (the Console's Rate limits page shows it). |
| Output and `max_tokens` | RATE | "The `max_tokens` parameter does not factor into OTPM rate limit calculations". |
| Ramp limits | RATE | "A ramp limit caps how fast your organization's token usage on a model can grow. … The step and the starting amount vary by model and can change." |

### 7.2 Access to Fable

| Fact | Source | Quoted words |
|---|---|---|
| No approval needed | MIG-F | "On the Claude API, Claude Fable 5.2 doesn't require access approval. Claude Mythos 5.2 is available only to organizations verified through Anthropic's verification programs". |
| 30-day retention | FABLE; MIG-F | FABLE: "Claude Fable 5.2 requires 30-day data retention and isn't available under legacy zero data retention (Legacy ZDR) unless expressly authorized by Anthropic." MIG-F: "On the Claude API, a request from an organization or workspace without 30-day retention returns a 400 `invalid_request_error`." |
| The error | RET | "requests to Claude Fable 5 from an organization whose data retention configuration does not meet this requirement return a `400 invalid_request_error`": "In order to access this model, your organization or workspace must have data retention enabled." (The page's example names Fable 5.) |
| Standard accounts | COVERED | "30-day minimum retention by default. Prompts and model completions are retained for at least 30 days and then automatically deleted, unless they are subject to a safety investigation or we are legally required to maintain them." "All commercial customers can use Claude Fable 5.2, Fable 5.1, and Fable 5 today under the standard policies described above." "Retained data is assessed by automated safety systems designed to flag harmful content." |
| Contrast with the others | RET | "Conversation content (your prompts and Claude's outputs) is not retained by default; the exception is Covered Models, which require 30-day retention." |
| Platforms | FABLE | "Claude API, Amazon Bedrock (bedrock-runtime), Claude Models on Google Cloud (Google managed), Microsoft Foundry, Claude Platform on AWS, Claude Models on Google Cloud (Anthropic managed)". Region conditions on the Claude API: none found beyond `inference_geo` (priced 1.1x, allowed by our gateway). |
| Priority Tier | MIG-F | "Neither model is supported on Priority Tier." (Our gateway refuses any `service_tier` but `standard_only`.) |

### 7.3 Response time and our time limits

| Fact | Source | Quoted words |
|---|---|---|
| Comparative latency | MODELS | "Comparative latency \| Moderate \| Moderate \| Fast \| Fastest" (Fable 5.2, Opus 5.5, Sonnet 5.5, Haiku 5.5); "Actual latency depends on prompt length, output length, and thinking effort." No times in seconds or tokens per second found. |
| Long requests | THINK | "Expect longer response times when thinking is active, because generating thinking blocks adds processing time. For workloads that push thinking above roughly 32k tokens per request, use batch processing to avoid networking issues: such requests can run long enough to hit system timeouts and open connection limits." |
| Silence in a stream | THINK; STREAM | THINK: "When streaming with `display: "omitted"`, no thinking text is streamed. Each thinking block streams a `thinking_delta` with an empty `thinking` string, then its `signature_delta`." "expect a pause of several seconds before a progress-update block opens". STREAM: "Event streams might also include any number of `ping` events." No ping interval found. |
| Claude Code's own limits | NET; ENV | NET, byte-level watchdog: "180 seconds on the direct Anthropic API. 300 seconds on … and through a custom `ANTHROPIC_BASE_URL`"; first-byte deadline "180 seconds on the direct Anthropic API … plus one second per 32KB of request body". ENV `CLAUDE_STREAM_IDLE_TIMEOUT_MS`: "the minimum is `300000` (5 minutes); lower values are silently clamped to absorb extended thinking pauses and proxy buffering". ENV `API_TIMEOUT_MS`: "The default is 600000, or 10 minutes". |

**Our limits against these.** The gateway cuts a streamed reply after **60 s** without headers and
**120 s** of silence (`server.ts:293-294`; `run-worker.ts:511-512`), both shorter than what Claude Code
itself tolerates (180 s to the first byte on the direct API, 300 s of silence through a gateway) and
shorter than the 5-minute floor Claude Code puts on its own idle timer "to absorb extended thinking
pauses". The `run-worker.ts:491` comment "the stream carries ping events through pauses" has no interval
behind it in any page read. A request with thinking at Fable's or Opus's higher efforts is the case
where those limits would first be met. The 60-minute cap per reply (`server.ts:296`) is above anything
documented.

---

## 8. Other changes between these models that a Sonnet request would meet

- **Effort default and length of thinking.** MIG-F: "Claude Opus 5.5 defaults to `medium`, so a request
  that omits `effort` runs one level higher on Claude Fable 5.2." Our CLI sends `medium` for all three
  when `AGENT_EFFORT` is unset (MCFG), so Fable runs below its recommended starting level. MCFG: "At a
  given level, Opus 5.5 tends to think more per turn than Opus 5."
- **A small `max_tokens`.** MIG-F: "Thinking tokens count toward `max_tokens`, so a request with a small
  `max_tokens` can stop with `stop_reason: "max_tokens"` after a `thinking` block and before any text."
  "Prompt lines that ask for less thinking don't stop the model from thinking at `medium` effort and
  above". (The first real video already lost one Sonnet request this way at 16,000.)
- **Sampling parameters and prefill**: rejected on all three (MIG-S, MIG-O, MIG-F), so nothing new.
- **Advisor tool**: MIG-F: "A Claude Fable 5.2 executor accepts only Claude Fable 5.2 or Claude Mythos
  5.2, and any other advisor returns a 400 error." The probe saw the advisor beta only with nonessential
  traffic on; our gateway always turns it off (`server.ts:121`).
- **Computer use**: MIG-F, MIG-O require `computer_toolset_20260801`. We do not use it.
- **Fast mode**: available on Opus 5.5 and Fable 5.2, not on Sonnet 5.5 (PRICE); our gateway refuses
  `speed` other than standard (`usage.ts:360`).
- **Account-bound thinking** (§5): replaying a stored conversation through another Anthropic
  organisation drops Fable 5.2 and Sonnet 5.5 thinking, with no error.
- Nothing else in MIG-O "What every request to Claude Opus 5.5 must satisfy" or MIG-F "Migrating to
  Claude Fable 5.2 from Claude Opus 5.5" bears on a request our runner sends.

---

## A. Would it run?

| Model | Accepted by the provider as our runner sends it today | Priced correctly by our table | Refusals handled | Resumed after a switch | Time limits adequate |
|---|---|---|---|---|---|
| Sonnet 5.5 | **Yes** (measured, first real video). | **Yes** (§1). | **No**: the CLI's cyber fallback goes to `claude-sonnet-5`, which the gateway refuses (`server.ts:618`); the turn fails as "ours", the creator is told nothing useful, retries re-trigger it (§3). | **Yes, with losses**: reads its own and Haiku's thinking only, so a switch back from Opus or Fable drops theirs (PRES table). | Met once in practice: a 133 s Sonnet request completed. Below Claude Code's own limits (§7.3). |
| Opus 5.5 | **Yes, by the documentation**: the same five 400 rules as Sonnet (MIG-O); the CLI sends `thinking` adaptive and `effort` (measured on the stand-in for opus); `AGENT_THINKING=disabled` sends no field, which is adaptive (THINK table). Not run. | **Yes** (§1); fast mode floor right. | **No**, as Sonnet, and for two categories: bio to `claude-opus-5`, cyber to `claude-opus-4-8` (MCFG), both unpriced. | **Yes, with losses**: reads Sonnet's thinking; Fable's is dropped. | **Unknown**: "Moderate" latency (MODELS); thinks more per turn than Opus 5 (MCFG); 60 s / 120 s gateway limits are below Claude Code's 180 s / 300 s. |
| Fable 5.2 | **Yes if the Anthropic organisation has 30-day retention** (the default for commercial accounts without Legacy ZDR, COVERED); otherwise **every request 400** (MIG-F). Request shape as Opus (MIG-F). Not probed even on the stand-in. | **Yes** (§1); cache read 0.025x right. | **No**, as Opus (same targets). | **Yes, with losses**: reads Sonnet's and Opus's thinking; its own is read by no other model. A failed prefix check is a 400 on Fable (not "possible"); the CLI is documented to drop old thinking and retry (GWP). | **Least likely**: "Moderate" latency, default effort `high` on the API, recommended "large `max_tokens`" (EFFORT); same gateway limits. |

## B. What must change in our code before each model is offered

**Would fail**

1. *All three, the choice itself.* `lib/runner/config.ts:73-75` reads one `AGENT_MODEL` for every turn,
   and `lib/gateway/server.ts:618-621` accepts any model in the price table. `REQ-PROD-82` needs the
   project's model per turn and a gateway that refuses any other. Not a model difference, but nothing
   can be offered before it.
2. *All three, refusal fallback.* MCFG: "Fable models and Opus 5.5: biology-flagged requests re-run on
   Opus 5, and cybersecurity-flagged requests re-run on Opus 4.8." "Sonnet 5.5: cybersecurity-flagged
   requests re-run on Sonnet 5." None is in `lib/agent/prices.ts:28-56`, so the gateway refuses the
   re-run with a 400. Either the runner's environment (`lib/runner/runner.ts:178-186`) sets
   `CLAUDE_CODE_DISABLE_REFUSAL_FALLBACK=1` ("Set to `1` to turn off the automatic model switch", ENV), or
   the three fallback models are priced and allowed, and the creator is told the turn ran on another
   model at its price ("After a fallback, the session continues on the fallback model", MCFG).
3. *All three, a refused turn.* `lib/runner/runner.ts:258-267, 317-342` never reads `stop_reason`
   ("To detect refusals, check `stop_reason === "refusal"`", SDK-LOOP) or the
   `model_refusal_fallback` / `model_refusal_no_fallback` messages (SDK-TS). The creator is told
   "Something went wrong on our side" (`lib/projects/worker.ts:1218`) and trying again resumes a
   conversation that "usually re-triggers the same refusal" (CC-ERR): the project is stuck. Opus and
   Fable widen this (bio has a fallback target, so it reaches item 2 first).
4. *Fable only, not code.* The Anthropic organisation and the workspace of the key must have 30-day
   retention: "a request from an organization or workspace without 30-day retention returns a 400
   `invalid_request_error`" (MIG-F).

**Would work but cost or behave worse**

5. *Opus and Fable most, all three.* `lib/gateway/server.ts:293-294` and
   `tools/worker/run-worker.ts:511-512` (60 s to headers, 120 s of silence) are below Claude Code's own
   limits through a gateway (300 s; its idle timer is never below 5 minutes "to absorb extended
   thinking pauses and proxy buffering", ENV). A cut call is abandoned and the CLI retries it; a request
   cut "in the middle of a request that was on track to succeed … is still charged" (provider-costs.md
   §1.1).
6. *All three.* `lib/gateway/meter.ts:121-156` and `usage.ts` charge a refusal's `usage` whatever its
   category; for `cyber`, `general_harms` and a null category before any output "is not billed" (REF),
   so the creator pays for what we were not billed.
7. *All three.* `AGENT_THINKING=disabled` (`config.ts:18-29, 54-59`) is described as "no thinking asked
   for" but changes nothing on these models: "On models that think by default, the model may still
   think" (ENV, `CLAUDE_CODE_DISABLE_THINKING`); THINK's table gives "Adaptive thinking" for no field.
   Sonnet alone has a lower setting (`between_tools`).
8. *Fable mainly.* `AGENT_EFFORT` and `AGENT_MAX_OUTPUT_TOKENS` are one value for every model
   (`config.ts:79-85`). Unset effort runs Fable at `medium` (MCFG) where Anthropic says "Start with
   `high`" (EFFORT); a small output cap "can leave no room for text" (MIG-F).
9. *Fable mainly.* A deploy that changes `instructions.md`, `engine/GUIDE.md` or a tool description
   (`tools.ts:481` embeds settings) makes every resumed conversation fail the prefix check: "Claude Fable
   5.2 \| 400 error" (PREFIX). The CLI recovers by dropping earlier thinking (GWP), so each project pays
   one rebuilt cache and loses its earlier reasoning.
10. *All three, a switch.* The first request on a new model rewrites the whole conversation into its
    cache (§6); `REQ-PROD-82` already says the page must tell the creator. Cache writes also count toward
    ITPM (RATE), which on Fable at the Start tier is 500,000 a minute.
11. *Only if `fallbacks` is ever sent* (not seen from the CLI): `lib/gateway/usage.ts:313-323` prices a
    reply naming `claude-opus-4-8` or `claude-opus-5` at the requested model's rate, under Anthropic's
    price for an Opus 5.5 request; `usage.ts:381` does not refuse the `fallbacks` field.

## C. What only a real request could confirm

Two checks cost nothing (the stand-in upstream used by `tests/runner-thinking.spec.ts`, no model called)
and would settle more than any paid run:

- what CLI 2.1.336 sends for `AGENT_MODEL=claude-fable-5-2` (thinking, display, effort, betas, whether
  it adds `fallbacks`), as already measured for opus;
- what the CLI does when the stand-in answers `stop_reason: "refusal"` with `stop_details.category:
  "cyber"`: which model it asks for next, how it reacts to the gateway's 400, what result reaches the
  runner, and the same with `CLAUDE_CODE_DISABLE_REFUSAL_FALLBACK=1`.

Paid, cheapest first (estimates from the quoted prices; the Sonnet figures are from
`docs/research/first-real-video-2026-12-05.md`):

| Question | Cheapest request | Rough cost |
|---|---|---|
| Does our organisation's retention let Fable 5.2 answer at all? | One direct Messages call to `claude-fable-5-2`, "Hello", effort `low`, small `max_tokens` | under USD 0.01 |
| Does Opus 5.5 / Fable 5.2 accept exactly what our runner sends (betas, `display: "updates"`, `output_config`, `context_management`)? | One first turn through the runner and gateway on each model (Sonnet's plan request cost USD 0.0391; the price ratios are 2x and 4x, cache reads 2x on both) | about USD 0.08 (Opus), 0.16 (Fable) |
| Does a session resume on another `model`, and does Fable keep Sonnet's reasoning (no 400)? | Two short turns: one on Sonnet, the next resumed on Fable | about USD 0.10 to 0.30 |
| Does a long Fable or Opus thinking stream stay inside 60 s / 120 s, and how often are pings sent? | One planning turn at `high` effort, with the gateway logging gaps between chunks | about USD 0.20 to 1.00 (Fable) |
| What a real refusal looks like through our system | Not to be provoked on purpose; the stand-in test above covers our side | — |

## Not found, and where sources say less

- Whether the Agent SDK accepts `resume` with a `model` different from the one that wrote the session
  (sessions, session-storage, typescript, configuration pages read).
- What the CLI does after its fallback request is refused by a gateway; whether a refused turn's result
  has `is_error` (SDK-TRBL implies it can be `success`).
- Fable 5.2's tool-use system prompt token count (PRICE lists Opus 5.5 and Sonnet 5.5 only).
- Evaluation-tier rate limits; which tier our organisation is on.
- Any response time in seconds or tokens per second for any of the three; the interval of `ping`
  events in a stream.
- Whether each of the three accepts `display: "updates"` (THINK names the beta header and the models with
  progress updates, not a per-model acceptance list).
- RET's error example names "Claude Fable 5"; MIG-F states the same 400 for Fable 5.2 in words.
