# REQUIREMENTS — Single Source of Truth

**Project:** ViralFarm — AI channel-farm operator
**Context:** AccelerateME hackathon, Saturday 2026-12-05. Judged in part on commercial track
record — a real closed sale by end of day, not only a working demo.
**Owner:** Jack Wood
**Status:** v1.2 — frozen 2026-12-03.
- v1.1 (same day) closed gaps found after the v1.0 freeze: creator accounts (§3.1.2), budget
  period and credits (§3.1.3), plan price and free-video rules (§3.2.1 `REQ-MON-07`–`10`),
  hosting and storage (§5 `REQ-TECH-09`–`11`). Additive only.
- v1.2 (same day) merged Yesh's video-engine design (`docs/design/video-service.md`): code-made
  video replaces stock B-roll (§3.1.4, `REQ-TECH-12`–`14`), save-and-resume jobs with up to 3
  attempts per stage, refusals and crash reruns at ViralFarm's cost, revisions, screening, a
  check stage, a concurrency limit, and a monthly plan credit allowance (`REQ-MON-11`). **Not
  additive:** `REQ-PROD-05`, `19`, `31`, `43`, `44` were amended in place (each marked in its
  Source cell) and `REQ-PROD-22`, `23`, `24`, `REQ-TECH-04`, `05` moved to §9.

Four assumptions (A2–A5 below) remain open with decision deadlines; everything else is locked.

---

## 0. How to use this document

This file is authoritative. Where any other file, conversation, or AI suggestion conflicts
with it, **this file wins**. If a requirement here is wrong, change it *here first*, then
change the code.

Every requirement has a stable ID (`REQ-XXX-NN`) and a **Source** column — the market/customer
evidence, a file in `docs/evidence/`, or an explicit dated decision it rests on. A requirement
with no source is an opinion, and should be deleted or promoted with evidence before relied on.

**Never silently drop a requirement.** To remove one, move it to §9 (Rejected) with a reason.

### Open assumptions — resolve these before the build touches the dependent REQ-IDs

| # | Assumption | Status | Decision deadline |
|---|---|---|---|
| A1 | First paying customer is a specific, already-identified friend/contact who is a creator | ✅ Confirmed 2026-12-03 | — |
| A2 | Posting/scheduling provider: Ayrshare (cheapest plan $149/mo, 28-day trial, card requirement unconfirmed — see `docs/evidence/ayrshare.md`) vs. a direct-platform fallback (e.g. YouTube Shorts API) | ❗ Open | Saturday morning, **before** any work on `REQ-TECH-01` |
| A3 | Stripe account is in a state that can take one real charge from a real card on the day (live mode, or test mode the team is prepared to explain as a hackathon exception) | ❗ Open | Saturday morning, **before** any work on `REQ-TECH-06` |
| A4 | Worker host for the per-job sandboxed containers (`REQ-TECH-13`): a service that starts a container per job, bills by the second, and can run headless Chrome + ffmpeg. Candidates must be checked against `docs/evidence/`, not assumed | ❗ Open | Friday 2026-12-04 — every generation job runs on it, so it can't wait for Saturday |
| A5 | Yesh's existing code-video engine (`hamster/`) and the short guide for the launch style are committed to this repo, with the "shrink film" as the reference output. Today they exist only on Yesh's machine | ❗ Open | Friday 2026-12-04 — the whole generation step depends on it |

> A2 and A3 are pure confirmation, not design decisions — resolving them only picks which
> `REQ-TECH-01`/`REQ-TECH-06` implementation gets built. A4 and A5 are different: the whole
> generation step (§3.1.4) depends on them, which is why their deadline is Friday. Don't let any
> of them block the REQ-IDs that don't depend on them (accounts, channels, the timeline-review
> step, the budget ledger).

---

## 1. The commercial anchor

> Build and sell a product in one day. Judged on actually closing a sale, not only on the demo.

**"Sold" means:** the identified customer (`REQ-AUD-02`) completes one real Stripe charge
(`REQ-MON-03`) during the hackathon, unlocking live posting and/or more generations and/or
autopilot on a channel they've actually set up and generated real content in.

---

## 2. Market and audience

| ID | Requirement | Source |
|---|---|---|
| `REQ-AUD-01` | Primary buyer: a solo operator running (or starting) niche, personality-agnostic "channel farm" content — a standing topic (e.g. "daily history facts"), not a personal brand. Educators / course-creators / student side-hustlers are the archetype, but the channel itself need not be about the operator. | Brainstorming decision, 2026-12-03 |
| `REQ-AUD-02` | First real customer is a specific, already-identified friend/contact who is a creator. Demo and brand-kit inputs should be tailorable to them specifically, not generic. | User confirmation, 2026-12-03 |
| `REQ-AUD-03` | A channel's identity (niche, tone, standing topic) is independent of the operator's own face or voice — this is what makes "channel farm" (plural, scalable channels) different from a personal-brand tool. | Brainstorming decision, 2026-12-03 |

