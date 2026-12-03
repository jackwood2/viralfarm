# Requirements Traceability Matrix

Every `REQ-ID` in `REQUIREMENTS.md` must have a row here. `node tools/check-rtm.js` enforces
presence mechanically — it does not check that the test is *good*, or that it currently passes.
That's the Verifier role's job (`docs/ORCHESTRATION.md`): re-run the test, don't trust this
table's Status column until you've seen it pass yourself.

**Status values:** `planned` (test not written yet) · `failing` · `passing` (Verifier-confirmed).

| REQ-ID | Test | Status |
|---|---|---|
| `REQ-AUD-01` | Not independently testable — a market positioning statement, evidenced by `docs/evidence/competitors.md` rather than a test | n/a |
| `REQ-AUD-02` | Not independently testable — a named fact about who the customer is | n/a |
| `REQ-AUD-03` | Not independently testable — a product-identity statement, expressed through `REQ-PROD-05`'s faceless-only behavior | n/a |
| `REQ-PROD-01` | `tests/req-prod-01.spec.*` — connecting a social account via the chosen provider results in the account appearing as "connected" in the channel settings | planned |
| `REQ-PROD-02` | `tests/req-prod-02.spec.*` — creating a channel with a name, niche, and budget cap persists all three and the channel is listed | planned |
| `REQ-PROD-03` | `tests/req-prod-03.spec.*` — submitting a text idea for a channel creates a draft associated with that channel | planned |
| `REQ-PROD-04` | `tests/req-prod-04.spec.*` — a submitted idea returns a beat-by-beat timeline; editing and approving it is required before `REQ-PROD-05` can run; no spend is recorded before approval | planned |
| `REQ-PROD-05` | `tests/req-prod-05.spec.*` — approving a timeline produces one rendered vertical video file combining voiceover, B-roll, and text overlays | planned |
| `REQ-PROD-06` | `tests/req-prod-06.spec.*` — a rendered video has an AI-generated caption and hashtags attached; a channel's first video also produces a bio draft | planned |
| `REQ-PROD-07` | `tests/req-prod-07.spec.*` — posting a rendered video results in it appearing on the connected account (or scheduled, if scheduled) | planned |
| `REQ-PROD-08` | `tests/req-prod-08.spec.*` — an action that would push a channel's spend over its budget cap is blocked/warned, not silently executed | planned |
| `REQ-PROD-09` | `tests/req-prod-09.spec.*` — a channel configured with a cadence + standing topic can be triggered on demand ("run now") and produces a video without per-video manual approval | planned |
| `REQ-MON-01` | `tests/req-mon-01.spec.*` — a channel's first generated video is not blocked by the paywall; a second is | planned |
| `REQ-MON-02` | `tests/req-mon-02.spec.*` — attempting to post live, generate a second video, or enable autopilot without an active paid plan redirects to Stripe Checkout | planned |
| `REQ-MON-03` | Checked by hand, not a script — §7.2 "the real customer actually paid" | n/a |
| `REQ-TECH-01` | `tests/req-tech-01.spec.*` — posting through the resolved provider (`A2`) succeeds against a real or sandbox account | planned |
| `REQ-TECH-02` | `tests/req-tech-02.spec.*` — the LLM call for timeline generation and for caption/hashtag/bio generation each return well-formed output for a sample idea | planned |
| `REQ-TECH-03` | `tests/req-tech-03.spec.*` — the TTS call returns a playable audio file for a sample script | planned |
| `REQ-TECH-04` | `tests/req-tech-04.spec.*` — the stock-footage call returns at least one usable clip for a sample query | planned |
| `REQ-TECH-05` | `tests/req-tech-05.spec.*` — given a voiceover file, B-roll clips, and text overlays, the assembly step produces one valid vertical video file | planned |
| `REQ-TECH-06` | `tests/req-tech-06.spec.*` — a Stripe Checkout session can be created and, in sandbox/test mode, completed | planned |
| `REQ-TECH-07` | n/a — framework choice, not independently testable | n/a |
| `REQ-TECH-08` | `tests/req-tech-08.spec.*` — same assertion as `REQ-PROD-08`'s test, from the server-side enforcement angle (unit-level, not end-to-end) | planned |
| `REQ-EVID-01` | Checked by hand, not a script — every third-party claim in `REQUIREMENTS.md` has a matching file in `docs/evidence/` | n/a |
