# lib/voice: the voice tool on ElevenLabs

REQ-PROD-61, 62. `ElevenLabsVoice` implements lib/runner's `VoiceTool` (`make_voice`). Facts about the
API are from `docs/evidence/elevenlabs-api.md`; one real call is written up in
`docs/research/voice-probe-2026-12-04.md`.

```ts
const voice = new ElevenLabsVoice({ db: pool, env: process.env });   // every setting checked here
const r = await voice.speak({ projectId, creatorId, turnId, workspaceDir, text, name: 'narration', signal });
```

## What one `speak` does

1. **Checks the text.** Empty, or longer than `VOICE_MAX_CHARACTERS` (counted in Unicode code points):
   refused `invalid`, nothing charged, nothing sent.
2. **Charges first.** Price = characters × `VOICE_USD_MICROS_PER_CHARACTER`, taken with lib/credits'
   `chargeUpfront` (kind `voice`, the project named) BEFORE the request. A balance that does not cover
   it: refused `credits`, nothing charged, no request.
3. **Asks ElevenLabs** `POST /v1/text-to-speech/{VOICE_ID}/with-timestamps?output_format=...`, body
   `{ text, model_id: VOICE_MODEL }`, key in `xi-api-key`.
4. **Settles each try by what is known about its bill** (next section), retrying up to `VOICE_RETRIES`
   more times with exponential backoff, **only after a try known not to have been billed**. Each request has
   our own time limit, `VOICE_REQUEST_TIMEOUT_MS`.
5. **On success** writes `voice/<name>.wav` (or `.mp3`) and `voice/<name>.words.json` in the
   workspace and returns each file's path, sha256 and length; the runner reports them to the control
   plane, which keeps voice files only with a reported hash (REQ-TECH-74). Another take of the same
   name in another format is removed. `seconds` is from the WAV header (an MP3: bytes × 8 / (kbps ×
   1000)), else the last word's end.

`costMicroCredits` in every answer is what STAYS charged for the whole `speak`: every charge kept, net
of every return, plus any remainder taken in reconciliation.

## Charges and retries (REQ-PROD-58: ViralFarm absorbs no provider cost; the creator never pays twice)

**The evidence has no idempotency key** (`docs/evidence/elevenlabs-api.md`): nothing lets a retry tell
ElevenLabs "this is the same request", and the evidence does not say whether a failed or undelivered
generation is billed. So every attempt that MAY have been billed is charged, and a charge is returned
only when it is KNOWN the attempt was not billed.

| What happened on one attempt | Billed? | Its charge | Retry? |
|---|---|---|---|
| HTTP 429, 500, 503 (no audio) | no | carried to the next try (returned if there is none) | yes |
| The connection failed before the request was sent (`ECONNREFUSED`, `ENOTFOUND`, `EAI_AGAIN`, `ENETUNREACH`, `EHOSTUNREACH`), or the turn was stopped before it was sent | no | carried / returned | yes (not after a stop) |
| HTTP 402, or `insufficient_credits` / `quota_exceeded` / `payment_required` (ViralFarm's own account) | no | returned; alert `voice_provider_out_of_credits`; `unavailable` | no |
| Any other refusal (400, 401, 403, 422, ...) | no | returned; alert `voice_request_refused`; `unavailable` | no |
| UNKNOWN: the connection cut or reset after the request may have been sent, our time limit passed (`VOICE_REQUEST_TIMEOUT_MS`), the body could not be read, a 200 with no audio, the turn stopped while the request was in flight | maybe | **stands**; ONE alert `voice_unconfirmed` (entryId, projectId, creatorId, turnId, characters, microCredits, providerCostUsdMicros, why, requestId) for the team to check ElevenLabs' history and return it by hand (lib/credits `returnCharge(entryId)`) | **no** (REQ-PROD-80, decisions 98, 99): the agent is told the voice was not made and that asking again is a new request at a new charge |
| A 200 with audio | yes | kept, reconciled (below) | **never** |

- **No retry after an unknown outcome** (REQ-PROD-80): a retry is a second bill for one voice, since the
  evidence offers no idempotency key. The tool answers `failed` with the charge standing; a new `make_voice`
  from the agent is a new request with its own upfront charge. `tests/req-prod-80.spec.ts` proves a dropped
  connection, a time limit and a reset each leave one charge, one alert and one request.
- Every try failed, each known not billed: alert `voice_failed`; the agent told (`failed`); the charge returned.
- **Our process dying while a request is in flight** (`./attempts.ts`, migration
  `supabase/migrations/20261205140000_voice_attempts.sql`): every charge is first recorded, BEFORE it is taken, as an
  attempt **awaiting the provider's answer** (`public.voice_attempts`, keyed by the charge's idempotency key), and
  settled once when its end is known: `answered`, `returned`, `not_charged`, `unconfirmed` (the tool raised it), or
  `return_failed`. An attempt still awaiting after `VOICE_UNCONFIRMED_AFTER_SECONDS` (lib/ops, default 900, a
  placeholder) is settled by lib/ops' scheduled task `raise_voice_unconfirmed` (in `creditsTasks`, every
  `RAISE_VOICE_UNCONFIRMED_INTERVAL_SECONDS`, default 60): with no charge under its key, quietly (`not_charged`); with
  the charge given back, quietly (`returned`); otherwise ONE `voice_unconfirmed` alert (creatorId, projectId, turnId,
  entryId, microCredits, providerCostUsdMicros, characters, attemptId, `raisedBy: scheduler`) written in the same
  transaction as the settling, under a row lock, so exactly once. An attempt the scheduler raised first is not raised
  again by the tool. An attempt that cannot be recorded stops `speak` before anything is charged. Proven in
  `tests/req-prod-80.spec.ts` by killing a child process (SIGKILL) while its request waits on a stand-in that never
  answers. The limit must be longer than the tool can legitimately wait under one charge (VOICE_REQUEST_TIMEOUT_MS
  times the tries a charge carries, plus the backoffs), or a slow attempt is raised while still waiting (the alert is
  then a false alarm, logged by the tool as `voice.attempt_already_settled`).
