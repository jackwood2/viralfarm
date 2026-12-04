# lib/screening: the real screener

REQ-PROD-68 (and 58 for the charge). Everything a creator sends (except a resume) is judged by ONE cheap
request to Anthropic's Messages API, through OUR gateway, before it reaches the agent. It refuses
**harmful content only**; brands, real companies, products, parody, films, TV, games and public figures
in parody are explicitly allowed (DECISIONS-PENDING 69 (b): the videos are code-made parody, and brands may
make content about themselves).

**Why its own module, not lib/projects.** It needs the gateway (a run credential per call, and a charger
that knows screening runs), while lib/projects only knows the `Screener` interface. Keeping lib/projects
free of the gateway keeps its tests independent of it.

```ts
const gw = createGateway({ upstreamBaseUrl, providerApiKey, charger: new ScreeningCharger(pool, new CreditsCharger(pool, { env }), { env }) });
const gatewayUrl = (await gw.listen()).url;
const screener = new GatewayScreener({ gateway: gw, gatewayUrl, env });   // SCREEN_MODEL required
await sendInput({ db: pool, store, screener, env }, { projectId, creatorId, input });
```

## The request

`POST {gateway}/v1/messages`, `x-api-key` = a run credential the gateway issues for the run
`screening:<inputId>:<try>`, `anthropic-version: 2023-06-01`, not streamed. Plain `fetch`: one request needs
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

The gateway measures the call like any other. `ScreeningCharger` is the gateway's `Charger`: runs whose id
starts `screening:` are recorded in `project_screening_calls` (opened BEFORE the request is forwarded) and,
on close, charged with lib/credits' `charge`, kind **`screening`**, naming the project, key
`screening_call:<callId>`; every other run goes to the inner charger (lib/credits' `CreditsCharger`, kind
`model`). Both tries of a retried input are charged as measured. A cost not priced exactly is charged as a
floor and raised (`screening_call_floor`); an abandoned call is raised (`screening_call_abandoned`).

Why a wrapper: `CreditsCharger` charges every call as `model` and lib/credits was not to be changed. A
`kind` (or a per-run kind) on `CreditsCharger` would make `project_screening_calls` unnecessary.

## Tested

`tests/screening-gateway.spec.ts`: the real gateway, the scripted upstream (no real provider call), lib/credits
on Postgres. The e2e test (`tests/project-agent-e2e.spec.ts`) screens every send this way.

## Not known

- What a real model decides on real inputs: never run against the real API (no Anthropic key was used).
- Whether `strict` tool use is accepted for `SCREEN_MODEL`; the answer is checked either way.
- `SCREEN_MODEL` and `SCREEN_EFFORT` have no product value yet.
