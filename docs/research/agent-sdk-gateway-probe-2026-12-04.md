# The real Agent SDK behind our gateway: what it does (measured 2026-12-04)

Our own measurement, not a third-party claim. It answers the questions `docs/evidence/agent-sdk.md`
lists as "Not found / not stated" that bear on `REQ-TECH-69` to `73`, by running the real
TypeScript Agent SDK, pointed at `lib/gateway`, which forwarded to the real Anthropic API with a
real key. One machine (Linux x64, Node 22), one afternoon, one SDK version: the behaviour may change
with any release (the SDK is 0.x and the CLI it drives changes often).

Script: `tools/sdk-probe/probe.mts` (it refuses to start without `--spend-limit`; see its header).
Raw records: `tools/sdk-probe/out/` (git-ignored; they hold local paths). Ids below are shortened.

## Set-up

| Item | Value |
|---|---|
| Package added | `@anthropic-ai/claude-agent-sdk` **0.3.336** (`dependencies`, `^0.3.336`) |
| CLI it drives | `claude-cli/2.1.336 (external, sdk-ts, agent-sdk/0.3.336)` (the `user-agent`); native binary from the optional package `@anthropic-ai/claude-agent-sdk-linux-x64` |
| Peers | npm installed them itself, no warnings: `@anthropic-ai/sdk` 1.17.0, `@modelcontextprotocol/sdk` 1.32.2; `zod` 4.6.7 (already ours) deduped. 102 packages added in all. `npm audit` then reported 6 vulnerabilities (3 moderate, 1 high, 2 critical) in the tree; not looked into |
| Model | `claude-haiku-5-5`, `effort: 'low'` |
| Options | `systemPrompt` (one sentence), `tools: []`, `settingSources: []`, `strictMcpConfig: true`, `maxTurns` 2 (3 with the tool), `env` = `gateway.agentEnvironment(runToken, base)` where `base` is only `PATH`, `LANG`, a fresh `HOME` and `CLAUDE_CONFIG_DIR` under `out/`, `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1`, `ENABLE_TOOL_SEARCH=false` |
| Varied | `Options.title` (set or not); `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1` (set or not) |
| Gateway | `lib/gateway` unchanged, `upstreamBaseUrl: https://api.anthropic.com`, an in-memory Charger with a settable balance, the refusal swapped per run through the `creditRefusal` option. A recording server in front of `gateway.handler` logged each request (path, header names, a few header values, a summary of the body) and copied each reply to read its `usage` |
| Key | Read from `.env` inside the script, never put in `process.env`; given only to the gateway. Before any call the script asserted that no variable of the SDK's environment held it and that `ANTHROPIC_API_KEY` there was the run credential. Every request the gateway saw carried the run credential (checked, not printed) |

## Money