- **A 200 with audio is never retried and never returned.** Its words come from `alignment`; if that
  cannot be read, from `normalized_alignment`; if neither, they are ESTIMATED (below). With no audio
  length to estimate from: `failed`, the charge kept, alert `voice_timings_unusable`, and the agent told
  the voice was billed but cannot be used.
- **Reconciled to the bill.** When the answer carries `character-cost`, the creator is charged exactly
  `character-cost` × `VOICE_USD_MICROS_PER_CHARACTER`:
  - less than charged: the billed price is charged, then the first charge returned, **in one transaction**
    (lib/credits `swapVoiceCharge`: both or neither, so a process that dies in the middle never leaves both;
    V5-1 of docs/verification/fix-rounds-2026-12-04.md). If the billed charge is refused (the balance, with
    the first still held), the first charge is kept and alert `voice_overcharged` says the difference for the
    team to refund;
  - more than charged: the same swap; if the balance does not cover the billed price with the first charge
    held, the remainder alone is taken (`chargeUpfront`, key `voice_remainder:<entry>`). If that is refused,
    alert `voice_cost_not_covered`;
  - the swap fails (the database): nothing changed, the first charge stands, and `voice_overcharged` or
    `voice_cost_not_covered` is raised with the error; the audio is still delivered;
  - no header: the code-point price stands.
- **A charge that cannot be returned** (the database is down) is logged `voice.return_failed`, alerted as
  `voice_charge_not_returned`, and reported as still taken.
- **An alert that cannot be written** (the database is down) is retried in the background — at once, then
  1 ms, doubling to at most a minute apart — until it is written; every failure is logged
  (`voice.alert_failed`). The tool does not wait for it. `alertsPending` counts the ones waiting;
  `alertsWritten(maxMs)` waits for them (shutdown, tests). A process that exits first loses them: the log
  line is then the only record.

## Words

`groupWords` turns the character timings of `alignment` (our text as sent) into the engine's
words.json: `[{ "w": "Hello,", "s": 0, "e": 0.418 }]`, seconds rounded to the millisecond. A word is a
run of characters between whitespace (several spaces and newlines are one break); punctuation stays in
the word it touches; a run with no letter or digit (a lone dash, "...") joins the word before it (at
the start, the word after). The real call showed spaces and punctuation in the character list, one
entry per character, joined equal to the text. If `alignment` cannot be read, `normalized_alignment`
is grouped the same way (the probe saw it add a leading and a trailing space and collapse double
spaces: the words come out the same).

**Estimated words.** If neither alignment can be read, `estimateWords` spreads the text's characters
evenly over the audio's length and groups them by the same rules. Every word of such a file carries
`"est": true` (`{ "w": "Hello,", "s": 0, "e": 0.31, "est": true }`); the engine (`engine/src/words.js`)
and the renderer read only `w`, `s` and `e`, so the extra key changes nothing for them. The answer says
`wordsEstimated: true` and the agent is told the cues may be off.

## Settings

| Setting | Meaning | Default |
|---|---|---|
| `VOICE_MODEL` | ElevenLabs `model_id` | none |
| `VOICE_ID` | ElevenLabs voice id | none |
| `VOICE_USD_MICROS_PER_CHARACTER` | what a character costs ViralFarm, millionths of a dollar (0 allowed) | none |
| `VOICE_RETRIES` | further tries after a failure known not to have been billed (0 allowed) | none |
| `VOICE_REQUEST_TIMEOUT_MS` | how long one request may go unanswered (headers and body) before it is given up as an unknown outcome | 60,000 (a placeholder: the 60 s `docs/DECISIONS-REVIEW.md` R-5 suggests; not measured) |
| `VOICE_MAX_CHARACTERS` | most characters per request | none |
| `VOICE_OUTPUT_FORMAT` | `wav_<rate>` or `mp3_<rate>_<kbps>` | `wav_48000` (the 48 kHz wanted for the film; the free plan gave it) |
| `ELEVENLABS_API_KEY` | the key | none |
| `ELEVENLABS_BASE_URL` | the API host | `https://api.elevenlabs.io` |
| `VOICE_UNCONFIRMED_AFTER_SECONDS` (read by lib/ops) | how long an attempt may await the provider's answer before the scheduler raises it as `voice_unconfirmed` | 900 (a placeholder) |

PCM formats are refused: the evidence does not state their sample layout (the real call's WAV was
16-bit little-endian mono, but that is one observation).

## Open for the team

- **What a character is.** We charge per code point up front, then reconcile to `character-cost` (the
  real call returned 42 for 53 code points sent).
- **Unconfirmed charges.** `voice_unconfirmed` alerts need a person: check ElevenLabs' history (by
  `requestId` or time) and `returnCharge(entryId)` what was not billed.
- **Voice id.** No default is documented; `VOICE_ID` must be set. The free key could list voices
  (`GET /v2/voices`, 10 premade voices).
- **Licence.** The free plan is non-commercial with attribution (`docs/evidence/elevenlabs-credits.md`):
  testing only.

Tests: `tests/voice-tool.spec.ts` (a local stand-in, `tests/helpers/voice-elevenlabs.ts`, and lib/credits
on Postgres). The real check: `tools/voice-probe/probe.mts`.
