# Claude Agent SDK (TypeScript), read for the video-making agent

Captured 2026-12-04 by the Source curator. The question behind it: can ViralFarm build its
video-making agent on Anthropic's Claude Agent SDK, with one conversation per video project that
is paused and resumed many times, and with each model turn's cost deducted from a customer's
credit balance after the turn? Nothing was installed, run or signed up for. Every fact gives its
source, the date read (2026-12-04 for all of them) and the words quoted from it.

**How the quotes were taken.**

- **The documentation**: plain downloads (`curl`) of the Markdown copies of the pages under
  `https://code.claude.com/docs/en/agent-sdk/` (append `.md` to the page URL), found through the
  index at [llms.txt](https://code.claude.com/docs/llms.txt). Quotes are cut from that raw text,
  so they are verbatim. Pages read in full: overview, typescript (the full reference, 340,283
  bytes, 6,328 lines, read in parts), agent-loop, cost-tracking, custom-tools, sessions,
  session-storage, hosting, user-input, hooks, permissions, configuration,
  streaming-vs-single-mode, secure-deployment, modifying-system-prompts, claude-code-features,
  troubleshooting, streaming-output, tool-search; subagents and observability were searched.
  Also from the Claude Code docs (same site, same method): gateways, llm-gateway,
  llm-gateway-connect, llm-gateway-protocol, prompt-caching (read in full), env-vars,
  model-config, hooks (the reference) and settings-reference, searched for the parts that bear on
  the questions below rather than read whole. From the Claude API docs
  (`https://platform.claude.com/docs/en/build-with-claude/`, same method): prompt-caching (pricing
  table and minimum lengths) and streaming (searched for billing on cancel).
- Markdown emphasis (`**`), escape backslashes (`\$`, `\~`) and link targets are dropped from
  quotes; a bracketed `[text]` inside a quote was a link in the source. A `|` inside a quote
  separates table cells of one source row. `…` marks words left out.
- **The package**: the npm registry JSON for `@anthropic-ai/claude-agent-sdk`
  (`https://registry.npmjs.org/@anthropic-ai/claude-agent-sdk` and `/0.3.336`) and the README of
  the GitHub repository it names. The tarball was not downloaded.
- Links below point at the HTML page (without `.md`); the quoted text is from the `.md` copy.

Short names used for sources in the tables:
`TS` = [TypeScript reference](https://code.claude.com/docs/en/agent-sdk/typescript),
`COST` = [Track cost and usage](https://code.claude.com/docs/en/agent-sdk/cost-tracking),
`LOOP` = [How the agent loop works](https://code.claude.com/docs/en/agent-sdk/agent-loop),
`SESS` = [Work with sessions](https://code.claude.com/docs/en/agent-sdk/sessions),
`STORE` = [Persist sessions to external storage](https://code.claude.com/docs/en/agent-sdk/session-storage),
`HOST` = [Hosting the Agent SDK](https://code.claude.com/docs/en/agent-sdk/hosting),
`INPUT` = [Handle approvals and user input](https://code.claude.com/docs/en/agent-sdk/user-input),
`HOOKS` = [Intercept and control agent behavior with hooks](https://code.claude.com/docs/en/agent-sdk/hooks),
`PERM` = [Configure permissions](https://code.claude.com/docs/en/agent-sdk/permissions),
`TOOLS` = [Give Claude custom tools](https://code.claude.com/docs/en/agent-sdk/custom-tools),
`STREAM` = [Send messages to a running agent](https://code.claude.com/docs/en/agent-sdk/streaming-vs-single-mode),
`CONF` = [Configure your agent](https://code.claude.com/docs/en/agent-sdk/configuration),
`SYS` = [Modifying system prompts](https://code.claude.com/docs/en/agent-sdk/modifying-system-prompts),
`FEAT` = [Use Claude Code features in the SDK](https://code.claude.com/docs/en/agent-sdk/claude-code-features),
`SEC` = [Securely deploying AI agents](https://code.claude.com/docs/en/agent-sdk/secure-deployment),
`TROUBLE` = [Troubleshoot the Agent SDK](https://code.claude.com/docs/en/agent-sdk/troubleshooting),
`ENV` = [Environment variables](https://code.claude.com/docs/en/env-vars),
`CACHE` = [How Claude Code uses prompt caching](https://code.claude.com/docs/en/prompt-caching),
`GW` = [Run Claude Code through a gateway](https://code.claude.com/docs/en/gateways),
`GWC` = [Connect Claude Code to an LLM gateway](https://code.claude.com/docs/en/llm-gateway-connect),
`GWP` = [Claude Code gateway compatibility guide](https://code.claude.com/docs/en/llm-gateway-protocol),
`MODEL` = [Model configuration](https://code.claude.com/docs/en/model-config).

---

## 0. The package

| Fact | Source | Quoted words |
|---|---|---|
| Version | [npm registry JSON](https://registry.npmjs.org/@anthropic-ai/claude-agent-sdk) | `dist-tags`: `latest` "0.3.336", `next` "0.3.336"; `time` for 0.3.336: "2026-12-03T18:12:15.939Z". Still a 0.x version. |
| Node requirement | npm registry JSON, version 0.3.336 | `engines`: `{"node": ">=18.14.0"}`. The GitHub README badge says "Node.js-18%2B". |
| Licence | npm registry JSON; [GitHub README](https://github.com/anthropics/claude-agent-sdk-typescript) | `license`: "SEE LICENSE IN README.md". README: "Use of this SDK is governed by Anthropic's [Commercial Terms of Service](https://www.anthropic.com/legal/commercial-terms), including when you use it to power products and services that you make available to your own customers and end users, except to the extent a specific component or dependency is covered by a different license as indicated in that component's LICENSE file." Not an open-source licence. |
| Size and native binaries | npm registry JSON, version 0.3.336 | `dist.unpackedSize`: 5313565. `optionalDependencies`: one package per platform, e.g. "@anthropic-ai/claude-agent-sdk-linux-x64", "-linux-arm64", "-linux-x64-musl", "-linux-arm64-musl", "-darwin-*", "-win32-*", all "0.3.336". |
| Peer dependencies | npm registry JSON, version 0.3.336 | `peerDependencies`: `"zod": "^4.0.0"`, `"@anthropic-ai/sdk": ">=0.93.0"`, `"@modelcontextprotocol/sdk": "^1.29.0"`. |
| Data collection | GitHub README | "When you use the Claude Agent SDK, we collect feedback, which includes usage data (such as code acceptance or rejections), associated conversation data, and user feedback submitted via the /bug command." |

## 1. Cost and usage reporting

| Fact | Source | Quoted words |
|---|---|---|
| The cost figures are estimates | COST (warning box) | "The `total_cost_usd` and `costUSD` fields are client-side estimates, not authoritative billing data. The SDK computes them locally from a price table bundled at build time, unless a [`modelPricing`] table is in effect. They can drift from what you are actually billed when:" followed by three list items: "pricing changes", "the installed SDK version does not recognize a model", "billing rules apply that the client cannot model". |
| Do not bill from them | COST (warning box) | "Use these fields for development insight and approximate budgeting. For authoritative billing, see [Manage costs for your organization]. Don't bill end users or trigger financial decisions from these fields." |
| One billing rule it does model | COST | "When a response's `usage` reports `inference_geo: "us"`, the SDK multiplies the list price of that response's tokens by 1.1. Per-request fees such as web search aren't multiplied." |
| Where usage appears (TypeScript) | COST | "**TypeScript** provides per-step token breakdowns on each assistant message (`message.message.id`, `message.message.usage`), per-model cost via `modelUsage` on the result message, and a cumulative total on the result message." |
| Units: call, step, session | COST | "**`query()` call:** one invocation … Each call produces one `result` message at the end, except in streaming input mode, where one `query()` call carries multiple user turns and each turn emits its own `result` message." "**Step:** a single request/response cycle within a `query()` call. Each step produces assistant messages with token usage." "**Session:** a series of `query()` calls linked by a session ID through the `resume` option. A resumed call's results report the session's whole spend, not just that call's own." |
| Duplicate message ids | COST | "When Claude uses multiple tools in one turn, all messages in that turn share the same ID, so deduplicate by ID to avoid double-counting." "When Claude uses tools in parallel, multiple messages share the same `id` with identical usage data. Track which IDs you've already counted and skip duplicates to avoid inflated totals." |
| Per-step output tokens are a placeholder | COST | "The deduplicated per-step values are accurate for input and cache tokens. Per-step `output_tokens` is a placeholder". "Claude Code builds each assistant message from the usage the API reported when the response began, so the message's `output_tokens` is only the count the API had reported at `message_start`, before the response was generated. One API response can produce several assistant messages, and every one of them carries that same placeholder." "The API reports the real output count at the end of the response, and Claude Code adds it to the result message." |
| No per-step cost in dollars | COST | The per-step data is "token counts (`input_tokens`, `output_tokens`)"; dollars appear only as `total_cost_usd` and `modelUsage[…].costUSD` on the result message. The crash-recovery section confirms: from per-step usage "Subagent usage isn't recoverable this way, and neither are output tokens or USD cost, because per-step `output_tokens` is a placeholder". |
| Result-level fields and subagents | COST (table) | `usage`: "Excluded. Counts only the top-level agent loop, so tokens consumed inside subagents are not added". `total_cost_usd`: "Included. Counts subagent requests alongside the top-level loop". `modelUsage`: "Included. … broken down by model". "Use `modelUsage` … for whole-tree token accounting; the `usage` field undercounts as soon as nesting occurs." |
| Per-model price basis | COST | "Each entry's `costBasis` says which price table priced that model's latest request: `list` for list price, `managed` for a `modelPricing` table, or `unknown` when neither matched the model ID. The field requires Claude Code v2.1.246 or later." |
| Streaming input mode: one result per user turn | COST | "**`usage`**: covers only that turn, and within it only the main agent loop, not any subagents it ran." "**`total_cost_usd` and `modelUsage`, or `model_usage` in Python**: carry the running total for the whole call so far, plus any spend restored when the call resumed a session." "read the latest result for call totals rather than summing across results." |
| Resets | COST | (the three commands are `/clear`, `/reset` and `/new`) "The running totals start over each time your app sends one of those three commands, and inside a `query()` call nothing else resets them." |
| Resumed sessions carry earlier spend | COST | "Claude Code saves the session's totals to its transcript when the process exits normally and restores them when a later call resumes or forks the session. Each result already includes the session's earlier spend. Read the latest result for the session total; summing results double-counts the restored spend. Before v2.1.277, a session that you resumed through the SDK or `claude -p` started its totals at zero". |
| Error results still carry cost | COST | "Both success and error result messages include `usage` and `total_cost_usd`". "**`error_during_execution` after a session crash**: every cost field may be zeroed." "**`error_max_budget_usd`**: `usage` leaves out the response that crossed the budget, while `total_cost_usd` and `modelUsage` include it." "Where you have the choice, account from `total_cost_usd` or `modelUsage` rather than `usage`." |
| Crash | COST | "When the Claude Code process crashes, it emits a final `error_during_execution` result and exits … That result may carry zeroed `usage`, `total_cost_usd`, and `modelUsage`". |
| No result at all on some failures | COST (code comment) | "connection or process failures yield no result message." |
| Per-call results, not per-step dollars, are what the SDK gives "as it happens" | COST | "If you make multiple independent `query()` calls, each result reflects only the cost of that individual call." "In streaming input mode, each turn emits its own result message." In streaming input mode the running total is on every turn's result: "read the latest result for call totals rather than summing across results." So the earliest point a dollar figure exists is the end of a user turn (a `result`), not each model request inside it. |
| Mid-turn dollars are not recoverable from steps | COST | Crash recovery from per-step usage "gives you the main loop's input and cache tokens. Subagent usage isn't recoverable this way, and neither are output tokens or USD cost". |
| Background subagents are waited for | COST | "In single message input mode, Claude Code waits for background subagents still running at the end of the final turn before emitting the result. … The result's `total_cost_usd`, `duration_api_ms`, and `modelUsage` … include the work done during that wait." |

## 2. `maxBudgetUsd`

| Fact | Source | Quoted words |
|---|---|---|
| Exact description | TS, `Options` table | `maxBudgetUsd`, type `number`, default `undefined`: "Stop the query when the client-side cost estimate reaches this USD value. The estimate can pass this value, so [leave headroom]. Counts only the call's own spend; totals restored from a resumed session don't count. For accuracy caveats and reset behavior, see [Track cost and usage]". |
| It is driven by the same estimate as `total_cost_usd` | TS; COST | TS: "the client-side cost estimate". COST: the estimate is computed "locally from a price table bundled at build time" (section 1). |
| When it is checked | LOOP, "Budget headroom" | "Claude Code compares spend with the `max_budget_usd` / `maxBudgetUsd` cap after model responses arrive, because each response's cost comes from the token usage the API returns with it. The response that reaches the cap still completes and counts toward [`total_cost_usd`]." |
| It can be passed by one response (and by running subagents) | LOOP, "Budget headroom" | "Spend can therefore pass the cap by up to the cost of that one response, plus anything that subagents still running at that moment spend before they stop. Leave headroom for this when you set the cap." |
| Result subtype | LOOP; TS `SDKResultMessage` | LOOP table: "`error_max_budget_usd` \| Hit the `maxBudgetUsd` limit before finishing \| No" (the last column is "`result` field available?"). TS: the error arm's `subtype` includes `"error_max_budget_usd"`; `terminal_reason` values include `"budget_exhausted"`. |
| What that result's cost fields contain | COST | "**`error_max_budget_usd`**: `usage` leaves out the response that crossed the budget, while `total_cost_usd` and `modelUsage` include it." |
| Single-shot vs streaming input | CONF, "Limit turns and spend" | "**Single-shot `query()`**: the SDK yields the cap result and then raises, so wrap the loop in a try block to continue past the error". "**Streaming input**: the session stays alive past a cap result, and the max-turns count starts over. The budget total accumulates across messages, and once spend reaches the cap, later messages in the same conversation end with the same budget result. A [`/clear`] starts the budget over." |
| Same, from the loop page | LOOP | "The budget total keeps accumulating across messages, and once spend reaches `maxBudgetUsd`, later messages in the same conversation end with the `error_max_budget_usd` result. A [`/clear`] starts the budget over." |
| Resumed sessions | COST; TS | COST: "`maxBudgetUsd` (TypeScript) or `max_budget_usd` (Python) counts only the call's own spend: totals restored from a resumed session don't count against it, and a `/clear` starts the budget over." TS: "Counts only the call's own spend; totals restored from a resumed session don't count." |
| Subagents | LOOP; [Subagents in the SDK](https://code.claude.com/docs/en/agent-sdk/subagents) | LOOP: "The budget cap covers [subagents]: their spend counts toward the total. Once spend reaches the cap, spawning another subagent fails with `Budget limit reached`, and Claude Code stops any background subagents still running. The cap-enforcement behaviors require Claude Code v2.1.217 or later." Subagents page: "Enforces the cap in three ways: refuses to spawn more subagents, returning `Budget limit reached`, stops background subagents that are still running, and ends the query with the `error_max_budget_usd` result subtype." |
| Zero is not "no budget" | CONF | "**`maxBudgetUsd` / `max_budget_usd`**: the CLI rejects `0` as an invalid amount at startup, and the session never runs". (By contrast "`maxTurns` / `max_turns`: `0` runs the session without a turn limit".) |
| Recovering from the cap | SESS | "**Recover from a limit.** The first run ended with `error_max_turns` or `error_max_budget_usd` …; resume with a higher limit. In a single-shot `query()` call the SDK raises after yielding that error result, so catch the error before resuming." |
| Can it be changed mid-session? | TS, `applyFlagSettings()` | Not stated. The keys listed as taking effect mid-session are "`ultracode`, `permissions`, `hooks`, `skillOverrides`, `fastMode`, `agent`", "`model`" and "`effortLevel`"; `maxBudgetUsd` is an `Options` field, not a settings key, and no setter for it appears among the `Query` methods. |
| A separate token budget exists (alpha) | TS, `Options` table | `taskBudget`, `{ total: number }`: "*Alpha.* API-side task budget in tokens. When set, the model is told its remaining token budget so it can pace tool use and wrap up before the limit". Nothing on the page says it stops a request. |

## 3. Bounding or blocking a single model request before it is sent

`HOOKSREF` below = [Hooks reference](https://code.claude.com/docs/en/hooks) (the Claude Code hooks reference, which the SDK hooks page names as the source of the JSON output format: "SDK callback hooks use the same JSON output format as [Claude Code shell command hooks]").

### 3.1 Options that bound a request or a run

| Fact | Source | Quoted words |
|---|---|---|
| No `max_tokens` option | CONF (note) | "The [Messages API] request parameters `temperature`, `top_p`, and `max_tokens` have no fields on the options object in either language. Set the [effort level] or a [spend cap] instead, or call the Messages API when you need those parameters directly." |
| Output-token cap by environment variable | ENV, variables table | `CLAUDE_CODE_MAX_OUTPUT_TOKENS`: "Set the maximum number of output tokens for most requests. Defaults and caps vary by model … Claude Code lowers a value above a model's cap to the cap. For a model ID Claude Code [can't resolve to a model it knows], the default is 32000 and the cap is 128000". The page says "most requests", not all. |
| Env reaches the subprocess through `options.env` | TS, `Options.env` | "Environment variables. When set, this replaces the subprocess environment … See … [Environment variables] for variables the underlying CLI reads." |
| Thinking budget variable | ENV | `MAX_THINKING_TOKENS`: "Fixed token budget for [extended thinking]. Claude Code caps it at one token below the request's max output tokens and never below 1,024. … Set to `0` to disable thinking on the Anthropic API, except on Opus 5.5, Sonnet 5.5, Haiku 5.5, and the Fable models, which can't have thinking turned off." |
| `thinking` option | TS, `Options` and `ThinkingConfig` | Default "`{ type: 'adaptive' }` for supported models". Variants: "`{ type: \"adaptive\"; display?: ThinkingDisplay } // The model determines when and how much to reason (Opus 4.6+)`", "`{ type: \"enabled\"; budgetTokens?: number; display?: ThinkingDisplay } // Fixed thinking token budget`", "`{ type: \"disabled\" } // Turn thinking off where the model and provider allow it`". `maxThinkingTokens`: "*Deprecated:* Use `thinking` instead." |
| `effort` | TS, `Options`; LOOP | TS: "Controls how much effort Claude puts into its response. Works with adaptive thinking to guide thinking depth." LOOP: "Lower effort levels use fewer tokens per turn and reduce cost." Values "`'low' \| 'medium' \| 'high' \| 'xhigh' \| 'max'`". |
| `maxTurns` | TS; LOOP | TS: "Maximum agentic [turns]". LOOP: "A turn is one pass through the loop: Claude produces output, and if it includes tool calls, the SDK executes them and the results feed back to Claude automatically." "Count each turn with tool calls, plus one for the final text-only response. Without that extra turn, the run ends with a `ResultMessage` of subtype `error_max_turns` and no final response." CONF: "`0` runs the session without a turn limit". |
| `maxTurns` in streaming input | LOOP | "a message that is still queued when a turn ends at the max-turns limit stays queued. … It starts a new turn for the message, and the max-turns count starts over for that turn." |
| What happens at the output cap | TS, `SDKAssistantMessage` | `SDKAssistantMessageError` includes "`'max_output_tokens'`". LOOP: `stop_reason` "Common values are `end_turn` (model finished normally), `max_tokens` (hit the output token limit), and `refusal`". |
| `taskBudget` (alpha) | TS | "API-side task budget in tokens. When set, the model is told its remaining token budget so it can pace tool use and wrap up before the limit". |

### 3.2 Every hook event, and what each can block

The TS `HookEvent` type lists 33 events: "`PreToolUse`", "`PostToolUse`", "`PostToolUseFailure`", "`PostToolBatch`", "`Notification`", "`UserPromptSubmit`", "`UserPromptExpansion`", "`SessionStart`", "`SessionEnd`", "`Stop`", "`StopFailure`", "`SubagentStart`", "`SubagentStop`", "`PreCompact`", "`PostCompact`", "`PreModelSwitch`", "`PostModelSwitch`", "`PermissionRequest`", "`PermissionDenied`", "`Setup`", "`TeammateIdle`", "`TaskCreated`", "`TaskCompleted`", "`Elicitation`", "`ElicitationResult`", "`ConfigChange`", "`DirectoryAdded`", "`WorktreeCreate`", "`WorktreeRemove`", "`InstructionsLoaded`", "`CwdChanged`", "`FileChanged`", "`MessageDisplay`". (HOOKSREF also documents `PreSkillShellCommand`, which is not in the SDK's `HookEvent` type.)

**There is no hook that fires before each model request.** No event in the list is described as firing before every request to the model. The closest is `PostToolBatch`, which fires before the *next* model call after a batch of tool calls; nothing fires before the first model call of a turn except `UserPromptSubmit` (per prompt, not per request).

"Can block?" column = HOOKSREF, "Exit code 2 behavior per event" table (quoted); the JSON route is in the next table.

| Event | When it fires (HOOKSREF, "Hook lifecycle" table) | Can block? / effect (HOOKSREF) |
|---|---|---|
| `PreToolUse` | "Before a tool call executes. Can block it" | "Yes \| Blocks the tool call" |
| `PermissionRequest` | "When a tool call needs a permission decision" | "No \| Not read as a decision. Deny through the [`decision` object] instead" |
| `PermissionDenied` | "When auto mode denies a tool call" | "No" (`retry: true` only tells the model it may retry) |
| `PostToolUse` | "After a tool call succeeds" | "No \| Shows stderr to Claude; the tool already ran" |
| `PostToolUseFailure` | "After a tool call fails" | "No \| Shows stderr to Claude; the tool already failed" |
| `PostToolBatch` | "After a full batch of parallel tool calls resolves, before the next model call" | "Yes \| Stops the agentic loop before the next model call" |
| `UserPromptSubmit` | "When a prompt is submitted, before Claude processes it. Also fires on [turns Claude Code starts on its own]" | "Yes \| Blocks the prompt." |
| `UserPromptExpansion` | "When a user-typed command expands into a prompt, before it reaches Claude. Can block the expansion" | "Yes \| Blocks the expansion" |
| `Stop` | "When Claude finishes responding" | "Yes \| Prevents Claude from stopping, continues the conversation" (blocking here means *more* model calls, not fewer) |
| `StopFailure` | "When the turn ends due to an API error" | "No \| Output and exit code are ignored, except `terminalSequence`" |
| `SubagentStart` | "When a subagent is spawned" | "No \| Shows stderr to user only" |
| `SubagentStop` | "When a subagent finishes" | "Yes \| Prevents the subagent from stopping" |
| `PreCompact` | "Before context compaction" | "Yes \| Blocks compaction" |
| `PostCompact` | "After context compaction completes" | "No" |
| `PreModelSwitch` | "Before Claude Code applies a model switch that you or a client requested. Can block the switch" | "Yes \| Blocks the model switch" |
| `PostModelSwitch` | "After the session's model changes" | "No \| … the model already switched" |
| `SessionStart` | "When a session begins or resumes" | "No \| Shows stderr to user only" |
| `SessionEnd` | "When a session terminates" | "No" |
| `Setup` | "When you start Claude Code with `--init-only`, or with `--init` or `--maintenance` in `-p` mode" | "No" |
| `Notification` | "When Claude Code sends a notification" | "No" |
| `TaskCreated` | "When a task is being created via `TaskCreate`" | "Yes \| Rolls back the task creation" |
| `TaskCompleted` | "When a task is being marked as completed" | "Yes \| Prevents the task from being marked as completed" |
| `TeammateIdle` | "When an [agent team] teammate is about to go idle" | "Yes \| Prevents the teammate from going idle" |
| `Elicitation` | "When an MCP server requests user input during a tool call" | "Yes \| Declines the request" |
| `ElicitationResult` | "After a user responds to an MCP elicitation" | "Yes \| Blocks the response (action becomes decline)" |
| `ConfigChange` | "When a configuration file changes during a session" | "Yes \| Blocks the configuration change from taking effect (except `policy_settings`)" |
| `InstructionsLoaded` | "When a CLAUDE.md or `.claude/rules/*.md` file is loaded into context" | "No" |
| `CwdChanged`, `FileChanged`, `DirectoryAdded` | working directory changes / watched file changes / directory added | "No" |
| `WorktreeCreate`, `WorktreeRemove` | worktree created / removed | "Yes \| Any non-zero exit code causes worktree creation to fail" (removal: fails "if the directory still exists afterward") |
| `MessageDisplay` | "While assistant message text is displayed" | "No \| The original text is displayed" |

### 3.3 Stopping the loop cleanly between turns

| Fact | Source | Quoted words |
|---|---|---|
| `PostToolBatch` can stop the loop before the next model call | HOOKSREF, "PostToolBatch decision control" | "Returning `decision: \"block\"` or `continue: false` stops the agentic loop before the next model call. The blocking message comes from the JSON `reason` or `stopReason` … You see it as a warning in the transcript, and it stays in the conversation, so Claude sees it when the conversation continues." |
| …and it is TypeScript-only, once per batch | HOOKS, events table | "`PostToolBatch` \| No \| Yes \| A full batch of tool calls resolves, once per batch before the next model call". TS: "Fires once after every tool call in a batch has resolved, before the next model request." |
| `continue: false` on any hook | HOOKSREF, JSON output | "`continue` \| `true` \| If `false`, Claude stops processing entirely after the hook runs. It doesn't block a `PreToolUse` tool call, so to do that, also return `permissionDecision: \"deny\"`". "For `PreToolUse` and `PostToolUse` hooks, the stop applies even when the tool call fails or completes while Claude is still streaming a response." |
| SDK hooks page on `continue` | HOOKS | "`continue` (`continue_` in Python) determines whether the agent keeps running after this hook. Some events discard them or deliver them elsewhere." |
| `PreToolUse` deny stops only that call | LOOP | "a `PreToolUse` hook that rejects a tool call prevents it from executing, and Claude receives the rejection message instead." |
| `PreToolUse` "defer" ends the turn | HOOKS; TS | HOOKS: "If you return `\"defer\"`, the turn ends with a result message whose `stop_reason` is `\"tool_deferred\"`, so you can [resume the call later]." TS: "`deferred_tool_use` carries the pending tool's `id`, `name`, and `input`. Read this field to surface the request in your own UI, then resume with the same `session_id` to continue." |
| What a hook-stopped turn reports | TS, `terminal_reason` | values include "`\"hook_stopped\"`", "`\"stop_hook_prevented\"`", "`\"tool_deferred\"`", "`\"budget_exhausted\"`", "`\"max_turns\"`". |
| A blocked `UserPromptSubmit` still yields a result | TS, `user_message_uuid` | "When a [`UserPromptSubmit`] hook blocks a message that starts its own turn, or stops it with `continue: false`, you still get a result for that message. It's a success result with `is_error: false` and `num_turns: 0` … The result has no `terminal_reason`, and nothing on it besides the `result` text says a hook ended the turn." |
| `canUseTool` deny with `interrupt` | TS `PermissionResult`; HOOKSREF, PermissionRequest decision control | TS deny arm: "`behavior: \"deny\"; message: string; interrupt?: boolean;`". HOOKSREF: "`interrupt` \| For `\"deny\"` only: if `true`, stops Claude". The SDK pages do not describe further what this stop does. |
| A custom tool handler cannot stop the loop by failing | TOOLS, "Handle errors" | "A handler error doesn't stop the agent loop. The SDK's in-process MCP server catches uncaught exceptions and returns them as error results, so how you report an error determines what Claude reads, not whether the query fails". No return field on `CallToolResult` (`content`, `structuredContent`, `isError`) ends the turn. |
| Hook callbacks get an abort signal and a timeout | TS `HookCallback`; HOOKS | `options: { signal: AbortSignal }`; "When you don't set one, Claude Code uses the event's default: 600 seconds for most events, 30 seconds for `UserPromptSubmit`, `PreModelSwitch`, and `PostModelSwitch`". |
| A failing guard lets the action through unless `onFailure: "block"` | HOOKS | "On most events, if a callback throws or returns output that fails validation, the action goes ahead … To block the action instead, set `onFailure: \"block\"`". "`Stop`, `SubagentStop`, `TaskCompleted`, and `TeammateIdle`: these events ignore the option". |
| Hooks may be skipped at `max_turns` | HOOKS, "Hook not firing" | "Hooks may not fire when the agent hits the [`max_turns`] limit". |

## 4. Pointing the SDK at our own gateway

| Fact | Source | Quoted words |
|---|---|---|
| The variable | ENV | `ANTHROPIC_BASE_URL`: "Override the API endpoint to route requests through a proxy or gateway." |
| The SDK docs' own example | CONF, "Set environment variables" | "The example routes API traffic through a gateway by setting `ANTHROPIC_BASE_URL`." Example: `env: { ...process.env, ANTHROPIC_BASE_URL: "https://gateway.example.com" }`. |
| `options.env` replaces the environment (TypeScript) | TS, `Options.env`; CONF | TS: "When set, this replaces the subprocess environment instead of merging with `process.env`, so pass `{ ...process.env, YOUR_VAR: 'value' }` to keep inherited variables like `PATH`." CONF: "**TypeScript**: `env` replaces the subprocess environment" / "**Python**: the SDK merges your values over the inherited environment". "In TypeScript, spread `process.env` into `env` to keep inherited variables such as `PATH`, `HOME`, and `ANTHROPIC_API_KEY`. When you leave `env` unset, the subprocess inherits your environment in both languages." |
| The SDK and the proxy route | SEC, "Configuring Claude Code to use a proxy" | "`export ANTHROPIC_BASE_URL=\"http://localhost:8080\"` … This tells Claude Code and the Agent SDK to send sampling requests to your proxy instead of the Claude API directly. Your proxy receives plaintext HTTP requests, can inspect and modify them (including injecting credentials), then forwards to the real API." |
| Recommended credential pattern | SEC, "The proxy pattern"; HOST | SEC: "The recommended approach is to run a proxy outside the agent's security boundary that injects credentials into outgoing requests. The agent sends requests without credentials, the proxy adds them, and forwards the request to its destination." HOST: "the subprocess reads `ANTHROPIC_API_KEY` from its environment. Supply it from your secret manager, or set `ANTHROPIC_BASE_URL` to route model calls through a proxy that injects the key outside the container." SEC lists "[LiteLLM]: LLM gateway with credential injection and rate limiting" among proxies. |
| Credential variables | ENV; GWC | ENV: `ANTHROPIC_AUTH_TOKEN`: "Custom value for the `Authorization` header (the value you set here will be prefixed with `Bearer `)". GWC: "`ANTHROPIC_AUTH_TOKEN` \| Your gateway team said \"bearer token\" or \"Authorization header\"", "`ANTHROPIC_API_KEY` \| Your gateway team said \"API key\" or \"x-api-key\"", "[`apiKeyHelper`] \| The credential rotates or comes from a vault". |
| Custom headers | ENV | `ANTHROPIC_CUSTOM_HEADERS`: "Custom headers to add to requests (`Name: Value` format, newline-separated for multiple headers). … Requires Claude Code v2.1.227 or later." GWP: "If your developers set `ANTHROPIC_CUSTOM_HEADERS`, those headers appear on requests as well." |
| Headers the gateway receives for attribution | GWP, "Request headers" | "`x-claude-code-session-id` \| A unique identifier for the current Claude Code session. Use it to aggregate all requests from one session without parsing request bodies". "`x-claude-code-agent-id` \| Identifier of the [subagent] that issued the request … Use it with the session ID to attribute cost to parallel agents". |
| Endpoints a gateway must serve | GWP, "API formats" | "Anthropic Messages \| `ANTHROPIC_BASE_URL` \| `/v1/messages`, `/v1/messages/count_tokens` (optional) \| `anthropic-beta` and `anthropic-version` request headers". "Inference requests post to `/v1/messages?beta=true`". "Token-counting endpoints are the only optional ones: when they're absent, Claude Code falls back to a character-based estimate of context usage." |
| Forward the beta headers whole | GWP | "Forward the header verbatim; don't allowlist individual values, because the set changes with Claude Code releases." "Capabilities that add body fields pair them with a beta header … A gateway that strips the header while passing the body … produces `400` errors." |
| Forward error bodies unmodified | GWP | "Most of this retry logic matches on the upstream's error wording, so forward error response bodies unmodified." |
| Streaming through a gateway | GWP; TS | GWP: "Claude Code aborts a streaming response once no bytes reach it for longer than its [streaming idle timeout]. During a long thinking pause, the upstream's SSE `ping` events can be the only bytes on the stream, so a gateway that strips or buffers them can trip that timeout". TS: "While the watchdog waits out a response that a gateway behind `ANTHROPIC_BASE_URL` holds open with keep-alive pings, a host that sets `includePartialMessages` keeps receiving `ping` [stream events]". |
| What the gateway sees in the prompt | GWP | "Claude Code prepends a short attribution block to the system prompt containing the client version and a fingerprint derived from the conversation. The `api.anthropic.com` endpoint strips the block … Any other upstream receives it as part of the prompt." Remedy: "set [`CLAUDE_CODE_ATTRIBUTION_HEADER=0`] so Claude Code omits the block". |
| Some defaults differ behind a custom base URL | GWP | "Claude Code treats an `ANTHROPIC_BASE_URL` gateway as an Anthropic-format endpoint and sends it the beta headers and request body fields it sends to `api.anthropic.com`, except a small set of diagnostics and defaults reserved for direct connections … That set varies by release, so don't depend on its contents." "Fine-grained tool streaming … is off by default whenever requests route through a custom base URL". |
| Other traffic bypasses the gateway | GW, "Configure separately from the gateway" | "Claude Code itself sends version checks and downloads directly to Anthropic, separate from the gateway path. Your network still needs egress to the [required domains], or set [`CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC`] to turn off the optional streams." |
| What the gateway docs say a gateway is for | [Other LLM gateways](https://code.claude.com/docs/en/llm-gateway) | "**Cost controls**: enforce budgets and rate limits in one place". "**Audit logging**: log every model request for compliance". "Anthropic doesn't endorse, maintain, or audit third-party gateway products, and doesn't support routing Claude Code to non-Claude models through any gateway." |
| Keeping the gateway current | Other LLM gateways | "Claude Code adds capabilities with each release, and a gateway that doesn't forward them breaks the corresponding features, so the gateway product needs to be kept updated as Claude Code evolves." |
| Billing through a gateway | GW | "When developers connect through a gateway with a gateway credential, usage is billed to your organization's provider account at API rates". |
| Retry control headers a gateway returns | GWP, "Response headers" | "`x-should-retry` \| Pass the upstream's value through unchanged. Claude Code reads this header as one input when deciding whether to retry a failed request: `true` marks the response retryable and `false` marks it not retryable." "`retry-after` \| … outside [`CLAUDE_CODE_RETRY_WATCHDOG`] sessions a value above 60 stops the retries and shows the error at once". |
| Error kinds an assistant message can carry | TS, `SDKAssistantMessageError` | "one of: `'authentication_failed'`, `'oauth_org_not_allowed'`, `'account_on_hold'`, `'billing_error'`, `'rate_limit'`, `'overloaded'`, `'invalid_request'`, `'model_not_found'`, `'server_error'`, `'max_output_tokens'`, `'cloud_credential_error'`, or `'unknown'`". Which HTTP status a gateway should return to refuse a request so that it maps to one of these: not stated. |
| Whether a gateway should bill from its own token counts | — | Not stated. (The SDK's own `total_cost_usd` is a client-side estimate, section 1.) |

## 5. Sessions: resume, storage, moving between machines, compaction

| Fact | Source | Quoted words |
|---|---|---|
| What a session is | SESS | "A session is the conversation history the SDK accumulates while your agent works. It contains your prompt, every tool call the agent made, every tool result, and every response. The SDK writes it to disk automatically so you can return to it later." "Sessions persist the **conversation**, not the filesystem." |
| Continue vs resume vs fork | SESS | "**Continue** finds the most recent session in the current directory." "**Resume** takes a specific session ID. You track the ID. Required when you have multiple sessions (for example, one per user in a multi-user app)". "**Fork** … creates a new session that starts with a copy of the original's history. The original stays unchanged." |
| The options | TS, `Options` | `resume`: "Session ID to resume". `continue`: "Continue the most recent conversation". `forkSession`: "When resuming with `resume`, fork to a new session ID instead of continuing the original session". `sessionId`: "Use a specific UUID for the session instead of auto-generating one". `resumeSessionAt`: "Resume session at a specific message UUID". `persistSession`: "When `false`, disables session persistence to disk. Sessions cannot be resumed later". |
| Where to read the ID | SESS | "Read it from the `session_id` field on the result message … which is present on every result regardless of success or error. In TypeScript the ID is also available earlier as a direct field on the init `SystemMessage`". |
| What a resume restores | LOOP | "When you resume, the full context from previous turns is restored: files that were read, analysis that was performed, and actions that were taken." |
| Where transcripts live | SESS (tip) | "Claude Code stores sessions under `~/.claude/projects/<encoded-cwd>/*.jsonl`. If you set the `CLAUDE_CONFIG_DIR` environment variable, look under `$CLAUDE_CONFIG_DIR/projects/` instead." "replace every non-alphanumeric character in the absolute working directory with `-`". |
| Same machine only, by default | SESS | "**Same machine only**: the session file still needs to exist on the current machine." "Session files are local to the machine that created them." |
| Moving a session to another host | SESS, "Resume across hosts" | "**Pass a session store.** … The store lookup key derives from the working directory, so resume from a `cwd` matching the original run's." "**Move the session file.** Persist `~/.claude/projects/<encoded-cwd>/<session-id>.jsonl` from the first run and restore it inside any directory under `~/.claude/projects/` on the new host before calling `resume`." "**Don't rely on session resume.** Capture the results you need … as application state and pass them into a fresh session's prompt. This is often more robust than shipping transcript files around." |
| Session store option | TS; STORE | TS `sessionStore`: "Mirror session transcripts to an external backend so another host can resume them." STORE: "A `SessionStore` is an object with two required methods, `append` and `load`, and four optional methods." "`append` \| Yes \| After each batch of transcript entries is written locally." "`load` \| Yes \| Before the subprocess spawns when `resume` is set". |
| Reference adapters | STORE | S3, Redis and Postgres adapters under `examples/session-stores/`: "They are not published as packages; copy the adapter for the type closest to your backend into your project". |
| Store is a mirror, local disk first | STORE, "Dual-write architecture" | "The Claude Code subprocess always writes each batch of transcript entries to local disk first, and the SDK then forwards the same batch to your store's `append()`, so the store is a mirror of the local transcript rather than a replacement for it." "**Run [resumed from the store]**: the local copy is deleted at run end, so the store holds the only durable copy." |
| Store writes are best-effort | STORE | "If the batch still fails, the SDK logs the error, emits a `{ type: \"system\", subtype: \"mirror_error\" }` message into the iterator, drops the batch, and continues the query. A store outage doesn't interrupt the agent". "deduplicate by `entry.uuid` in your `append()` implementation". |
| Store conflicts | STORE | "Two options conflict with the mirror, and the SDK throws at startup if you combine either with a store:" — the two listed are "`persistSession: false`" and "File checkpointing". |
| Store load timeout | TS | `loadTimeoutMs`: "*Alpha.* Timeout in milliseconds for each `sessionStore.load()` and `sessionStore.listSubkeys()` call during resume materialization. If the adapter doesn't settle within this window, the query fails instead of hanging." Default `60000`. |
| Retention is ours | STORE | "The SDK never deletes from your store on its own." Local transcripts are "swept independently by the `cleanupPeriodDays` setting". |
| Resumed runs carry earlier spend | COST | see section 1, "Resumed sessions carry earlier spend". |
| Disk-full warning | TS | `SDKSessionWritesLostMessage`: "Claude Code couldn't save changes to `~/.claude.json` or part of a session transcript because the disk or disk quota was full." |
| Process that holds a session | TS, startup failure reasons | "`session_held_by_background` \| The conversation to resume or continue is running as a [background session]". |

**Compaction.**

| Fact | Source | Quoted words |
|---|---|---|
| When it happens | LOOP | "When the conversation approaches the [auto-compact window], the SDK automatically compacts it, summarizing older history to free space and keeping your most recent exchanges and key decisions intact. The SDK emits a message with `type: \"system\"` and `subtype: \"compact_boundary\"`". |
| What is lost | LOOP | "Compaction replaces older messages with a summary, so specific instructions from early in the conversation may not be preserved. Persistent rules belong in CLAUDE.md … rather than in the initial prompt, because CLAUDE.md content is re-injected on every request." |
| Controls | LOOP | "**`PreCompact` hook:** Run custom logic before compaction occurs, for example to archive the full transcript." "**Manual compaction:** Send `/compact` as a prompt string". HOOKSREF: `PreCompact` exit 2 "Blocks compaction". |
| Default thresholds | MODEL, "Default auto-compact thresholds" | "If you don't set an auto-compact window, Claude Code compacts when the conversation reaches the model's context limit, except in these sessions:" … "Current models with a native 1M window compact [near 400K tokens] by default". "set [`CLAUDE_CODE_AUTO_COMPACT_WINDOW`] to a token count such as `200000`". |
| Compaction is itself a model call that is counted | TS, `modelUsage` | "per-model totals for every model call made through the query pipeline during this `query()` call, including the main loop, subagents, and internal calls such as compaction and Workflow agents." |
| Boundary message | TS | `SDKCompactBoundaryMessage`: `compact_metadata: { trigger: "manual" \| "auto"; pre_tokens: number; }`. |
| Stored history after compaction | STORE | "`getSessionMessages({ sessionStore })` returns the linked message chain the agent would see on resume. After auto-compaction, earlier turns are replaced by a summary … For the full raw history, including pre-compaction turns and metadata entries, call `store.load(key)` directly." |
| Idle compaction (interactive only) | [Settings reference](https://code.claude.com/docs/en/settings-reference), `idleCompaction` | "Idle compaction [compacts] a long conversation that you've stepped away from." On by default when "**Session**: you're in an interactive terminal session, in the VS Code extension's chat panel, or in the desktop app's Code tab" and "**Idle time**: about an hour has passed since the last request". The SDK is not in that list. |

## 6. Stopping to ask the user, and continuing later

| Fact | Source | Quoted words |
|---|---|---|
| Two ways Claude asks | INPUT | "Claude requests user input in two situations: when it needs **permission to use a tool** … and when it has **clarifying questions** (via the `AskUserQuestion` tool). Both trigger your `canUseTool` callback, which pauses execution until you return a response." |
| The callback holds the run open | INPUT | "The callback can stay pending indefinitely. Execution remains paused until your callback returns. If a user might take longer to respond than your process can reasonably stay running, register a [`PreToolUse` hook] that returns the [`defer` decision] instead of waiting in the callback, so the process can exit and resume later from the persisted session." TS: "permission prompts don't time out." |
| Asking does not end the call | SESS | "Within a single `query()` call, the agent already takes as many turns as it needs, and permission prompts and `AskUserQuestion` are [handled in-loop] (they don't end the call)." |
| `AskUserQuestion` needs to be in `tools` if `tools` is set | INPUT | "If you specify a `tools` array to restrict Claude's capabilities …, include `AskUserQuestion` in that array. Otherwise, Claude won't be able to ask clarifying questions". |
| You cannot add your own questions to that tool | INPUT | "For clarifying questions, Claude generates the questions and options. Your role is to present them to users and return their selections. You can't add your own questions to this flow; if you need to ask users something yourself, do that separately in your application logic." |
| Limits | INPUT | "**Subagents**: `AskUserQuestion` is not currently available in subagents spawned via the Agent tool". "**Question limits**: each `AskUserQuestion` call supports 1-4 questions with 2-4 options each". |
| Answer format | INPUT | "Build the `answers` object as a record where each key is the `question` text and each value is the selected option's `label`". "`response` \| Optional freeform reply the user typed instead of answering the structured questions". |
| Defer: the pause-and-exit round trip | HOOKSREF, "Defer a tool call for later" | "`\"defer\"` is for integrations that run `claude -p` as a subprocess and read its JSON output, such as an Agent SDK app or a custom UI built on top of Claude Code. It lets that calling process pause Claude at a tool call, collect input through its own interface, and resume where it left off." Steps: "The hook returns `permissionDecision: \"defer\"`. The tool doesn't execute. The turn ends with a result carrying `stop_reason: \"tool_deferred\"`, and the pending tool call stays in the transcript." … "The same tool call fires `PreToolUse` again." … "The hook returns `permissionDecision: \"allow\"` with the answer in `updatedInput`. The tool executes and Claude continues." |
| Defer conditions | HOOKSREF | "Claude Code honors `\"defer\"` only in [non-interactive mode] with the `-p` flag, and only when Claude makes a single tool call in the turn". "**Several tool calls at once**: `\"defer\"` is ignored with a warning and the tool proceeds through the normal permission flow". "A `-p` run offers `AskUserQuestion` only when it has a [permission host], such as an MCP tool you pass with `--permission-prompt-tool`". |
| Defer has no expiry other than retention | HOOKSREF | "There is no timeout or retry limit. The session stays on disk until the [`cleanupPeriodDays`] [retention sweep] deletes it, after 30 days by default." "If the answer isn't ready when you resume, the hook can return `\"defer\"` again. If you sent a prompt with that resume, Claude answers it without the tool's result and doesn't run the call. Resume without a prompt until the hook returns `\"allow\"` or `\"deny\"`." |
| Defer when the tool is gone on resume | HOOKSREF | "A result with `stop_reason: \"tool_deferred_unavailable\"` means a deferred call's tool isn't available in the resumed session, for example because its MCP server isn't connected." |
| The simplest pause: end the call, resume with a new prompt | STREAM | "A single-shot call passes one prompt string to `query()`. The call ends after Claude answers it. … To follow up after that call ends, start a new call that resumes the session." |
| Streaming input mode | STREAM | "Streaming input keeps an Agent SDK session open so your application can send it more than one message while it runs." "**TypeScript**: write an [async generator] that yields [`SDKUserMessage`] objects, and pass it as the `prompt` of `query()`. Make the generator wait between yields for the next message from your user." |
| Messages sent mid-turn | STREAM; TS `SDKUserMessage.priority` | STREAM: "A message you send during tool calls reaches Claude after those tool calls finish. Claude then answers it and your earlier message in one response." TS: "`'later'`: Claude Code holds the message until the turn ends and sends it as a new turn." |
| Injecting context without a model call | TS, `SDKUserMessage.shouldQuery` | "set it to `false` to append the message to the transcript without triggering an assistant turn. The message is held and merged into the next user message that does trigger a turn. Use this to inject context … without spending a model call on it." |
| Marking text the user didn't write | TS, `SDKMessageOrigin` | "To send text the user didn't write, such as a fetched page or another agent's output, send it as its own message with [`isSynthetic`] set to `true` and `origin` unset. Also set [`client_composed`] to `true`, so that text starting with `/` doesn't run as a command." |
| Images in a user message | STREAM (example code); TS `SDKUserMessage` | Example content block: `{ type: "image", source: { type: "base64", media_type: "image/png", data: image.toString("base64") } }` inside `message.content`, sent in streaming input mode. STREAM: "Use streaming input to attach images to a message". TS: "send images and documents in `message.content`". |
| A malformed image fails silently | TROUBLE | "When an image block in your message has no `source` object, no error reaches your code. Claude receives this text note in place of the image:" followed by the text `[Image could not be processed: image block has no source object]`. |
| Single-shot string prompt cannot carry an image | TS `query()` | `prompt: string \| AsyncIterable<SDKUserMessage>`; images go in `SDKUserMessage.message.content`. That a plain string prompt cannot carry an image follows from the type; no sentence says so directly. |

## 7. Tools: only our own in-process tools, and keeping the host's settings out

`TSEARCH` = [Scale to many tools with tool search](https://code.claude.com/docs/en/agent-sdk/tool-search).

| Fact | Source | Quoted words |
|---|---|---|
| `tools` option | TS, `Options` | "`tools` \| `string[] \| { type: 'preset'; preset: 'claude_code' }` \| `undefined` \| Tool configuration. Pass an array of tool names or use the preset to get Claude Code's default tools". |
| `tools: []` removes every built-in | TOOLS, "Configure allowed tools" | "`tools: []` \| Availability \| All built-ins are removed. Claude can only use your MCP tools." "`tools: [\"Read\", \"Grep\"]` \| Availability \| Only the listed built-ins are in Claude's context. Unlisted built-ins are removed. MCP tools are unaffected." |
| `allowedTools` does not restrict | TS; TOOLS | TS: "Tools to auto-approve without prompting … This does not restrict Claude to only these tools." TOOLS: "Listed tools are pre-approved … Calls to tools you leave out of the list go through the [permission flow]." |
| `disallowedTools` | TS; PERM | TS: "A bare name such as `\"Bash\"` removes the tool from Claude's context. A scoped rule such as `\"Bash(rm *)\"` leaves the tool available and denies matching calls in every permission mode, including `bypassPermissions`". PERM: "`disallowed_tools=[\"*\"]` \| Tool-name globs are supported in deny rules: `\"*\"` matches every tool and `\"mcp__*\"` matches every MCP tool across all servers." TS (`BUILTIN_TOOL_NAMES`): "To deny every tool, set [`disallowedTools: [\"*\"]`] instead." |
| Allow-rule wildcards need a server prefix | PERM | "An unanchored entry like `allowed_tools=[\"*\"]` or `allowed_tools=[\"mcp__*\"]` is ignored and doesn't auto-approve anything." |
| In-process server | TS, `createSdkMcpServer()` | "Creates an MCP server instance that runs in the same process as your application." Options: `name`, `version`, `instructions`, `tools`, `alwaysLoad`, `timeout` ("Timeout in milliseconds for this server's tool calls"). |
| `tool()` | TS | `tool(name, description, inputSchema, handler, extras?)`; "`inputSchema` \| `Schema extends AnyZodRawShape` \| Zod schema defining the tool's input parameters (supports both Zod 3 and Zod 4)"; handler returns "`Promise<CallToolResult>`". |
| Tool naming and pre-approval | TOOLS | "List the tool's [fully qualified name] in `allowedTools` to [pre-approve] its calls. That name follows the convention `mcp__{server_name}__{tool_name}`". Wildcard "`mcp__weather__*` to cover every tool the server exposes". |
| Per-tool approval policy | TS `McpServerToolPolicy`; TOOLS | `always_ask`: "each call to the tool [needs approval], even if an `allowedTools` entry or allow rule covers it." `always_deny`: "Claude Code removes the tool from Claude's context in every permission mode". "The field is TypeScript-only and requires Agent SDK v0.3.301 or later." |
| Parallel calls | LOOP | "Custom tools default to sequential execution. To enable parallel execution for a custom tool, set `readOnlyHint` in its annotations." |
| A custom tool can return an image | TOOLS, "Return images and resources" | "The `content` array in a tool result accepts `text`, `image`, `audio`, `resource`, and `resource_link` blocks." "An image block carries the image bytes inline, encoded as base64. There is no URL field. … A PNG, JPEG, GIF, or WebP image reaches Claude as visual input; an image of any other type is saved to disk and Claude receives its file path as text instead." Fields: "`data` \| `string` \| Base64-encoded bytes. Raw base64 only, no `data:image/...;base64,` prefix", "`mimeType` \| `string` \| Required." |
| `structuredContent` hides text blocks (TS) | TOOLS | "When a TypeScript `tool()` handler sets `structuredContent`, Claude receives the JSON plus the image and resource blocks in `content`, and the text blocks in `content` don't reach Claude." |
| Errors | TOOLS | "A handler error doesn't stop the agent loop." "Return `isError: true` to compose the message instead of surfacing the raw exception." |
| Tool search defers our tools by default | TSEARCH; LOOP | TSEARCH: "Tool search is on by default". "When it is active, tool definitions are withheld from the context window. The agent receives a summary of available tools and searches for relevant ones". "Tool search applies to all registered tools, whether they come from remote MCP servers or [custom SDK MCP servers]." "With fewer than ~10 tools whose definitions fit comfortably in the context window, loading everything upfront is typically faster." `ENABLE_TOOL_SEARCH`: "`false` \| Tool search is off. All tool definitions are loaded into context on every turn." Per server: `createSdkMcpServer` `alwaysLoad`: "When `true`, this server's tools stay in the initial prompt instead of being deferred behind [tool search]". |
| `settingSources: []` | TS `SettingSource`; FEAT | TS: "When `settingSources` is omitted or `undefined`, `query()` loads the same filesystem settings as the Claude Code CLI: user, project, and local." `Options`: "Pass `[]` to disable user, project, and local settings." FEAT: "When you omit `settingSources`, `query()` reads the same filesystem settings as the Claude Code CLI: user, project, and local settings, CLAUDE.md files, and `.claude/` skills, agents, and commands." |
| What `settingSources: []` does **not** keep out | FEAT, "What settingSources does not control" | Rows: "Managed policy settings", "`~/.claude.json` global config \| Always read \| Relocate with `CLAUDE_CONFIG_DIR` in `env`", "Auto memory at `~/.claude/projects/<project>/memory/` \| Loaded into the system prompt at session start … \| Set `autoMemoryEnabled: false` in settings, or `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1` in `env`", "[claude.ai MCP connectors] \| Loaded when the session authenticates with your claude.ai login … Passing `mcpServers: {}` does not suppress the connectors \| Set `strictMcpConfig: true`". |
| Multi-tenant warning | FEAT | "Do not rely on default `query()` options for multi-tenant isolation. … For multi-tenant deployments, run each tenant in its own filesystem and set `settingSources: []` plus `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1` in `env`." |
| `strictMcpConfig` | TS | "Use the servers passed in `mcpServers` and ignore project `.mcp.json`, user settings, plugin-provided MCP servers, and [claude.ai connectors]". |
| Default system prompt is minimal | SYS | "**Minimal default**: when you don't set `systemPrompt` in TypeScript …, the SDK uses a minimal prompt that covers tool calling but omits the rest of the `claude_code` preset's content, including its security and safety instructions." "**Custom string**: a prompt you write yourself. The SDK sends only what you provide." |
| Which to choose | SYS | "An agent with a different surface, identity, or permission model, or a non-coding agent \| Custom prompt string \| Only what you write. You take responsibility for replacing the tool guidance and safety instructions your agent still needs". |
| Reminders still arrive with a custom prompt | SYS | "System reminders are messages Claude Code adds to the conversation … so most reach Claude whether you use the `claude_code` preset or pass your own string as `systemPrompt`." "If you pass your own string as `systemPrompt`, add a sentence to it that says what a system reminder is." |
| System prompt fixed at start | TS, `applyFlagSettings()` | "**No effect mid-session**: the system prompt options. These are resolved once at startup". `systemPrompt` `snapshot`: "Set `snapshot: false` to rebuild the prompt on every request instead of [reusing the prompt the session recorded on its first request]". |

## 8. Hosting: a subprocess per session

| Fact | Source | Quoted words |
|---|---|---|
| It is a subprocess, not an API wrapper | HOST | "The Agent SDK spawns and supervises a `claude` CLI subprocess that owns a shell, a working directory, and session files on disk. Hosting it is not like hosting a stateless API wrapper." |
| One process per session | HOST | "One agent session maps to one subprocess. Running N concurrent sessions takes N subprocesses, each with its own process tree and transcript file." |
| What is lost on restart | HOST | "Three kinds of agent state live on the container's filesystem by default. None of them survive a container restart, a scale-down, or a move to a different node." (session transcripts, `CLAUDE.md` memory files, working-directory artifacts) |
| Runtime and install | HOST | "Python 3.10+ for the Python SDK, or Node.js 18.14+ for the TypeScript SDK". "Both the TypeScript and Python SDKs bundle a native Claude Code binary for most installs, and the spawned CLI needs no separate Node.js install." "The bundled binary is pinned to the SDK package version, so updating the SDK is how you update the CLI." |
| Install failure mode | HOST | "In TypeScript, the image build skipped the SDK's optional dependencies, or `pathToClaudeCodeExecutable` points at a file that doesn't exist in the image." "Claude Code can't start from a binary that doesn't match the container's architecture or libc". |
| Resources | HOST | "1 GiB RAM, 5 GiB disk, and 1 CPU per agent is a reasonable starting point for a freshly started instance. Memory usage grows with session length and tool activity". "The 1 GiB starting point in [Resources] is a floor, not the ceiling." |
| Network | HOST | "The SDK needs outbound HTTPS to `api.anthropic.com`". "the subprocess itself does not listen on the network." |
| Pattern for paused-and-resumed work | HOST, "Hybrid sessions" | "Ephemeral containers that hydrate from a [`SessionStore`] on startup and persist updates back. Best for sessions that span many interactions but sit idle between them." "Shutting a container down without a `SessionStore` configured loses the transcript with it, so the store is required for this pattern, not optional." |
| Long-running pattern | HOST | "**TypeScript**: use [`streamInput()`] to add turns to an active session. Call [`startup()`] to pre-warm subprocesses ahead of incoming traffic." "pin each session to one container using consistent hashing on `sessionId`." |
| Store covers transcripts only | HOST | "**Transcripts only**: `SessionStore` mirrors transcripts, not `CLAUDE.md` memory files or other working-directory artifacts. Mount a shared volume or sync those separately." |
| Key handling | HOST | "the subprocess reads `ANTHROPIC_API_KEY` from its environment. Supply it from your secret manager, or set `ANTHROPIC_BASE_URL` to route model calls through a proxy that injects the key outside the container." |
| Tenant isolation steps | HOST, "Multi-tenant isolation" | "Pass `settingSources: []`". "Set `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1` in `env`." "Point `CLAUDE_CONFIG_DIR` at a per-tenant directory". "Use a per-tenant working directory. Pass `cwd` explicitly on every `query()` call." "If you pass a `SessionStore`, give each tenant its own storage location". "In TypeScript, `env` replaces the subprocess environment, so spread `...process.env` to keep inherited variables like `PATH` and `ANTHROPIC_API_KEY`." |
| No session timeout | HOST, "Known limitations" | "No top-level session timeout \| A session doesn't time out on its own. Set `maxTurns` … to bound how many [turns] the agent takes before stopping." |
| Infra cost is small next to tokens | HOST | "Anthropic token cost typically dominates container infrastructure cost by an order of magnitude or more. A minimally provisioned container runs roughly $0.05 per hour, while a single long agent session can spend dollars in tokens." |
| No filesystem tools needed | TOOLS | `tools: []`: "All built-ins are removed. Claude can only use your MCP tools." (The subprocess still writes its own transcript to disk; HOST: "That subprocess owns the shell, the working directory, and the JSONL session transcripts on local disk.") |
| Managed alternative | HOST | "If you don't need to run the agent loop itself on your own infrastructure, consider [Managed Agents] instead. Anthropic hosts the agent loop". (Not researched further here.) |

## 9. Model selection and prompt caching

`CACHE` here also covers its section "Cache lifetime". `APICACHE` = [Prompt caching (Claude API docs)](https://platform.claude.com/docs/en/build-with-claude/prompt-caching). `SETREF` = [Settings reference](https://code.claude.com/docs/en/settings-reference).

| Fact | Source | Quoted words |
|---|---|---|
| Choosing the model | TS, `Options`; CONF | TS: "`model` \| `string` \| Default from CLI \| Claude model alias or full model name". CONF: "Unless the `model` option, your settings, or your environment selects a model, a new session starts on [Claude Code's default model]. … Set `model` to pin a specific model, or to pick a smaller one for faster, cheaper agents." |
| Fallback model | CONF | "When the primary is overloaded or unavailable, the session switches to the backup. The primary is retried at the start of each user turn". "In TypeScript, a fallback equal to `model` throws an error at startup." |
| Changing model mid-session | TS, `Query` | "`setModel()` \| Changes the model (only available in streaming input mode)." |
| Subagent models | TS, `AgentDefinition` | "`model` \| No \| Model override for this agent. Accepts an alias such as `'fable'`, `'opus'`, `'sonnet'`, `'haiku'`, `'inherit'`, or a full model ID." |
| Caching is automatic | CACHE | "Claude Code handles prompt caching for you, unless you [disable it]." "The API caches by matching the start of each request, called the prefix … The match is exact, so a change anywhere in the prefix recomputes everything after it." |
| Each model has its own cache | CACHE | "**Model**: each model has its own cache. Switching models recomputes the entire request even when the content is identical." |
| Effort level and the cache | CACHE | "on most models, each effort level has its own cache, so changing effort mid-session recomputes the entire request. With an API key or a Claude subscription, the cache stays intact by default on Fable 5.1 and later, Opus 5.5, Sonnet 5.5, and Haiku 5.5." |
| Default TTL with an API key is 5 minutes | CACHE, "Which TTL each request gets" | Table: "Main conversation \| One hour \| Five minutes" (columns: "Claude subscription, within plan usage" \| "Usage credits, API key, or cloud provider"). Agent SDK turns are in the main-conversation bucket: "**Main conversation**: your interactive turns, non-interactive `-p` runs, and Agent SDK turns". |
| Compaction and subagents are a separate bucket | CACHE | "**Everything else**: the requests Claude Code makes outside that conversation, such as [subagents], [workflows], … forks, compaction, and session titles". |
| Choosing the 1-hour TTL | CACHE, "Choose the TTL yourself"; SETREF `promptCacheTtl` | CACHE: "If you sign in with an API key or use a cloud provider, set `promptCacheTtl` to `1h` to give the main conversation a one-hour cache." Order: "`FORCE_PROMPT_CACHING_5M=1`" … "The bucket's environment variable" (`CLAUDE_CODE_PROMPT_CACHE_TTL`) … "The bucket's setting" … "`ENABLE_PROMPT_CACHING_1H=1`, which requests one hour for both buckets". SETREF: "This key applies to your interactive, `-p`, and Agent SDK turns". "Requires Claude Code v2.1.242 or later." |
| 1-hour TTL through a gateway | CACHE | "**LLM gateway you set with `ANTHROPIC_BASE_URL`**: part of the one-hour request travels in the `anthropic-beta` header, so configure the gateway to [forward that header unchanged]". |
| What the 1-hour TTL costs | CACHE; APICACHE | CACHE: "a [one-hour TTL] that keeps the cache warm through longer breaks but [charges a higher rate for cache writes]. … It costs more on short bursts of work that never idle past five minutes". APICACHE: "Cache write tokens with a 5-minute TTL are 1.25 times the base input tokens price." "Cache write tokens with a 1-hour TTL are 2 times the base input tokens price." "Cache read tokens are 0.1 times the base input tokens price (see the table footnote for per-model exceptions)." |
| Example rates | APICACHE, pricing table | "Claude Sonnet 5.5 \| $2 / MTok \| $2.50 / MTok \| $4 / MTok \| $0.10 / MTok<sup>2</sup> \| $10 / MTok" (columns: base input, 5m writes, 1h writes, cache hits, output). "Claude Opus 5.5 \| $4 / MTok \| $5 / MTok \| $8 / MTok \| $0.20 / MTok<sup>2</sup> \| $20 / MTok". "Claude Haiku 5.5 (for prompts up to 100,000 tokens) \| $0.10 / MTok \| $0.125 / MTok \| $0.20 / MTok \| $0.01 / MTok \| $0.50 / MTok". Footnote 2: "Cache hits and refreshes on Claude Opus 5.5 and Claude Sonnet 5.5 are priced at 0.05x the base input price." |
| Resume rereads the conversation | CACHE, "Resuming a session" | "When you [resume a session], Claude Code sends the whole conversation again, and the request reads from the cache whatever part of its prefix is unchanged and still within the [cache lifetime]." |
| Compaction after a long break is uncached | CACHE | "After a break longer than the [cache lifetime], there is no cache left to read, so the summarization request reprocesses that history as uncached input." |
| Idle compaction depends on the 1-hour TTL | CACHE | "If you leave a long conversation idle while it is on the [one-hour TTL], Claude Code can compact it." (SETREF lists only interactive surfaces for this; see section 5.) |
| Tool changes break the cache unless deferred | CACHE | "Tool definitions sit in the system prompt layer, so the cache invalidates when the set of tool definitions in the request changes between turns." "**Tools deferred**: Claude Code keeps the tool list from the conversation's first request for the whole conversation". |
| Images get dropped when too many accumulate | CACHE | "When the next request would pass either limit, Claude Code removes a batch of the oldest images and PDFs from what it sends … Claude can no longer see the removed images." "Removing images changes the messages that held them, so the next request reprocesses the conversation from the earliest of those messages onward." |
| Cache scope | CACHE | "In Claude Code, the cache is effectively scoped to one machine and directory." SYS: "set `excludeDynamicSections: true` in TypeScript … so identical configurations share a cache entry across users and machines." |
| Caching a custom prompt's static part | SYS | "In the TypeScript SDK, you can pass a custom prompt as an array of strings instead of one string, with the `SYSTEM_PROMPT_DYNAMIC_BOUNDARY` marker between the static part and the rest." "When you pass both parts as one string, a change to the per-request part changes the whole system prompt, so the static instructions miss the cache too." |
| Minimum cacheable length | APICACHE | "512 tokens for … Claude Opus 5.5, Claude Opus 5, Claude Sonnet 5.5". "Shorter prompts cannot be cached, even if marked with `cache_control`. Any requests to cache fewer than this number of tokens are processed without caching, and no error is returned." |
| Where to see cache counts | CACHE | "`cache_creation_input_tokens` \| Tokens written to the cache on this turn, billed at the cache write rate". "Claude Code reports one-hour cache writes under `ephemeral_1h_input_tokens` and five-minute cache writes under `ephemeral_5m_input_tokens`." |
| Contracted rates for the SDK's dollar figure | SETREF, `modelPricing` | "Claude Code applies the rates in `/usage`, … the Agent SDK's `total_cost_usd`, the [`--max-budget-usd`] limit". "**Scope**: [`Managed`]." "`cacheWrite` covers both five-minute and one-hour cache writes." |

## 10. Interrupt, abort, and what is billed

`STREAMOUT` = [Stream responses in real-time](https://code.claude.com/docs/en/agent-sdk/streaming-output). `OBS` = [Observability](https://code.claude.com/docs/en/agent-sdk/observability). `APISTREAM` = [Streaming messages (Claude API docs)](https://platform.claude.com/docs/en/build-with-claude/streaming).

| Fact | Source | Quoted words |
|---|---|---|
| Three ways to stop | TS | `abortController`: "Controller for cancelling operations". `interrupt()`: "Interrupts the query. Only available in streaming input mode." `close()`: "Close the query and terminate the underlying process. Forcefully ends the query and cleans up all resources". |
| Interrupt keeps the session | STREAM | "To stop a response partway through and keep the session open, call `interrupt()` on the object that runs the session". "When you call `interrupt()` during a response, that response ends with an `error_during_execution` result. Messages you sent before the interrupt that Claude hadn't read yet still reach Claude once the interrupted response ends." |
| Queued messages after an interrupt | TS, `SDKControlInterruptResponse` | "`still_queued` lists the UUIDs of the user messages that were pending when the interrupt arrived … Claude Code processes the listed messages after the interrupt unless you cancel them first". "The `interrupt()` method never sends `cancel_queued`". |
| Abort is not instant | TS, spawn `signal` note | "This signal does not fire the instant [`Options.abortController`] aborts. The SDK first closes the process's stdin and waits about two seconds so the CLI can shut down cleanly, then aborts this signal." |
| Cut-off messages are marked | TS, `SDKAssistantMessage` | "`aborted` is `true` when an interrupt or abort truncated the assistant message before the stream completed: the message has no `stop_reason` and the content may end mid-word." "It requires Agent SDK v0.3.214 or later." |
| Why the loop ended | TS, `terminal_reason` | values include "`\"aborted_streaming\"`, `\"aborted_tools\"`". |
| Error results still carry cost | LOOP, "Handle the result" | "`error_during_execution` \| An error interrupted the loop (for example, a cancelled request)". "All result subtypes carry `total_cost_usd`, `usage`, `num_turns`, and `session_id` so you can track cost and resume even after errors." |
| …except after a crash | COST | "When the Claude Code process crashes, it emits a final `error_during_execution` result and exits … That result may carry zeroed `usage`, `total_cost_usd`, and `modelUsage`". Fallback: "Sum the `usage` on the assistant messages instead … Subagent usage isn't recoverable this way, and neither are output tokens or USD cost". |
| A thrown single-shot call after an error | COST (code comment) | "A single-shot query() throws after yielding an error result. If the" / "failure was an error result, it still carried total_cost_usd" (one comment over two lines); "connection or process failures yield" / "no result message." |
| Stream events on an interrupted turn | STREAMOUT | "If a stream is cut off mid-message, you still receive that message's `message_stop` before the turn ends. Causes of a cut-off stream include an interrupted turn". "**`message_delta`**: arrives when you interrupt the turn". |
| Telemetry may lack token counts for aborted requests | OBS | "token counts are recorded when the underlying API request returns usage data, so spans for failed or aborted requests may omit them." |
| Whether the tokens generated before an interrupt are billed by the API | TS; COST; APISTREAM | Not stated. No fetched page (SDK docs, Claude Code cost page, or the API streaming page — searched for "bill", "charg", "cancel", "abort", "disconnect") says how a cancelled stream is billed. |

---

## What this means for ViralFarm

Only what follows directly from the facts above; each line names the fact it rests on.

1. **The SDK's dollar figures cannot be what we deduct from a customer's balance.** The cost
   page says not to: "Don't bill end users or trigger financial decisions from these fields"
   (section 1, "Do not bill from them"). Whatever we deduct has to be computed by us from token
   counts and a price table we control; the SDK docs do not say where the authoritative counts
   should come from (see "Not found").
2. **The earliest point the SDK reports a cost is the end of a user turn, not each model
   request.** Dollars exist only on `result` messages; per-step `output_tokens` is a placeholder
   (section 1, "Per-step output tokens are a placeholder", "Per-call results, not per-step
   dollars"). Deducting "after each model turn" from SDK data therefore means after each
   `result`. Per-request accounting would have to happen outside the SDK, for example at a
   gateway, which sees every request tagged with `x-claude-code-session-id` (section 4,
   "Headers the gateway receives").
3. **Totals are cumulative, so a deduction must be the difference from the previous total.** In
   streaming input mode each result carries the running total; a resumed call's results include
   the session's earlier spend; summing double-counts (section 1, "Streaming input mode",
   "Resumed sessions carry earlier spend"). `/clear`, `/reset`, `/new` start the totals over
   (section 1, "Resets"), and a crash can zero them (section 1, "Crash").
4. **`maxBudgetUsd` cannot hold a balance exactly at zero.** It is checked after a response
   arrives and can be passed by one response plus running subagents (section 2, "When it is
   checked", "It can be passed"). It counts only the current call's spend (section 2, "Resumed
   sessions"), so each resumed call would need its cap recomputed from the remaining balance with
   headroom. `0` is rejected at startup (section 2, "Zero is not 'no budget'"), so a customer
   with nothing left must be refused before `query()` is called.
5. **Nothing inside the SDK can stop a single model request before it is sent.** No hook fires
   before every model request; the only clean between-requests stop is `PostToolBatch`
   (TypeScript, after a tool batch) returning `decision: "block"` or `continue: false` (section
   3.2 "There is no hook…", section 3.3). There is no `max_tokens` option; output is capped only
   by `CLAUDE_CODE_MAX_OUTPUT_TOKENS`, which applies to "most requests" (section 3.1). A hard
   per-request refusal would have to be a gateway returning an error (section 4, "Retry control
   headers").
6. **A gateway is supported through `ANTHROPIC_BASE_URL`, but `env` replaces the whole
   environment in TypeScript** (section 4, "`options.env` replaces the environment"), and the
   gateway must forward `anthropic-beta` headers verbatim (section 4, "Forward the beta headers
   whole") — including for the one-hour cache TTL (section 9, "1-hour TTL through a gateway").
7. **A video project paused for days needs a `SessionStore` (or our own copy of the JSONL
   file).** Local transcripts do not survive a container restart (section 8, "What is lost on
   restart"); the store is "required for this pattern" (section 8, "Pattern for
   paused-and-resumed work"). Store writes are best-effort and a failed batch is dropped with a
   `mirror_error` message (section 5, "Store writes are best-effort"). Lookup is keyed on the
   working directory, so resume from the same `cwd` (section 5, "Moving a session to another
   host"). Retention is ours (section 5, "Retention is ours"). The store holds transcripts only,
   not files in the working directory (section 8, "Store covers transcripts only").
8. **Every resume after more than five minutes rereads the whole conversation uncached** with
   an API key, unless we pay double-rate cache writes for the one-hour TTL (section 9, "Default
   TTL with an API key is 5 minutes", "What the 1-hour TTL costs", "Resume rereads the
   conversation"). Compaction is a model call that counts toward `modelUsage` (section 5,
   "Compaction is itself a model call"), and after a long break it too runs uncached (section 9).
   Both are costs the customer's balance would carry if we deduct whole-turn totals.
9. **Waiting for the user has two shapes.** Keep the process alive with `canUseTool` pending
   "indefinitely", or have a `PreToolUse` hook return `defer`, which ends the turn with
   `stop_reason: "tool_deferred"` and lets us resume later (section 6). `defer` works only when
   Claude made a single tool call in that turn (section 6, "Defer conditions"). If `tools` is
   set, `AskUserQuestion` must be listed in it (section 6).
10. **Images from the user need streaming input mode**; images from our own tools go back inline
    as base64 (section 6, "Images in a user message"; section 7, "A custom tool can return an
    image"). Images that pile up are dropped from later requests (section 9, "Images get
    dropped").
11. **`tools: []` plus our in-process MCP tools is a supported setup**, but `settingSources: []`
    alone does not keep the host's `~/.claude.json`, auto memory or claude.ai connectors out;
    the docs prescribe `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1`, a per-tenant `CLAUDE_CONFIG_DIR`, a
    per-tenant `cwd` and `strictMcpConfig` (section 7, "What `settingSources: []` does not keep
    out"; section 8, "Tenant isolation steps"). Without `systemPrompt` the SDK uses a minimal
    prompt with no safety instructions (section 7, "Default system prompt is minimal").
12. **Each running session is its own subprocess**, with about 1 GiB RAM as a floor (section 8),
    and container cost is small next to token cost (section 8, "Infra cost is small next to
    tokens").
13. **Interrupted turns still report a cost** (section 10, "Error results still carry cost"),
    but whether the API bills tokens generated before the interrupt is not stated (section 10).
14. **The licence is Anthropic's Commercial Terms**, which the README says cover use "to power
    products and services that you make available to your own customers" (section 0, "Licence").
    The package is still `0.x` and pins its bundled CLI to the package version (section 0;
    section 8, "Runtime and install").

## Not found / not stated

- How the API bills the tokens of a response that is interrupted or aborted mid-stream (searched
  the SDK pages, the Claude Code costs page and the API streaming page).
- Whether a gateway's own token counts should be used for billing, or how they relate to the
  SDK's estimate.
- Which HTTP status or error body a gateway should return to refuse a request for lack of
  credit, and what the SDK then reports to the host.
- Any hook or callback that fires before every model request.
- Any way to change `maxBudgetUsd` on a running query.
- A per-request (per-step) dollar figure.
- Whether idle compaction can run in an Agent SDK session (the settings reference lists only
  interactive surfaces for it).
- A sentence stating that a plain string prompt cannot carry an image (inferred from the type
  only).
- What a `canUseTool` deny with `interrupt: true` does beyond "stops Claude".
- Managed Agents (the hosted alternative) was not researched.