Gateway-measured (the Charger's `closeCall` figures): **USD 0.000247** over 6 confirmed calls, plus
1 call left unconfirmed (the title request, finding 1b), counted by the script's guard at a
conservative USD 0.000088. Guard total USD 0.000335; limit USD 0.40. 7 paid (forwarded) calls in
all. Refused requests forwarded nothing and cost nothing.

| Run | Paid calls | Gateway cost (USD) | SDK `total_cost_usd` |
|---|---|---|---|
| baseline, defaults | 2 (1 confirmed, 1 abandoned) | 0.000044 + unconfirmed | 0.0000434 |
| baseline, `title` + quiet traffic | 1 | 0.000046 | 0.0000457 |
| direct non-streamed + streamed (no SDK) | 2 | 0.000012 | — |
| mid-run refusal | 1 | 0.000119 | 0.000118575 |
| resume after it | 1 | 0.000026 | 0.00014409 (session total) |
| 9 refusal runs | 0 | 0 | 0 |

## 1. What reaches the gateway

**With the defaults**, one single-shot `query()` sent the gateway three requests:

| # | Request | Credential | What it is |
|---|---|---|---|
| a | `HEAD /api/hello` | **none** (header names: `connection, user-agent, accept, host, accept-encoding`; user-agent `Bun/1.4.6`) | a reachability check; the gateway answered 401 and logged `request.refused` |
| b | `POST /v1/messages?beta=true` | `x-api-key` = run credential | **an automatic session-title request**: `output_config.format` a JSON schema `{title: string}`, `effort: "medium"`, a ~3,200-character system prompt of its own, `max_tokens` 128000 |
| c | `POST /v1/messages?beta=true` | `x-api-key` = run credential | the turn itself |

1b. **The title request is a real paid call that the gateway could not confirm.** In the single-shot
baseline the CLI process exited right after the result, while (b) was still waiting for its reply;
the gateway recorded `call.abandoned` ("the client disconnected before the reply was read to its
end"). Whether the API billed it is not known. The SDK's own `total_cost_usd` and `modelUsage` do
**not** include it (they counted only (c), 414 input tokens). So, with the defaults, every
single-shot run leaves one unconfirmed call raised to the team, and its cost is in neither figure.

**Setting `Options.title`** (the TS `Options` field: "When provided, the session uses this title
instead of auto-generating one") removed (b). **Setting `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1`
alone** removed (a) **and** (b). With both, the gateway saw exactly one request per turn.

No `count_tokens` request and no other path was seen in any run. Every model request used
`?beta=true`. The credential was always in **`x-api-key`**, never `Authorization`.

Header names on a model request, in order: `accept, content-type, user-agent,
x-claude-code-session-id, x-stainless-arch, x-stainless-lang, x-stainless-os,
x-stainless-package-version, x-stainless-retry-count, x-stainless-runtime,
x-stainless-runtime-version, x-stainless-timeout, anthropic-beta,
anthropic-dangerous-direct-browser-access, anthropic-version, x-api-key, x-app, connection, host,
accept-encoding, content-length`. No `x-claude-code-agent-id` (no subagents ran).

- `anthropic-version`: `2023-06-01`.
- `x-claude-code-session-id`: a UUID equal to the SDK's `session_id`; on resume, the resumed id.
- `anthropic-beta` on the turn, quiet traffic: `interleaved-thinking-2025-05-14,
  context-management-2025-06-27, claude-code-20250219, per-turn-control-2026-07-01,
  mid-conversation-tool-changes-2026-07-01, thinking-token-count-2026-05-13, effort-2025-11-24,
  thinking-display-updates-2026-08-18`. With the defaults it also carried
  `inline-tools-2026-09-15, advisor-tool-2026-03-01`: **the beta set changed with the traffic
  setting** (presumably because some features are switched on from the network). The title request
  carried `structured-outputs-2025-12-15` and not `claude-code-20250219`.
- Body of the turn: `model, messages, system, tools, metadata (user_id), max_tokens: 128000,
  thinking: {type: adaptive, display: updates}, context_management, output_config: {effort: low},
  stream: true`. Three `cache_control` marks. With our one-sentence `systemPrompt` the system text
  was 202 characters in 3 blocks.

## 2. The `usage` of real replies

Non-streamed (a direct call through the gateway, `stream: false`):

```json
{"input_tokens":38,"cache_creation_input_tokens":0,"cache_read_input_tokens":0,
 "cache_creation":{"ephemeral_5m_input_tokens":0,"ephemeral_1h_input_tokens":0},
 "output_tokens":4,"output_tokens_details":{"thinking_tokens":0},
 "service_tier":"standard","inference_geo":"global","speed":"standard"}
```

Streamed, `message_start` (the SDK's own turn):

```json
{"input_tokens":414,"cache_creation_input_tokens":0,"cache_read_input_tokens":0,
 "cache_creation":{"ephemeral_5m_input_tokens":0,"ephemeral_1h_input_tokens":0},
 "output_tokens":4,"service_tier":"standard","inference_geo":"global","speed":"standard"}
```

Streamed, the one `message_delta`:

```json
{"input_tokens":414,"cache_creation_input_tokens":0,"cache_read_input_tokens":0,"output_tokens":4,
 "output_tokens_details":{"thinking_tokens":0},
 "iterations":[{"input_tokens":414,"output_tokens":4,"cache_read_input_tokens":0,
   "cache_creation_input_tokens":0,
   "cache_creation":{"ephemeral_5m_input_tokens":0,"ephemeral_1h_input_tokens":0},"type":"message"}]}
```

`iterations` appeared only on the default run (the one whose beta set included `advisor-tool` and
`inline-tools`); the quiet-traffic and direct replies had no `iterations`. With the tool, the first
reply wrote the cache: `cache_creation_input_tokens: 819` = `ephemeral_5m_input_tokens: 819`, and its
`message_start` said `output_tokens: 23` against 32 in `message_delta` (the start figure is a
placeholder, as evidence section 1 says; the gateway used 32).

- **`server_tool_use` was absent** from every real reply. (The SDK's own result adds
  `server_tool_use: {web_search_requests: 0, web_fetch_requests: 0}` to its totals; that is the
  SDK's, not the API's.)
- `inference_geo` was `"global"`, `speed` `"standard"`, `service_tier` `"standard"` on every reply.
  **The gateway's "standard" lists accepted every real value seen; no call was rejected for them.**
- Every confirmed call was **confirmed** (`call.closed`). Each also logged a warning
  `usage.unknown_fields`: "fields not priced: output_tokens_details" (and ", iterations" on the
  default run). That is a warning on every ordinary call: noise, not a failure.
- The only unconfirmed call was the cut title request (1b).

## 3. Cost: gateway against the SDK

| Run | Tokens (in / out / 5-min cache write / cache read) | Gateway (micro-USD) | SDK `total_cost_usd` and `modelUsage.costUSD` (micro-USD) |
|---|---|---|---|
| baseline, defaults | 414 / 4 / 0 / 0 | 44 | 43.4 |
| baseline, quiet | 437 / 4 / 0 / 0 | 46 | 45.7 |
| mid-run (first reply) | 2 / 32 / 819 / 0 | 119 | 118.575 |
| resume (this call) | 2 / 7 / 109 / 819 | 26 | 25.515 (`model_usage_since_last_result`) |

Token counts in `modelUsage` equalled the gateway's in every run; the SDK's dollars equal ours
before rounding. The difference is only the gateway rounding each call **up** to a whole micro-dollar
(at most USD 0.000001 a call). `modelUsage[...].costBasis` was `"list"`. The exception is the title
request: the SDK counts nothing for it (1b).

## 4. The refusal (`REQ-TECH-71`)

Balance 0, so every model request was refused by the gateway; nothing was forwarded. Every form below
carried `x-should-retry: false` (the default does) and the body
`{"type":"error","error":{"type":<type>,"message":"ViralFarm: credit balance exhausted"}}`. Times are
from the start of `query()`; "requests" counts the model requests the gateway refused (title request
included where it was sent).

| Form | Requests | Retried? | Host saw: assistant `error` | Result | Time to the result |
|---|---|---|---|---|---|
| **402 `billing_error`** (the default) | 2 (title + turn); 1 with quiet traffic | **No** | `unknown` | `subtype: "success"`, `is_error: true`, `terminal_reason: "api_error"`, `api_error_status: 402`, `api_error_type: "billing_error"`, `result: "API Error: 402 ViralFarm: credit balance exhausted"` | 0.3 to 0.6 s |
| 402, **without** `x-should-retry` | 2 | **No** | `unknown` | same | 0.4 s |
| 400 `invalid_request_error` | **5** | **Yes: re-sent both requests with fewer betas** (dropped `thinking-token-count`, `thinking-display-updates`, then `thinking.display`) | `unknown` | `api_error_status: 400` | 0.4 s |
| 403 `permission_error` | 2 | No | **`authentication_failed`**; text "Failed to authenticate. API Error: 403 …" | `api_error_status: 403` | 0.5 s |
| 429 `rate_limit_error`, `retry-after: 3600` | 2 | No | `rate_limit`; "API Error: Request rejected (429) · …" | `api_error_status: 429` | 0.5 s |
| 529 `overloaded_error` | 2 | No | `server_error`; text adds "This is a server-side issue, usually temporary — try again in a moment. If it persists, check your inference gateway (127.0.0.1:…)." | `api_error_status: 529` | 0.5 s |
| 529, **without** `x-should-retry` | 8 in 60 s | **Yes**: `system/api_retry` messages, `attempt n/10`, delays 0.6, 1.2, 2.2, 4.1, 8.8, 19.3, 34.4 s (`error: "overloaded"`, `error_status: 529`) | — | none: aborted by our 60 s timeout ("Claude Code process aborted by user") | — |

In every refused case:

- the host received `system/init`, then one **synthetic** assistant message (`model: "<synthetic>"`,
  zero usage, `is_api_error_message: true`, `api_error_status`, `api_error_type`, the text above),
  then the result;
- **`query()` threw after yielding the result**: `Error: Claude Code returned an error result: API
  Error: 402 ViralFarm: credit balance exhausted` (about 0.04 to 0.5 s later). The host must catch it;
- the result subtype is **`success`** with `is_error: true` — not one of the `error_*` subtypes;
- `SDKAssistantMessage.error` is **`unknown` for the 402**, not `billing_error`. The `billing_error`
  value appears only as `api_error_type` on the assistant message and the result. In 0.3.336's
  `sdk.d.ts`, `api_error_status` is typed on the success result; `api_error_type` and
  `is_api_error_message` are not typed anywhere (present on the wire only, so they may change);
- the marker `ViralFarm: credit balance exhausted` reached the host intact in `result`, in the
  assistant text and in the thrown error's message, so `isCreditRefusal()` works on any of them.

`x-should-retry: false` is what stops the retries of a retryable status (529 retried without it,
not with it); a 402 is not retried either way.

## 5. A refusal in the middle of a run

One in-process tool (`createSdkMcpServer` + `tool('ping')`, returning `pong-7731`), pre-approved with
`allowedTools`. The Charger set the balance to 0 when the first reply was charged. Defaults: 402,
`title` set, quiet traffic.

- Gateway: request 1 (200, `stop_reason: tool_use`, charged 119 micro-USD); the SDK ran the tool;
  request 2 (with the tool result) refused 402. **Two requests, no retry.**
- Host: `assistant` (tool_use) → `user` (tool_result `pong-7731`) → synthetic assistant with the 402
  text → result `success` / `is_error: true` / `terminal_reason: "api_error"` / `api_error_status:
  402`, `num_turns: 2`, `total_cost_usd: 0.000118575` (the earlier reply's cost kept) → `query()`
  threw. 1.0 s in all.
- **Resume** (same `CLAUDE_CONFIG_DIR` and `cwd`, `resume: <session id>`, balance restored, prompt
  "In one word: what text did the ping tool return earlier?"): one request, 200, session header the
  same id, the request read 819 tokens from the cache the first run wrote, and the answer was
  `pong-7731`. **The session continues with its history after a refusal.**

## 6. Totals after a resume

The resumed call's `total_cost_usd` was **0.00014409** = 0.000118575 (the refused run) + 0.000025515
(this call), and its `modelUsage` likewise summed both (in 4, out 39, cache write 928, cache read
819). `model_usage_since_last_result` held only this call. So evidence section 1 holds for this
version: a resumed call's result includes the session's earlier spend (summing results would count
it twice). The result's `usage` field held only this call.

## 7. Does the SDK talk to anyone but the gateway?

Observed by sampling the SDK process's TCP connections (`ss`, every 200 ms; short connections can
be missed):

- **Defaults:** besides the gateway, the CLI process (`claude`) connected to `160.79.104.10:443`,
  which is what `api.anthropic.com` resolved to, and to `34.149.66.165:443`
  (`165.66.149.34.bc.googleusercontent.com`), in every run, from about 0.27 s, before the first
  model request. What it sent there could not be seen (TLS). These are not counted as model
  requests: the gateway saw every turn the SDK reported (`num_turns`), and `modelUsage` matched the
  gateway's token counts exactly in every run, so no model request that the SDK counts went
  elsewhere. Requests the SDK does not count (like the title request) could in principle; with the
  defaults the title request did go to the gateway.
- **With `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1`:** only the gateway connection was seen, in the
  1-second paid runs as well as the refusals.

Not checked: DNS lookups, UDP, connections shorter than the sampling interval, anything after the
process exited, version checks or downloads on a first install (evidence section 4 says those go
direct), and behaviour in a network sandbox with no egress (`REQ-TECH-69`'s "nothing else" still
needs that).

## What this means

**The refusal's form: keep the default** — HTTP 402, `x-should-retry: false`, body
`{"type":"error","error":{"type":"billing_error","message":"ViralFarm: credit balance exhausted"}}`.
It is the only form measured that is not retried with or without the header, stops the turn in
under a second, keeps the run's cost on the result, leaves the session resumable, and is not
mislabelled as an authentication failure (403), a beta problem (400, re-sent 5 times) or a passing
outage (529, retried 10 times without the header). The host recognises it by the result:
`is_error === true && api_error_status === 402` (typed), or by `isCreditRefusal(result.result)`
(`api_error_type === 'billing_error'` is also there but untyped); **not** by `SDKAssistantMessage.error`, which is `"unknown"`. The
host must catch the error `query()` throws after the result.

**For the agent's environment** (worth adding where the run is started, or in `agentEnvironment`):
`CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1`. Without it each run makes a credential-less
`HEAD /api/hello` (a 401 and a warning in the gateway log every run), connects to two hosts besides
the gateway, sends a different beta set, and fires a title request that, in the run measured, was cut when the
process exited and left unconfirmed, at a cost neither the gateway nor the SDK knows. Also set
`Options.title` so the title request is gone even if the variable is lost.

**For `lib/gateway`** (reported, not changed):

- The "standard" lists for `inference_geo` / `speed` / `service_tier` match what the real API sent.
- `usage.unknown_fields` warns on every ordinary call (`output_tokens_details`; `iterations` with
  some betas). Consider treating these two as known. `iterations` repeated the top-level counts in
  the one case seen; what it holds when there is more than one iteration was not observed.
- `HEAD /api/hello` gets 401 (see above); harmless to the run.

## Notes for the three `it.todo` entries of `tests/req-tech-71.spec.ts`

1. *"what the SDK reports to its host for the default refusal"* — assert, against the real SDK at
   zero balance: the messages are `system/init`, one assistant message with `error === 'unknown'`
   (not `billing_error`), `message.model === '<synthetic>'`, text containing the marker; then a
   result with `subtype === 'success'`, `is_error === true`, `terminal_reason === 'api_error'`,
   `api_error_status === 402`, `api_error_type === 'billing_error'`, `isCreditRefusal(result) ===
   true`, `total_cost_usd === 0`; and `query()` rejects afterwards with a message containing the
   marker. (These held on 0.3.336; pin the version in the test, since the CLI changes often.)
2. *"the refused request is not retried"* — assert the gateway receives exactly one
   `POST /v1/messages` per refused turn when the run is started with
   `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1` (or `title` set; two with the defaults, because of the
   title request, each sent once), no `system/api_retry` message is yielded, and the result arrives
   within a few seconds (0.3 to 0.6 s measured). Optionally, as a guard on the header: the same with
   the header removed still gives one request for 402 (measured), whereas a 529 without it retries.
3. *"the project ends up paused … goes on after credits are added"* — still needs the host. What it
   can rely on, measured: a refusal mid-run leaves a resumable session; resuming it with the balance
   restored continues with its history (answered from an earlier tool result) and the result's
   `total_cost_usd` then includes the refused run's spend. The host's pause decision should key on
   `api_error_status === 402` on the result, and catch the throw.