---

## 3. Product requirements

### 3.1 Core loop (Day-1)

| ID | Requirement | Source |
|---|---|---|
| `REQ-PROD-01` | Creator can connect at least one social account for scheduling/posting, via the provider resolved in `A2`. | Brainstorming; `docs/evidence/ayrshare.md` |
| `REQ-PROD-02` | Creator can create a **channel**: name, niche/standing topic, and an AI spend budget cap. | Brainstorming decision, 2026-12-03 |
| `REQ-PROD-03` | Creator can describe a video idea as a short text prompt. No link-sharing or trend-scraping input — see §9 for why that mechanic was dropped. | Brainstorming decision, 2026-12-03 |
| `REQ-PROD-04` | From that idea, AI proposes a beat-by-beat timeline/script (hook, body, CTA). Creator reviews and can edit it. **No generation spend happens until the creator approves this timeline.** | Brainstorming decision, 2026-12-03 — this is the trust/control mechanism tied to the budget cap |
| `REQ-PROD-05` | On approval, the system generates a faceless vertical video **made in code**: an agent writes the animation (three.js) against the style's engine and short guide, a TTS voiceover is generated from the approved script, and the two are rendered into one clip. No face/voice-clone avatar in Day-1 — see §9. | Brainstorming decision, 2026-12-03; amended v1.2, 2026-12-03 — code-made video replaces stock B-roll, see `docs/design/video-service.md` |
| `REQ-PROD-06` | AI generates a caption, hashtags, and (first time per channel) a bio for the connected account. Creator can review/edit before anything posts. | Brainstorming decision, 2026-12-03 |
| `REQ-PROD-07` | Creator can post the generated video live now, or schedule it, via the connected account from `REQ-PROD-01`. | Brainstorming decision, 2026-12-03 |
| `REQ-PROD-08` | A channel's AI spend never exceeds its configured budget cap (`REQ-PROD-02`); the system blocks or warns before an action that would exceed it. | Brainstorming decision, 2026-12-03 — the differentiator vs. autonomous "black box" competitors, see `docs/evidence/competitors.md` |
| `REQ-PROD-09` | Creator can configure a channel to run in **autopilot**: a standing topic + cadence (e.g. daily), generating and posting automatically up to the budget cap, without per-video approval. For the Saturday demo this must be configurable and triggerable on demand ("run now"); it does **not** need to run unattended on a real schedule during the hackathon. | Brainstorming decision, 2026-12-03 |

### 3.1.1 Granular breakdown

`REQ-PROD-01`–`09` above are the acceptance-level statements (each still has its own end-to-end
RTM test). The rows below decompose each into precisely testable sub-requirements — inputs,
states, edge cases — so an Implementer doesn't have to guess and a Verifier doesn't have to
invent the bar. **Additive only**: none of `REQ-PROD-01`–`09`'s wording changed; nothing here
overrides them, each row only sharpens one.

