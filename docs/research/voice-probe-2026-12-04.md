# ElevenLabs timed text-to-speech: one real check (2026-12-04)

Our own measurement, not a third-party claim. Facts about the API used to build lib/voice come from
`docs/evidence/elevenlabs-api.md`; this note records what one real call with the team's key returned.

**How.** `npx tsx tools/voice-probe/probe.mts`, run once. Key: the team's FREE-plan ElevenLabs key
(non-commercial, for testing only), read from `.env` inside the script, never printed or written.
Limits enforced in the script: at most 6 requests and 600 characters of speech. **Used: 2 requests,
53 characters of speech** (one sentence). Audio and the raw result are in `tmp/voice-probe/` (not
committed).

Requests:

1. `GET https://api.elevenlabs.io/v2/voices`: HTTP 200 in 286 ms; 10 voices, all of category
   `premade`. The first premade voice was taken ("Bella - Professional, Bright, Warm").
2. `POST /v1/text-to-speech/{voice}/with-timestamps?output_format=wav_48000`, body
   `{ text, model_id: "eleven_multilingual_v2" }` (the documented default model), text
   `Hello, world!  This is a short test: one, two, three.` (53 characters, with a double space):
   HTTP 200 in 1,235 ms.

## What it showed

**Permission errors.** None. The key listed voices and spoke with timings.

**48 kHz WAV on the free plan.** Yes. `wav_48000` returned a RIFF/WAVE file: PCM signed 16-bit
little-endian, 48,000 Hz, 1 channel (header and ffprobe agree: `pcm_s16le`, 48000, mono), 343,362
bytes, 3.575875 s. PCM and MP3 were not tried (not needed).

**Response headers reporting cost or request id** (ids shortened):

| Header | Value |
|---|---|
| `character-cost` | `42` |
| `request-id` | `sA43m6…` (20 characters) |
| `history-item-id` | `XSyc5P…` (20 characters) |
| `x-trace-id` | `692012…` (32 characters) |
| `current-concurrent-requests` | `1` |
| `maximum-concurrent-requests` | `2` |
| `workspace-concurrent-requests` | `1` |
| `tts-latency-ms` | `1009` |

`access-control-expose-headers` also names `regeneration-count`, `generation-info`,
`quality-check-attempts`, `quality-check-passed` and `quality-check-failure-reason`; none of these
came back on this call. The voice list carried `x-trace-id` but no `request-id`.

`character-cost` was **42 for 53 characters sent** (53 code points; 43 if the 10 spaces are not
counted). What ElevenLabs counts is not documented; lib/voice prices by code points
(`[...text].length` × `VOICE_USD_MICROS_PER_CHARACTER`), so it charges on 53 here. Whether the rate
should be set against ElevenLabs' count is for the team (README of lib/voice).

**Spaces and punctuation in the character list.** Yes, both. `alignment.characters` had 53 entries,
one per character of the text as sent, the double space kept as two entries; joined, they equal the
text exactly. Punctuation `, ! : , , .` each its own entry.

**`alignment` vs `normalized_alignment`.** They differ. The normalised list has a leading and a
trailing space added and the double space collapsed to one (54 entries:
` |H|e|l|l|o|,| |w|o|r|l|d|!| |T|h|…|e|e|.| `). lib/voice uses `alignment` (our text as written).

**Timing, by eye.** Words grouped on our side (lib/voice `groupWords`):

| Word | Start s | End s |
|---|---|---|
| Hello, | 0.000 | 0.418 |
| world! | 0.441 | 0.859 |
| This | 1.068 | 1.254 |
| is | 1.300 | 1.382 |
| a | 1.428 | 1.451 |
| short | 1.509 | 1.753 |
| test: | 1.800 | 2.287 |
| one, | 2.403 | 2.694 |
| two, | 2.728 | 3.019 |
| three. | 3.053 | 3.576 |

Start times are monotone. The last end (3.576 s) equals the audio's length from ffprobe (3.575875 s)
to the millisecond. The gap after "world!" (0.209 s) sits where the text has "!" and a double space.
Not listened to; checked only by these numbers.

**Time taken.** 286 ms for the voice list; 1,235 ms for the speech (the `tts-latency-ms` header said
1,009 ms); 1.6 s for the whole probe.

## Not checked

- Errors (402, 429, 5xx) from the real service: only the stand-in in `tests/voice-tool.spec.ts`
  produces them.
- Whether `alignment` is ever null on this endpoint, other models, longer texts, other voices.
- Whether a premade voice may be used commercially on a paid plan; the free plan is non-commercial
  and requires attribution (`docs/evidence/elevenlabs-credits.md`).
