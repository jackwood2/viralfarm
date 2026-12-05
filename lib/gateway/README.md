# lib/gateway — the model gateway

Every model request the agent makes goes through this gateway (`REQ-TECH-69` to `73`). It holds the
provider's key, ties each request to a creator and project by a per-run credential, refuses a request
when the creator's balance is at zero or below, and charges each call from the token counts in the
provider's own reply. Node's built-in `http`/`https` only; no dependency.

## Starting it

```ts
import { createGateway } from './lib/gateway';

const gateway = createGateway({
  upstreamBaseUrl: 'https://api.anthropic.com',
  providerApiKey: secrets.anthropicKey,  // held privately; never logged or returned
  charger: new CreditsCharger(pool),     // lib/credits/charger.ts: the Charger interface (types.ts) on the balance
  log: (entry) => logger.write(entry),   // optional; entries never hold a key, a credential or a prompt
  // priceTable: defaults to lib/agent/prices.ts loadPriceTable()
  // creditRefusal: defaults to defaultCreditRefusal() (see below)
  // providerStallMs: 600000, providerMaxMs: 3600000, closeRetryDelaysMs: [100, 500, 2000] (see below)
  // clientBufferBytes: 8 MiB, clientBufferTotalBytes: 256 MiB, clientBufferCreatorBytes: 64 MiB,
  // clientStallMs: 120000, closeGraceMs: 30000 (see below)
  // maxJsonDepth: 64, maxJsonValues: 1000000 (see below)
  // pendingRetryMs: 900000, spillFile: a path on local disk, no default; spillKey: no default (see below)
  // maxRequestBytes: 64 MiB, requestBodyCreatorBytes: 128 MiB, requestBodyTotalBytes: 256 MiB,
  // requestBodyWaitMs: 30000, requestBodyTimeoutMs: 120000, offThreadBodyBytes: 1 MiB, bodyCheckWorkers: 2 (see below)
});
await gateway.replaySpill();             // at start-up, before serving: settlements a previous process could not write
const { url } = await gateway.listen(8787, '127.0.0.1');
```

Run it where the agent's container cannot read its memory or environment: the point is that the agent
never holds the provider's key.

## Pointing the Agent SDK at it

Per `docs/evidence/agent-sdk.md` section 4, the SDK sends model requests to `ANTHROPIC_BASE_URL` and
sends `ANTHROPIC_API_KEY` as `x-api-key` (or `ANTHROPIC_AUTH_TOKEN` as `Authorization: Bearer`; the
gateway accepts either).

```ts
const token = gateway.issueRunCredential({ creatorId, projectId, runId });   // runId optional (a UUID otherwise)
// kind optional: 'model' (default) or 'screening'; the call is recorded and charged as that kind
try {
  query({ prompt, options: { title, env: gateway.agentEnvironment(token, process.env, { CLAUDE_CONFIG_DIR }), /* ... */ } });
} finally {
  gateway.endRun(token);
}
```

`agentEnvironment(token, base, extra)` builds the agent's whole environment from an **allow-list**, not
from `base` less a few names (in TypeScript `options.env` replaces the subprocess environment, evidence
section 4):

- from `base` (usually `process.env`) only `PATH`, `HOME`, `LANG`, `LANGUAGE`, `LC_*`, `TZ`, `TMPDIR`,
  `TMP`, `TEMP`, `USER`, `LOGNAME`, `SHELL`, `TERM` are kept (a value holding the provider's key is
  dropped). No `NODE_*` is kept: the SDK 0.3.336 runs a native binary (the probe), and `NODE_OPTIONS` can
  load code;