| ID | Requirement | Refines | Source |
|---|---|---|---|
| `REQ-PROD-10` | If a connection attempt fails (auth error, revoked token, provider outage), the UI shows a clear error; the channel is never left appearing "connected" when it isn't. | `REQ-PROD-01` | Brainstorming decision, 2026-12-03 |
| `REQ-PROD-11` | Creator can see, per channel, which account(s) are connected, and can disconnect/reconnect. | `REQ-PROD-01` | Brainstorming decision, 2026-12-03 |
| `REQ-PROD-12` | Required fields to create a channel: name (non-empty), niche/standing topic (non-empty), budget cap (numeric, > 0). Submission is rejected with a clear message if any is missing or invalid. | `REQ-PROD-02` | Brainstorming decision, 2026-12-03 |
| `REQ-PROD-13` | Channel name must be unique per creator account. A duplicate name is rejected with a clear error — never silently overwritten or duplicated. | `REQ-PROD-02` | Brainstorming decision, 2026-12-03 |
| `REQ-PROD-14` | Creator can edit a channel's niche and budget cap after creation. Lowering the cap below already-committed spend for the period does not retroactively fail or undo anything already generated — it only constrains future actions. | `REQ-PROD-02` | Brainstorming decision, 2026-12-03 |
| `REQ-PROD-15` | Creator can view a list of their channels showing, per channel: niche, spend-vs-cap, and connected-account status at a glance. | `REQ-PROD-02` | Brainstorming decision, 2026-12-03 |
| `REQ-PROD-16` | An idea is non-empty text within a sane length limit, and must be associated with exactly one existing channel — it cannot be submitted without a channel already created. | `REQ-PROD-03` | Brainstorming decision, 2026-12-03 |
| `REQ-PROD-17` | The timeline-generation LLM call is itself a budget-checked spend, but cheap enough that it is blocked only when the channel's remaining manual-generation budget (`REQ-PROD-14`) is zero or negative — not gated by the stricter full-video cost check in `REQ-PROD-21`. | `REQ-PROD-04` | Brainstorming decision, 2026-12-03 |
| `REQ-PROD-18` | The returned timeline is editable by the creator — reorder, edit, or delete beats; edit hook/body/CTA text — before approval. | `REQ-PROD-04` | Brainstorming decision, 2026-12-03 |
| `REQ-PROD-19` | No video-generation spend (agent code-writing, TTS, render) occurs until the creator explicitly approves the timeline. This governs the **manual** flow; `REQ-PROD-36` defines the intentional autopilot exception. | `REQ-PROD-04` | Brainstorming decision, 2026-12-03; examples amended v1.2, 2026-12-03 — code-made video replaces stock B-roll, see `docs/design/video-service.md` |
| `REQ-PROD-20` | Creator can discard a proposed timeline without approving it; only the (cheap) timeline-generation spend already incurred is lost. | `REQ-PROD-04` | Brainstorming decision, 2026-12-03 |
| `REQ-PROD-21` | Before generation starts, the system estimates its cost and checks it against the channel's remaining manual-generation budget; if insufficient, generation is blocked up front with a clear message rather than started and left failing partway. | `REQ-PROD-05` | Brainstorming decision, 2026-12-03 |
| `REQ-PROD-25` | Creator can preview (watch) the rendered video before deciding to post or schedule it. | `REQ-PROD-05` | Brainstorming decision, 2026-12-03 |
| `REQ-PROD-26` | Caption and hashtags are generated per video and are editable before posting. | `REQ-PROD-06` | Brainstorming decision, 2026-12-03 |
| `REQ-PROD-27` | A bio is generated only on a channel's first-ever post, and is editable before being applied. Later posts do not regenerate it automatically. | `REQ-PROD-06` | Brainstorming decision, 2026-12-03 |
| `REQ-PROD-28` | Creator can post a reviewed video live immediately, or schedule it for a specific future time. | `REQ-PROD-07` | Brainstorming decision, 2026-12-03 |
| `REQ-PROD-29` | A scheduled post not yet fired can be cancelled or rescheduled. | `REQ-PROD-07` | Brainstorming decision, 2026-12-03 |
| `REQ-PROD-30` | If posting fails (provider error, expired token), the creator sees a clear error and the rendered video remains available to retry posting — it is not lost. | `REQ-PROD-07` | Brainstorming decision, 2026-12-03 |
| `REQ-PROD-31` | Every cost-incurring AI operation (timeline call, caption/hashtag/bio call, each agent code-writing step, TTS, render compute) is checked against remaining budget **before** running; an operation that would exceed the cap is blocked, not run-then-refunded. | `REQ-PROD-08` | Brainstorming decision, 2026-12-03; examples amended v1.2, 2026-12-03 — code-made video replaces stock B-roll, see `docs/design/video-service.md` |
| `REQ-PROD-32` | Creator can see current spend vs. cap per channel, updated after each AI operation, not only at day's end. | `REQ-PROD-08` | Brainstorming decision, 2026-12-03 |
| `REQ-PROD-33` | If remaining manual-generation budget is insufficient for a full video generation, the creator is warned before investing time reviewing/approving a timeline that can't be completed. | `REQ-PROD-08` | Brainstorming decision, 2026-12-03 |
| `REQ-PROD-34` | Autopilot configuration is a standing topic (defaults to the channel's niche, overridable) plus a cadence (e.g. daily) plus **its own separate budget cap**, distinct from the channel's manual-generation cap (`REQ-PROD-02`/`14`) — autopilot spend never draws against or is constrained by manual-flow budget, and vice versa. | `REQ-PROD-09` | Decision, 2026-12-03 — chosen over a shared cap so a creator can let autopilot run a higher (or lower) spend than they'd approve per-video manually |
| `REQ-PROD-35` | Enabling autopilot requires an active paid plan (ties to `REQ-MON-02`). | `REQ-PROD-09` | Brainstorming decision, 2026-12-03 |
| `REQ-PROD-36` | Autopilot's "run now" trigger executes one full cycle (idea from standing topic → timeline → generation → caption/bio → post) **without** per-video human timeline approval — an explicit, intentional exception to `REQ-PROD-19` — while still checking every AI operation against autopilot's own budget cap (`REQ-PROD-34`) exactly as `REQ-PROD-31` requires for the manual flow. | `REQ-PROD-09` | Brainstorming decision, 2026-12-03 |
| `REQ-PROD-37` | For Day-1, autopilot does not need to fire unattended on a real schedule; the manual "run now" trigger (`REQ-PROD-36`) satisfies the requirement. | `REQ-PROD-09` | Brainstorming decision, 2026-12-03 |

### 3.1.2 Creator accounts

Added 2026-12-03 to close a gap: `REQ-PROD-13` ("per creator account") and `REQ-MON-02` (a paid
plan belongs to someone) both assumed accounts, but nothing required them.

| ID | Requirement | Refines | Source |
|---|---|---|---|
| `REQ-PROD-38` | Creator signs in with an **email magic link** — no password. The first sign-in with a new email creates the account. Every channel, idea, timeline, video, connected social account, and paid plan belongs to exactly one creator account. | — | Decision, 2026-12-03 — chosen over Google sign-in (needs an OAuth consent screen, shows an "unverified app" warning) and email+password (reset/hashing to build, no Day-1 benefit) |
| `REQ-PROD-39` | A signed-out visitor requesting any app page is sent to sign-in, and any API route returns an unauthenticated error with no data. Exceptions: the sign-in page, the magic-link callback, and the payment provider's webhook. | `REQ-PROD-38` | Decision, 2026-12-03 |
| `REQ-PROD-40` | A creator can read or change only their own data. A request for another creator's channel, video, or plan by ID is refused server-side; ownership is taken from the signed-in session, never from a client-supplied ID. | `REQ-PROD-38` | Decision, 2026-12-03 |
| `REQ-PROD-41` | An expired or already-used magic link is rejected with a clear message and a way to request a new one. | `REQ-PROD-38` | Decision, 2026-12-03 |

### 3.1.3 Budget accounting

Added 2026-12-03 to close gaps: the budget rows above referred to "the period" and to "spend"
without defining either.

| ID | Requirement | Refines | Source |
|---|---|---|---|
| `REQ-PROD-42` | Both budget caps — the channel's manual-generation cap (`REQ-PROD-02`/`14`) and autopilot's separate cap (`REQ-PROD-34`) — apply per **calendar month in UTC**. Spend counts from 00:00 UTC on the 1st; at month rollover each cap's remaining budget resets to the full cap. Unused budget does not carry over. "Committed spend for the period" in `REQ-PROD-14` means spend in the current calendar month. | `REQ-PROD-08` | Decision, 2026-12-03 — chosen over lifetime (autopilot stalls permanently), daily, and rolling-30-day (hard to explain and test) because it's how a buyer budgets ("$X/month on this channel") |
| `REQ-PROD-43` | Budget caps and spend are measured in **credits**. 1 credit = $0.01 of what ViralFarm actually pays providers, held as one config constant; an operation's cost rounds **up** to whole credits. Credits are never sold directly; the plan includes a monthly allowance of them (`REQ-MON-11`), and the creator divides it into per-channel caps, set in credits. "AI spend" anywhere in this document means spend in credits. | `REQ-PROD-08` | Decision, 2026-12-03 — credits chosen over raw USD; amended v1.2, 2026-12-03 — "never granted" dropped for the plan allowance, because code-made video's agent costs are unmeasured and creator-set caps on a flat plan left ViralFarm's cost unbounded |
| `REQ-PROD-44` | Before each cost-incurring operation, its **worst-case** cost is reserved against the relevant cap (manual or autopilot): for an LLM call, input tokens plus `max_tokens` at the provider's rates; for TTS, script length at the per-character rate; for any other paid step, its own upper bound. If the reservation exceeds remaining budget, the operation is blocked and never runs. On completion the actual cost is recorded and the rest of the reservation released; on failure or refusal the whole reservation is released and nothing is recorded (`REQ-PROD-51`, `52`). Remaining budget = cap − (recorded spend + open reservations), and recorded spend never exceeds the cap. The provider price constants used for these estimates must each trace to `docs/evidence/` (`REQ-EVID-01`). | `REQ-PROD-31` | Decision, 2026-12-03 — chosen over a fixed price list (spend drifts from reality) and typical-estimate-with-overshoot (breaks `REQ-PROD-08`'s "never exceeds"); failure clause amended v1.2, 2026-12-03 — failed and refused work is ViralFarm's cost, per `docs/design/video-service.md` §4 |
| `REQ-PROD-45` | Checking and reserving is atomic per cap: two operations started at the same moment on the same cap cannot both pass a check that only one of them fits. | `REQ-PROD-44` | Decision, 2026-12-03 — without this, `REQ-PROD-44`'s guarantee fails under concurrency (e.g. autopilot "run now" while a manual generation is in flight is fine — separate caps — but two manual operations on one channel are not) |

