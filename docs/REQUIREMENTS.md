# REQUIREMENTS — Single Source of Truth

**Project:** ViralFarm — AI channel-farm operator
**Context:** AccelerateME hackathon, Saturday 2026-12-05. Judged in part on commercial track
record — a real closed sale by end of day, not only a working demo.
**Owner:** Jack Wood
**Status:** v1.0 — frozen 2026-12-03. Two assumptions (A2, A3 below) remain genuinely open with
a decision deadline; everything else is locked.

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

> Both open assumptions are pure confirmation, not design decisions — resolving them doesn't
> change any other requirement, it only picks which `REQ-TECH-01`/`REQ-TECH-06` implementation
> actually gets built. Don't let indecision here block starting on the REQ-IDs that don't depend
> on them (the generation pipeline, the timeline-review step, the budget cap).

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
| `REQ-PROD-05` | On approval, the system generates a faceless vertical video: TTS voiceover + stock B-roll/footage + text-hook overlays, auto-assembled into one rendered clip. No face/voice-clone avatar in Day-1 — see §9. | Brainstorming decision, 2026-12-03 |
| `REQ-PROD-06` | AI generates a caption, hashtags, and (first time per channel) a bio for the connected account. Creator can review/edit before anything posts. | Brainstorming decision, 2026-12-03 |
| `REQ-PROD-07` | Creator can post the generated video live now, or schedule it, via the connected account from `REQ-PROD-01`. | Brainstorming decision, 2026-12-03 |
| `REQ-PROD-08` | A channel's AI spend never exceeds its configured budget cap (`REQ-PROD-02`); the system blocks or warns before an action that would exceed it. | Brainstorming decision, 2026-12-03 — the differentiator vs. autonomous "black box" competitors, see `docs/evidence/competitors.md` |
| `REQ-PROD-09` | Creator can configure a channel to run in **autopilot**: a standing topic + cadence (e.g. daily), generating and posting automatically up to the budget cap, without per-video approval. For the Saturday demo this must be configurable and triggerable on demand ("run now"); it does **not** need to run unattended on a real schedule during the hackathon. | Brainstorming decision, 2026-12-03 |

### 3.2 Monetization

| ID | Requirement | Source |
|---|---|---|
| `REQ-MON-01` | The first generated video on a new channel is free. | Brainstorming decision, 2026-12-03 |
| `REQ-MON-02` | Posting a video live, generating beyond the first free video, or enabling autopilot requires an active paid plan, purchased via Stripe Checkout inside the app. | Brainstorming decision, 2026-12-03 |
| `REQ-MON-03` | A real Stripe charge, completed by the customer in `REQ-AUD-02`, during the hackathon, is what satisfies §1's "sold" criterion. | Brainstorming decision, 2026-12-03 |

---

## 4. Scope

### 4.1 Day-1 (must work, must be sellable today)

`REQ-PROD-01` through `REQ-PROD-09`, `REQ-MON-01` through `REQ-MON-03`. The first sale must be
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
| `REQ-TECH-04` | Stock footage source for B-roll (Pexels or Pixabay API, free tier). | Brainstorming decision, 2026-12-03 |
| `REQ-TECH-05` | Video assembly pipeline (Remotion or an ffmpeg script) combining voiceover + B-roll + text overlays into one rendered vertical video file — built in-house, not an all-in-one video-gen API, per the render-pipeline decision. | Brainstorming decision, 2026-12-03 |
| `REQ-TECH-06` | Stripe Checkout integration capable of taking one real charge, per `A3`'s resolution. | `A3` |
| `REQ-TECH-07` | Web app: Next.js (frontend + API routes), team's default stack choice. | Brainstorming decision, 2026-12-03 |
| `REQ-TECH-08` | Budget cap (`REQ-PROD-08`) is enforced server-side, tracked per channel, and checked before each AI operation that incurs real cost (LLM calls, TTS, video assembly if it uses paid compute). | Brainstorming decision, 2026-12-03 |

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
