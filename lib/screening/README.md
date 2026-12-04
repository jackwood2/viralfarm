# lib/screening: the real screener

REQ-PROD-68 (and 58 for the charge). Everything a creator sends (except a resume) is judged by ONE cheap
request to Anthropic's Messages API, through OUR gateway, before it reaches the agent. It refuses
**harmful content only**; brands, real companies, products, parody, films, TV, games and public figures
in parody are explicitly allowed (DECISIONS-PENDING 69 (b): the videos are code-made parody, and brands may
make content about themselves).

**Why its own module, not lib/projects.** It needs the gateway (a run credential per call, issued with kind
`screening`), while lib/projects only knows the `Screener` interface. Keeping lib/projects
free of the gateway keeps its tests independent of it.

```ts
const gw = createGateway({ upstreamBaseUrl, providerApiKey, charger: new CreditsCharger(pool, { env }) });
const gatewayUrl = (await gw.listen()).url;
const screener = new GatewayScreener({ gateway: gw, gatewayUrl, env });   // SCREEN_MODEL required
await sendInput({ db: pool, store, screener, env }, { projectId, creatorId, input });
```

## The request

`POST {gateway}/v1/messages`, `x-api-key` = a run credential the gateway issues for the run
`screening:<inputId>:<try>` **with `kind: 'screening'`**, `anthropic-version: 2023-06-01`, not streamed. Plain `fetch`: one request needs
no Agent SDK process. Body: `model` = `SCREEN_MODEL`; `max_tokens` 2048 (a bound, `SCREEN_MAX_TOKENS`); the
system prompt `SCREEN_SYSTEM` (harmful-only, with the list of what is allowed); one tool, `verdict`
(`strict: true`, `{verdict: "allowed" | "refused", reason}`), with `tool_choice: auto` and the instruction to
call it once (forcing a tool is refused by some current models); the creator's message, each mark's note,
and each cited reference picture as a base64 image block. `SCREEN_EFFORT` (optional: low, medium, high)
is sent as `output_config.effort`.

## The answer

Exactly one `verdict` call with `allowed` (any reason), or `refused` with a non-empty reason, folded to one
line of at most 300 characters and shown to the creator. Anything else is **unreadable**: no verdict call,
two calls, another value, a refusal with no reason, an HTTP error, no answer.

**Unreadable or a provider error is not a refusal.** One retry (a second request, a new run). After two,
`ScreeningUnavailable`: lib/projects records the input as `failed` (not queued), raises `screening_failed`
to the team, and the creator may send again. A 402 from the gateway (the creator's balance ran out under
the request) is `ScreeningUnavailable('no_credits')`: `sendInput` answers `no_credits`.

## The charge

The gateway measures the call like any other, and its one Charger, lib/credits' `CreditsCharger`, records it in
`credit_model_calls` with the run credential's kind, **`screening`**, BEFORE the request is forwarded, and on close
charges it as a `screening` entry naming the project (key `model_call:<callId>`). So a screening call gets exactly the
money handling of the agent's calls (lib/credits/README.md): a cost not priced exactly is charged as a floor and raised
(`model_call_floor`); a deduction that fails every retry is abandoned with its measured cost and taken later, once, by
`chargePendingModelCalls` (or the gateway's late close, or `settleModelCallByHand`); a call left open is raised by
`raiseOpenModelCalls` and counted by lib/ops' health. Both tries of a retried input are charged as measured.

There is no screening table of its own any more: lib/screening's former `ScreeningCharger` and
`project_screening_calls` were dropped (SC1, SC2 of `docs/verification/projects-runner-render-2026-12-04.md`: abandoned
screening calls were never charged and open ones never raised, because lib/credits' sweeps read only its own table).
The run id stays `screening:<inputId>:<try>` so a call can be traced to its input; it is the kind, not the id, that
makes a call a screening call (a run id that merely looks like one is an ordinary model call).

## Tested

`tests/screening-gateway.spec.ts`: the real gateway, the scripted upstream (no real provider call), lib/credits
on Postgres: the call is a `credit_model_calls` row of kind screening and a `screening` entry; an abandoned call
with a measured cost is charged once by `chargePendingModelCalls`; an open one is raised by `raiseOpenModelCalls`;
each mark note is in the request the model receives. The e2e test (`tests/project-agent-e2e.spec.ts`) screens every send this way.

## Not known

- What a real model decides on real inputs: never run against the real API (no Anthropic key was used).
- Whether `strict` tool use is accepted for `SCREEN_MODEL`; the answer is checked either way.
- `SCREEN_MODEL` and `SCREEN_EFFORT` have no product value yet.
