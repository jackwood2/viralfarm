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
| `REQ-PROD-05` | `tests/req-prod-05.spec.*` — approving a timeline produces one rendered vertical video made from agent-written animation code plus a TTS voiceover | planned |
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
| `REQ-PROD-19` | `tests/req-prod-19.spec.*` — no agent/TTS/render spend is recorded until a timeline is explicitly approved, in the manual flow | planned |
| `REQ-PROD-20` | `tests/req-prod-20.spec.*` — discarding a timeline incurs no further spend beyond the already-made timeline-generation call | planned |
| `REQ-PROD-21` | `tests/req-prod-21.spec.*` — approving a timeline when estimated cost exceeds remaining manual budget is blocked before generation starts, with a clear message | planned |
| `REQ-PROD-22` | n/a — rejected v1.2, superseded by code-made video; see `REQUIREMENTS.md` §9 | n/a |
| `REQ-PROD-23` | n/a — rejected v1.2, superseded by code-made video; see `REQUIREMENTS.md` §9 | n/a |
| `REQ-PROD-24` | n/a — rejected v1.2, superseded by `REQ-PROD-49`/`50`; see `REQUIREMENTS.md` §9 | n/a |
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
| `REQ-PROD-44` | `tests/req-prod-44.spec.*` — an LLM call whose worst-case reservation exceeds remaining budget never reaches the provider; a completed call records actual cost and releases the rest; a failed or refused call releases its whole reservation and records nothing; remaining budget counts open reservations | passing |
| `REQ-PROD-45` | `tests/req-prod-45.spec.*` — two concurrent reservations on one cap, each fitting alone but not together: exactly one succeeds | passing |
| `REQ-PROD-46` | `tests/req-prod-46.spec.*` — a successful run yields a voiceover file matching the approved script, scene code for every timeline beat, and on-screen text on the hook beat | planned |
| `REQ-PROD-47` | `tests/req-prod-47.spec.*` — the output is one 9:16 video file; each beat's narration starts within a set tolerance of that beat's scene | planned |
| `REQ-PROD-48` | `tests/req-prod-48.spec.*` — an agent run that hits its round ceiling or token ceiling stops at that ceiling; its reservation was computed from the ceilings | planned |
| `REQ-PROD-49` | `tests/req-prod-49.spec.*` — killing the worker mid-job hands the job to a fresh worker, which resumes at the first unfinished stage without redoing (or re-charging) finished ones | passing |
| `REQ-PROD-50` | `tests/req-prod-50.spec.*` — a stage failing 3 times stops the job, shows a failure state, releases all its recorded spend, and raises an alert; there is no 4th attempt | passing |
| `REQ-PROD-51` | `tests/req-prod-51.spec.*` — a stage rerun after a crash records nothing extra against the cap; each stage ID appears in the ledger at most once | planned |
| `REQ-PROD-52` | `tests/req-prod-52.spec.*` — a refusal at a later stage leaves zero recorded spend for that job and shows the reason | planned |
| `REQ-PROD-53` | `tests/req-prod-53.spec.*` — a refused idea is stopped at screening with no reservation taken and nothing recorded against the cap | planned |
| `REQ-PROD-54` | `tests/req-prod-54.spec.*` — a revision request creates a new job on the same project, reuses saved files, passes the cost estimate check, and is blocked without an active plan | planned |
| `REQ-PROD-55` | `tests/req-prod-55.spec.*` — a render with a planted defect is caught by the check stage and fixed or stopped within the round ceiling | planned |
| `REQ-PROD-56` | `tests/req-prod-56.spec.*` — with `MAX_CONCURRENT_JOBS` jobs running, one more job queues and starts when a slot frees | passing |
| `REQ-PROD-57` | `tests/req-prod-57.spec.*` — work on two channels of one creator, manual and autopilot, is paid from the one balance; no cap per channel exists to refuse it | failing — only the gateway and lib/projects' screening pay from the balance; lib/pipeline and lib/jobs still reserve from lib/ledger's per-channel caps (docs/verification/credits-gateway-3-2026-12-04.md) |
| `REQ-PROD-58` | `tests/req-prod-58.spec.*` — after a project with a screening call, a refused idea, a model call, a voice call, a render and a turn redone after a killed worker, the creator's deductions equal every provider cost recorded for that work and ViralFarm's share is zero; no reservation exists at any point | failing — a model call abandoned with its measured cost can never be deducted (settleModelCallByHand refuses it); one oversized request kills the gateway and leaves others' calls open; voice, renderer, crash rerun not built (docs/verification/credits-gateway-3-2026-12-04.md) |
| `REQ-PROD-59` | `tests/req-prod-59.spec.*` — a hundred charges of a fraction of a credit each lower the balance by their exact sum, to a millionth of a credit; the balance shown to the creator is rounded | passing |
| `REQ-PROD-60` | `tests/req-prod-60.spec.*` — an entry records provider cost, credits and rate; changing `CREDIT_COVERS_USD_MICROS` changes the credits of the next charge for the same cost and leaves earlier entries and the balance they made unchanged | passing |
| `REQ-PROD-61` | `tests/req-prod-61.spec.*` — a model call is deducted after its reply at the reported tokens' cost; the voice is deducted before the call and returned only after `VOICE_RETRIES` failed tries; each renderer block is deducted before it starts and unused time is not returned | planned |
| `REQ-PROD-62` | `tests/req-prod-62.spec.*` — at a balance that does not cover them a voice call and a renderer block are not started and a model call is not sent; a model call in flight can leave the balance below zero, and credits added next fill that deficit first | failing — C1, W1, F1 closed; a purchase past its expiry still counts until a sweep nothing schedules, so a voice call starts on expired credits and leaves a deficit (docs/verification/credits-gateway-3-2026-12-04.md) |
| `REQ-PROD-63` | `tests/req-prod-63.spec.*` — when the balance runs out mid-work the project is paused, not failed: its files are saved, nothing spent is returned, the creator sees the pause, and after credits are added the work goes on from the saved state | planned |
| `REQ-PROD-64` | `tests/req-prod-64.spec.*` — a refund by the team is one entry with who and why and raises the balance; a worker killed mid-work produces one report to the team carrying the cost the creator was charged for the lost work | failing — the refund half holds; the crash report to the team is not built or tested (docs/verification/credits-gateway-2026-12-04.md) |
| `REQ-PROD-65` | `tests/req-prod-65.spec.*` — one project goes through idea, a question and its answer, a plan, notes, a video, and marks on the video, each as the same send, work, show step, with no stage order enforced | planned |
| `REQ-PROD-66` | `tests/req-prod-66.spec.*` — every turn of a project runs in the same conversation (the agent is given the earlier turns); asking for an intermediate result ends the turn without a video, asking for the full video ends it with one | planned |
| `REQ-PROD-67` | `tests/req-prod-67.spec.*` — marks with a time, a verdict, a region, a note and a reference picture reach the agent unchanged, with the frame at each marked time | planned |
| `REQ-PROD-68` | `tests/req-prod-68.spec.*` — each input is screened by one charged model call before the agent sees it; a harmful input never reaches the agent and the creator sees why; an input naming a brand is passed | planned |
| `REQ-PROD-69` | `tests/req-prod-69.spec.*` — after three versions a project's storage holds three versions of the code, one video file, the voice audio, the conversation's record and references within both limits; an oversized picture is reduced and one past the count is refused; an earlier version renders again from its code | planned |
| `REQ-PROD-70` | `tests/req-prod-70.spec.*` — every tool reply carries the balance and the step's cost; below `LOW_CREDITS_THRESHOLD` it also carries the stop-quickly notice and above it does not; a balance raised mid-work removes the notice from the next reply | planned |
| `REQ-PROD-71` | `tests/req-prod-71.spec.*` — a draft with bars, one with a still stretch and one with a subject out of frame each give the agent a report with place and size and are not refused; a file that does not play, a wrong length, a missing sound track and a film whose frames depend on earlier frames are each refused whatever the agent answers | planned |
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
| `REQ-MON-11` | `tests/req-mon-11.spec.*` — a cap edit that would push the creator's summed caps past the allowance is rejected; free-tier and paid allowances come from their config constants | planned |
| `REQ-MON-12` | `tests/req-mon-12.spec.*` — at the start of a billing month a creator with a plan receives `PLAN_MONTHLY_CREDITS` on their balance and one without receives `FREE_TIER_CREDITS`; `CREDITS_PER_USD` is read from config | passing |
| `REQ-MON-13` | `tests/req-mon-13.spec.*` — a verified purchase of extra credits by a creator on a paid plan adds them to the balance, a deficit filled first; without a paid plan the purchase is refused | failing — purchase holds; the price per extra credit (a setting) still does not exist (docs/verification/credits-gateway-3-2026-12-04.md) |
| `REQ-MON-14` | `tests/req-mon-14.spec.*` — at the month's turn a paid creator keeps unused credits up to `ROLLOVER_CAP_CREDITS` and loses the rest; a creator without a paid plan keeps none | failing — F2, F3 closed; a purchase is expired only when something writes its expiry, and nothing scheduled does (a lapsed creator's never expires) (docs/verification/credits-gateway-3-2026-12-04.md) |
| `REQ-TECH-01` | `tests/req-tech-01.spec.*` — posting through the resolved provider (`A2`) succeeds against a real or sandbox account | planned |
| `REQ-TECH-02` | `tests/req-tech-02.spec.*` — the LLM call for timeline generation and for caption/hashtag/bio generation each return well-formed output for a sample idea | planned |
| `REQ-TECH-03` | `tests/req-tech-03.spec.*` — the TTS call returns a playable audio file for a sample script | planned |
| `REQ-TECH-04` | n/a — rejected v1.2, superseded by code-made video; see `REQUIREMENTS.md` §9 | n/a |
| `REQ-TECH-05` | n/a — rejected v1.2, superseded by code-made video; see `REQUIREMENTS.md` §9 | n/a |
| `REQ-TECH-06` | `tests/req-tech-06.spec.*` — a Stripe Checkout session can be created and, in sandbox/test mode, completed | planned |
| `REQ-TECH-07` | n/a — framework choice, not independently testable | n/a |
| `REQ-TECH-08` | `tests/req-tech-08.spec.*` — same assertion as `REQ-PROD-08`'s test, from the server-side enforcement angle (unit-level, not end-to-end) | planned |
| `REQ-TECH-09` | `tests/req-tech-09.smoke.*` — against the deployed URL: the sign-in page loads over HTTPS and an API route answers | planned |
| `REQ-TECH-10` | n/a — platform choice, not independently testable; exercised by `REQ-PROD-38`'s and `REQ-PROD-45`'s tests | n/a |
| `REQ-TECH-11` | `tests/req-tech-11.spec.*` — a rendered video in Storage can be fetched by its owner and is refused to another creator and to an anonymous request that carries no signed link | planned |
| `REQ-TECH-12` | `tests/req-tech-12.spec.*` — given a sample three.js scene and a voiceover file, the pipeline produces one valid vertical video file | passing |
| `REQ-TECH-13` | `tests/req-tech-13.spec.*` — a job runs in its own container; from inside it, another job's files and non-job secrets are unreachable | planned |
| `REQ-TECH-14` | n/a — model/engine choice, not independently testable; exercised by `REQ-PROD-46`'s test | n/a |
| `REQ-TECH-15` | `tests/req-tech-15.spec.*` — a channel has one manual and one autopilot cap record; a reservation on one leaves the other's remaining budget unchanged | passing |
| `REQ-TECH-16` | `tests/req-tech-16.spec.*` — an UPDATE or DELETE on a ledger entry is refused by the database; taking spend back adds an offsetting entry | passing |
| `REQ-TECH-17` | `tests/req-tech-17.spec.*` — a settled operation's ledger entry carries every listed field, with the credits whole and the provider cost in millionths of a dollar | passing |
| `REQ-TECH-18` | `tests/req-tech-18.spec.*` — remaining budget equals cap minus (the period's entries plus open reservations) across a sequence of reserve, settle and release | passing |
| `REQ-TECH-19` | `tests/req-tech-19.spec.*` — many reservations fired at once on one cap never grant more than the cap; a refusal reports the shortfall | passing |
| `REQ-TECH-20` | `tests/req-tech-20.spec.*` — costs of 1, 9,999, 10,000 and 10,001 millionths of a dollar convert to 1, 1, 1 and 2 credits; no ledger column is a floating-point type | passing |
| `REQ-TECH-21` | `tests/req-tech-21.spec.*` — settling for less than reserved records the actual and frees the rest; settling for more records only the reserved amount and raises an alert | passing |
| `REQ-TECH-22` | `tests/req-tech-22.spec.*` — reserving, settling or releasing twice with one operation key leaves one reservation and at most one spend entry, and returns the first outcome | passing |
| `REQ-TECH-23` | `tests/req-tech-23.spec.*` — a stage that fails twice and succeeds on the third attempt leaves one spend entry, for the third attempt's cost | passing |
| `REQ-TECH-24` | `tests/req-tech-24.spec.*` — the cost log holds a row for a screening call, a failed attempt and a charged attempt, each marked with who bore it; only the charged one is in the ledger | passing |
| `REQ-TECH-25` | `tests/req-tech-25.spec.*` — failing or refusing a job with two settled stages and one open reservation leaves the job contributing zero to the cap, with the earlier entries still present | passing |
| `REQ-TECH-26` | `tests/req-tech-26.spec.*` — a reservation older than `RESERVATION_MAX_AGE` is released and its job failed; a crashed worker alone releases nothing; a job that finishes while the backstop runs keeps its spend; one job that cannot be released does not stop the rest | passing |
| `REQ-TECH-27` | `tests/req-tech-27.spec.*` — a reservation opened at 23:59 UTC on a month's last day and settled after midnight is recorded in the earlier month and leaves the new month's remaining budget at the full cap | passing |
| `REQ-TECH-28` | `tests/req-tech-28.spec.*` — spend-vs-cap read straight after each of reserve, settle, release and a cap change returns the cap, spend, reserved and remaining that the ledger implies; after a long random sequence of operations any stored total still equals the sum of the entries | passing |
| `REQ-TECH-29` | `tests/req-tech-29.spec.*` — a cap change taking the creator's caps over the allowance is refused, also when two changes race; lowering a cap is accepted even when the creator's total is over the allowance, and below spend it leaves remaining at zero | passing |
| `REQ-TECH-30` | `tests/req-tech-30.spec.*` — with a creator's own database role, inserts, updates and deletes on the ledger tables are refused and another creator's rows are not readable | passing |
| `REQ-TECH-31` | `tests/req-tech-31.spec.*` — the final file's container, codec, size, frame rate, pixel format and audio codec are as stated, and the index is at the front of the file | passing |
| `REQ-TECH-32` | `tests/req-tech-32.spec.*` — rendering frames 10 to 24 of the sample film yields a segment of exactly 15 frames whose first frame equals a still drawn at time 10 ÷ frame rate | passing |
| `REQ-TECH-33` | `tests/req-tech-33.spec.*` — a frame drawn first by a fresh browser equals the same frame drawn mid-run; a deliberately history-dependent fixture film fails the render | failing — see `docs/verification/pipeline-render-phase4-2026-12-04.md` |
| `REQ-TECH-34` | `tests/req-tech-34.spec.*` — the sample film rendered in three chunks and joined has the same frame count and the same decoded frames as the film rendered in one piece | failing — see `docs/verification/render-host-pipeline-phase3-2026-12-04.md` |
| `REQ-TECH-35` | `tests/req-tech-35.spec.*` — the joined file has one audio track whose length is within one frame of the video's | failing |
| `REQ-TECH-36` | `tests/req-tech-36.spec.*` — each segment's record names its renderer and image; joining two segments with different records is refused | passing |
| `REQ-TECH-37` | `tests/req-tech-37.spec.*` — a film whose page throws, and one whose frame never finishes, each fail within the configured limit with the page's error in the message | passing |
| `REQ-TECH-38` | `tests/req-tech-38.spec.*` — a film that fetches an outside address fails the render and names the address | passing |
| `REQ-TECH-39` | `tests/req-tech-39.spec.*` — a draft render of the sample film has the draft size and frame rate and the same length in seconds as the final | failing — see `docs/verification/pipeline-render-phase4-2026-12-04.md` |
| `REQ-TECH-40` | `tests/req-tech-40.spec.*` — for the sample film and its word timings, every beat's first frame is within the tolerance of its narration's start; a film shifted by more fails | passing |
| `REQ-TECH-41` | `tests/req-tech-41.spec.*` — a file written outside the work folder during a stage is absent from the next container; the stage's changed files are present | passing |
| `REQ-TECH-42` | `tests/req-tech-42.spec.*` — inside a job's container no environment variable or file holds a database, storage or provider credential | passing |
| `REQ-TECH-43` | `tests/req-tech-43.spec.*` — from inside the container a request to an address off the allow-list fails, the process is not root, and a run over the time limit is stopped | passing |
| `REQ-TECH-44` | `tests/req-tech-44.spec.*` — the image file pins every version (no floating tags); two containers from the image draw an identical frame | passing |
| `REQ-TECH-45` | `tests/req-tech-45.spec.*` — a job record carries every listed field; each allowed move succeeds and a disallowed one (for example `done` to `running`) is refused by the code and by the database | failing — see `docs/verification/ledger-jobs-ops-agent-phase4-2026-12-04.md` |
| `REQ-TECH-46` | `tests/req-tech-46.spec.*` — two workers claiming at once: one gets the job; after the holder stops renewing, the lease runs out and another worker can claim | passing |
| `REQ-TECH-47` | `tests/req-tech-47.spec.*` — finishing a stage records the result, settles the reservation and advances the job together; a finish from a worker whose lease ran out is refused and changes nothing | failing — see `docs/verification/ledger-jobs-ops-agent-phase4-2026-12-04.md` |
| `REQ-TECH-48` | `tests/req-tech-48.spec.*` — three attempts ended by failure or lease expiry make the job `failed`, release its budget and write an alert; a fourth claim is impossible | passing |
| `REQ-TECH-49` | `tests/req-tech-49.spec.*` — with the limit at 1, a creator's second job stays queued until the first ends, then is claimed; another creator's job is not held back; oldest is served first | passing |
| `REQ-TECH-50` | `tests/req-tech-50.spec.*` — a manual job waits after the timeline with no lease held; approval makes the next stage claimable; discard ends it with only the timeline's spend; an autopilot job does not wait | passing |
| `REQ-TECH-51` | `tests/req-tech-51.spec.*` — a refusal ends the job as `refused` on the first attempt, with its reason stored and nothing left against the cap | passing |
| `REQ-TECH-52` | `tests/req-tech-52.spec.*` — the scripted stand-in satisfies the runner interface: it reports usage, and can end in each of result, failure, refusal and `ceiling_reached` | failing — see `docs/verification/ledger-jobs-ops-agent-phase4-2026-12-04.md` |
| `REQ-TECH-53` | `tests/req-tech-53.spec.*` — the reservation for an agent stage equals the worst case computed from its ceilings and the price constants; a run reaching either ceiling stops there | failing — see `docs/verification/ledger-jobs-ops-agent-phase4-2026-12-04.md` |
| `REQ-TECH-54` | `tests/req-tech-54.spec.*` — valid timelines pass; a timeline with no hook, two hooks, no cta, no body, a wrong beat type or a total length out of bounds is rejected | passing |
| `REQ-TECH-55` | `tests/req-tech-55.spec.*` — a job refused budget for its next stage waits with the shortfall shown, holding no lease, slot or attempt; raising the cap, or a new month, makes it claimable again without any call by hand; ending it refunds nothing already charged | passing |
| `REQ-TECH-56` | `tests/req-tech-56.spec.*` — a blank film, a shrunken picture, a frozen stretch, a subject outside the safe area during its beat, a missing hook caption, a wrong length and a silent track are each caught on the draft; a failing check goes to the agent and, unfixed at the round ceiling, fails the attempt | failing — see `docs/verification/pipeline-render-phase4-2026-12-04.md` |
| `REQ-TECH-57` | `tests/req-tech-57.spec.*` — a job renders full size exactly once, after its draft passed; a job whose draft never passes makes no full-size render | failing — see `docs/verification/pipeline-render-phase4-2026-12-04.md` |
| `REQ-TECH-58` | `tests/req-tech-58.spec.*` — a worker runs each claimed stage in the job's container and reports it; it starts nothing without a claim and stops when a renewal says the claim is lost | passing |
| `REQ-TECH-59` | `tests/req-tech-59.spec.*` — the stand-in voice returns one audio file and a start and end for every word of the script, in order and within the audio's length; the worst case is computed from the script before it runs | passing |
| `REQ-TECH-60` | `tests/req-tech-60.spec.*` — with stand-ins, one job goes from idea to final video on one machine; the final file is valid, and the ledger, cost log and job record match the stages that ran | passing |
| `REQ-TECH-61` | `tests/req-tech-61.spec.*` — on a database seeded with jobs in every state, a stuck lease, a waiting job, an old reservation and undelivered alerts, the health report returns each figure exactly | passing |
| `REQ-TECH-62` | `tests/req-tech-62.spec.*` — a job with a failed attempt, a rerun and a refund returns every event in order; a creator's own role cannot call it | passing |
| `REQ-TECH-63` | `tests/req-tech-63.spec.*` — an alert reaches a local test address once; an address that fails twice then accepts receives it and only then is it marked delivered; with no address the alert stays undelivered and the health report shows it | failing — see `docs/verification/ledger-jobs-ops-agent-phase4-2026-12-04.md` |
| `REQ-TECH-64` | `tests/req-tech-64.spec.*` — each task runs at its interval and records its run; a task that throws does not stop the others; a task not run for twice its interval is flagged | passing |
| `REQ-TECH-65` | `tests/req-tech-65.spec.*` — every line logged during a job is valid JSON with the listed fields and the job's id; planted secrets and the idea text appear in no line | failing — see `docs/verification/ledger-jobs-ops-phase3-2026-12-04.md` |
| `REQ-TECH-66` | `tests/req-tech-66.spec.*` — for a job with a charged stage, a failed attempt and a screening call, the report's per-stage costs, charged total and ViralFarm-borne total equal the cost log's | passing |
| `REQ-TECH-67` | `tests/req-tech-67.spec.*` — a call opened before sending and never closed by a killed worker appears in the cost log at its worst case, flagged unconfirmed, with one alert; a closed call is counted by exactly one cost-log row | failing — built, not yet verified; not yet wired into `lib/pipeline` |
| `REQ-TECH-68` | `tests/req-tech-68.spec.*` — a provider total outside the cost log's range by more than the tolerance raises an alert carrying both figures; one inside it does not | failing — built, not yet verified |
| `REQ-TECH-69` | `tests/req-tech-69.spec.*` — the agent's process is started with the gateway's address and without the provider's key; a model request reaches the stand-in provider with the key added by the gateway; no request goes anywhere else | planned |
| `REQ-TECH-70` | `tests/req-tech-70.spec.*` — for a plain and a streamed reply the deduction equals the reply's reported tokens at the price table's rates, whatever cost the SDK reports; a request whose reply is cut off stays open, unconfirmed, with one alert | failing — F1, F4, F5 closed; an abandoned call is never deducted even with its cost measured; one 57 MiB nested body runs the gateway out of heap (docs/verification/credits-gateway-3-2026-12-04.md) |
| `REQ-TECH-71` | `tests/req-tech-71.spec.*` — at a balance of zero the gateway forwards nothing and the project ends up paused, not failed and not retried; run once against the real Agent SDK to fix the refusal's form | planned |
| `REQ-TECH-72` | `tests/req-tech-72.spec.*` — beta and version headers, an error body, the retry headers and a stream's keep-alive events pass through the gateway byte for byte | failing — one creator's stalled connections fill the shared client buffer and another creator's streamed reply is cut mid-way (docs/verification/credits-gateway-3-2026-12-04.md) |
| `REQ-TECH-73` | `tests/req-tech-73.spec.*` — a request with one run's credential is charged to that run's creator whatever session header it carries; no credential, a forged one, or an ended run's is refused | passing |
| `REQ-TECH-74` | `tests/req-tech-74.spec.*` — a video file, an oversized file and a stray file the agent leaves in its container are not stored; the code is stored as a new version; a render replaces the stored video | planned |
| `REQ-TECH-75` | `tests/req-tech-75.spec.*` — a worker killed mid-work: another worker goes on from the last save in the same conversation, nothing saved is lost and every charge made is on the balance; with the record made unreadable, a new conversation starts from the saved files | planned |
| `REQ-TECH-76` | `tests/req-tech-76.spec.*` — a project paused on one worker is resumed on another with an empty disk from the stored record; a failed write of the record raises an alert and the agent goes on | planned |
| `REQ-TECH-77` | `tests/req-tech-77.spec.*` — for a project with model, voice, renderer and screening charges, the report's provider cost, credits and difference per kind equal the balance's entries for that project, and the creator's report is the sum of their projects | passing |
| `REQ-TECH-78` | `tests/req-tech-78.spec.*` — against a stand-in for each provider's usage report: matching records raise nothing; a stale price, a missed charge and an extra charge each raise one alert naming the provider and the period; both comparisons (use, cost) are shown per provider; a provider added to the list is compared with no other change | planned |
| `REQ-EVID-01` | Checked by hand, not a script — every third-party claim in `REQUIREMENTS.md` has a matching file in `docs/evidence/` | n/a |