### 3.1.4 Code-made video generation

Added v1.2, 2026-12-03: ViralFarm's generation step (`REQ-PROD-05`) adopts the code-made video
engine designed in `docs/design/video-service.md`, replacing stock B-roll assembly (old
`REQ-PROD-22`/`23`, `REQ-TECH-04`/`05`, now in §9). ViralFarm's loop around it — channels,
timeline approval, posting, autopilot, budget caps — is unchanged.

| ID | Requirement | Refines | Source |
|---|---|---|---|
| `REQ-PROD-46` | A generation run produces one TTS voiceover track matching the approved script, animation code covering every beat of the timeline, and on-screen text for at least the hook beat. | `REQ-PROD-05` | Decision, 2026-12-03 — replaces `REQ-PROD-22` |
| `REQ-PROD-47` | The animation and voiceover are rendered into one vertical (9:16) video file, with the voiceover in sync with the beats it narrates. | `REQ-PROD-05` | Decision, 2026-12-03 — replaces `REQ-PROD-23` |
| `REQ-PROD-48` | Every agent run has hard ceilings — a maximum number of look-and-fix rounds and a maximum token budget per stage — so its worst-case cost is computable before it starts, as `REQ-PROD-44`'s reservation requires. An agent that reaches a ceiling stops; it never runs on unbounded. | `REQ-PROD-44` | Decision, 2026-12-03 — the design doc names agent tokens as the largest and still-unmeasured cost; without ceilings no worst case exists to reserve |
| `REQ-PROD-49` | A video is a **job** moving through saved stages: screen → timeline (`REQ-PROD-04`) → [creator approval, manual flow only] → scene code → voice → render → check. Each stage saves its result when it finishes. If a worker dies, the job is handed to a fresh worker and resumes from the last saved stage; finished stages are not redone. | `REQ-PROD-05` | Decision, 2026-12-03 — `docs/design/video-service.md` §2, §4 |
| `REQ-PROD-50` | Each stage is attempted **at most 3 times**. After the third failure the job stops, the creator sees a clear failure state, everything the job recorded against the cap is released, and the team is alerted. No unbounded retry loop. | `REQ-PROD-05` | Decision, 2026-12-03 — replaces `REQ-PROD-24`'s single retry; `docs/design/video-service.md` §4 |
| `REQ-PROD-51` | Each stage has its own ID in the ledger and is charged against the cap **once**. A rerun after a crash or a failed attempt is ViralFarm's cost and is never recorded against the creator's cap. | `REQ-PROD-44` | Decision, 2026-12-03 — `docs/design/video-service.md` §4 ("crashes are designed against, not refunded") |
| `REQ-PROD-52` | If the model refuses the idea at any stage, nothing the job recorded stays against the cap — the creator pays nothing for a refused job — and the creator sees why it was refused. | `REQ-PROD-44` | Decision, 2026-12-03 — `docs/design/video-service.md` §4 ("refusals are refunded") |
| `REQ-PROD-53` | A cheap **screening** step reads the idea before any reservation is taken. Its cost is ViralFarm's, never recorded against the cap. An idea it refuses never reaches the timeline stage. | `REQ-PROD-16` | Decision, 2026-12-03 — `docs/design/video-service.md` §4 |
| `REQ-PROD-54` | After watching a rendered video, the creator can request a **revision** as text. A revision is a new job on the same project that resumes from its saved files, is estimated and checked against the cap like any generation (`REQ-PROD-21`), and is paid from the cap. A revision counts as generation beyond the first free video, so it needs an active plan (`REQ-MON-02`). | `REQ-PROD-05` | Decision, 2026-12-03 — `docs/design/video-service.md` §1 ("iterations are paid for from credits") |
| `REQ-PROD-55` | After rendering, an automated **check** stage inspects the video against the style's guide and fixes problems it finds, within `REQ-PROD-48`'s round ceiling. | `REQ-PROD-05` | Decision, 2026-12-03 — `docs/design/video-service.md` §2 |
| `REQ-PROD-56` | At most `MAX_CONCURRENT_JOBS` (one config constant) jobs run at once per creator; further jobs wait in the queue rather than being rejected. | `REQ-PROD-05` | Decision, 2026-12-03 — `docs/design/video-service.md` §5 (cost lever: protects worker spend) |

