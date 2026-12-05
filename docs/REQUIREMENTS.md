# REQUIREMENTS — Single Source of Truth

**Project:** ViralFarm — AI channel-farm operator
**Context:** AccelerateME hackathon, Saturday 2026-12-05. Judged in part on commercial track
record — a real closed sale by end of day, not only a working demo.
**Owner:** Jack Wood
**Status:** v1.2 — frozen 2026-12-03. **v1.3-proposed on branch `yesh/overnight-2026-12-04` (2026-12-04): §5.1 added, not yet confirmed by Yesh and Jack — see `docs/DECISIONS-PENDING.md`.** **v1.4-proposed on the same branch (2026-12-04): §3.1.5 (credits as a balance, deducted as spent), §3.1.6 (a video project as one open loop), `REQ-MON-12` to `14`, §5.2 (the model gateway) and §5.3 (saving, storage, resuming) added from Yesh's decisions as the designer of the back end; not additive (§3.1.5 and §3.1.6 name the rows they replace); not built.**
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
| `REQ-PROD-38` | Creator signs in with **email and password, or with Google**, both through Supabase's sign-in service; no password is stored or checked by our own code. The first sign-in with a new email or Google account creates the creator account. The sign-in page shows both from the start; while Google is not yet set up for the project (`docs/setup/google-sign-in.md`) its button says so plainly and email sign-in is unaffected, and once it is set up the button works with no change of code. Every project, video, credit balance, connected social account and paid plan belongs to exactly one creator account. **A creator whose email is not yet confirmed can sign in but cannot start or continue any work**: the back end refuses it with a plain note and a way to send the confirmation again (`DECISIONS-PENDING` 115). | — | Decision, 2026-12-05 (Yesh) — `DECISIONS-PENDING` 95. v1.4-proposed, side branch: "email plus password plus sign in with Google ... it's just easy for people". Amended from the 2026-12-03 decision (an email magic link only), whose reasons were the Google consent screen and the work of passwords; Supabase's service does both, and its free plan sends only a few emails an hour, which a link per sign-in would exhaust |
| `REQ-PROD-39` | A signed-out visitor requesting any app page is sent to sign-in, and any API route returns an unauthenticated error with no data. Exceptions: the sign-in and sign-up pages, the sign-in service's callback, the password-reset page, and the payment provider's webhook (which proves itself by its signature, `REQ-MON-*`). | `REQ-PROD-38` | Decision, 2026-12-03; exceptions amended 2026-12-05 with `REQ-PROD-38` |
| `REQ-PROD-40` | A creator can read or change only their own data. A request for another creator's channel, video, or plan by ID is refused server-side; ownership is taken from the signed-in session, never from a client-supplied ID. | `REQ-PROD-38` | Decision, 2026-12-03 |
| `REQ-PROD-41` | A creator who forgot their password can ask for a reset link by email; an expired or already-used reset or confirmation link is rejected with a clear message and a way to request a new one. Whether an account exists for an email is not revealed by sign-in, sign-up or reset. A wrong password gives one plain message; repeated attempts are slowed by the sign-in service. | `REQ-PROD-38` | Decision, 2026-12-03 (expired links), amended 2026-12-05 with `REQ-PROD-38`: was about magic links |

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

### 3.1.5 Credits as a balance, deducted as spent

Added v1.4-proposed, 2026-12-04, on the side branch `yesh/overnight-2026-12-04`, from Yesh's
decisions as the designer of the back end (`docs/DECISIONS-PENDING.md` 69 to 76). **Not
additive: where a row here disagrees with an earlier row, the row here is the requirement.** The
earlier rows it replaces are `REQ-PROD-42`, `43`, `44`, `45`, `48`, `51`, `52`, `53`, the
release-on-failure clause of `REQ-PROD-50`, the per-channel and autopilot caps of `REQ-PROD-02`,
`08`, `14`, `17`, `21`, `31`, `32`, `34`, `REQ-MON-11`'s division into caps, and in §5.1 the
reservation rows `REQ-TECH-15` to `30`, `53` and `55`. Those rows stay in place, unedited, until
the code built to them is retired; each then moves to §9 with this section as the reason. Nothing
here is built yet.

| ID | Requirement | Refines | Source |
|---|---|---|---|
| `REQ-PROD-57` | Each creator has **one credit balance**. Every paid step of that creator's work, on any channel and in the manual or the autopilot flow, is paid from it. There is no cap per channel and no separate autopilot cap. | `REQ-PROD-08` | Decision, 2026-12-04 (Yesh) — `DECISIONS-PENDING` 71. The per-channel caps lost for V1: more to build and to explain; the cost is that a creator cannot yet limit one channel's spending |
| `REQ-PROD-58` | **ViralFarm absorbs no provider cost.** Whenever a provider is paid for a creator's work, that creator's balance is deducted: every model call, including the screening of each thing the creator sends and including an idea that is then refused; the voice; the renderer's running time; and work that is lost to a crash on ViralFarm's side and done again. There are no reservations: nothing is held in advance and nothing is released or returned at the end of the work, except as `REQ-PROD-61` and `REQ-PROD-64` say. | `REQ-PROD-57` | Decision, 2026-12-04 (Yesh) — `DECISIONS-PENDING` 69, 70, 72, 73. Worst-case reservations per stage lost: harder to explain and to build on. Not charging work lost to our own fault lost: it needs logic that decides what "our fault" is |
| `REQ-PROD-59` | The balance and every entry on it are **exact**: held to a millionth of a credit, with no rounding up to a whole credit when something is charged. Credits are rounded only where they are shown to the creator. | `REQ-PROD-57` | Decision, 2026-12-04 (Yesh) — `DECISIONS-PENDING` 74. Rounding each charge up to a whole credit lost: with a deduction per model call, many under a cent, it would charge several times what the provider was paid |
| `REQ-PROD-60` | What is deducted for a paid step is its provider cost in dollars, converted to credits at **one setting: the provider cost one credit covers** (`CREDIT_COVERS_USD_MICROS`). What a credit costs the creator is set separately, by the plan and by the price of extra credits (`REQ-MON-12`, `13`). Both can be changed at any time without a code change. Every entry on a balance records the provider cost in dollars, the credits deducted and the rate used, so that margin can be read per video and per creator and a change of rate alters no past entry. | `REQ-PROD-57` | Decision, 2026-12-04 (Yesh) — `DECISIONS-PENDING` 75. One credit as one cent of provider cost with no markup (`REQ-PROD-43`) lost: margin was then only the plan's price less the allowance's cost |
| `REQ-PROD-61` | **Each kind of cost is deducted at a fixed moment.** A model call: when its reply has been read, at the cost of the tokens the provider reports for it (`REQ-TECH-70`). The voice: before the call, at the price of the text to be spoken; if the provider fails, ViralFarm's tool tries again itself up to `VOICE_RETRIES` times, and only if every try fails is the deduction returned and the agent told. The renderer: a block of `RENDER_BLOCK_SECONDS` of running time is deducted before the block starts, each time one starts; unused time in a block is not returned. | `REQ-PROD-58` | Decision, 2026-12-04 (Yesh) — `DECISIONS-PENDING` 70. The values of `VOICE_RETRIES` and `RENDER_BLOCK_SECONDS` are open |
| `REQ-PROD-62` | **Work stops at zero.** A step whose price is known beforehand (the voice, a renderer block) is not started unless the balance covers it. A model call is not sent when the balance is zero or below (`REQ-TECH-71`). Because a model call's cost is known only from its reply, a call already sent may take the balance below zero; the creator is then in **deficit**, by no more than the calls that were in flight, and the next credits the creator receives fill the deficit first. | `REQ-PROD-58` | Decision, 2026-12-04 (Yesh) — `DECISIONS-PENDING` 70, 76: stop at zero as ElevenLabs does (`docs/evidence/elevenlabs-credits.md`, section 5) wherever the cost is known first; a slight deficit only where it cannot be |
| `REQ-PROD-63` | **Running out of credits is a pause, not a failure.** The work's state is saved, the creator is told the balance has run out and is asked whether to add credits; what was spent stays spent; no video is produced by the pause. When the balance is above zero again the work can go on from the saved state. | `REQ-PROD-58` | Decision, 2026-12-04 (Yesh) — `DECISIONS-PENDING` 69. Treating a limit reached as a failed stage whose spend is released (`REQ-PROD-48`, `50`, `44` read together) lost: most of a video's work could be had for nothing |
| `REQ-PROD-64` | **The team can give credits back by hand.** A refund is its own entry on the creator's balance, recording who gave it and why. Every crash of a worker during a creator's work is reported to the team automatically, with the provider cost that creator was charged for the work that was lost. | `REQ-PROD-58` | Decision, 2026-12-04 (Yesh) — `DECISIONS-PENDING` 72 |