- `extra` is what the caller passes on purpose (`CLAUDE_CONFIG_DIR`, `ENABLE_TOOL_SEARCH`, ...). A name
  that is another route or credential for model calls **throws**: `ANTHROPIC_*` (including
  `ANTHROPIC_CUSTOM_HEADERS`, `ANTHROPIC_BEDROCK_*`, `ANTHROPIC_VERTEX_*`), `CLAUDE_CODE_USE_*`,
  `CLAUDE_CODE_SKIP_*AUTH*`, `CLAUDE_CODE_OAUTH*`, `CLAUDE_CODE_API_KEY*`, `CLAUDE_CODE_CLIENT_CERT/KEY`,
  `AWS_*`, `GOOGLE_*`, `GCLOUD_*`, `CLOUDSDK_*`, `AZURE_*`, `VERTEX_*`, `HTTP(S)_PROXY`, `ALL_PROXY`,
  `NO_PROXY`, `FTP_PROXY` (any case), `NODE_TLS_*`, `NODE_EXTRA_CA_CERTS`, `SSL_CERT_*`, `NODE_OPTIONS`, and
  **any name holding `PROXY` or ending in the word `BASE_URL`** (`DATABASE_URL` is not one) (the SDK's binary holds `CLAUDE_CODE_API_BASE_URL`,
  `CLAUDE_CODE_HTTPS_PROXY`, `CLAUDE_CODE_PROXY_URL`, `GLOBAL_AGENT_HTTPS_PROXY`, `NODE_USE_ENV_PROXY`; what each
  does was not measured);
  so does a name that looks like a secret (`*_KEY`, `*_TOKEN`, `*_SECRET`, anything with `PASSWORD`, any
  case), and a value holding the provider's key. **Anything else in `extra` is the caller's
  responsibility**: a database address, or the key encoded, is passed if the caller passes it;
- then, overriding anything: `ANTHROPIC_BASE_URL` (the gateway), `ANTHROPIC_API_KEY` (the run
  credential), `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1` and `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1`.
  Without the first, the probe (`docs/research/agent-sdk-gateway-probe-2026-12-04.md`) saw the SDK
  connect to two hosts besides the gateway, send a credential-less `HEAD /api/hello`, and fire a title
  request. Also set `Options.title`, so the title request is gone even if the variable were lost.

If the gateway is reached at a different address than the one it bound (a container network), pass
`publicUrl` to `createGateway`.

## What it serves

| Request | What happens |
|---|---|
| `POST /v1/messages` (any query string) | credential checked → body valid UTF-8, nested at most `maxJsonDepth` (64) and at most `maxJsonValues` keys and values, top-level keys printable ASCII (else 400, before parsing) → no key given twice in any object, model must be in the price table, and nothing asked for that has no price (else 400) → `canSpend` (else the credit refusal) → `openCall` → forwarded → reply passed on as it arrives → measured → `closeCall` (exact or floor) or `abandonCall` |
| `POST /v1/messages/count_tokens` | credential checked → forwarded; no balance check, not recorded, not charged |
| `HEAD` or `GET /api/hello` | the SDK's reachability check (it carries no credential): 200, empty, not logged, nothing forwarded |
| anything else | 404; nothing forwarded |

No credential, an unknown one, an ended run's, or two that disagree: 401, nothing forwarded. While
`close()` runs: 503 with `x-should-retry: true`, nothing forwarded.

## Guaranteed (tested: `tests/req-tech-69.spec.ts` … `73`)

- The client's `x-api-key` and `Authorization` never reach the provider; the provider's key is added.
- `anthropic-beta`, `anthropic-version` and every other end-to-end request header are forwarded as
  received (names, values, order, repeats). Dropped: hop-by-hop headers, any header named in
  `Connection`, `Host`, `Content-Length`, `Expect`, the client's credential. `Accept-Encoding` is
  replaced by `identity` (below).
- The reply's status, status text, headers (less hop-by-hop ones) and body bytes are passed on
  unchanged, each chunk as it arrives, `ping` events included; error bodies and `x-should-retry`,
  `retry-after`, `request-id` untouched.
