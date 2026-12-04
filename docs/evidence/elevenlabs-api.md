# ElevenLabs API: speech with timings, transcription, alignment, keys, errors, formats

Captured 2026-12-04 by the Source curator. The question behind it: when ViralFarm generates a
video's voice-over with ElevenLabs from a script it wrote, can it get word timings for captions
cheaply, and what does it need to know to call, scope, retry and bill the text-to-speech API?
Nothing was signed up for, no API key was used, no authenticated call was made. Every fact gives
its source, the date read (2026-12-04 for all of them) and the words quoted from it.

**How the quotes were taken.**

- **Documentation and API reference**: plain downloads (`curl`) of the Markdown copies of the
  pages (append `.md` to the page URL), found through the index at
  [llms.txt](https://elevenlabs.io/docs/llms.txt) and its section indexes. Quotes are cut from that
  raw text, so they are verbatim. Links below point at the page without `.md`.
- **OpenAPI specification**: the docs index links `https://elevenlabs.io/docs/openapi.json`, which
  on 2026-12-04 returned an HTML chooser page, not JSON. The public specification served
  unauthenticated by the API host, `https://api.elevenlabs.io/openapi.json` (3,034,736 bytes), was
  read instead, for facts the Markdown pages leave out (enum values, defaults, documented response
  headers). No key was sent.
- **Pricing and terms pages**: plain downloads of [elevenlabs.io/pricing](https://elevenlabs.io/pricing),
  [elevenlabs.io/pricing/api](https://elevenlabs.io/pricing/api) and
  [elevenlabs.io/terms](https://elevenlabs.io/terms), with scripts and tags stripped. These pages
  split sentences across elements (a product name is often its own link), so a quote may join
  pieces from separate elements; the words and their order are the page's own, and a space before
  a comma left by the split is closed up.
- Markdown emphasis (`**`), escape backslashes (`\~`) and link targets are dropped from quotes; a
  bracketed `[text]` was a link. `…` marks words left out.
- **Script check**: every quoted string in the tables below was checked by a script against the
  downloaded text of the source(s) named in its row (after the normalisation just described);
  see the last section.

Short names used for sources in the tables:
`TTS` = [Create speech](https://elevenlabs.io/docs/api-reference/text-to-speech/convert),
`TTSTS` = [Create speech with timing](https://elevenlabs.io/docs/api-reference/text-to-speech/convert-with-timestamps),
`STREAM` = [Stream speech](https://elevenlabs.io/docs/api-reference/text-to-speech/stream),
`STREAMTS` = [Stream speech with timing](https://elevenlabs.io/docs/api-reference/text-to-speech/stream-with-timestamps),
`WS` = [Text to Speech WebSocket](https://elevenlabs.io/docs/api-reference/text-to-speech/v-1-text-to-speech-voice-id-stream-input),
`TTSCAP` = [Text to Speech (capability overview)](https://elevenlabs.io/docs/overview/capabilities/text-to-speech),
`STT` = [Create transcript](https://elevenlabs.io/docs/api-reference/speech-to-text/convert),
`STTCAP` = [Transcription (capability overview)](https://elevenlabs.io/docs/overview/capabilities/speech-to-text),
`FA` = [Create Forced Alignment](https://elevenlabs.io/docs/api-reference/forced-alignment/create),
`FACAP` = [Forced Alignment (capability overview)](https://elevenlabs.io/docs/overview/capabilities/forced-alignment),
`MODELS` = [Models](https://elevenlabs.io/docs/overview/models),
`MODELSAPI` = [List models](https://elevenlabs.io/docs/api-reference/models/list),
`VOICES` = [List voices](https://elevenlabs.io/docs/api-reference/voices/search),
`USERSUB` = [Get user subscription](https://elevenlabs.io/docs/api-reference/user/subscription/get),
`HIST` = [Get history item](https://elevenlabs.io/docs/api-reference/history/get),
`AUTH` = [API authentication](https://elevenlabs.io/docs/api-reference/authentication),
`KEYS` = [API Keys (workspace administration)](https://elevenlabs.io/docs/overview/administration/workspaces/api-keys),
`KEYCREATE` = [Create API key (service account)](https://elevenlabs.io/docs/api-reference/service-accounts/api-keys/create),
`STITCH` = [Stitching multiple requests](https://elevenlabs.io/docs/eleven-api/guides/how-to/text-to-speech/request-stitching),
`ERRORS` = [Errors](https://elevenlabs.io/docs/eleven-api/resources/errors),
`SPEC` = [api.elevenlabs.io/openapi.json](https://api.elevenlabs.io/openapi.json).
Help centre (all under `https://elevenlabs.io/docs/help-center/`):
`HKEY` = [How do I authorize myself using an API key?](https://elevenlabs.io/docs/help-center/technical/how-do-i-authorize-myself-using-an-api-key),
`H400` = [API - Error Code 400 or 401](https://elevenlabs.io/docs/help-center/technical/api-error-code-400-or-401),
`H429` = [API - Error Code 429](https://elevenlabs.io/docs/help-center/technical/api-error-code-429),
`HTTSREQ` = [How many Text to Speech requests can I make…?](https://elevenlabs.io/docs/help-center/technical/how-many-text-to-speech-requests-can-i-make-and-can-i-increase-it),
`HSTTREQ` = [How many Speech to Text requests can I make…?](https://elevenlabs.io/docs/help-center/product/core-capabilities/speech-to-text/how-many-speech-to-text-requests-can-i-make-and-can-i-increase-it),
`HMAX` = [What's the maximum amount of characters and text I can generate?](https://elevenlabs.io/docs/help-center/product/core-capabilities/text-to-speech/whats-the-maximum-amount-of-characters-and-text-i-can-generate),
`HPUB` = [Can I publish the content I generate on the platform?](https://elevenlabs.io/docs/help-center/legal/can-i-publish-the-content-i-generate-on-the-platform).
Marketing and legal: `PRICE` = [elevenlabs.io/pricing](https://elevenlabs.io/pricing),
`PRICEAPI` = [elevenlabs.io/pricing/api](https://elevenlabs.io/pricing/api),
`TERMS` = [elevenlabs.io/terms](https://elevenlabs.io/terms) (served as "ElevenLabs Terms of
Service (non-EEA)", "Last Updated: 09 October 2026"; the EEA/UK version was not read).

---

## 1. Speech with timings in the same call (text-to-speech "with timestamps")

| Fact | Source | Quoted words |
|---|---|---|
| Endpoint, plain | TTSTS | "POST https://api.elevenlabs.io/v1/text-to-speech/{voice_id}/with-timestamps" "Generate speech from text with precise character-level timing information for audio-text synchronization." |
| Endpoint, streaming | STREAMTS | "POST https://api.elevenlabs.io/v1/text-to-speech/{voice_id}/stream/with-timestamps" "Converts text into speech using a voice of your choice and returns a stream of JSONs containing audio as a base64 encoded string together with information on when which character was spoken." |
| The response: audio and timings in one JSON body | TTSTS | "`audio_base64` (string, required) — Base64 encoded audio data" "`alignment` (CharacterAlignmentResponseModel, optional, nullable) — Timestamp information for each character in the original text" "`normalized_alignment` (CharacterAlignmentResponseModel, optional, nullable) — Timestamp information for each character in the normalized text" |
| Shape of the timings: per character, three parallel lists, in seconds | TTSTS | "### CharacterAlignmentResponseModel" "`characters` (list of string, required)" "`character_start_times_seconds` (list of double, required)" "`character_end_times_seconds` (list of double, required)". The page's example response gives `"characters": ["H","e","l","l","o"]` with start times `0, 0.1, 0.2, 0.3, 0.4` and end times `0.1 … 0.5`. |
| Streaming variant: same fields, one JSON per chunk | STREAMTS | "Stream of transcription chunks" "Streaming response of `StreamingAudioChunkWithTimestampsResponseModel`." followed by the same `audio_base64`, `alignment` and `normalized_alignment` fields as TTSTS. |
| Per word? | TTSTS; STREAMTS | Not offered. Both pages describe character timings only ("Timestamp information for each character"); no word list is returned. |
| What "normalized" means | TTS (`apply_text_normalization`) | "When set to 'auto', the system will automatically decide whether to apply text normalization (e.g., spelling out numbers). With 'on', text normalization will always be applied, while with 'off', it will be skipped." Default: "`apply_text_normalization` (enum, optional, default: auto)". (TTSTS carries the same parameter.) |
| Request body: the same as plain text-to-speech | TTSTS | "`text` (string, required) — The text that will get converted into speech." "`model_id` (string, optional, default: eleven_multilingual_v2)". The remaining body fields (voice settings, seed, previous/next text and request ids, normalization, effects) match TTS. |
| Output formats on the non-streaming timed call include WAV and PCM at 48 kHz | TTSTS | "`output_format` (enum, optional, default: mp3_44100_128)"; allowed values include "`pcm_48000`" and "`wav_48000`". |
| …the streaming timed call has PCM but no WAV | STREAMTS | Allowed values: "`mp3_22050_32`, `mp3_24000_48`, `mp3_44100_32`, `mp3_44100_64`, `mp3_44100_96`, `mp3_44100_128`, `mp3_44100_192`, `pcm_8000`, `pcm_16000`, `pcm_22050`, `pcm_24000`, `pcm_32000`, `pcm_44100`, `pcm_48000`, `ulaw_8000`, `alaw_8000`, `opus_48000_32`, `opus_48000_64`, `opus_48000_96`, `opus_48000_128`, `opus_48000_192`" (no `wav_*`). |
| Effects allowed on timed requests, and free | TTSCAP | "Effects are available on the Text to Speech and Text to Dialogue endpoints, including streaming and timestamped requests" "Effects do not change the cost of a request." |
| The WebSocket also returns alignment, in milliseconds, per chunk | WS | "It's well-suited for scenarios where:" "Word-to-audio alignment information is required." Its `Alignment` object has `charStartTimesMs`, `charDurationsMs` and `chars`: "A list of starting times (in milliseconds) for each character" "Note these times are relative to the returned chunk from the model, and not the" "full audio response." "Note that this list may contain spaces, punctuation, and other" "special characters." |
| A stored generation keeps its alignments | HIST | "`alignments` (HistoryAlignmentsResponseModel, optional, nullable) — The alignments of the history item." |
| Same credits as plain text-to-speech? | — | Not stated. No page read says whether the timed endpoints cost the same as, or more than, plain text-to-speech. |
| Which models support timings | — | Not stated. Neither timed page restricts `model_id`; no page lists models with or without timestamp support. |
| Text length per request | MODELS | "The maximum number of characters supported in a single text-to-speech request varies by model." Table: "`eleven_v4` \| 100,000", "`eleven_v3` \| 5,000", "`eleven_flash_v2_5` \| 40,000", "`eleven_flash_v2` \| 30,000", "`eleven_multilingual_v2` \| 10,000". (Conflicts with PRICEAPI on v4; see "Where sources disagree".) |
| Per-model limit is also reported by the API | MODELSAPI | "`maximum_text_length_per_request` (integer, optional) — The maximum number of input text characters accepted per request for this model. Longer requests are rejected." |
| Concurrency by plan (text-to-speech) | HTTSREQ | "\| Plan     \| Flash v2 and v2.5 \| All other models \|": "Free \| 4 \| 2", "Starter \| 6 \| 3", "Creator \| 10 \| 5", "Pro \| 20 \| 10", "Scale \| 30 \| 15", "Business \| 30 \| 15". MODELS gives the same figures in its "Concurrency and priority" table. |
| HTTP requests each count | MODELS | "With HTTP, each request counts individually toward your concurrency limit." |

## 2. Speech-to-text: do transcripts come with timings?

| Fact | Source | Quoted words |
|---|---|---|
| Endpoint | STT | "POST https://api.elevenlabs.io/v1/speech-to-text" "Content-Type: multipart/form-data" "Transcribe an audio or video file." |
| Inputs | STT | "`model_id` (string, required) — The ID of the model to use for transcription." "`file` (file, optional) — The file to transcribe (100ms minimum audio length). All major audio and video formats are supported. Exactly one of the file or cloud_storage_url parameters must be provided." |
| Word timings are on by default | SPEC (`timestamps_granularity`) | `"enum": ["none", "word", "character"]`, `"default": "word"`. STT: "The granularity of the timestamps in the transcription. 'word' provides word-level timestamps and 'character' provides character-level timestamps per word." |
| Response: words with start and end in seconds | STT | "`words` (list of SpeechToTextWordResponseModel, required) — List of words with their timing information." "`text` (string, required) — The word or sound that was transcribed." "`type` (enum, required) — The type of the word or sound. 'audio_event' is used for non-word sounds like laughter or footsteps." "Allowed values: `word`, `spacing`, `audio_event`" "`start` (double, optional, nullable) — The start time of the word or sound in seconds." "`end` (double, optional, nullable) — The end time of the word or sound in seconds." "`characters` (list of SpeechToTextCharacterResponseModel, optional, nullable) — The characters that make up the word and their timing information." |
| Ready-made subtitle export | SPEC (`additional_formats`) | The parameter's example: `{"format": "srt", "include_speakers": true, "include_timestamps": true}`; `SrtExportOptions` has `max_characters_per_line` with `"default": 42` and `segment_on_silence_longer_than_s` with `"default": 0.8`. |
| Models | MODELS | "`scribe_v3`" "Our most accurate speech recognition model for recorded audio, successor to `scribe_v2`". |
| Cost basis: audio duration | STTCAP | "ElevenLabs charges for speech to text based on the duration of the audio sent for transcription. Billing is calculated per hour of audio, with rates varying by tier and model." "Silence counts toward the billed duration." |
| API price | PRICEAPI (FAQ) | "Batch transcription with Scribe v3, Scribe v2 or Scribe v2 Medical costs $0.20 per hour." "Billing is per second with no minimum." |
| In the same credits | PRICEAPI (FAQ); PRICE (FAQ) | PRICEAPI: "Dollar prices are the same on every plan. Self-serve plans deduct credits at a plan-specific rate." PRICE: "Credits are shared across all products." "Speech to Text uses 330 per minute." (the website rate) |
| Paid add-ons | STT | `keyterms`: "Usage of this parameter will incur an additional 20% surcharge on the base transcription cost." `transcript_edit`: "Usage of this parameter will incur an additional 30% surcharge on the base transcription cost". |
| Concurrency | HSTTREQ | "\| Free       \| 8" … "\| Pro        \| 40" (Speech to Text column; Starter 12, Creator 20, Scale 60, Business 60). |

## 3. Forced alignment

| Fact | Source | Quoted words |
|---|---|---|
| Endpoint and purpose | FA | "POST https://api.elevenlabs.io/v1/forced-alignment" "Force align an audio file to text. Use this endpoint to get the timing information for each character and word in an audio file based on a provided text transcript." |
| Inputs | FA | "`file` (file, required) — The file to align. All major audio formats are supported. The file size must be less than 1GB." "`text` (string, required) — The text to align with the audio. The input text can be in any format, however diarization is not supported at this time." |
| Response: characters and words, seconds, with a loss score | FA | "`characters` (list of ForcedAlignmentCharacterResponseModel, required) — List of characters with their timing information." "`words` (list of ForcedAlignmentWordResponseModel, required) — List of words with their timing information." "`loss` (double, required) — The average alignment loss/confidence score for the entire transcript, calculated from all characters." Word: "`start` (double, required) — The start time of the word in seconds." "`end` (double, required) — The end time of the word in seconds." |
| Cost basis: the speech-to-text rate | FACAP | "**Pricing**: Same rate as the [Speech to Text API]" (shown without emphasis: "Pricing: Same rate as the [Speech to Text API]"). |
| Limits | FACAP | "Maximum file size: 3 GB" "Maximum audio duration: 10 hours" "Maximum text length: 675,000 characters" (conflicts with FA's 1GB; see "Where sources disagree"). |
| Stated use | FACAP | "Matching subtitles to a video recording" |
| Input text form | FACAP | "Input text format: Plain string only — do not wrap input text in JSON or any other structure" |

## 4. Captions for a script we wrote, voiced by ElevenLabs: which route

This section is the curator's reading of sections 1 to 3, not a quote.

- **Fewest calls: text-to-speech with timestamps (section 1).** One call returns the audio and,
  in the same body, per-character start and end times in seconds for our own text (`alignment`)
  and for the normalised text (`normalized_alignment`). No second call is needed.
- **What we must compute ourselves:** words. The timed endpoints return characters only. To make
  word captions, walk `alignment.characters`, split on whitespace, and take each word's first
  character start and last character end. Use `alignment` (our original text) rather than
  `normalized_alignment` when the caption must show what we wrote (normalisation can e.g. spell
  out numbers, per section 1). Not stated, and to be checked on a real response before relying on
  it: whether `alignment.characters` includes spaces and punctuation (the example shows only
  letters; the WebSocket page says its list "may contain spaces, punctuation"), and whether
  `alignment` can come back null (it is typed "optional, nullable"). On the streaming variant, it
  is not stated whether times are relative to the chunk or the whole audio (the WebSocket's are
  per chunk), so the plain call is the safer one for captions.
- **Forced alignment (section 3)** gives words directly but needs a second call after
  text-to-speech, uploading the audio we just received, billed at the speech-to-text rate.
- **Speech-to-text (section 2)** also needs a second call and returns words with times by
  default, but the words are what the model heard, not our script, so they can differ from it.

## 5. API keys with restricted permissions

| Fact | Source | Quoted words |
|---|---|---|
| Keys can be scoped, capped and IP-restricted | AUTH | "**Scope restriction:** Set access restrictions by limiting which API endpoints the key can access." "**Credit quota:** Define custom credit limits to control usage." "**IP allowlisting:** Restrict the key to specific IP addresses or CIDR ranges. Requests from non-allowlisted IPs are rejected with a `403` error." |
| Restricted by default; per-feature selection | HKEY | "By default, your API key will be restricted, and you will need to select the features you would like to enable access for. You can also set optional credit limits for each API key." |
| Header | AUTH | "All API requests should include your API key in an `xi-api-key` HTTP header as follows:" |
| The permission names | KEYCREATE | "Allowed values: `text_to_speech`, `speech_to_speech`, `speech_to_text`, `models_read`, `models_write`, `voices_read`, `voices_write`, `voice_collections_read`, `voice_collections_write`, `speech_history_read`, `speech_history_write`, `sound_generation`, `audio_isolation`, `voice_generation`, `dubbing_read`, `dubbing_write`, `pronunciation_dictionaries_read`, `pronunciation_dictionaries_write`, `user_read`, `user_write`, `projects_read`, `projects_write`, `audio_native_read`, `audio_native_write`, `workspace_read`, `workspace_write`, `forced_alignment`, `convai_read`, `convai_write`, `agents_architect`, `agents_environment_variables_write`, `music_generation`, `image_video_generation`, `flows`, `templates`, `add_voice_from_voice_library`, `create_instant_voice_clone`, `create_professional_voice_clone`, `publish_voice_to_voice_library`, `share_voice_externally`, `create_user_api_key`, `workspace_analytics_full_read`, `webhooks_write`, `service_account_write`, `group_members_manage`, `workspace_members_read`, `workspace_members_invite`, `workspace_members_remove`, `terms_of_service_accept`, `audit_log_read`, `conversation_privacy_manage`, `copy_resources_cross_workspace`, `synthid_detector`, `watermark`" or "all". The same list is the `PermissionType` enum in SPEC. |
| A key's own monthly cap | KEYCREATE | "`character_limit` (integer, optional, nullable) — The character limit of the XI API key. If provided this will limit the usage of this api key to n characters per month where n is the chosen value. Requests that incur charges will fail after reaching this monthly limit." |
| Which permission each endpoint needs | — | Not stated. No page read maps an endpoint to a permission: not text-to-speech (plain or with timestamps), `GET /v2/voices` (VOICES), `GET /v1/models` (MODELSAPI), `GET /v1/user` or `GET /v1/user/subscription` (USERSUB), forced alignment or speech-to-text. The names suggest `text_to_speech`, `voices_read`, `models_read`, `user_read`, `forced_alignment` and `speech_to_text`, but that is an inference from the names, not a documented fact. KEYCREATE's example key has `"permissions": ["text_to_speech"]`. |
| Refusal for missing permission | ERRORS | "`authorization_error`" "The authenticated user doesn't have the required permissions for this action." "403"; code "`insufficient_permissions`": "You do not have the required permissions for this action." |

## 6. What a request cost, and the request id

| Fact | Source | Quoted words |
|---|---|---|
| `character-cost` and `request-id` response headers on text-to-speech | STITCH (code comments in both examples) | Python: "request_ids.append(response._response.headers.get(\"request-id\"))" is the code; comment: "response._response.headers also contains useful information like 'character-cost'," "which shows the cost of the generation in characters." TypeScript: "response.rawResponse.headers also contains useful information like 'character-cost'," |
| In the API reference itself | SPEC; TTS | SPEC documents a `character-cost` header ("The number of characters used for billing") only on `POST /v1/sound-generation`. No response header is listed for any text-to-speech endpoint in SPEC or on TTS/TTSTS. So `character-cost` on text-to-speech is documented only by a code comment in a guide, and only for the plain (non-timed) call. |
| Characters vs credits | — | Not stated. The header is in "characters"; no page says whether it equals credits charged (the pricing FAQ says some models cost 0.5 credit per character through the API; section 9). |
| `request-id` in errors | ERRORS | "`request_id` \| The request ID of the error. This is a unique identifier for the request that can be used to troubleshoot the error." |
| Concurrency headers | MODELS | "The response headers include `current-concurrent-requests` and `maximum-concurrent-requests` which you can use to monitor your concurrency." |
| Balance after the fact | USERSUB | "GET https://api.elevenlabs.io/v1/user/subscription" "`character_count` (integer, required) — The number of characters used by the user." "`character_limit` (integer, required) — The maximum number of characters allowed in the current billing period." |
| Per-generation record | HIST | "`character_count_change_from` (integer, required) — The character count change from." "`character_count_change_to` (integer, required) — The character count change to." "`request_id` (string, optional, nullable) — The ID of the request." |
| Model cost multipliers from the API | MODELSAPI | "`character_cost_multiplier` (double, required) — The cost multiplier for characters." |
| A cost header on the timed endpoints | — | Not stated. |

## 7. Errors that matter for retrying

| Fact | Source | Quoted words |
|---|---|---|
| Error body shape | ERRORS | "all API requests return a JSON object with a `detail` property that contains information about the error." Properties `type`, `code`, `message`, `status` ("a legacy field that is no longer used, instead use the `code` property"), `request_id`, `param`. |
| Out of credit: 402 | ERRORS | "`payment_required`" "User has insufficient credits or payment is required." "402"; code "`insufficient_credits`": "Your account does not have enough credits for this operation." |
| Out of credit: older help-centre wording | H400 | "### quota_exceeded" "You have insufficient quota to complete the request." (under the heading "API - Error Code 400 or 401"; see "Where sources disagree"). |
| 429: rate limit vs concurrency | ERRORS | "If you receive a 429 HTTP status code, it means you have either made too many requests in a short period of time and exceeded the rate limit for the API endpoint, or you have exceeded the concurrency limit for the API endpoint. The error `code` will be `rate_limit_exceeded` or `concurrent_limit_exceeded` respectively." |
| What to do on each | ERRORS | "In the case of rate limiting, you should implement exponential backoff in your code when a 429 error is received. This means adding a delay before retrying the request." "In the case of concurrency, you should wait for the current requests to complete before making new ones." |
| System busy | ERRORS; H429 | ERRORS: "`system_busy`" "The system is currently busy. Try again later." H429: "If you see the response message `system_busy`, this means that our services were experiencing high levels of traffic and your request could not be processed.  Generally, if you retry the request, it will succeed." |
| Help-centre names for 429 | H429 | "API Error Code 429 can have two response messages: `too_many_concurrent_requests` or `system_busy`." |
| 5xx | ERRORS | "`internal_error`" "An unexpected server error occurred." "500"; "`service_unavailable`" "The service is temporarily unavailable, this should be a rare occurrence." "503". |
| Text too long | H400 | "### max_character_limit_exceeded" "The maximum number of characters per request depends on the model." |
| A `Retry-After` header | — | Not stated. No page or SPEC entry documents a retry-after header or a wait time. |

## 8. The free plan: commercial use and attribution

| Fact | Source | Quoted words |
|---|---|---|
| No commercial use on Free | HPUB | "The free plan does not include a commercial license and cannot be used for any commercial purpose." |
| Attribution required on Free | HPUB | "If you publish content generated using our Services on a free plan or without being signed-in to your account, you must attribute it to ElevenLabs by including \"elevenlabs.io\" or \"11.ai\" in the title" (inner quotes are the page's; shown escaped here). Summary: "Content created outside of a paid subscription (before or after) cannot be used commercially and always requires attribution when shared non-commercially." |
| Paid plans | HPUB | "All paid plans include a commercial license, provided you're not using Beta Services." "Content generated during a paid subscription can be used commercially, and indefinitely, subject to our [Service-Specific Terms]." "Attribution requirement is subject to the agreement you have with ElevenLabs." |
| Terms of Service | TERMS, section 1(c) | "if you access or use our Services free of charge" … "you may only use the Services for non-commercial purposes; (ii) if you access or use our Services through a paid subscription plan" … "you may use the Services for commercial purposes". The Terms do not mention attribution. |
| Docs say the same | TTSCAP (FAQ) | "Yes. You retain ownership of any audio you generate. However, commercial usage rights are only" "available with paid plans." |
| Pricing page: commercial licence from Starter | PRICE | Starter card: "Everything in free, plus" then "Commercial License". |
| Free API limits | PRICEAPI (FAQ) | "Free includes 10,000 characters on Eleven v4, v3 and Multilingual v2, 20,000 on Turbo-class models, 4.5 hours of Scribe batch, and 2.5 hours of realtime." "Voice Library voices are not available through the API on Free." |

## 9. Text-to-speech basics

| Fact | Source | Quoted words |
|---|---|---|
| Endpoint | TTS | "POST https://api.elevenlabs.io/v1/text-to-speech/{voice_id}" "Converts text into speech using a voice of your choice and returns audio." |
| Required fields | TTS | Path: "`voice_id` (string, required)". Body: "`text` (string, required) — The text that will get converted into speech." `model_id` is optional: "`model_id` (string, optional, default: eleven_multilingual_v2)". |
| Streaming endpoint | STREAM | "POST https://api.elevenlabs.io/v1/text-to-speech/{voice_id}/stream" |
| Default and available formats | TTS | "`output_format` (enum, optional, default: mp3_44100_128) — Output format of the generated audio. Formatted as codec_sample_rate_bitrate." Allowed values: "`alaw_8000`, `mp3_22050_32`, `mp3_24000_48`, `mp3_44100_128`, `mp3_44100_192`, `mp3_44100_32`, `mp3_44100_64`, `mp3_44100_96`, `opus_48000_128`, `opus_48000_192`, `opus_48000_32`, `opus_48000_64`, `opus_48000_96`, `pcm_16000`, `pcm_22050`, `pcm_24000`, `pcm_32000`, `pcm_44100`, `pcm_48000`, `pcm_8000`, `ulaw_8000`, `wav_16000`, `wav_22050`, `wav_24000`, `wav_32000`, `wav_44100`, `wav_48000`, `wav_8000`" |
| Plan gates on formats | TTS | "MP3 with 192kbps bitrate requires you to be subscribed to Creator tier or above. PCM and WAV formats with 44.1kHz sample rate requires you to be subscribed to Pro tier or above." |
| …on the pricing page | PRICE | Pro card: "Everything in Creator, plus" then "44.1kHz PCM audio output via API". |
| PCM details | TTSCAP | "PCM (S16LE)" "16-bit depth" |
| 48 kHz WAV/PCM: which plan | — | Not stated. `pcm_48000` and `wav_48000` are listed values, but no page says which plan they need; the only stated gate is 44.1 kHz on Pro. The nearest stated: 44.1 kHz PCM/WAV on Pro and above. |
| Model ids offered | MODELS | Text-to-speech ids in the "Models overview" table: "`eleven_v4`", "`eleven_v4_turbo`", "`eleven_v3`", "`eleven_v3_conversational`", "`eleven_multilingual_v2`", "`eleven_flash_v2_5`", "`eleven_flash_v2`". Deprecated: "`eleven_turbo_v2_5`", "`eleven_turbo_v2`". |
| A model must support TTS | TTS | "The model needs to have support for text to speech, you can check this using the can_do_text_to_speech property." |
| Credits per character, API | PRICE (FAQ) | "Through the API, Eleven v4, v3, and Multilingual v2 also cost 1 credit, while Turbo, Flash, and v3 Conversational models cost 0.5." |
| Dollar list price, API | PRICEAPI (FAQ) | "The Text to Speech API costs $0.08 per 1,000 characters on Eleven v4, v3, and Multilingual v2, and $0.04 on Eleven v4 Turbo, v3 Conversational, and Flash and Turbo models." |
| Flash is cheaper | MODELS | "Faster model, 50% lower price per character for API generations" |

---

## Where sources disagree

- **Eleven v4 request size.** MODELS and HMAX: `eleven_v4` up to 100,000 characters
  ("Eleven v4 - up to 100,000 characters"). PRICEAPI (FAQ): "The maximum request size is 10,000
  characters for Eleven v4 and Multilingual v2". The API's `maximum_text_length_per_request`
  (MODELSAPI) is the figure to trust at run time.
- **Out-of-credit error.** ERRORS: HTTP 402, type `payment_required`, code `insufficient_credits`.
  H400: `quota_exceeded` under "API - Error Code 400 or 401". Handle both.
- **429 code names.** ERRORS: `concurrent_limit_exceeded` (and `rate_limit_exceeded`). H429:
  `too_many_concurrent_requests`. MODELS uses `too_many_concurrent_requests` for Text to Dialogue
  WebSocket sessions.
- **Over the concurrency limit: refused or queued?** ERRORS and H429 say 429. MODELS: "Once the
  concurrency limit is met, subsequent requests are processed in a queue alongside lower-priority
  requests." and, for Enterprise only, "model requests may still succeed, albeit slower".
- **Forced alignment file size.** FA: "The file size must be less than 1GB." FACAP: "Maximum file
  size: 3 GB".
- **PCM sample rates.** TTSCAP lists "Sample rates: 16kHz - 44.1kHz" for PCM but its next line
  ("Bitrates: 8kHz, 16kHz, 22.05kHz, 24kHz, 44.1kHz, 48kHz") and TTS's allowed values include
  48 kHz (`pcm_48000`).
- **WAV on the streaming timed endpoint.** TTS and TTSTS list `wav_*` formats and say "PCM and WAV
  formats with 44.1kHz"; STREAMTS lists no `wav_*` and says "PCM with 44.1kHz".
- **`character-cost`.** STITCH says text-to-speech responses carry it; SPEC documents it only on
  sound generation.

## Not found / not stated

- Whether text-to-speech with timestamps costs the same credits as plain text-to-speech.
- Which models support the with-timestamps endpoints (none is said to be excluded).
- Whether `alignment.characters` on the HTTP timed endpoints includes spaces and punctuation, and
  when `alignment` can be null.
- Whether the streaming timed endpoint's character times are relative to each chunk or to the
  whole audio.
- Which API-key permission each endpoint requires (text-to-speech incl. timed, list voices, list
  models, user/subscription, forced alignment, speech-to-text). Only the permission names are
  documented.
- A `character-cost` (or any cost) header on the timed text-to-speech endpoints; whether
  `character-cost` is in characters before or after the model's credit multiplier.
- A `Retry-After` header or a recommended wait on 429.
- Which plan is needed for 48 kHz PCM or WAV output.
- Whether failed requests are charged (also not found in `elevenlabs-credits.md`).

## Script check

All quoted strings in sections 1 to 9 and "Where sources disagree" were checked on 2026-12-04 by a
script that, for each table row, split each double-quoted string on `…`, normalised whitespace,
Markdown emphasis, escape backslashes, backticks and link targets in both quote and page, and
searched for each piece in the downloaded text of the source(s) named in that row (for SPEC, the
JSON with its strings decoded). Section 4 is the curator's reading; its short fragments were
checked against all sources. JSON fragments shown in code spans (the `timestamps_granularity`
enum and default, the SRT export defaults and example, the key-create example, the
with-timestamps example response) were checked field by field against SPEC and the pages.

Result: 200 quote pieces found, 0 missing; 7 of 7 JSON fragment checks passed. A mutation test
(changing "does not include" to "does include" in one quote and "per second" to "per minute" in
another) made the script report exactly those two as missing, so it does catch a changed word.
The page copies and the script were kept under `tmp/`, which git ignores.
