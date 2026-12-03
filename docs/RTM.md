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
| `REQ-PROD-10` | `tests/req-prod-10.spec.*` — a connection failure (simulated auth error) shows a clear error and the channel is not marked connected | planned |
| `REQ-PROD-11` | `tests/req-prod-11.spec.*` — channel settings list connected accounts and support disconnect/reconnect | planned |
| `REQ-PROD-12` | `tests/req-prod-12.spec.*` — creating a channel with a missing/invalid field (empty name, empty niche, non-positive cap) is rejected with a clear error | planned |
| `REQ-PROD-13` | `tests/req-prod-13.spec.*` — creating a second channel with a name already used by the same creator is rejected, not overwritten | planned |
| `REQ-PROD-14` | `tests/req-prod-14.spec.*` — editing a channel's niche/cap persists the change; lowering the cap below committed spend doesn't undo prior generations | planned |
| `REQ-PROD-15` | `tests/req-prod-15.spec.*` — the channel list view shows niche, spend-vs-cap, and connected-account status per channel | planned |
| `REQ-PROD-16` | `tests/req-prod-16.spec.*` — submitting an empty idea, an over-length idea, or an idea with no channel selected is rejected | planned |
| `REQ-PROD-17` | `tests/req-prod-17.spec.*` — timeline generation is allowed when remaining manual budget is low-but-positive, and blocked only at zero/negative | planned |
| `REQ-PROD-18` | `tests/req-prod-18.spec.*` — a returned timeline's beats can be reordered, edited, and deleted before approval | planned |
| `REQ-PROD-19` | `tests/req-prod-19.spec.*` — no TTS/stock/render spend is recorded until a timeline is explicitly approved, in the manual flow | planned |
| `REQ-PROD-20` | `tests/req-prod-20.spec.*` — discarding a timeline incurs no further spend beyond the already-made timeline-generation call | planned |
| `REQ-PROD-21` | `tests/req-prod-21.spec.*` — approving a timeline when estimated cost exceeds remaining manual budget is blocked before generation starts, with a clear message | planned |
| `REQ-PROD-22` | `tests/req-prod-22.spec.*` — a successful generation run produces a voiceover file, at least one B-roll clip, and at least one text overlay on the hook beat | planned |
| `REQ-PROD-23` | `tests/req-prod-23.spec.*` — the three generated elements are combined into one 9:16 video file | planned |
| `REQ-PROD-24` | `tests/req-prod-24.spec.*` — a simulated single sub-step failure triggers one retry; a second consecutive failure surfaces as a clear failure state, not an infinite retry | planned |
| `REQ-PROD-25` | `tests/req-prod-25.spec.*` — a rendered video can be played back in the UI before the post/schedule action is available | planned |
| `REQ-PROD-26` | `tests/req-prod-26.spec.*` — a rendered video has an editable caption and hashtag list before posting | planned |
| `REQ-PROD-27` | `tests/req-prod-27.spec.*` — a bio draft is generated on a channel's first post only; a second post on the same channel does not regenerate it | planned |
| `REQ-PROD-28` | `tests/req-prod-28.spec.*` — a reviewed video can be posted immediately or scheduled for a future time | planned |
| `REQ-PROD-29` | `tests/req-prod-29.spec.*` — a scheduled, not-yet-fired post can be cancelled or rescheduled | planned |
| `REQ-PROD-30` | `tests/req-prod-30.spec.*` — a simulated posting failure shows a clear error and the video remains available to retry, not discarded | planned |
| `REQ-PROD-31` | `tests/req-prod-31.spec.*` — each cost-incurring AI call checks remaining budget before executing; one that would exceed the cap is blocked pre-execution | planned |
| `REQ-PROD-32` | `tests/req-prod-32.spec.*` — the displayed spend-vs-cap figure updates immediately after each AI operation, not only at a periodic summary | planned |
| `REQ-PROD-33` | `tests/req-prod-33.spec.*` — starting a timeline review when remaining manual budget can't cover a full generation shows a warning before the review UI | planned |
| `REQ-PROD-34` | `tests/req-prod-34.spec.*` — autopilot config has its own cap field, independent of and not reduced by the channel's manual-generation spend | planned |
| `REQ-PROD-35` | `tests/req-prod-35.spec.*` — enabling autopilot without an active paid plan is blocked and redirects to checkout | planned |
| `REQ-PROD-36` | `tests/req-prod-36.spec.*` — a "run now" cycle completes idea→timeline→generation→caption/bio→post with no manual approval step, checked against the autopilot cap | planned |
| `REQ-PROD-37` | Checked by hand, not a script — confirms no unattended-scheduler requirement is being silently assumed for Day-1 | n/a |
| `REQ-PROD-38` | `tests/req-prod-38.spec.*` — requesting a magic link for a new email and following it creates an account and signs in; a channel created afterwards is owned by that account | planned |
| `REQ-PROD-39` | `tests/req-prod-39.spec.*` — signed out, an app page redirects to sign-in and an API route returns unauthenticated with no data; sign-in, callback, and webhook routes stay reachable | planned |
| `REQ-PROD-40` | `tests/req-prod-40.spec.*` — creator B requesting creator A's channel/video/plan by ID is refused; a client-supplied owner ID is ignored | planned |
| `REQ-PROD-41` | `tests/req-prod-41.spec.*` — an expired link and a reused link are each rejected with a clear message and a resend option | planned |
| `REQ-PROD-42` | `tests/req-prod-42.spec.*` — spend dated in the previous UTC month doesn't count against this month's cap (both manual and autopilot); spend at 23:59:59 UTC on the last day counts to that month, at 00:00:00 UTC on the 1st to the new one | planned |
| `REQ-PROD-43` | `tests/req-prod-43.spec.*` — a provider cost of $0.031 is recorded as 4 credits; the conversion rate is read from one config constant; caps are entered and displayed in credits | planned |
| `REQ-PROD-44` | `tests/req-prod-44.spec.*` — an LLM call whose worst-case reservation exceeds remaining budget never reaches the provider; a completed call records actual cost and releases the rest; a failed call releases its reservation; remaining budget counts open reservations | planned |
| `REQ-PROD-45` | `tests/req-prod-45.spec.*` — two concurrent reservations on one cap, each fitting alone but not together: exactly one succeeds | planned |
| `REQ-MON-01` | `tests/req-mon-01.spec.*` — a channel's first generated video is not blocked by the paywall; a second is | planned |
| `REQ-MON-02` | `tests/req-mon-02.spec.*` — attempting to post live, generate a second video, or enable autopilot without an active paid plan redirects to Stripe Checkout | planned |
| `REQ-MON-03` | Checked by hand, not a script — §7.2 "the real customer actually paid" | n/a |
| `REQ-MON-04` | `tests/req-mon-04.spec.*` — there is exactly one Checkout price configured and it unlocks all three gated features together | planned |
| `REQ-MON-05` | Checked by hand, not a script — confirms this known gap is documented, not silently present | n/a |
| `REQ-MON-06` | `tests/req-mon-06.spec.*` — a simulated declined card shows a clear error, the account stays on the free tier, and no gated feature unlocks | planned |
| `REQ-MON-07` | `tests/req-mon-07.spec.*` — the Checkout session is created in subscription mode against one recurring $19/month USD Price; a paid subscription unlocks gated features on every channel of that creator | planned |
| `REQ-MON-08` | `tests/req-mon-08.spec.*` — returning to the success URL without a verified webhook leaves the plan inactive; a verified subscription-active webhook activates it | planned |
| `REQ-MON-09` | `tests/req-mon-09.spec.*` — generating the free first video records its operations against the channel's manual cap; a cap too small for it blocks it like any other video | planned |
| `REQ-MON-10` | `tests/req-mon-10.spec.*` — on the free tier, the video page has a player and no download control; Post/Schedule starts Checkout; after a verified activation the creator lands back on the same video with posting available | planned |
| `REQ-TECH-01` | `tests/req-tech-01.spec.*` — posting through the resolved provider (`A2`) succeeds against a real or sandbox account | planned |
| `REQ-TECH-02` | `tests/req-tech-02.spec.*` — the LLM call for timeline generation and for caption/hashtag/bio generation each return well-formed output for a sample idea | planned |
| `REQ-TECH-03` | `tests/req-tech-03.spec.*` — the TTS call returns a playable audio file for a sample script | planned |
| `REQ-TECH-04` | `tests/req-tech-04.spec.*` — the stock-footage call returns at least one usable clip for a sample query | planned |
| `REQ-TECH-05` | `tests/req-tech-05.spec.*` — given a voiceover file, B-roll clips, and text overlays, the assembly step produces one valid vertical video file | planned |
| `REQ-TECH-06` | `tests/req-tech-06.spec.*` — a Stripe Checkout session can be created and, in sandbox/test mode, completed | planned |
| `REQ-TECH-07` | n/a — framework choice, not independently testable | n/a |
| `REQ-TECH-08` | `tests/req-tech-08.spec.*` — same assertion as `REQ-PROD-08`'s test, from the server-side enforcement angle (unit-level, not end-to-end) | planned |
| `REQ-TECH-09` | `tests/req-tech-09.smoke.*` — against the deployed URL: the sign-in page loads over HTTPS and an API route answers | planned |
| `REQ-TECH-10` | n/a — platform choice, not independently testable; exercised by `REQ-PROD-38`'s and `REQ-PROD-45`'s tests | n/a |
| `REQ-TECH-11` | `tests/req-tech-11.spec.*` — a rendered video in Storage can be fetched by its owner and is refused to another creator and to an anonymous request that carries no signed link | planned |
| `REQ-EVID-01` | Checked by hand, not a script — every third-party claim in `REQUIREMENTS.md` has a matching file in `docs/evidence/` | n/a |
