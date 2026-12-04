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
  charger,                               // lib/credits, adapted to the Charger interface (types.ts)
  log: (entry) => logger.write(entry),   // optional; entries never hold a key, a credential or a prompt
  // priceTable: defaults to lib/agent/prices.ts loadPriceTable()
  // creditRefusal: defaults to defaultCreditRefusal() (see below)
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
const token = gateway.issueRunCredential({ creatorId, projectId });
try {
  query({ prompt, options: { env: gateway.agentEnvironment(token, process.env), /* ... */ } });
} finally {
  gateway.endRun(token);
}
```

`agentEnvironment` returns the given environment with `ANTHROPIC_BASE_URL` set to the gateway,
`ANTHROPIC_API_KEY` set to the run credential, and `ANTHROPIC_AUTH_TOKEN` and any variable whose value
contains the provider's key removed. In TypeScript `options.env` replaces the subprocess environment
(evidence section 4), so this is the whole environment the agent gets. If the gateway is reached at a
different address than the one it bound (a container network), pass `publicUrl` to `createGateway`.

## What it serves

| Request | What happens |
|---|---|
| `POST /v1/messages` (any query string) | credential checked → model must be in the price table (else 400) → `canSpend` (else the credit refusal) → `openCall` → forwarded → reply passed on as it arrives → measured → `closeCall` or `abandonCall` |
| `POST /v1/messages/count_tokens` | credential checked → forwarded; no balance check, not recorded, not charged |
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
  `lib/agent/prices.ts`, at the tier the prompt falls in (Haiku 5.5), summed exactly and rounded up once
  to a millionth of a dollar. The price is the reply's model's.
- The call is left open and unconfirmed (`abandonCall`, once) when: the client disconnects, the
  provider connection drops or cannot be reached, a stream ends without `message_delta` usage or
  `message_stop` or carries an `error` event, the reply cannot be parsed or decoded, or the usage holds
  something the table does not price — server tool use, `inference_geo` other than `global`, `speed`
  other than `standard`, `service_tier` other than `standard`, a cache-write kind other than the two,
  or cache writes without the 5-minute / 1-hour split.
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
  team, never guessed.
- The value sets accepted as "standard" for `inference_geo`, `speed`, `service_tier` are a guess at what
  the real API sends on an ordinary call; if a real reply carries another value on every call, every
  call will be unconfirmed until the list is corrected.
- Run credentials live in memory: a restarted gateway forgets them (runs must be re-issued).
- Balance checks are per request; concurrent calls for one creator can each pass at a small positive
  balance, so the deficit is bounded only by the calls in flight (`REQ-PROD-62` allows this).
