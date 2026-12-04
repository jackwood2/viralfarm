# Ways to run a Claude agent that writes and runs code in a container

Research for BUILD-PLAN task 4. Serves `REQ-PROD-48` (hard ceilings per agent run), with
`REQ-TECH-13`/`14` as context. Facts only, from Anthropic's own documentation, fetched on
**2026-12-04**. Several of these features are marked **beta** on their pages; beta behaviour and
prices can change. Prices quoted are list prices on that date.

Marked **[own reasoning]** = not a sourced fact.

## The four options at a glance

The Agent SDK overview, https://code.claude.com/docs/en/agent-sdk/overview , compares them:

- **Agent SDK**: "A library that runs the Claude Code binary, with Claude Code's capabilities,
  such as built-in tools, permissions, sessions, and hooks", embedded "in a process you operate".
- **Client SDK** (Messages API): "Direct access to the Claude API ... You write the tool loop
  yourself, or let the client SDK's beta tool runner drive it."
- **Managed Agents**: "A hosted agent harness that runs the agent loop, with sessions in an
  Anthropic-managed cloud sandbox or a self-hosted sandbox on your own infrastructure."

| | Messages API, own loop or tool runner | Agent SDK | Managed Agents, Anthropic's sandbox | Managed Agents, self-hosted sandbox |
|---|---|---|---|---|
| Who runs the loop | We do | We do (a `claude` subprocess in our container) | Anthropic | Anthropic |
| Where tools run | Our code, our container | Our container | Anthropic's cloud sandbox | Our worker, our container |
| Billed by Anthropic | Tokens | Tokens | Tokens + session runtime | Tokens; runtime: not found |
| Hard spend cap | `max_tokens` per request; iterations are ours to count | `maxTurns`; `maxBudgetUsd` (estimate) | Session budget (list cost) | Session budget (list cost) |
| Status | GA API; tool runner beta | — (not stated on pages read) | Beta | Beta |

## 1. Messages API with a hand-written loop, or the SDK's tool runner

**What it hosts.** Nothing beyond the model call. Tools are ours: for code in a container, we
run the commands in our container and send results back.

**Tool runner.** "Tool runner (SDK)",
https://platform.claude.com/docs/en/agents-and-tools/tool-use/tool-runner (status: beta): "The
tool runner handles the agentic loop, error wrapping, and type safety so you don't have to." It
"Runs tools when Claude calls them". Bound: "The runner loops until Claude returns a message
without a tool use, or until it reaches `max_iterations` ... if you set it." Available in the
Python, TypeScript, C#, Go, Java, PHP and Ruby SDKs.

**Billing.** "Pricing", https://platform.claude.com/docs/en/about-claude/pricing : "Client-side
tools are priced the same as any other Claude API request". The bash tool definition adds input
tokens ("325 tokens" for Claude 4.7 and later models). If Anthropic's own code execution tool is
used instead of our container: "Additional usage beyond 1,550 hours is billed at $0.05 USD per
hour, per container", with "1,550 free hours of usage per month" per organisation and a "minimum
of 5 minutes" per execution.

**Ceilings.** "Task budgets",
https://platform.claude.com/docs/en/build-with-claude/task-budgets : "The enforced limit on total
output tokens is still max_tokens, which truncates the response with stop_reason: "max_tokens"
when reached." Task budgets themselves are "a soft hint, not a hard cap"; "The API does not stop
Claude at the budget." Minimum task budget: "20,000 tokens".

**Usage reporting.** Each response carries `usage` (for example `input_tokens`, `output_tokens`,
`cache_read_input_tokens`, `cache_creation_input_tokens`, `server_tool_use`), as in the pricing
page's examples. Task budgets add no field: "there is no task_budget information in the response
usage object".

**[own reasoning]** for `REQ-PROD-48`: this is the option where the worst case is easiest to
compute before starting, because we control every request: rounds ≤ `max_iterations`, each
request's output ≤ `max_tokens`, and input per request ≤ the context we choose to send. The
ceiling is enforced by our code (stop the loop), plus `max_tokens` by the API.

## 2. Claude Agent SDK

**What it hosts.** We host it. "Hosting the Agent SDK",
https://code.claude.com/docs/en/agent-sdk/hosting : "The Agent SDK spawns and supervises a claude
CLI subprocess that owns a shell, a working directory, and session files on disk." The
"Ephemeral sessions" pattern: "Create a container for each user task and destroy it when the task
completes." Starting resources: "1 GiB RAM, 5 GiB disk, and 1 CPU per agent". Authentication: "the
subprocess reads ANTHROPIC_API_KEY from its environment"; the page suggests a proxy that injects
the key outside the container instead.

