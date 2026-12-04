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
});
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
  `NO_PROXY`, `FTP_PROXY` (any case), `NODE_TLS_*`, `NODE_EXTRA_CA_CERTS`, `SSL_CERT_*`, `NODE_OPTIONS`;
  so does a value holding the provider's key;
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
| `POST /v1/messages` (any query string) | credential checked → model must be in the price table, and nothing asked for that has no price (else 400) → `canSpend` (else the credit refusal) → `openCall` → forwarded → reply passed on as it arrives → measured → `closeCall` (exact or floor) or `abandonCall` |
| `POST /v1/messages/count_tokens` | credential checked → forwarded; no balance check, not recorded, not charged |
| `HEAD` or `GET /api/hello` | the SDK's reachability check (it carries no credential): 200, empty, not logged, nothing forwarded |
| anything else | 404; nothing forwarded |

No credential, an unknown one, an ended run's, or two that disagree: 401, nothing forwarded.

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
  shares, so no one call can be priced; other server tools have no price); a non-empty `mcp_servers`.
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
  The floor is what can be priced at the standard table, so the creator at zero is stopped by the next
  check. `output_tokens_details` and `iterations` as real replies carry them are priced exactly, with no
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
  (REQ-PROD-58). A client that leaves before its request is forwarded has nothing forwarded (if the call
  was already recorded, it is closed at 0). Only a `count_tokens` request is cut when its client leaves.
- **A `closeCall` that throws is retried** after each of `closeRetryDelaysMs` (default 100, 500, 2,000
  ms: four tries), each failure logged as `call.close_failed` with the cost. If every try fails, the call
  is abandoned with `measured: { costUsdMicros, usage, providerRequestId, confirmed, unpricedReason? }`,
  so the cost is on the Charger's record, not only in a log line. `abandonCall` is retried the same way;
  if it too fails every time, the call stays open in the Charger's record (`lib/credits`'
  `unsettledModelCalls` finds it).
- Every path after `openCall` ends in exactly one of `closeCall` or `abandonCall`; measuring never
  throws and leaves no unhandled rejection.
- An error reply (status outside 2xx) with no usage is closed at cost 0.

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
  team (abandoned, raised), never guessed.
- The probe saw `inference_geo: "global"`, `speed: "standard"`, `service_tier: "standard"` on every real
  reply; if a real reply carries another value on every call, every call becomes a floor (deducted,
  raised) until the lists are corrected.
- What `iterations` holds when a reply has more than one iteration was not observed: the gateway prices
  the top-level totals and raises the call if the iterations add up to more.
- The request checks read the top level of the body and each tool's `type` only; the server-tool lists
  are by `type` prefix and will need a look when the API adds tools.
- Run credentials live in memory: a restarted gateway forgets them (runs must be re-issued).
- Balance checks are per request; concurrent calls for one creator can each pass at a small positive
  balance, so the deficit is bounded only by the calls in flight (`REQ-PROD-62` allows this).