- Cost is computed only from the reply: a plain reply's `usage`; for a stream, input and cache counts
  from `message_start` and the final cumulative output count from the last `message_delta`. Each kind
  (input, output, cache read, 5-minute and 1-hour cache writes) at its own rate from
  `lib/agent/prices.ts`, at the tier the prompt falls in (Haiku 5.5), times 1.1 when the usage says
  `inference_geo: "us"` (`provider-prices.md` 1.3), plus $10 per 1,000 web searches
  (`server_tool_use.web_search_requests`, 1.4; web fetches cost only their tokens), summed exactly and
  rounded up once to a millionth of a dollar. The price is the reply's model's.
- **Refused before anything is recorded or forwarded** (400 `invalid_request_error`,
  `x-should-retry: false`, a message saying what has no price): a model not in the table; a `speed`
  other than `standard` (fast mode is priced in evidence for input and output only, and every SDK turn
  uses the cache); a `service_tier` other than `standard_only` (`auto` can select a priority tier, which
  has no price; an absent `service_tier` is allowed, because the SDK sends none (the probe's body list):
  should a reply ever report a tier other than standard, it is charged as a floor and raised); an `inference_geo`
  other than `global` or `us`; a tool whose `type` is a server tool other than `web_search_*` and
  `web_fetch_*` (code execution is billed per container-hour against an allowance the organisation
  shares, so no one call can be priced; other server tools have no price); a non-empty `mcp_servers`;
  **a key given twice in any object at any depth** (keys compared after their escapes are decoded); a
  top-level key differing only in case from one the check reads (`Speed`, `Service_Tier`, ...), or a tool's
  or context edit's `Type`; a non-null **`container`** (skills and code execution, billed per container-hour,
  evidence 1.4: no one call can be priced); a **`context_management`** other than `{edits: [...]}` whose every
  edit is a clearing edit (`clear_tool_uses_*`, `clear_thinking_*`). Clearing edits are allowed because the
  Agent SDK sends `context_management` on every turn (the probe, section 1) and they only shrink the prompt,
  whose tokens the reply reports; `compact_*` runs a summarising step reported beyond the totals, which no
  evidence prices. If the real SDK sends another edit, every call is refused with a 400 naming it.
  **Why raw bytes are still forwarded** (risk a): the only way the provider can read a different value from
  a body `JSON.parse` accepts is a duplicated key (`JSON.parse` keeps the last; RFC 8259 leaves it open);
  with none, every conforming parser builds the same object, so the check judges what the provider reads
  and the body passes unchanged (`REQ-TECH-72`). (`lib/gateway/json.ts`.)
  Why 400 and not 402: these requests come only from a misconfiguration of ours, never from a creator; a
  402 is what the host reads as "out of credits" and turns into a pause asking the creator to pay. The
  probe measured that the SDK re-sends a 400 up to five times with fewer betas: each is refused here at
  no cost, and the run then ends with `api_error_status: 400`, a fault.
- **Priced exactly → `closeCall({ confirmed: true })`.**
- **A floor → `closeCall({ confirmed: false, unpricedReason })`**, deducted all the same and raised: the
  input and output counts can be read, but something else cannot be priced exactly: `speed` or
  `service_tier` other than `standard`, an `inference_geo` other than `global`/`us`, a server tool other
  than web search and fetch, a cache-write kind other than the two (not counted), cache writes without
  the split or more than it (the rest priced as 5-minute writes, the cheaper), a count field the gateway
  does not know (any positive number in it), `output_tokens_details` parts larger than `output_tokens`,
  `iterations` that add up to more than the totals, an optional count that is not a whole number
  (counted as 0), or a reply naming a model the table lacks (a dated id: priced at the requested model).
  **The floor counts every token the reply reports in a known shape** (risk b): `speed: "fast"` at evidence
  1.3's fast-mode prices for the models it lists (Fable 5.2, Opus 5.5, Opus 5: input and output as quoted,
  cache kinds at the same multiple of the base input price; other models standard); a cache-write kind the
  table lacks counted as 5-minute writes; `iterations` that add up to more than the totals priced at their
  sums, kind by kind. A priority tier or an unknown count field has no price in evidence: standard price, or
  uncounted (such requests are refused up front). A floor is zero only when the reply reports no token. `output_tokens_details` and `iterations` as real replies carry them are priced exactly, with no
  warning.