### 3.2 Monetization

| ID | Requirement | Source |
|---|---|---|
| `REQ-MON-01` | The first generated video on a new channel is free. | Brainstorming decision, 2026-12-03 |
| `REQ-MON-02` | Posting a video live, generating beyond the first free video, or enabling autopilot requires an active paid plan, purchased via Stripe Checkout inside the app. | Brainstorming decision, 2026-12-03 |
| `REQ-MON-03` | A real Stripe charge, completed by the customer in `REQ-AUD-02`, during the hackathon, is what satisfies §1's "sold" criterion. | Brainstorming decision, 2026-12-03 |

### 3.2.1 Granular breakdown

| ID | Requirement | Refines | Source |
|---|---|---|---|
| `REQ-MON-04` | A single flat-price paid plan for Day-1 unlocks live posting, generation beyond the first free video, and autopilot together — no per-feature micro-paywalls. Keeps the Stripe integration to one Checkout price. | `REQ-MON-02` | Decision, 2026-12-03 — minimizes build surface |
| `REQ-MON-05` | "First video free" is scoped **per channel**, not per account — creating multiple channels each grants one free video. **Known, accepted gap for Day-1** — not worth build time today; the real customer only needs one channel for the demo. Not silently discovered later: tracked explicitly here. | `REQ-MON-01` | Decision, 2026-12-03 |
| `REQ-MON-06` | If payment fails (e.g. card declined) mid-checkout, the creator sees a clear error, remains on the free tier, and no feature partially unlocks. | `REQ-MON-02` | Brainstorming decision, 2026-12-03 |
| `REQ-MON-07` | The paid plan is a **monthly subscription at $19/month (USD)**, one recurring Stripe Price, held per creator account (`REQ-PROD-38`) — one subscription covers all of that creator's channels. | `REQ-MON-04` | Decision, 2026-12-03 — subscription chosen over one-off (no recurring revenue, "forever" promise) and annual (harder first ask); $19 chosen as an easy yes for a first customer trying day-old software |
| `REQ-MON-08` | "Active paid plan" means the creator's subscription is active as confirmed by Stripe server-to-server (webhook), never by the browser returning from Checkout. Renewal, cancellation, proration, and failed-renewal handling are **out of Day-1 scope** — only the first charge and the active check must work. | `REQ-MON-02` | Decision, 2026-12-03 — the first charge is the sale (§1); everything after it happens after the hackathon |
| `REQ-MON-09` | The first free video's AI operations count against the channel's manual-generation cap exactly like any other (`REQ-PROD-44`) — "free" means no plan is required, not that the operations cost nothing. | `REQ-MON-01` | Decision, 2026-12-03 — one budget code path, and the spend shown is truthful from the first video |
| `REQ-MON-10` | Without an active plan, the free video can be previewed in the app only — no download is offered. Choosing Post or Schedule on it opens the $19 Checkout (`REQ-MON-07`); after the plan activates, the creator returns to that same video, ready to post. | `REQ-MON-01` | Decision, 2026-12-03 — this is the sale moment: the customer has watched the result and paying is what puts it live; a download would let them post without paying |
| `REQ-MON-11` | The $19 plan includes a fixed monthly allowance of `PLAN_MONTHLY_CREDITS` per creator; without a plan the allowance is `FREE_TIER_CREDITS`, enough for the one free video. The sum of all a creator's caps (every channel's manual cap plus its autopilot cap) can never exceed the current allowance — creating or editing a cap that would breach it is rejected with a clear message. Both values are config constants, **set once one real job's cost has been measured and before the customer is charged** (`REQ-MON-03`). No top-ups on Day-1. | `REQ-MON-04` | Decision, 2026-12-03 — chosen over Yesh's prepaid top-ups (second Stripe product, balance, markup before Saturday) and over no ceiling (unbounded cost) |

