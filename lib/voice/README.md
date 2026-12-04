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
4. **Retries** up to `VOICE_RETRIES` more times, with exponential backoff, on what the evidence says to
   retry: 429 (`rate_limit_exceeded`, `concurrent_limit_exceeded`, `system_busy`,
   `too_many_concurrent_requests`), 500 `internal_error`, 503 `service_unavailable`. Also retried (our
   decision): no answer at all (connection failed), an answer with no audio, a malformed or null
   `alignment`.
5. **Every try failed**: the charge is RETURNED (lib/credits `returnCharge`), the team alerted
   (`voice_failed`), the agent told (`failed`).
6. **402 from ElevenLabs, or the code `insufficient_credits` / `quota_exceeded`**: ViralFarm's own
   account is out of credit, not the creator's fault. No retry; the charge returned; alert
   `voice_provider_out_of_credits`; the agent told voice is unavailable (`unavailable`).
7. **Any other refusal** (400, 401, 403 `insufficient_permissions`, 422, ...): no retry; charge returned;
   alert `voice_request_refused`; `unavailable`.
8. **On success** writes `voice/<name>.wav` (or `.mp3`) and `voice/<name>.words.json` in the
   workspace and returns each file's path, sha256 and length; the runner reports them to the control
   plane, which keeps voice files only with a reported hash (REQ-TECH-74). Another take of the same
   name in another format is removed. `seconds` is from the WAV header (else the last word's end).

A charge that cannot be returned (the database is down) is alerted as `voice_charge_not_returned` and
the step's cost reported as still taken.

## Words

`groupWords` turns the character timings of `alignment` (our text as sent, not `normalized_alignment`)
into the engine's words.json: `[{ "w": "Hello,", "s": 0, "e": 0.418 }]`, seconds rounded to the
millisecond. A word is a run of characters between whitespace (several spaces and newlines are one
break); punctuation stays in the word it touches; a run with no letter or digit (a lone dash, "...")
joins the word before it (at the start, the word after). The real call showed spaces and punctuation
in the character list, one entry per character, joined equal to the text.

## Settings

| Setting | Meaning | Default |
|---|---|---|
| `VOICE_MODEL` | ElevenLabs `model_id` | none |
| `VOICE_ID` | ElevenLabs voice id | none |
| `VOICE_USD_MICROS_PER_CHARACTER` | what a character costs ViralFarm, millionths of a dollar (0 allowed) | none |
| `VOICE_RETRIES` | further tries after a retryable failure (0 allowed) | none |
| `VOICE_MAX_CHARACTERS` | most characters per request | none |
| `VOICE_OUTPUT_FORMAT` | `wav_<rate>` or `mp3_<rate>_<kbps>` | `wav_48000` (the 48 kHz wanted for the film; the free plan gave it) |
| `ELEVENLABS_API_KEY` | the key | none |
| `ELEVENLABS_BASE_URL` | the API host | `https://api.elevenlabs.io` |

PCM formats are refused: the evidence does not state their sample layout (the real call's WAV was
16-bit little-endian mono, but that is one observation).

## Open for the team

- **What a character is.** We charge per code point. The real call returned `character-cost: 42` for
  53 code points sent. Set `VOICE_USD_MICROS_PER_CHARACTER` knowing that.
- **Voice id.** No default is documented; `VOICE_ID` must be set. The free key could list voices
  (`GET /v2/voices`, 10 premade voices).
- **Licence.** The free plan is non-commercial with attribution (`docs/evidence/elevenlabs-credits.md`):
  testing only.

Tests: `tests/voice-tool.spec.ts` (a local stand-in, `tests/helpers/voice-elevenlabs.ts`, and lib/credits
on Postgres). The real check: `tools/voice-probe/probe.mts`.