- **Left unconfirmed → `abandonCall`, once**, with nothing deducted: the provider connection drops or
  cannot be reached, it sends nothing for `providerStallMs` (default 10 minutes) or the reply has not
  ended within `providerMaxMs` (default 60 minutes: 128,000 output tokens at an assumed 40 a second is 53
  minutes), the gateway is closed, a stream ends without `message_delta` usage or `message_stop` or
  carries an `error` event, the reply cannot be parsed or decoded, its input or output count cannot be
  read, or its usage is nested more than 16 deep or holds more than 10,000 values (a hostile reply; read
  iteratively, never recursed into).
- **A client that disconnects mid-reply does not cut the provider off**: the reply is read to its end
  (within the deadlines above), measured and charged, because the provider bills it either way
  (REQ-PROD-58).
- **The provider's stream is never paused for a slow client** (F1 of
  `docs/verification/credits-gateway-2-2026-12-04.md`). What a client has not taken yet is held for it, up
  to `clientBufferBytes` (default 8 MiB) for that client, `clientBufferCreatorBytes` (default 64 MiB) for
  all of one creator's clients, and `clientBufferTotalBytes` (default 256 MiB) for all clients together
  (G3-2 of the third report). Past the first, that client is dropped; past the second, that creator's
  largest connections are dropped until it is under; past the third, connections of **the creator holding
  the most** are dropped, so one creator's stalled connections never cut another creator who holds less. A
  client that takes no byte for `clientStallMs` (default 2 minutes) is dropped too (`stats().stalledClients`),
  **while the provider is still streaming as well as after**: progress is the bytes the socket has handed to the
  kernel (`bytesWritten - writableLength`), so bytes the gateway keeps queuing for a client that reads nothing do
  not count as progress (the fourth report's RISK; `tests/req-tech-72.spec.ts`). A dropped client's bytes leave every total at
  once, and a connection's count is released when its reply has been taken or the connection closes. In
  every case the connection is closed, logged `call.client_dropped`, and the reply is still read to its
  end, measured and charged once. So
  `providerStallMs` measures only the provider's silence, and **the call is settled when the provider's
  reply ends**, not when the client has taken it. Memory held for slow clients: at most
  `clientBufferTotalBytes` plus one provider chunk (≤ 64 KiB) per call; `stats()` reports it
  (`clientBufferedBytes`, `peakClientBufferedBytes`, `droppedClients`). Why buffer-then-drop rather than a
  short client deadline: a client that is briefly slow over a large reply keeps its reply; one that does not
  read costs bounded memory, and losing its reply costs it only a retry, never ViralFarm the call.
  (Separately, each non-streamed reply's measuring copy is up to `maxReplyCopyBytes`, 64 MiB.)
- **`close({graceMs?})`** stops taking connections, answers new requests 503, and lets every call in flight
  finish and be charged; only a call still running after `graceMs` (default `closeGraceMs`, 30 s) is cut and
  abandoned (raised). Give a deploy at least that long before killing the process. A client that leaves before its request is forwarded has nothing forwarded (if the call
  was already recorded, it is closed at 0). Only a `count_tokens` request is cut when its client leaves.
- **A `closeCall` that throws is retried** after each of `closeRetryDelaysMs` (default 100, 500, 2,000
  ms: four tries), each failure logged as `call.close_failed` with the cost. If every try fails, the call
  is abandoned with `measured: { costUsdMicros, usage, providerRequestId, confirmed, unpricedReason? }`,
  so the cost is on the Charger's record, not only in a log line. `abandonCall` is retried the same way;
  if it too fails every time, the call stays open in the Charger's record (`lib/credits`'
  `unsettledModelCalls` finds it).
- **A settlement the database cannot take is never dropped** (C3-1 of
  `docs/verification/credits-gateway-3-2026-12-04.md`). When `closeCall` fails every try, the call is
  abandoned with the measured cost: lib/credits keeps that row as a charge pending and charges it on its own
  sweep. When `abandonCall` fails too (the database unreachable), the settlement is kept **in memory** and
  `closeCall` retried with backoff (1 s doubling to 60 s) for up to `pendingRetryMs` (15 minutes), and, if
  `spillFile` is set, appended at once (fsync'd, no key or credential in it) to that **append-only
  file** as the last resort. The file is **owner-only** (mode 600, set again on every append, so an existing file
  with a wider mode is narrowed) and must be **writable only by the gateway's own user**: a line in it is a
  settlement that will be deducted from the named call's creator. With `spillKey` set (at least 32 characters,
  from the gateway's secrets, never logged), each line carries an HMAC-SHA256 of its content (`mac`); at replay a
  line whose mac is missing or wrong is **not settled**: it is copied to `<spillFile>.rejected` (also mode 600),
  logged `spill.rejected`, and raised to the team (`Charger.raise`, lib/credits writes an `alerts` row of kind
  `gateway_spill_rejected` with the claimed cost); the other lines go on (`tests/req-prod-58.spec.ts`). Without a
  `spillKey` lines are trusted as written (the fourth report's RISK): set one in production. `close()` makes one last try. **`replaySpill()`**, run at start-up, settles each
  line once (by call id; a call already settled is skipped) and keeps only lines that still fail. Every path
  lands on `closeCall` for that call id, which lib/credits makes idempotent, so a line replayed twice, or
  after the sweep, deducts nothing more. `stats().pendingSettlements` counts what is held in memory. Without
  a `spillFile`, a settlement held when the process dies is lost from memory, but the call stays open in the
  database and `raiseOpenModelCalls` raises it.
- **No one request can take the process down** (G3-1). The body is scanned before `JSON.parse` sees it, in
  one iterative pass (`json.ts`): past 64 levels of nesting or 1,000,000 keys and values it is refused 400.
  The Agent SDK's bodies nest about a dozen levels; a conversation filling the 1M-token window is far under
  the value bound; so `JSON.parse` only ever builds a bounded object. The body limit stays at 64 MiB: with
  depth and value count bounded, its size costs only its bytes, and no provider request-size limit is in
  `docs/evidence` to set a tighter one against; how many bytes may be arriving at once, and where large bodies are
  checked, is under "Request bodies" below. Every request handler and every callback of a forwarded
  call runs under a guard: an error thrown in one request is caught, logged (`gateway.fault`, counted in
  `stats().faults`), answered 500 if nothing was sent yet (else the connection is closed), and that call is
  abandoned (raised); other requests go on. A reply whose status text Node refuses to write (found this way:
  it used to throw out of an event listener and kill the process) is passed on with the status alone. If the
  process is killed anyway, every request already forwarded is an `open` call in lib/credits naming its
  creator, project and run (`tests/req-prod-58.spec.ts`, a child process SIGKILLed with three requests in
  flight).
- **The usage seen so far is recorded on the open call** (REQ-PROD-58: a call whose proxy dies is settled from it by
  lib/credits' `settleOpenModelCalls`). With `instance` (the proxy's heartbeat instance) each call is opened naming it.
  As a streamed reply passes, the meter reports its usage (the raw `usage` of `message_start` with each `message_delta`'s
  fields laid over it: the streaming reference says "The token counts shown in the `usage` field of the `message_delta`
  event are *cumulative*"), read as the settlement reads it (`readUsage`; a floor keeps its reason) and written with the
  provider's request id through the optional `Charger.recordUsage`: the input side at once, then a grown count when
  `usageRecordEveryMs` (5 s) has passed since the last attempt or it grew by `usageRecordEveryTokens` (1,000) (a timer
  writes a held-back figure when the pause ends). One write in flight per call; the stream never waits for it; a failed
  write is logged once (`call.usage_record_failed`) and tried again at the pace. Nothing more is written once the call is
  being settled. In practice a reply reports its output count once, at the end, so what is recorded before a death is
  usually the input side and a placeholder output count (1 to 3 tokens).
- Every path after `openCall` ends in exactly one of `closeCall` or `abandonCall`; measuring never
  throws and leaves no unhandled rejection.
- An error reply (status outside 2xx) with no usage is closed at cost 0.

## Request bodies (G4-1, G4-2 of `docs/verification/credits-gateway-4-2026-12-04.md`)

Bounds, all settings (`types.ts`), all tested in `tests/req-tech-70.spec.ts` and `tests/req-tech-72.spec.ts`:

- **The credential is checked from the headers before any body byte is read.** A request without a valid run
  credential (or to a path the gateway does not serve) is answered 401/404 with `Connection: close` and its body is
  never read past the socket's own buffer (about 16-64 KiB).
- **`maxRequestBytes`, 64 MiB per request.** A request declaring more (`Content-Length`) is refused **413**
  `request_too_large` before reading; a chunked one, as soon as it passes the bound. Why 64 MiB: `docs/evidence`
  holds no Anthropic request-size limit, and the Agent SDK sends images and PDFs inline as base64
  (`docs/evidence/agent-sdk.md`, limits not quoted), so a tighter bound could refuse a real request; the bodies the
  probe recorded (`docs/research/agent-sdk-gateway-probe-2026-12-04.md`) are far smaller. Lower it once a provider
  limit is in evidence.
- **`requestBodyCreatorBytes`, 128 MiB being received for one creator; `requestBodyTotalBytes`, 256 MiB for
  everyone.** A body takes its bytes from both budgets **before** they are read (the declared length at once; a
  chunked body per chunk). Without room, the request stays paused (the socket is not read, so TCP stops the
  sender) until room frees, in arrival order, for at most `requestBodyWaitMs` (30 s); then **429**
  `rate_limit_error` with `x-should-retry: false` and `Connection: close`. Why 429 with that header: the probe
  measured that the SDK does not retry a 429 carrying `x-should-retry: false`, and that the header is what stops
  retries of a retryable status (`docs/research/agent-sdk-gateway-probe-2026-12-04.md` section 4); a 413 was not
  measured, so it is used only for the per-request bound, which a retry could never pass. Bytes go back to the
  budgets when the body has been sent upstream (or refused). Memory for bodies is at most
  `requestBodyTotalBytes` plus one socket buffer per connection.
- **`requestBodyTimeoutMs`, 120 s** for a whole body to arrive once reading starts: **408**, `Connection: close`.
- A request waiting for room when `close()` starts is answered **503**.
- **Large bodies are checked off the event loop.** A body of `offThreadBodyBytes` (1 MiB) or more is decoded,
  scanned, parsed and checked in one of `bodyCheckWorkers` worker threads (`body-pool.ts`, `body-worker.mjs`, each
  heap-limited to 1 GiB; a worker that fails costs that one request a 503). Its bytes move to the worker and back
  (transferred, not copied); the main thread receives the verdict and a small projection of the body
  (`projectForCheck` in `body-check.mjs`: the fields the request checks read, nothing of the conversation). Smaller
  bodies run the same `checkBody` on the main thread. Measured: while 8 bodies of just under 64 MiB from one
  creator arrive and are checked, another creator's stream shows no gap above 33 ms and the event loop no delay
  above 20 ms, against a stated bound of 100 ms. `stats()` reports `requestBodyBytes`, `peakRequestBodyBytes`,
  `bodiesRefused`, `bodiesWaiting`, `bodiesCheckedOffThread`.

## Known limits

- **A dropped client is charged twice for one turn.** When the gateway drops a client (it stopped reading, or fell
  `clientBufferBytes` behind), the provider's reply is still read to its end and charged in full; the real Agent
  SDK 0.3.336 then re-sends the request whose stream was cut (retries after about 0.5, 1 and 2.4 s, as measured by
  the Verifier: `docs/verification/credits-gateway-4-2026-12-04.md`), and the retry is charged again. Exact
  conditions at the defaults: the client takes no byte for `clientStallMs` (120 s), or falls `clientBufferBytes`
  (8 MiB) behind the provider, or its creator's or everyone's held bytes pass `clientBufferCreatorBytes` (64 MiB) or
  `clientBufferTotalBytes` (256 MiB) and its connection is the largest. A reply is at most about 12.8 MB over 53
  minutes (128,000 output tokens), so a client must average under about 1.5 KB/s, or stop reading, to be dropped:
  in practice only a frozen agent process. Nothing is built against it; the cut call's cost is real (the provider
  bills it).

## Why `Accept-Encoding: identity`

The usage is then read from the very bytes passed on, with no decoder in the path; a compressor on an
SSE stream can hold events back, which works against passing a stream on as it arrives; and a client
accepts an uncompressed reply whatever it asked for. The cost is bandwidth between gateway and
provider. A reply compressed anyway (gzip, deflate, br) is passed on unchanged and a decoded copy is
measured; any other encoding leaves the call unconfirmed.

## Not guaranteed / not yet known

- **The refusal's form at zero balance.** Default: HTTP 402, `x-should-retry: false`, body
  `{"type":"error","error":{"type":"billing_error","message":"ViralFarm: credit balance exhausted"}}`.
  What the real Agent SDK reports to its host for it, and whether it retries, is not documented
  (evidence, "Not found"). It is one function (`creditRefusal`); `CREDIT_REFUSAL_MARKER` /
  `isCreditRefusal` let the host recognise it. Fix it with a run against the real SDK (`REQ-TECH-71`).
- That the real SDK sends every model request to `ANTHROPIC_BASE_URL` and nothing else to Anthropic
  needs a run in a network sandbox (evidence section 4: version checks and downloads go direct).
- Whether the API bills tokens generated before a cut-off is not documented; a cut call is left for the
  team (abandoned, raised), never guessed. A call left OPEN by this proxy's death is settled from its seen usage by
  lib/credits (above); the provider's own figure may be higher by the output written after the last record (it
  charges "a request that was on track to succeed" whose client disconnected: provider-costs.md 1.1).
- The probe saw `inference_geo: "global"`, `speed: "standard"`, `service_tier: "standard"` on every real
  reply; if a real reply carries another value on every call, every call becomes a floor (deducted,
  raised) until the lists are corrected.
- What `iterations` holds when a reply has more than one iteration was not observed: the gateway prices
  the top-level totals and raises the call if the iterations add up to more.
- The request checks read the top level of the body, each tool's `type` and `context_management`, and
  scan every object for duplicated keys; the server-tool lists are by `type` prefix and will need a look
  when the API adds tools. What the provider does with a duplicated key or a differently cased field is not
  in evidence: both are refused rather than guessed. What the SDK's real `context_management` holds was not
  recorded by the probe (only the field's name).
- Run credentials live in memory: a restarted gateway forgets them (runs must be re-issued).
- A client reading steadily but slower than the provider is still dropped once `clientBufferBytes` waits for
  it (real replies are a few MB against 8 MiB); the call is charged once.
- A request still at its balance check when `close()` starts can be forwarded after the grace has run out;
  `close()` then waits for it until a provider deadline (the third report's RISK, not changed).
- Balance checks are per request; concurrent calls for one creator can each pass at a small positive
  balance, so the deficit is bounded only by the calls in flight (`REQ-PROD-62` allows this).