---

## 4. Scope

### 4.1 Day-1 (must work, must be sellable today)

`REQ-PROD-01` through `REQ-PROD-09`, `REQ-PROD-38` (creator accounts), `REQ-MON-01` through
`REQ-MON-03`, and every sub-requirement that refines one of them (§3.1.1–§3.1.4, §3.2.1). The first sale must be
closed against the real customer named in `REQ-AUD-02`, not a hypothetical one.

### 4.2 Future (designed for, not built Saturday)

- Analytics + AI feedback dashboard (performance of posted content, suggestions for improvement)
- Team workspaces: multi-marketer Kanban (idea → in progress → ready for review → approved →
  scheduled), brand-level shared workspace
- Personal face/voice-clone personalization mode (an avatar of the operator's own likeness,
  as an alternative to faceless generation)
- Trend-remix as an alternative idea-input method (see §9 — dropped for Day-1, could return
  later as one more way to seed `REQ-PROD-03`, not a replacement for it)
- Support for additional posting platforms beyond whichever one `A2` resolves to for Day-1
- Businesses wanting a code-style promo video as a second audience (`docs/design/video-service.md` §1) — Day-1 sells only
  to `REQ-AUD-01`'s solo operator
- Credit top-ups, and pricing credits at cost × markup (`docs/design/video-service.md` §3) — Day-1 is the flat plan with a
  fixed allowance (`REQ-MON-11`)