**Billing.** API tokens. Same page: "A minimally provisioned container runs roughly $0.05 per
hour, while a single long agent session can spend dollars in tokens." (Container cost is our host's
bill, not Anthropic's.)

**Ceilings.** "How the agent loop works", https://code.claude.com/docs/en/agent-sdk/agent-loop :
`max_turns` / `maxTurns` "Maximum number of turns", default "No limit"; `max_budget_usd` /
`maxBudgetUsd` "Estimated spend at which the loop stops", default "No limit". Results end with
`error_max_turns` or `error_max_budget_usd`. Overshoot: "Spend can therefore pass the cap by up to
the cost of that one response, plus anything that subagents still running at that moment spend
before they stop." The hosting page: "A session doesn't time out on its own. Set maxTurns".

**Usage reporting.** "Track cost and usage", https://code.claude.com/docs/en/agent-sdk/cost-tracking
: the result message has `total_cost_usd`, `usage` and `modelUsage`. Warning on that page: "The
total_cost_usd and costUSD fields are client-side estimates, not authoritative billing data" and
"Don't bill end users or trigger financial decisions from these fields." After a crash, cost
fields "may be zeroed". `usage` excludes subagents; `total_cost_usd` and `modelUsage` include
them.

**[own reasoning]**: `maxBudgetUsd` is an estimate checked after each response, so for
`REQ-PROD-44`'s worst-case reservation we would reserve the cap plus one maximum response, and
record actual cost from token counts, not from `total_cost_usd`.

## 3. Managed Agents in Anthropic's container

**What it hosts.** "Claude Managed Agents overview",
https://platform.claude.com/docs/en/managed-agents/overview (status: beta, header
`managed-agents-2026-04-01`): "Claude Managed Agents provides the harness and infrastructure for
running Claude as an autonomous agent." Built-in tools include "Bash: Run shell commands in the
sandbox" and file operations. Not eligible for Zero Data Retention: "Sessions are stateful
resources; transcripts persist until you delete them."

**Billing.** Pricing page, "Claude Managed Agents pricing": "billed on two dimensions: tokens and
session runtime." Runtime "$0.08 USD per session-hour", metered on "running status duration";
"Time spent idle ... rescheduling, or terminated does not count toward runtime." And: "You are not
separately billed for container hours on top of session runtime." The Batch API discount does not
apply.

**Ceilings.** "Session budgets", https://platform.claude.com/docs/en/managed-agents/budgets
(beta): "an optional hard spend ceiling you set when you create a session". It counts "Model
tokens", "Web searches, at $10 USD per 1,000 searches" and "Session running time, at $0.08 USD per
hour", at list prices. Enforcement: "The cap is enforced between model requests, not mid-request"
and "Model spend past the cap is at most the cost of one model request for each thread." At the
cap the session "pauses and goes idle rather than terminating". The amount is "a whole number of
US cents written as a string". "A budget can only be attached when the session is created."

**Usage reporting.** Same page: the session's `usage.list_cost` and `usage.active_seconds`, and a
`session.usage` event that "carries the session's token totals, list_cost, active_seconds,
server_tool_use ... request counts". Reported `list_cost` is "rounded to the nearest cent".

## 4. Managed Agents with a self-hosted sandbox

**What it hosts.** "Self-hosted sandboxes",
https://platform.claude.com/docs/en/managed-agents/self-hosted-sandboxes (beta): "Self-hosted
sandboxes move the agent's tool execution from Anthropic-managed cloud sandboxes into
infrastructure you control, while Anthropic keeps running the agent." We run an "environment
worker": "Claude runs on Anthropic's side and requests tool calls. Your worker runs each call
locally and posts the result back." "Tool inputs and outputs still flow to Managed Agents on
Anthropic's side". The worker host "needs only outbound HTTPS" and `/bin/bash`. Sessions there
accept only `memory_store` resources: "`resources` are not supported with self-hosted
environments." Provider guides listed include Cloudflare, Daytona, E2B, Fly.io, Modal and Vercel.

**Billing.** Tokens as in section 3. Whether the $0.08 per session-hour runtime charge applies to
sessions in a self-hosted sandbox: **not found** on the pages read. (The pricing page's "contact
your Anthropic account team" line is about "self-hosted Claude Managed Agents", the whole service
on our own infrastructure, which is a different product:
https://platform.claude.com/docs/en/managed-agents/overview lists it separately as "Self-hosted
service".)

**Ceilings and usage.** Session budgets and usage reporting are the same API as section 3; the
budgets page lists no exception for self-hosted sandboxes. That they behave identically there:
not separately confirmed.

## Not found

- Whether session runtime is billed for self-hosted-sandbox sessions.
- A general-availability date for Managed Agents, session budgets or the tool runner.
- Whether the Agent SDK itself is labelled beta or GA (the pages read do not say).