### 3.1.6 A video project: one conversation, an open loop

Added v1.4-proposed, 2026-12-04, on the side branch, from Yesh's decisions as the designer of the
back end (`docs/DECISIONS-PENDING.md` 68, 69, 78). **Not additive: where a row here disagrees
with an earlier row, the row here is the requirement.** The earlier rows it replaces are
`REQ-PROD-49` (the fixed list of stages), `REQ-PROD-50` (three attempts a stage), `REQ-PROD-54`
(a revision as a new job), `REQ-PROD-55` as a separate stage, the rule in `REQ-PROD-04` and
`REQ-PROD-18` to `20` that a timeline must be approved before a video is made, and in §5.1
`REQ-TECH-45` to `51`. Those rows stay in place, unedited, until the code built to them is
retired. Which reviews a creator is offered and how the screens look are left open on purpose,
to be tuned from use. Nothing here is built yet.

| ID | Requirement | Refines | Source |
|---|---|---|---|
| `REQ-PROD-65` | A video is made in a **project**, and a project is one loop repeated any number of times: the creator sends something; the agent works, credits going down as it does (`REQ-PROD-58`); the agent stops and shows something. What the creator sends is an idea, an answer to the agent's question, notes, or marks on a video (`REQ-PROD-67`), with reference pictures if they wish. What the agent shows is a question, an intermediate result (a written plan of the video, for one) or a video. The back end knows only this loop: a clarifying question, a plan before the video and a change to a finished video are the same thing to it. | `REQ-PROD-05` | Decision, 2026-12-04 (Yesh) — `DECISIONS-PENDING` 78. A fixed order of stages with one approval after the timeline (`REQ-PROD-49`) lost: every new kind of review would need a change to the back end |
| `REQ-PROD-66` | A project has **one agent conversation**, carried across every turn of the loop, so that a fix or a change starts from what the agent already knows. With each thing they send, the creator says what they want back: the full video, or an intermediate result first. The steps a video is built by (plan, script, scenes, checking the result against the style's guide) are the agent's method, given in its instructions; the back end neither enforces their order nor accounts for them separately. | `REQ-PROD-65` | Decision, 2026-12-04 (Yesh) — `DECISIONS-PENDING` 68, 78: stages are wanted "so a user's video is built with some structure using a good methodology", not as units of accounting. A fresh conversation per stage lost: a revision or a fix starts cold |
| `REQ-PROD-67` | On a video the creator can **mark frames**: a time in the video, whether it is good or not, optionally a region drawn on the picture, a note and a reference picture. The marks reach the agent as the creator made them, with the frames they refer to. | `REQ-PROD-65` | Decision, 2026-12-04 (Yesh) — `DECISIONS-PENDING` 78. Replaces `REQ-PROD-54`'s revision "as text" |
| `REQ-PROD-68` | Everything a creator sends is **screened** before it reaches the agent, by one cheap model call, charged like any other (`REQ-PROD-58`). Screening refuses harmful content only. Brands, films and other named things are allowed. What is refused never reaches the agent, and the creator sees why. | `REQ-PROD-16` | Decision, 2026-12-04 (Yesh) — `DECISIONS-PENDING` 69, 73: the videos are code-made parody, and brands may make content about themselves |
| `REQ-PROD-69` | **What is kept for a project**, and nothing else: the video's code, every version of it; the latest video file only; the voice audio; the conversation's record; and the creator's reference pictures, each reduced to at most `REFERENCE_MAX_PIXELS` on arrival and at most `REFERENCE_MAX_COUNT` a project. An earlier video file is not kept: an earlier version can be made again from its code, at the price of a render. | `REQ-TECH-11` | Decision, 2026-12-04 (Yesh) — `DECISIONS-PENDING` 78: "just the code and the latest version of the video"; stored files cost money. The two reference limits have no value yet |
| `REQ-PROD-70` | **The agent is told when credits are low.** Each reply from one of ViralFarm's tools carries the creator's balance at that moment and what the step cost. When the balance is below `LOW_CREDITS_THRESHOLD` (a setting; its value is open) the reply also tells the agent that the creator is close to running out and that it should stop quickly; the agent's instructions say how to stop well: save, start nothing new, and show what it has. This only informs the agent: what stops the work at zero is `REQ-PROD-62`. | `REQ-PROD-63` | Decision, 2026-12-04 (Yesh) — `DECISIONS-PENDING` 79. The SDK's `taskBudget` option (`docs/evidence/agent-sdk.md`, section 2) lost: it is one fixed figure in tokens, and the limit here is a credit balance that other projects, the voice, the renderer and a purchase all move |
| `REQ-PROD-71` | **Checks on a video report to the agent; only technical faults stop a video.** What could be meant by the creator is measured and told to the agent, with where and how much, and the agent, which knows what the creator asked for, decides whether to fix it or leave it, and may look at frames itself to judge: bands at the edges of the picture, a stretch where the picture is still, a subject out of the frame, missing hook text, a cut where none was declared. A video is refused only for what no creator wants: a file that does not play, the wrong size or length, no sound, or frames that do not depend on time alone (`REQ-TECH-33`). The agent cannot overrule those. | `REQ-PROD-55` | Decision, 2026-12-04 (Yesh) — `DECISIONS-PENDING` 81. Every check as a gate (`REQ-PROD-55`, `REQ-TECH-56` as built) lost: a creator may want bars or a still scene, and the check cannot know; it also made a video depend on thresholds measured on one machine |
| `REQ-PROD-72` | **The agent can run commands on the project's files.** Besides writing files and rendering, the agent has a tool that runs a command (for example ffmpeg, or a script it wrote) on the project's files and returns what the command printed, so that it can cut and analyse audio, pull and look at frames, analyse a video and write its own checks. What a command produces is working material: only what `REQ-PROD-69` names is kept. The time the commands' container runs is charged to the creator's credits as it is used (`REQ-PROD-61`), and each tool reply carries the balance (`REQ-PROD-70`). | `REQ-PROD-71` | Decision, 2026-12-05 (Yesh) — `DECISIONS-PENDING` 86. v1.4-proposed. The price of a second of that container has no value yet |

### 3.1.7 The creator's web app (preliminary)

Added v1.4-proposed, 2026-12-05, on the side branch (Yesh: "a very preliminary UI which can be
improved later"). It is the smallest app through which a creator can use what §3.1.5 and §3.1.6
describe: plain, correct and complete in function; its look is not judged here. Posting to social
accounts is designed for and not built (`DECISIONS-PENDING` 91). **Nothing here is built.**

| ID | Requirement | Refines | Source |
|---|---|---|---|
| `REQ-PROD-73` | **Projects.** A signed-in creator sees a list of their projects with each one's state (working, waiting for them, paused for credits, stopped by a fault, has a video) and can start a new one by describing a video, optionally attaching reference pictures within the limits of `REQ-PROD-69`, and choosing to see a plan first or go straight to a video. | `REQ-PROD-65`, `REQ-PROD-66` | Decision, 2026-12-05 (Yesh) — the preliminary app |
| `REQ-PROD-74` | **The conversation.** Opening a project shows what the creator sent and what the agent showed, in order: questions, plans, videos with their summaries, and while the agent works, that it is working and what step it is on (not its private reasoning), updated without reloading the page. The creator can answer, ask for a change, or stop the work; a message sent while the agent works is refused with a plain note that the agent is busy, and nothing is charged for it; to change course the creator stops the work first and then sends. | `REQ-PROD-65`, `REQ-PROD-66` | As above. Decision, 2026-12-05 (Yesh) — `DECISIONS-PENDING` 96: refuse for now; keeping such a message for when the agent next stops is Future (§4.2) |
| `REQ-PROD-75` | **The video.** The latest video plays in the page and can be downloaded, through a link signed only for its owner, after checking the project is theirs, that works for a short time; whoever holds the link may use it while it works (`REQ-TECH-90`). An earlier version is listed with the offer to make it again at the price of a render (`REQ-PROD-69`). | `REQ-PROD-69` | As above |
| `REQ-PROD-76` | **Credits and paying.** Every page shows the creator's credit balance. One page shows the plan and its renewal date, the plan and bought credits with their expiry (`REQ-MON-14`), and what was spent on each project by kind; it has the buttons that open the payment provider's hosted pages to subscribe, to buy credits and to manage or cancel (`DECISIONS-PENDING` 92). After paying, the creator returns to the app and sees the new balance once the provider's notice has arrived, without reloading. | `REQ-PROD-59`, `REQ-PROD-60`, `REQ-MON-*` | As above; `DECISIONS-PENDING` 92 |
| `REQ-PROD-77` | **Nothing the creator must not see.** A project paused for credits says so, with what it needs and the button to add credits, and goes on by itself when they arrive (`REQ-PROD-63`); a fault shows a plain message, what was returned to them and that the team was told (`REQ-PROD-68`); no page, response or error ever shows a provider's cost, our margin, a key, another creator's data, or the agent's internal files. | `REQ-PROD-63`, `REQ-PROD-68`, `REQ-PROD-40` | As above |
| `REQ-PROD-78` | **Deleting a project marks it as deleted.** A creator can delete a project of theirs after confirming. Work in progress on it is stopped first; nothing already charged is returned. From then on the project is not listed, cannot be opened, sent to, re-made or linked, by its creator or anyone else through the app: every read and every signed link refuses it as if it did not exist. Its files, conversation, code versions and records of charges are all KEPT for now; nothing is removed from storage or the database. **Removing for good exists as a switch**: with `PROJECT_DELETE_REMOVES_CONTENT` on (off by default), deleting also removes the project's files from storage and its conversation and code versions from the database, keeping only the records of what was charged, without the project's content; a job can do the same later for projects already marked. While the switch is off, stored files of deleted projects go on costing storage. Deleting a whole account is the team's action for now. | `REQ-PROD-69`, `REQ-TECH-90` | Decision, 2026-12-05 (Yesh) — `DECISIONS-PENDING` 97: "it's best now to just mark it as deleted as opposed to deleting the files ... I don't want to cause problems"; and 101: "functionality should exist ... a flip of the switch to turn on proper deleting". v1.4-proposed; not built |
| `REQ-PROD-79` | **The team can see what it needs to decide a refund, and give one.** For any creator, a person on the team can see, in one place: the balance and every entry on it (grants, purchases, charges by kind, expiries, refunds) in order; each project with what it spent by kind; every alert raised about that creator (a crash, a render or command container stopped by the host, a voice attempt of unknown outcome, a duplicate subscription, a failed renewal, a dispute) with what it cost the creator; the payments and plan state; and for each charge, the provider's cost beside it. It also shows the log lines of that creator's projects (what each turn did, each tool used with its duration and outcome, each error) without the content of the creator's films or the agent's reasoning unless the person asks for one project's detail. From there the person can give credits back, stating a reason, as its own entry on the balance (`REQ-PROD-64`), and the alert is marked as dealt with, by whom. Only people the team has named can open it; no creator can. | `REQ-PROD-64`, `REQ-PROD-68` | Decision, 2026-12-05 (Yesh) — `DECISIONS-PENDING` 100: "us as an admin, we need to have a clear ability to see all the needed data and refund users based on the data and insights". v1.4-proposed; the data and the refund entry exist in `lib/credits`, no page does |
| `REQ-PROD-80` | **A voice attempt whose outcome is unknown is charged, logged, and not repeated by itself.** When a request to the voice provider may have been billed but no answer was received (the connection dropped, a time limit passed, our process died), the creator's charge for that attempt stays, the team is alerted with the creator, the project and the amount (`REQ-PROD-79`), and the tool does not try again on its own: the agent is told the voice was not made and may ask again, which is a new charge. Giving the credits back is the team's decision, by hand. | `REQ-PROD-61`, `REQ-PROD-58` | Decision, 2026-12-05 (Yesh) — `DECISIONS-PENDING` 98, 99: "We should definitely log that"; "After one, I think charge, and then we can always refund". The "not repeated by itself" is the Orchestrator's reading of "after one"; today the tool retries up to `VOICE_RETRIES` times with a charge each. v1.4-proposed; not built |
| `REQ-PROD-81` | **The agent can report a problem to the team.** The agent has a tool with which it tells the team, in its own words, that something is wrong that it cannot put right itself (a tool of ours that keeps failing, a result that makes no sense, instructions it cannot follow, something in the creator's material it should not act on). A report is an alert naming the creator and the project, with the agent's text bounded in length and treated as untrusted text wherever it is shown; it costs the creator nothing beyond the model request that made it; it does not end the turn; at most `AGENT_REPORTS_PER_TURN` are accepted in one turn. The agent's instructions say when to use it. The team sees reports with the creator's other alerts (`REQ-PROD-79`). | `REQ-PROD-68`, `REQ-PROD-79` | Decision, 2026-12-05 (Yesh) — `DECISIONS-PENDING` 107. v1.4-proposed; not built |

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
| `REQ-MON-12` | A plan gives its creator `PLAN_MONTHLY_CREDITS` credits at the start of each billing month, added to the balance of `REQ-PROD-57`; without a plan the creator has `FREE_TIER_CREDITS`. How many credits a dollar of the plan's price buys is one setting (`CREDITS_PER_USD`, 1,000 until a real video's cost is measured), separate from what a credit covers (`REQ-PROD-60`). Added v1.4-proposed; replaces `REQ-MON-11`'s division of the allowance into caps. | `REQ-MON-11` | Decision, 2026-12-04 (Yesh) — `DECISIONS-PENDING` 75, 76. A small unit, as ElevenLabs uses (`docs/evidence/elevenlabs-credits.md`, section 2), so that prices are whole numbers of credits |
| `REQ-MON-13` | A creator on a paid plan can **buy extra credits** at any time, at a price per credit that is a setting. Bought credits are added to the same balance and fill a deficit first (`REQ-PROD-62`). Added v1.4-proposed; moves credit top-ups from Future (§4.2) into scope. | `REQ-MON-12` | Decision, 2026-12-04 (Yesh) — `DECISIONS-PENDING` 76: "Plan rate plus you can also buy credits as an extra". Without it the answer to "spend more?" (`REQ-PROD-63`) could only be to wait for next month |
| `REQ-MON-14` | On a paid plan, credits a creator has not used at the end of a billing month **carry over**, up to a cap (`ROLLOVER_CAP_CREDITS`, a setting; its value is open). **How the cap is applied:** when a billing month starts (the plan's payment arrives), the plan credits the creator holds at that moment are trimmed to the cap and then the new month's plan credits are added, as one operation that is safe to repeat; nothing is computed as of a past date, so a start that runs late or twice removes nothing extra. The cap may differ by plan; after a downgrade the lower plan's cap applies (`DECISIONS-PENDING` 84). Credits above the cap, and all unused credits of a creator without a paid plan, do not carry over. **Bought credits (`REQ-MON-13`) are outside this:** they are not counted against the cap and do not expire at the month's turn; each purchase expires `BOUGHT_CREDITS_MONTHS` after it was bought (a setting, default 12). Spending uses plan credits before bought ones. Added v1.4-proposed; bought credits set apart 2026-12-04 (`DECISIONS-PENDING` 82). | `REQ-MON-12` | Decision, 2026-12-04 (Yesh) — `DECISIONS-PENDING` 76. No rollover (`REQ-PROD-42`) lost; ElevenLabs caps its rollover likewise (`docs/evidence/elevenlabs-credits.md`, section 1) |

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
  fixed allowance (`REQ-MON-11`). **v1.4-proposed, 2026-12-04: both moved into scope by Yesh (`REQ-PROD-60`,
  `REQ-MON-13`); this entry stands only until those rows are confirmed.**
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

### 5.1 Granular breakdown

Added v1.3-proposed, 2026-12-04, on the side branch `yesh/overnight-2026-12-04`: `REQ-TECH-08`,
`12` and `13` broken into testable rows. **Every row here is a proposal until Yesh and Jack
confirm it**; each product choice made without them is listed in `docs/DECISIONS-PENDING.md`
with the alternatives and why they lost. Additive only: no existing row's wording changed.

#### Budget ledger (`REQ-TECH-08`)

| ID | Requirement | Refines | Source |
|---|---|---|---|
| `REQ-TECH-15` | Each channel has exactly two **cap records**, one of kind `manual` and one of kind `autopilot`, each holding a whole number of credits (0 or more; autopilot's is 0 until set). Every reservation and every ledger entry names exactly one cap record. No operation can draw on both, and neither cap's remaining budget is ever computed from the other's entries. | `REQ-TECH-08` | Derived, 2026-12-04 — the data shape `REQ-PROD-34`'s separation needs; `HANDOFF.md` listed "how manual and autopilot caps stay separate in the data" as open |
| `REQ-TECH-16` | The ledger is **append-only**: an entry is never updated or deleted, and the database itself refuses both. Recorded spend that must be taken back (`REQ-PROD-50`, `52`) is taken back by a new entry of the opposite sign that names the entry it offsets. | `REQ-TECH-08` | Proposed overnight, 2026-12-04 — pending Yesh/Jack. Chosen over a mutable `spent` counter per cap (cannot be audited, and a bug overwrites history) |
| `REQ-TECH-17` | A ledger entry holds: the cap record, the creator and channel, the job and stage it belongs to (empty for an operation outside a job), an **operation key**, the kind (`spend` or `release`), the credits (whole, positive for spend, negative for release), the actual provider cost in millionths of a dollar, the budget period it counts in, and when it was written. | `REQ-TECH-08` | Proposed overnight, 2026-12-04 — pending Yesh/Jack. `HANDOFF.md` listed "what a ledger entry contains" as open |
| `REQ-TECH-18` | A reservation holds: the cap record, the budget period, the credits reserved, its operation key, the job and stage, its state (`open`, `settled`, `released`), and when it was opened and closed. Remaining budget for a cap in a period = cap − (the sum of that period's ledger entries for the cap + the sum of its `open` reservations for that period). | `REQ-PROD-44` | Derived, 2026-12-04 — `REQ-PROD-44`'s own formula, with the record it needs |
| `REQ-TECH-19` | Reserving is one atomic database operation that checks remaining budget and either records the reservation or refuses with the shortfall in credits. Two reservations on one cap can never both be granted from budget only one fits. | `REQ-PROD-45` | Derived, 2026-12-04 — how `REQ-TECH-10` says atomicity is obtained |
| `REQ-TECH-20` | Credits are whole numbers. A cost is converted with integer arithmetic on millionths of a dollar: credits = the cost divided by `CREDIT_USD_MICROS` (10,000, that is $0.01), rounded **up**. No floating-point value is stored or compared anywhere in the ledger. | `REQ-PROD-43` | Derived, 2026-12-04 — `REQ-PROD-43`'s rounding rule made exact |
| `REQ-TECH-21` | Settling a reservation writes one `spend` entry for the actual cost and marks the reservation `settled`, in one transaction. If the actual cost is more than was reserved, the entry is written for the reserved amount only, the excess is ViralFarm's cost, and the team is alerted: recorded spend never exceeds what was reserved, so never exceeds the cap. | `REQ-PROD-44` | Proposed overnight, 2026-12-04 — pending Yesh/Jack. Chosen over recording the true amount (could breach `REQ-PROD-08`'s "never exceeds") and over failing the operation after it has already run and been paid for |
| `REQ-TECH-22` | An **operation key** is unique in reservations and unique among `spend` entries. Reserving, settling or releasing twice with the same key changes nothing the second time and returns the first outcome. This is what makes a stage that is delivered or run twice charge the cap once (`REQ-PROD-51`). | `REQ-PROD-51` | Derived, 2026-12-04 |
| `REQ-TECH-23` | A stage's reservation belongs to the **job and stage**, not to a worker or an attempt: it stays open across that stage's attempts, and only the attempt that finishes the stage is settled against it. The provider cost of a failed or abandoned attempt is never written to the ledger. | `REQ-PROD-51` | Derived, 2026-12-04 — "a rerun after a crash or a failed attempt is ViralFarm's cost" |
| `REQ-TECH-24` | **Every** provider call's actual cost, whoever bears it, is written to a separate internal cost log (the job, stage, attempt, provider, units used, cost in millionths of a dollar, and how much of it was charged to a cap and how much was borne by ViralFarm: a cost above its reservation is charged up to the reservation and the excess is ViralFarm's, `REQ-TECH-21`). Screening (`REQ-PROD-53`), failed attempts and reruns appear only there. | `REQ-TECH-08` | Proposed overnight, 2026-12-04 — pending Yesh/Jack. Not asked for by v1.2, but without it ViralFarm cannot see what failures and screening cost it, and `REQ-MON-11`'s two config values "must be set from one real measured job's cost". Amended 2026-12-04 after the phase-3 Verifier's F1: "charged or borne" could not say "partly", so the reports showed an excess as charged |
| `REQ-TECH-25` | When a job fails for good (`REQ-PROD-50`) or is refused (`REQ-PROD-52`), one transaction releases every `open` reservation of the job and writes a `release` entry offsetting every `spend` entry of the job. After it, the job contributes zero to the cap's recorded spend. | `REQ-PROD-50` | Derived, 2026-12-04 |
| `REQ-TECH-26` | No reservation stays open forever. A reservation is released when its job reaches an end state; and any reservation still `open` after `RESERVATION_MAX_AGE` (one config constant) is released and its job failed, as a backstop for a job that is stuck. A reservation outside a job (for example the caption call) is released if not settled within `OPERATION_TIMEOUT`. The backstop never undoes a job that has finished, and a fault in releasing one job does not stop the others being released. | `REQ-TECH-08` | Proposed overnight, 2026-12-04 — pending Yesh/Jack. `HANDOFF.md`: "what happens to a reservation left open by a crashed worker (it must not lock budget forever, and it must fit `REQ-PROD-49`'s resume)". A crashed worker alone does not release anything, because the job is still alive and resumes; chosen over a per-worker lease on the reservation (would release budget mid-job and let another operation take it) |
| `REQ-TECH-27` | A reservation counts in the budget period (calendar month, UTC) in which it was **opened**, and its settlement is recorded in that same period, even if the operation finishes after the month has turned. | `REQ-PROD-42` | Proposed overnight, 2026-12-04 — pending Yesh/Jack. Chosen over counting in the month of settlement (budget checked against one month and spent from another, so a cap could be exceeded) |
| `REQ-TECH-28` | Spend-vs-cap (`REQ-PROD-32`) is read from the ledger and the open reservations at the moment of asking, and reports, per cap: the cap, recorded spend this period, the amount currently reserved, and what remains. It is correct immediately after any operation, and always equals what the ledger entries and open reservations add up to: if a running total is stored for speed, a check proves it never differs from that sum. | `REQ-PROD-32` | Derived, 2026-12-04 — `HANDOFF.md` listed "how spend-vs-cap is computed" as open |
| `REQ-TECH-29` | Creating or raising a cap is one atomic operation that refuses the change if the sum of all the creator's cap records would then exceed the creator's current allowance (`REQ-MON-11`); two racing changes cannot both be accepted when only one fits. **Lowering a cap is always accepted**, even when the creator's total is already over the allowance (a lapsed plan), and even below what is already spent or reserved this period, which only makes remaining budget zero (`REQ-PROD-14`). | `REQ-MON-11` | Derived, 2026-12-04; amended the same day after the ledger Verifier showed the first wording refused lowering a cap once a plan had lapsed, against `REQ-PROD-14` |
| `REQ-TECH-30` | Only server-side code can write to the ledger, reservations, cap records or the cost log. A request made with a creator's own session cannot insert, change or delete a row in any of them, and can read only its own. | `REQ-TECH-08` | Derived, 2026-12-04 — "enforced server-side"; `REQ-PROD-40` |

#### Render pipeline (`REQ-TECH-12`)

| ID | Requirement | Refines | Source |
|---|---|---|---|
| `REQ-TECH-31` | The final video is one MP4 file: H.264 video at **1080 × 1920**, **30 frames a second**, `yuv420p`, AAC audio, written so that it starts playing before it has fully downloaded. Its length is between `MIN_VIDEO_SECONDS` and `MAX_VIDEO_SECONDS` (config constants). The platforms' own upload limits must be checked against an evidence file before these two constants are relied on. | `REQ-TECH-12` | Proposed overnight, 2026-12-04 — pending Yesh/Jack. Size and frame rate are those of the films the engine was written for |
| `REQ-TECH-32` | The render step is a command: given a film's folder, a first frame, a frame count, a scale and a frame rate, it writes one video segment holding **exactly** that many frames. It draws frame `n` at time `n ÷ frame rate` and nothing else. | `REQ-TECH-12` | Derived, 2026-12-04 — `docs/design/video-service.md` §2; `docs/research/render-benchmark-2026-12-04.md` |
| `REQ-TECH-33` | A frame depends only on its time. The same frame drawn first by a fresh browser and drawn after other frames is identical, pixel for pixel; a film for which this is not true fails the render. | `REQ-TECH-12` | Derived, 2026-12-04 — the benchmark found a film element that broke this; chunked rendering and resuming both rest on it |
| `REQ-TECH-34` | A film may be rendered in several chunks, by one worker or many. The joined result has the same frames, in the same order and number, as the film rendered in one piece. Segments are joined without being encoded again. | `REQ-TECH-12` | Proposed overnight, 2026-12-04 — pending Yesh/Jack. Chosen over one long render (a crash loses everything; cannot be spread over machines) |
| `REQ-TECH-35` | The voiceover and any sound are mixed into **one** audio track, encoded once, and attached when the segments are joined. The audio is never cut into chunks. The video's and the audio's lengths differ by no more than one frame. | `REQ-PROD-47` | Derived, 2026-12-04 |
| `REQ-TECH-36` | Every segment records which renderer drew it (the browser's own report of its graphics renderer) and the worker image it ran in. Joining segments that do not all match is refused: one film is drawn on one kind of machine. | `REQ-TECH-12` | Derived, 2026-12-04 — the benchmark measured visible pixel differences between a graphics card and software drawing |
| `REQ-TECH-37` | If the film's page does not become ready within `PAGE_READY_TIMEOUT`, or a frame is not captured within `FRAME_TIMEOUT`, the render fails at once with the page's own error text. It never sits idle and never returns a partial segment as if complete. | `REQ-TECH-12` | Derived, 2026-12-04 — both faults happened in the benchmark |
| `REQ-TECH-38` | While rendering, the film's page can load files only from the job's own folder and the engine; a request to any other address fails the render. | `REQ-TECH-13` | Derived, 2026-12-04 — the scene code is written by an agent |
| `REQ-TECH-39` | A **draft** render uses the same command at `DRAFT_SCALE` and `DRAFT_FPS` (config constants) and is what the check stage (`REQ-PROD-55`) inspects; the final render at full size happens once, after the check passes. | `REQ-TECH-12` | Proposed overnight, 2026-12-04 — pending Yesh/Jack. `HANDOFF.md` asked for "draft vs. final render" to be defined. Chosen over checking at full size (software drawing measured at 6 to 12 s a frame) |
| `REQ-TECH-40` | "In sync" in `REQ-PROD-47` means: for every beat, the first frame of that beat's scene is within `SYNC_TOLERANCE_MS` (config constant, 100 until measured) of the start of that beat's narration, taken from the voiceover's word timings. | `REQ-PROD-47` | Proposed overnight, 2026-12-04 — pending Yesh/Jack. `RTM.md` already tests "within a set tolerance" without one being set |

#### Worker and sandbox (`REQ-TECH-13`) — the rows that do not depend on `A4`

| ID | Requirement | Refines | Source |
|---|---|---|---|
| `REQ-TECH-41` | A job's container starts from the worker image with an empty work folder; the job's saved files are copied in at the start and the changed files copied out at the end of each stage, by the control plane. Nothing else a job wrote survives the container. | `REQ-TECH-13` | Proposed overnight, 2026-12-04 — pending Yesh/Jack. Chosen over giving the container storage credentials limited to its own job (a mistake in that limit exposes every creator; a job could overwrite its own saved stages) |
| `REQ-TECH-42` | The container holds no database password, no storage key and no provider key. Anything paid (the model, the voice) is asked for through the control plane, which holds the keys, checks the job's reservation first, and records the cost. | `REQ-TECH-13` | Derived, 2026-12-04 — `docs/design/video-service.md`, the gateway; `REQ-PROD-31` |
| `REQ-TECH-43` | The container runs with a limit on processor, memory, disk and total time (config constants), as a user without administrator rights, and cannot reach any network address outside an allow-list. | `REQ-TECH-13` | Derived, 2026-12-04 |
| `REQ-TECH-44` | The worker image is built from one file in the repo with every version pinned (the browser, ffmpeg, the engine, fonts), so that every container draws the same pixels. | `REQ-TECH-36` | Derived, 2026-12-04 |

#### Jobs (`REQ-PROD-49`, `50`, `56`)

| ID | Requirement | Refines | Source |
|---|---|---|---|
| `REQ-TECH-45` | A job record holds: its creator, channel and project; whether it is a first generation or a revision; whether it runs in the manual or the autopilot flow (which decides the cap it draws on); its current stage; its state (`queued`, `running`, `waiting_approval`, `done`, `failed`, `refused`); the attempts made at the current stage; who holds it and until when; and, for each finished stage, where its saved result is. A state can change only along a defined set of moves; any other change is refused by the code and by the database, including a change made directly in SQL that skips a stage, skips the approval, or ends a job without its stages' results. A reason shown to the creator never contains a worker's raw error text. | `REQ-PROD-49` | Proposed overnight, 2026-12-04 — pending Yesh/Jack |
| `REQ-TECH-46` | A worker **claims** a job's next stage and holds it on a lease of `LEASE_SECONDS`, which it renews while it works. A lease that is not renewed runs out and the stage can be claimed again. Two workers can never hold the same job at once. | `REQ-PROD-49` | Derived, 2026-12-04 — how "if a worker dies, the job is handed to a fresh worker" is detected |
| `REQ-TECH-47` | Finishing a stage is one transaction: the stage's result is recorded, its reservation settled (`REQ-TECH-21`), and the job moved to its next stage. A worker whose lease has run out cannot finish the stage: its late result is refused and changes nothing about the job or the cap. The provider cost it reports is still written to the cost log as ViralFarm's (`REQ-TECH-24`), at no more than the stage's worst-case cost; a reported figure above that is written at the worst case and an alert carries the figure reported. | `REQ-PROD-49` | Derived, 2026-12-04 — otherwise a slow worker and its replacement could both finish, and finished stages would be redone or charged twice. Amended 2026-12-04 (phase-3 Verifier's F4): a worker that has lost its claim must not be able to write an unbounded cost |
| `REQ-TECH-48` | An attempt is counted when a stage is claimed. A reported failure and a lease that runs out both end the attempt. When the third attempt at a stage ends without finishing it, the job becomes `failed`, `REQ-TECH-25` runs, and an alert record is written. No fourth claim is possible. | `REQ-PROD-50` | Derived, 2026-12-04. How the team is told about the alert record (email, chat) is not decided |
| `REQ-TECH-49` | A queued job can be claimed only while its creator has fewer than `MAX_CONCURRENT_JOBS` jobs `running`. Jobs over the limit stay `queued` and are served oldest first. A job in `waiting_approval` does not count as running. | `REQ-PROD-56` | Derived, 2026-12-04 |
| `REQ-TECH-50` | In the manual flow a job stops in `waiting_approval` after the timeline stage and holds no worker and no lease. The creator's approval (with the edited timeline) makes the next stage claimable; a discard ends the job with only the timeline's spend recorded (`REQ-PROD-20`). In the autopilot flow the job passes straight through. | `REQ-PROD-19` | Derived, 2026-12-04 |
| `REQ-TECH-51` | A model's **refusal** is told apart from a failure: it is not retried, the job becomes `refused`, `REQ-TECH-25` runs, and the reason is stored for the creator to read. | `REQ-PROD-52` | Derived, 2026-12-04 |
| `REQ-TECH-55` | A job whose next stage does not fit the remaining budget **waits for budget**: it holds no worker, no lease and no place among the creator's running jobs, counts no attempt, keeps what its finished stages were charged, and shows the creator the shortfall. It is tried again, with nobody having to act, when its cap is raised and when a new budget period starts. It never waits forever unseen: the creator can end it, which is a discard of what remains and refunds nothing already charged. | `REQ-PROD-21` | Proposed overnight, 2026-12-04 — pending Yesh/Jack. Fills a gap both the jobs Implementer and Verifier reported (`docs/DECISIONS-PENDING.md` 24): the rows named no state for this, and a blocked job stayed blocked for ever. Chosen over failing the job (would refund finished stages, so lowering a cap would get finished work free) |

#### Agent and model calls (`REQ-TECH-02`, `14`)

| ID | Requirement | Refines | Source |
|---|---|---|---|
| `REQ-TECH-52` | The agent is reached through one **runner interface**: given the stage, the job's work folder, the style's guide and the stage's ceilings, it reports usage as it goes and ends with a result, a failure, a refusal or `ceiling_reached`. The real Claude runner and a scripted stand-in (for tests, which must not call a provider) are two implementations of it. | `REQ-TECH-14` | Proposed overnight, 2026-12-04 — pending Yesh/Jack. Keeps tests free and repeatable, and keeps the choice of how the agent is hosted (see `docs/research/agent-runtime-options.md`) out of the rest of the code |
| `REQ-TECH-53` | Each stage that uses the agent has two config ceilings: a maximum number of look-and-fix rounds and a maximum number of tokens. The stage's worst-case cost is computed from those ceilings and the price constants **before** it starts and is what is reserved (`REQ-PROD-44`). The runner stops when either ceiling is reached. | `REQ-PROD-48` | Derived, 2026-12-04. The ceiling values are not set; they wait on one measured job |
| `REQ-TECH-54` | A timeline is a list of beats, each with a type (`hook`, `body`, `cta`), its narration text and a length in seconds. A valid timeline starts with exactly one `hook`, ends with exactly one `cta`, has at least one `body` beat, and its total length is within `MIN_VIDEO_SECONDS` and `MAX_VIDEO_SECONDS`. Model output that is not a valid timeline is rejected and never shown to the creator or passed to generation. | `REQ-TECH-02` | Proposed overnight, 2026-12-04 — pending Yesh/Jack. `HANDOFF.md` asked for "the timeline's output schema (beat type, text, duration), validation" |

#### The pipeline that runs a job (`REQ-PROD-05`, `49`, `55`; `REQ-TECH-03`, `13`)

| ID | Requirement | Refines | Source |
|---|---|---|---|
| `REQ-TECH-56` | The **check** stage (`REQ-PROD-55`) inspects the draft with mechanical checks before any model is asked: the picture is not blank and changes over time; it fills the frame (not shrunk, cropped or letterboxed); no stretch is frozen for longer than `MAX_STILL_SECONDS`; every thing the film names as a subject is whole, inside the safe area and at least the guide's minimum size while its beat is narrated; the hook beat has on-screen text; the draft's length matches the timeline's; the sound is present, not silent and not clipped. A failed check is given to the agent to fix, within the stage's round ceiling (`REQ-TECH-53`); if the checks still fail when the ceiling is reached, the stage's attempt fails (`REQ-TECH-48`). A video never reaches the creator with a failed check. | `REQ-PROD-55` | Proposed overnight, 2026-12-04 — pending Yesh/Jack. The render Verifier showed a blank film and a shrunken picture both rendering with nothing to stop them |
| `REQ-TECH-57` | Within a job, the full-size render happens **once**, after the draft has passed the check stage; a job whose draft never passes produces no full-size render. The draft and the final are drawn from the same film files, with the same renderer. | `REQ-TECH-39` | Derived, 2026-12-04 — the half of `REQ-TECH-39` that belongs to the job, not the render command |
| `REQ-TECH-58` | A **worker** runs a job's stages: it claims a stage (`REQ-TECH-46`), runs that stage's work in the job's container (`REQ-TECH-41`–`43`) with paid calls made on the control plane's side, renews its lease while it works, and reports the finish, the failure or the refusal with the provider costs. It never runs a stage it has not claimed, and it stops work on a stage as soon as a lease renewal or a report says the claim is no longer its own. | `REQ-PROD-49` | Derived, 2026-12-04 |
| `REQ-TECH-59` | The voiceover is made through one **voice interface**: given the approved script, it returns one audio file and the start and end time of every word. The real provider (`REQ-TECH-03`, not chosen) and a stand-in for tests are two implementations of it. Its worst-case cost is computed from the script's length before it runs (`REQ-PROD-44`). | `REQ-TECH-03` | Proposed overnight, 2026-12-04 — pending Yesh/Jack. `HANDOFF.md` asked for "voice choice, sync data for `REQ-PROD-47`"; the provider is left open, the interface fixed |
| `REQ-TECH-60` | With stand-ins for the model and the voice (no provider is called), **one job runs end to end** on one machine: an idea is screened, a timeline proposed and approved, scene code written, a voiceover made, a draft rendered in the job's container, checked, and the final video rendered; and the ledger, the cost log and the job record agree with what happened at every stage. | `REQ-PROD-05` | Derived, 2026-12-04 — the acceptance test for the parts built so far |

#### Watching the system

Not asked for by v1.2 beyond "the team is alerted" (`REQ-PROD-50`). Raised by Yesh, 2026-12-04.

| ID | Requirement | Refines | Source |
|---|---|---|---|
| `REQ-TECH-61` | A **health report**, from one call, gives: the number of jobs in each state; the age of the oldest queued job; jobs marked running whose lease has run out; jobs waiting for budget; reservations open longer than a threshold; any stored total that disagrees with the ledger (`REQ-TECH-28`); alerts not yet delivered; the share of jobs that failed in the last hour and day; and provider cost in the period split into what was charged to caps and what ViralFarm bore. | `REQ-PROD-50` | Proposed overnight, 2026-12-04 — pending Yesh/Jack — **new scope** |
| `REQ-TECH-62` | A **job history**, from one call with a job's id, gives every stage, attempt, claim, cost, reservation, ledger entry and alert of that job, and each approval, discard and wait for budget, in the order they happened, for the team only. | `REQ-PROD-50` | Proposed overnight, 2026-12-04 — pending Yesh/Jack — **new scope** |
| `REQ-TECH-63` | Every alert is **delivered** to the address in `ALERT_WEBHOOK_URL` as it is written, at least once; a delivery that fails is tried again; an alert is marked delivered only after the address accepted it. With no address set, alerts stay undelivered and the health report says so. Which service receives them is not decided. | `REQ-PROD-50` | Proposed overnight, 2026-12-04 — pending Yesh/Jack — closes "how the team is told" (`docs/DECISIONS-PENDING.md` 16) as far as it can without choosing the service |
| `REQ-TECH-64` | Work that must run on a schedule (ending run-out leases, the stuck-job backstop, alert delivery) is run by one **scheduler**, each task at its own configured interval, and each run records that it ran and what it did. The health report flags any task that has not run within twice its interval. One task failing does not stop the others. | `REQ-TECH-26` | Derived, 2026-12-04 — both Verifiers listed what a deployed system must call; nothing called it |
| `REQ-TECH-65` | Every log line the workers, the scheduler and the control plane write is one JSON object carrying the time, a level, the component, a message, and the job, stage and attempt it concerns where there is one. No log line contains a credential, a creator's idea text, or a provider's full reply. | `REQ-PROD-50` | Proposed overnight, 2026-12-04 — pending Yesh/Jack — **new scope** |
| `REQ-TECH-66` | A **cost report** gives, for one job and for all jobs in a period, the provider cost of each stage, what was charged to the cap, and what ViralFarm bore, in millionths of a dollar and in credits. This is the measurement `REQ-MON-11` needs before `PLAN_MONTHLY_CREDITS` and `FREE_TIER_CREDITS` are set. | `REQ-MON-11` | Derived, 2026-12-04 |
| `REQ-TECH-67` | Every paid provider call made for a job's stage (an agent call, the voice call) or for an operation outside a job is recorded **before it is sent** (the job, stage and attempt, or the operation key; the provider; the call's worst-case cost) and again when its reply is read, with its actual cost and units, or, when the cost cannot be known (an unreadable reply, a failed send, a call stopped in flight), as unconfirmed at its worst case. A call for a job is recorded only while that attempt holds its claim; otherwise it is not sent. Each recorded call is counted by exactly one cost-log row: the stage's own report counts its attempt's calls and is never less than what they count. When an attempt ends without a report (its lease runs out, or the backstop fails the job), its calls are written to the cost log as ViralFarm's, a call still open at its worst case and flagged unconfirmed, with one alert per attempt. These records are append-only for every connection. The health report and the cost report show unconfirmed calls and calls not yet counted as their own lines. | `REQ-TECH-24` | Decision, 2026-12-04 (Yesh; Jack not yet asked): a worker killed mid-stage must not lose what its calls cost. Redundant workers lost: they cannot recover a reply that never arrived |
| `REQ-TECH-68` | Given a provider's own total for a period (supplied by the caller; fetching it is not part of this requirement), the system compares it with what the cost log can account for that provider and period: the range from the confirmed costs alone to every cost counted at its worst case. If the provider's total lies outside that range by more than a tolerance (the larger of `PROVIDER_RECONCILE_TOLERANCE_MICROS` and `PROVIDER_RECONCILE_TOLERANCE_PPM` of the provider's total, both placeholders), an alert carrying every figure is raised. | `REQ-TECH-24` | Decision, 2026-12-04 (Yesh; Jack not yet asked): tally our log against the provider's bill. Whether a provider reports totals per call or per period is not yet in an evidence file |

### 5.2 The model gateway

Added v1.4-proposed, 2026-12-04, on the side branch, from Yesh's decision to take a gateway of
our own for the agent's model calls (`docs/DECISIONS-PENDING.md` 77). The facts about Anthropic's
Agent SDK that these rows rest on are in `docs/evidence/agent-sdk.md`. Nothing here is built yet.

| ID | Requirement | Refines | Source |
|---|---|---|---|
| `REQ-TECH-69` | Every model request the agent makes goes through **a gateway that ViralFarm runs**; the agent's process is pointed at it and at nothing else for model calls. The provider's key is held by the gateway only and is added there: the agent's process and the job's container never hold it. | `REQ-TECH-14` | Decision, 2026-12-04 (Yesh) — `DECISIONS-PENDING` 77. `docs/evidence/agent-sdk.md`, section 4: the SDK sends its requests to the address in `ANTHROPIC_BASE_URL`, and the documented pattern is a proxy that adds the key outside the agent's boundary |
| `REQ-TECH-70` | The gateway is where a model call is **measured and charged**. It records each request before forwarding it (the creator, the project, the model) and, when the reply has been read, the token counts the provider's own reply reports, of every kind that is billed; from those and ViralFarm's price table it computes the call's cost and deducts it (`REQ-PROD-61`). A streamed reply is measured the same way. A request whose reply is never read to its end (a crash, a dropped connection) stays on record as open and unconfirmed and is raised to the team (`REQ-TECH-67`, `68`). The Agent SDK's own cost figures are never what is deducted. | `REQ-PROD-61` | Decision, 2026-12-04 (Yesh). `docs/evidence/agent-sdk.md`, section 1: the SDK's dollar figures are client-side estimates ("Don't bill end users or trigger financial decisions from these fields"), exist only at the end of a user turn, are running totals, and can be zero after a crash. The prices are `docs/evidence/provider-prices.md`'s |
| `REQ-TECH-71` | The gateway **refuses** a model request, without forwarding it, when the creator's balance is zero or below; the work then pauses as `REQ-PROD-63` says, and the refusal is not treated as a fault or retried. What the Agent SDK reports to its host when a gateway refuses a request is not documented: the refusal's form (status and body) must be fixed by a test against the real SDK before this row is built on. | `REQ-PROD-62` | Decision, 2026-12-04 (Yesh). `docs/evidence/agent-sdk.md`, sections 2 and 3: the SDK's own budget limit is checked after a response and can be passed, and no hook fires before a model request, so a stop before sending can only be made outside the SDK; "Not found": the form of a gateway's refusal |
| `REQ-TECH-72` | The gateway changes nothing the agent's client depends on: it forwards the `anthropic-beta` and `anthropic-version` headers whole, passes error bodies and the retry headers back unmodified, and passes a streamed reply through as it arrives, keep-alive events included. | `REQ-TECH-69` | `docs/evidence/agent-sdk.md`, section 4: "Forward the header verbatim; don't allowlist individual values"; "forward error response bodies unmodified"; a gateway that strips or buffers `ping` events can trip the client's idle timeout |
| `REQ-TECH-73` | A request is tied to its creator and project by **a credential the gateway issued for that one run** of the agent, not by anything the agent's process could set for itself. A request with no valid credential, or one whose run has ended, is refused. | `REQ-TECH-69` | Derived, 2026-12-04, from `REQ-PROD-58`: the charge must fall on the right creator. The session header the client sends (`docs/evidence/agent-sdk.md`, section 4) is set by the client and is not proof |

### 5.3 Projects: saving, storage and resuming

Added v1.4-proposed, 2026-12-04, on the side branch, for §3.1.6. The facts about Anthropic's
Agent SDK that these rows rest on are in `docs/evidence/agent-sdk.md`. Nothing here is built yet.

| ID | Requirement | Refines | Source |
|---|---|---|---|
| `REQ-TECH-74` | **The agent cannot write to storage.** It works in the job's container (`REQ-TECH-13`); when it stops, and at each save, the control plane copies out the video's code, within limits on size and number of files, and stores it as a new version; a video file comes only from ViralFarm's own render tool and replaces the one stored before; everything else in the container is discarded with it. | `REQ-PROD-69` | Decision, 2026-12-04 (Yesh) — `DECISIONS-PENDING` 78: what is kept is enforced on our side, not left to the agent. Builds on `REQ-TECH-41` |
| `REQ-TECH-75` | **A worker that dies loses no saved work and no record of money.** A project's files are saved each time the agent stops and at each save during its work; every charge is on the balance when it is made (`REQ-TECH-70`). Work that was under way is taken up by another worker from the last save: the conversation is resumed from its record, and if the record cannot be resumed a new conversation is started from the saved files and told what was being done. | `REQ-PROD-65` | Decision, 2026-12-03 and 2026-12-04 (Yesh): crash resilience is kept from `REQ-PROD-49`; `DECISIONS-PENDING` 68. `docs/evidence/agent-sdk.md`, section 5: "Capture the results you need … as application state and pass them into a fresh session's prompt. This is often more robust than shipping transcript files around" |
| `REQ-TECH-76` | The conversation's record is **kept in ViralFarm's storage**, not only on the worker's disk, so that a project paused for days, or moved to another worker, can go on. A failure to write it there is raised to the team; it does not stop the agent. | `REQ-TECH-75` | `docs/evidence/agent-sdk.md`, sections 5 and 8: transcripts are local to the machine and lost with the container; a session store "is required for this pattern"; its writes are best-effort and a failed batch is dropped with a `mirror_error` message |
| `REQ-TECH-77` | Every entry on a balance names its **project**. For any project and any creator the system can report the provider cost in dollars, the credits deducted and the difference at the rates then in force, by kind of cost (model, voice, renderer, screening). Costs are not reported per stage. | `REQ-PROD-60` | Decision, 2026-12-04 (Yesh) — `DECISIONS-PENDING` 68: cost per video and per creator is wanted, for margins; cost per stage is not. Replaces `REQ-TECH-66`'s per-stage report |
| `REQ-TECH-78` | **What we recorded is compared with what each provider says we used and owe.** For each provider, over the same period, the team can see two comparisons side by side: the amount of use (for the model provider, tokens by model and kind; for the voice provider, characters; for the machines that run jobs, running time) as we recorded it against as the provider reports it, and the cost we calculated against the cost the provider charges. A difference beyond a set tolerance (`RECONCILE_TOLERANCE`, a setting) raises an alert naming the provider and the period. Providers are a list that can grow (today: Anthropic, ElevenLabs, Modal); adding one adds a source, not a new mechanism. What each provider's usage report can give, and how finely, needs an evidence file before this is built. | `REQ-TECH-77`, `REQ-PROD-60` | Decision, 2026-12-04 (Yesh) — `DECISIONS-PENDING` 85. The cost we charge from is our own calculation (the provider's counts times a price table we keep); only this comparison shows a stale price or a missed charge |
| `REQ-TECH-79` | **Commands run in one container per project, apart from everything of ours.** The container is started when the agent first needs it in a turn, with the project's files copied in once; it has no network and holds no key or credential; it has limits on processor, memory, processes, disk and lifetime, and each command has a time limit that ends every process the command started. It stays for the turn and is destroyed when the turn ends or after `COMMAND_CONTAINER_IDLE_SECONDS` without a command; at each save and at its end the control plane copies out what `REQ-TECH-74` allows and nothing else. It has no graphics card: a render runs in its own container (`REQ-TECH-13`). For every command the record holds what was run, how long it took and how it ended. | `REQ-PROD-72` | Decision, 2026-12-05 (Yesh) — `DECISIONS-PENDING` 86. Builds on `REQ-TECH-41`–`43`, `REQ-TECH-74`. v1.4-proposed |
| `REQ-TECH-80` | **Everything the machine provider bills for a creator's work is charged to that creator.** A container is charged for its whole life, from start to destruction, not only for the seconds of the render or command inside it; data transferred out and stored files are covered by the prices charged, at the provider's rates in `docs/evidence/provider-costs.md`. The cost the provider reports for each container can be set beside what was charged for it (`REQ-TECH-78`). | `REQ-PROD-61` | Decision, 2026-12-05 (Yesh) — `DECISIONS-PENDING` 88. `docs/evidence/provider-costs.md`, section 3. v1.4-proposed. How data transfer and storage enter the price is open |

---

### 5.4 The agent in the project's container

Added v1.4-proposed, 2026-12-05, on the side branch, for `DECISIONS-PENDING` 90 (Yesh: the agent's own
program is to run in the project's container, not in the worker). **Nothing here is built.** Until it
is, the agent's program runs in the worker (`DECISIONS-PENDING` 87) and commands run through
`REQ-TECH-79`. What Modal can and cannot do is in `docs/research/modal-probe-2026-12-04.md` and
`docs/research/modal-function-probe-2026-12-05.md`; three facts are still to be measured there (a
container whose network reaches chosen addresses only; the Agent SDK's program running in it as an
ordinary user; the memory one copy uses).

| ID | Requirement | Refines | Source |
|---|---|---|---|
| `REQ-TECH-81` | **One container per project while the agent works, holding the agent's program and the project's files.** When a creator's message starts work on a project, the control plane starts a container for it (no graphics card), puts the project's kept files (`REQ-PROD-69`) and the conversation's record in it once, and starts the agent's program inside it. The container lives until the agent stops (a question, a plan, a video, a pause, a fault) and is then destroyed after its files are saved (`REQ-TECH-74`). The worker runs no agent: it takes projects from the queue and starts, watches and ends containers. A render still runs in its own container with a graphics card (`REQ-TECH-13`). | `REQ-TECH-13`, `REQ-TECH-79` | Decision, 2026-12-05 (Yesh) — `DECISIONS-PENDING` 90. v1.4-proposed |
| `REQ-TECH-82` | **The container reaches two addresses of ours and nothing else.** Its network allows the billing proxy (`REQ-TECH-69`) and the tool service (`REQ-TECH-83`); every other destination, name lookups included, fails. The Agent SDK's own traffic that is not a model request is switched off. | `REQ-TECH-81` | Decision, 2026-12-05 (Yesh) — `DECISIONS-PENDING` 90. v1.4-proposed. Whether the machine provider can allow chosen addresses only is not yet measured |
| `REQ-TECH-83` | **Tools that need what the container must not hold are performed on our side.** Making a voice, starting a render, looking at frames of a render, asking the creator, showing a plan and delivering a video are requests from the agent's program to a tool service that ViralFarm runs; the service holds the providers' keys and the storage, checks credits and charges as today (`REQ-PROD-61`), and answers with the result and the balance (`REQ-PROD-70`). No provider's key, storage credential or setting of the control plane is ever in the container. A video is still accepted only from our render (`REQ-TECH-74`). | `REQ-TECH-81` | Decision, 2026-12-05 (Yesh) — `DECISIONS-PENDING` 90. v1.4-proposed |
| `REQ-TECH-84` | **The one secret in the container is bounded.** The container holds only the credential issued for this stretch of work (`REQ-TECH-73`), which the billing proxy and the tool service both require. It names one creator and one project, stops working when the work ends or the container is destroyed, and cannot spend more than that creator's balance. A script that reads it can do nothing the agent could not do; what that allows (model requests, voice, renders, on that creator's credits) is stated to the team, and each use is recorded and charged like any other. | `REQ-TECH-73`, `REQ-TECH-81` | Decision, 2026-12-05 (Yesh) — `DECISIONS-PENDING` 90. v1.4-proposed. Yesh was told of this risk on 2026-12-05 |
| `REQ-TECH-85` | **In the container the agent works with the Agent SDK's own tools for files and commands** (read, write, edit, search, run a command, including leaving a command running and being told when it ends), limited to the project's folder; ViralFarm's own tools remain only for what `REQ-TECH-83` names. The agent's program and its commands run as an ordinary user with limits on processor, memory, processes and disk. | `REQ-PROD-72`, `REQ-TECH-81` | Proposed by the Orchestrator, 2026-12-05; Yesh asked for an agent that works "as if it's just working in that environment" and noted agents often leave a script running and want to be woken. Awaiting Yesh |
| `REQ-TECH-86` | **The conversation's record leaves the container as it is written** (`REQ-TECH-76`), and the project's kept files are saved at each save point and when the agent stops (`REQ-TECH-74`), so a container that dies loses at most the work since the last save and no record of money (`REQ-TECH-75`). | `REQ-TECH-75`, `REQ-TECH-76` | Decision, 2026-12-05 (Yesh) — `DECISIONS-PENDING` 90. v1.4-proposed |
| `REQ-TECH-87` | **A container that dies or is taken away is replaced without the creator doing anything.** The worker notices (the container's end, or no sign of life for `AGENT_CONTAINER_SILENCE_SECONDS`), starts a new container from the last save and resumes the conversation from its record; the creator sees the work continue. A project whose container fails `AGENT_CONTAINER_MAX_RESTARTS` times in a row stops as a fault and is raised to the team (`REQ-PROD-68`). | `REQ-TECH-75` | Decision, 2026-12-05 (Yesh) — `DECISIONS-PENDING` 90. v1.4-proposed: "on the back end we're going to start it up and it's going to start off where it left off" |
| `REQ-TECH-88` | **No container outlives its use.** A container whose agent has ended, or that has shown no activity for `AGENT_CONTAINER_IDLE_SECONDS` (Yesh named about 15 minutes, long enough for an agent that is thinking or waiting on a render), is saved, destroyed, logged and raised to the team; a hard lifetime limit applies whatever happens; a sweep removes any container whose project no worker holds. The container's whole life is charged to the creator (`REQ-TECH-80`). | `REQ-TECH-80`, `REQ-TECH-81` | Decision, 2026-12-05 (Yesh) — `DECISIONS-PENDING` 90. v1.4-proposed |
| `REQ-TECH-89` | **Containers behind one interface, on the machine provider.** Project containers and render containers are started through the same interface on local Docker (tests, development) and on the provider chosen for production (Modal Sandboxes, `DECISIONS-PENDING` 89), with the same guarantees stated per implementation: what each can and cannot enforce (user, process and disk limits, ending every process at a time limit, preemption) is written down and tested, and a guarantee the provider cannot give is supplied by our own code or stated as accepted. At most `RENDER_MAX_CONCURRENT` render containers run at once (the provider's plan allows a fixed number of graphics cards); further renders wait in order. | `REQ-TECH-41`–`43` | Decision, 2026-12-05 (Yesh) — `DECISIONS-PENDING` 90. v1.4-proposed; `DECISIONS-PENDING` 89; `docs/evidence/provider-costs.md` section 3 (10 graphics cards on the Starter plan) |
| `REQ-TECH-90` | **Project files live in Supabase's file storage, private, written only by the back end.** The store behind `lib/projects` has an implementation on Supabase Storage with the same behaviour as the local one (the same suite passes on both): one private bucket, no creator or visitor able to list, read or write it directly, the back end the only writer (`REQ-TECH-74`). A creator gets a video or a reference only through a link the back end signs for that creator, valid for `MEDIA_LINK_SECONDS`, after checking the project is theirs. A deleted project's files are refused to everyone (`REQ-PROD-78`). What is stored and sent is counted per creator so its cost can be charged (`REQ-TECH-80`). | `REQ-PROD-69`, `REQ-TECH-74` | Decision, 2026-12-05 (Yesh): Supabase for the database and files. `docs/evidence/provider-costs.md`, section on Supabase (storage and data transfer are billed past the plan's allowance) |
| `REQ-TECH-91` | **The web app decides who is asking from the sign-in session alone.** Every server route takes the creator from the verified Supabase session, never from an id the browser sends (`REQ-PROD-40`); a route that changes anything checks the request came from our own pages. The service key, the providers' keys and the database address are used only on the server and appear in no page, script or response. The browser talks to our routes; where it reads Supabase directly, it does so with the public key and the creator's own token, and row-level security is what limits it (`REQ-TECH-77`). | `REQ-PROD-39`, `REQ-PROD-40` | Derived, 2026-12-05, from `REQ-PROD-38`–`40` and the choice of Supabase |
| `REQ-TECH-92` | **A creator account is one Supabase user.** The creator's id in our tables is that user's id; the account's row and its zero balance are created once, on first sign-in, whichever method was used, and signing in later by the other method with the same verified email reaches the same account. Deleting an account is the team's action for now and does what `REQ-PROD-78` says for every project of the creator. | `REQ-PROD-38` | Derived, 2026-12-05, from `REQ-PROD-38`. Whether Supabase links the two methods by verified email by default is to be confirmed from its pages before building |
| `REQ-TECH-93` | **No single failure takes the rest down, and everything recovers by itself.** While creators' work is under way, each of these is made to happen, alone and in pairs, and after each one the system returns to normal with nothing for a creator or the team to do beyond what an alert asks: the worker killed or stopped (one of several, and all); the web server killed; the billing proxy killed mid-request; the scheduler killed mid-task; the tool service killed (when it exists); a job container killed, frozen, or taken away by the provider; the database unreachable, slow, or restarted, and its connections dropped; file storage failing or slow; each provider (the model, the voice, the machines, payments) failing, slow, or answering nonsense; the disk full; the clock jumping; a deploy replacing every process while work runs. After each: no creator's balance differs from what the records of provider costs justify (nothing charged twice for one thing that was not redone, nothing a provider billed left uncharged); no work is lost beyond the last save; every project interrupted continues or stops as a fault with an alert; no container, process, claim, credential or temporary file is left behind; one creator's failure does not slow or stop another's work; and the failure is visible to the team (an alert or a health reading) within a stated time. The suite runs on demand against the local stack and, in a reduced form that spends little, against the deployed one. | `REQ-TECH-75`, `REQ-PROD-58`, `REQ-PROD-68` | Decision, 2026-12-05 (Yesh) — `DECISIONS-PENDING` 104. v1.4-proposed; many of these cases have single tests in the requirement and verification suites; no suite runs them together |
| `REQ-TECH-94` | **The team's own coding agents can read what is needed to debug a creator's problem, and nothing more.** A read-only interface (a command-line tool first; the same reads can later be offered as a tool server) gives a named team member's agent, for one creator or project: the alerts, the agent's reports (`REQ-PROD-81`), the creator's problem reports, the turn and tool records with durations and outcomes, the charges, and the logs. It cannot change anything, holds no provider key, connects with a database role that can only read those things, and every read is recorded (who, what, when). A creator's film code, pictures, narration text and conversation are returned only when asked for by project, since whatever the agent reads is sent to the model's provider. | `REQ-PROD-79` | Decision, 2026-12-05 (Yesh) — `DECISIONS-PENDING` 116. v1.4-proposed; not built. What of a creator's content such an agent may read is open with Yesh |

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