- More than one video style, and a style picker (`docs/design/video-service.md` §1) — until decided otherwise, Day-1 ships
  the launch style from `A5`

### 4.3 Explicitly out of scope

- Scraping a shared TikTok/Instagram link to extract a trending video's content server-side —
  rejected on ToS/feasibility grounds, see §9
- Any platform-posting integration requiring our own app-review/approval process to complete
  within the hackathon window — `A2`'s fallback option must avoid this constraint too

---

## 5. Technical requirements

| ID | Requirement | Source |
|---|---|---|
| `REQ-TECH-01` | Posting/scheduling integration per `A2`'s resolution — Ayrshare (OAuth per account, no separate app-review needed on our side per `docs/evidence/ayrshare.md`) or a direct-platform fallback. | `docs/evidence/ayrshare.md`; `A2` |
| `REQ-TECH-02` | LLM call (Claude or GPT) for: (a) timeline/script generation from a text idea (`REQ-PROD-04`), (b) caption/hashtag/bio generation (`REQ-PROD-06`). | Brainstorming decision, 2026-12-03 |
| `REQ-TECH-03` | TTS engine for voiceover generation (e.g. ElevenLabs or OpenAI TTS). | Brainstorming decision, 2026-12-03 |
| `REQ-TECH-06` | Stripe Checkout integration capable of taking one real charge, per `A3`'s resolution. | `A3` |
| `REQ-TECH-07` | Web app: Next.js (frontend + API routes), team's default stack choice. | Brainstorming decision, 2026-12-03 |
| `REQ-TECH-08` | Budget cap (`REQ-PROD-08`) is enforced server-side, tracked per channel, and checked before each AI operation that incurs real cost (LLM calls, TTS, video assembly if it uses paid compute). | Brainstorming decision, 2026-12-03 |
| `REQ-TECH-09` | The app is deployed on **Vercel** at a public HTTPS URL that the customer (`REQ-AUD-02`) can use on the day, not only on a developer's machine. | Decision, 2026-12-03 — chosen over a long-running server host and Vercel+Neon+Blob |
| `REQ-TECH-10` | **Supabase** provides the Postgres database (all app data, including the credit ledger and reservations, so `REQ-PROD-45`'s atomicity comes from database transactions) and Auth (the magic link in `REQ-PROD-38`). | Decision, 2026-12-03 |
| `REQ-TECH-11` | Rendered videos are stored in **Supabase Storage**, readable only by their owning creator (`REQ-PROD-40`) — and by the posting provider, in whatever way `A2`'s resolution requires. | Decision, 2026-12-03 |
| `REQ-TECH-12` | Render pipeline: headless Chrome renders the agent's three.js scene frame by frame and ffmpeg encodes it with the voiceover into the final video — built in-house, not an all-in-one video-gen API. | Decision, 2026-12-03 — replaces `REQ-TECH-05`; `docs/design/video-service.md` §2 |
| `REQ-TECH-13` | Generation runs in **one sandboxed container per job**, holding the style's engine and short guide, on the worker host resolved in `A4` — not inside a Vercel function. Sandboxed because the agent writes and runs code: a job's container cannot reach other jobs' files or app secrets beyond what that job needs. | Decision, 2026-12-03 — `docs/design/video-service.md` §2 |
| `REQ-TECH-14` | The agent is a Claude model working against the style's engine (`A5`) and its short guide — not the long rule set — writing and running scene code inside the job's container. | Decision, 2026-12-03 — `docs/design/video-service.md` §1 ("the long rule set made quality worse") |

> **Resolved in v1.2:** rendering no longer runs inside a Vercel function — it runs in the
> per-job worker container (`REQ-TECH-13`). Vercel's limits now matter only for the web app's own
> routes. Which service hosts the workers is open assumption `A4`.

---

## 6. Build and delivery constraints

- One-day build window: Saturday 2026-12-05.
- The end-to-end loop (`REQ-PROD-01`–`09`) must produce at least one real rendered video that
  actually posts (or convincingly demos posting) via the connected account.
- One real Stripe charge (`REQ-MON-03`) from the customer in `REQ-AUD-02` must be closed before
  end of day — this is the commercial-anchor pass condition, not optional polish.
- `A2` and `A3` must each be decided by Saturday morning, before touching their dependent
  `REQ-TECH` rows — don't let indecision stall the independent parts of the build (generation
  pipeline, timeline-review UI, budget-cap logic).

---

## 7. Definition of done

### 7.1 Checked automatically

Run `node tools/check-rtm.js`. Every `REQ-ID` below must have a row in `docs/RTM.md` pointing
at a real test, and — per `docs/ORCHESTRATION.md`'s Verifier role — that test must actually be
re-run and confirmed passing, not just reported as passing.

### 7.2 Checked by hand — a script cannot judge these

- [ ] The demo is genuinely compelling to someone outside the team
- [ ] The generated video is good enough that the real customer would actually want to post it
- [ ] The real customer in `REQ-AUD-02` actually paid (`REQ-MON-03`)
- [ ] Every third-party claim this document rests on (Ayrshare's approval model, rate limits,
  pricing; any other API's behavior) is checked against a file in `docs/evidence/`, not assumed

---

## 8. Evidence pipeline

| ID | Requirement |
|---|---|
| `REQ-EVID-01` | Every market/competitor/third-party-API claim in this document traces to a note in `docs/evidence/` with a URL and retrieval date. |

---

## 9. Rejected requirements

| Requirement | Reason | Date |
|---|---|---|
| Trend-remix as the core input: creator shares/uploads a trending TikTok clip, AI extracts its format and clones it with the creator's brand | Superseded by the broader "channel farm, idea-to-video" vision the user described directly — the final product takes a plain text idea (`REQ-PROD-03`), not a reference video. Scraping the link server-side was separately rejected below even before the supersession, on ToS/feasibility grounds. May return as a Future idea-input *option* (§4.2), not as Day-1's only input method. | 2026-12-03 |
| Scraping a shared TikTok/Instagram link server-side to extract trend structure | TikTok's official API doesn't return video content/transcripts for an arbitrary public link; a scraper is ToS grey-area and not something to build a sellable product's core mechanic on in one day. | 2026-12-03 |
| Personal face/voice-clone avatar as the Day-1 personalization mode | Conflicts with the "faceless channel farm" wedge chosen for Day-1 (`REQ-AUD-03`); doubles the generation pipeline needed in one day. Moved to Future (§4.2), not deleted. | 2026-12-03 |
| `REQ-PROD-22` | Was: generation produces a voiceover, stock B-roll clips, and text-hook overlays. Superseded by code-made video (`REQ-PROD-46`). | 2026-12-03 |
| `REQ-PROD-23` | Was: voiceover, B-roll, and overlays assembled into one 9:16 file. Superseded by `REQ-PROD-47`. | 2026-12-03 |
| `REQ-TECH-04` | Was: stock footage source (Pexels/Pixabay). Code-made video needs no stock footage. | 2026-12-03 |
| `REQ-TECH-05` | Was: Remotion/ffmpeg assembly of voiceover + B-roll + overlays. Superseded by the headless-Chrome render pipeline (`REQ-TECH-12`). | 2026-12-03 |
| `REQ-PROD-24` | Was: one automatic retry per failed sub-step, then a failure state. Superseded by save-and-resume with up to 3 attempts per stage (`REQ-PROD-49`, `50`). | 2026-12-03 |

---

## 10. Source documents

- `docs/evidence/` — competitor research, Ayrshare capability/pricing research, customer
  conversations

---

## 11. Tooling

- `docs/RTM.md` — Requirements Traceability Matrix: `REQ-ID` → test → status
- `tools/check-rtm.js` — mechanically verifies every `REQ-ID` in this file has an RTM row

---

## 12. Agent roles and build discipline

Tomorrow's build is executed by agents in the roles defined in `docs/ORCHESTRATION.md`
(Orchestrator, Implementer, Verifier, Source curator). In short: an Implementer's reported pass
is a claim, not a fact — only the Verifier re-running the test and checking cited evidence in
`docs/evidence/` may mark a `REQ-ID` done in `RTM.md`. See that file for the full discipline and
the failure modes it exists to catch (hallucinated third-party behavior, scope creep, drift
between requirements and code, false-positive done-marking).
