# HANDOFF

Session bridge only — authoritative over nothing. Where this disagrees with `REQUIREMENTS.md`
or `RTM.md`, they win.

## Current state (2026-12-03)

- Repo just initialized (`GitRepos/viralfarm`, remote `origin` → `github.com/jackwood2/viralfarm`).
- Product idea locked from brainstorming: **ViralFarm**, an AI channel-farm operator. See the
  Day-1 concept summary below — not yet written into `REQUIREMENTS.md`, which is still a
  skeleton.
- Competitor research done (UGC King, Viraloop, ReelFarm, Airpost, Topview, TokPortal, Minta,
  AutoClips, GenerateBot, Predis.ai, Ocoya, Magic-Post.AI) — nothing found doing exactly this,
  see "What to do next" for where to file it.

## Day-1 concept (pending freeze into REQUIREMENTS.md)

1. Connect social accounts (Ayrshare or equivalent).
2. Create a channel: name, niche, AI spend budget cap.
3. Describe a video idea in text → AI proposes a beat-by-beat timeline/script, human
   reviews/edits before any generation spend happens.
4. Generate: own pipeline — TTS voiceover + stock B-roll (Pexels/Pixabay) + text-hook overlays,
   auto-assembled (Remotion/ffmpeg). Faceless, no avatar needed for Day-1.
5. AI fills caption/hashtags/bio; creator reviews; schedule or post live via Ayrshare.
6. First video free (the demo); paying unlocks posting live / more generations / autopilot —
   this is the real sale, closed live, via Stripe.
7. Autopilot mode: configurable cadence + standing topic ("one history video a day"); for the
   Saturday demo, shown configured and triggered manually once, not left running for real.

**Explicitly Future, not Day-1:** analytics/AI feedback dashboard, team workspaces (Kanban:
idea → in progress → ready for review → approved → scheduled), personal face/voice-clone mode.

## What to do next

1. File the competitor research into `docs/evidence/competitors.md` (doesn't exist yet).
2. Freeze `REQUIREMENTS.md` §1–§6 against the Day-1 concept above — resolve the three open
   assumptions in §0 first (customer reachability, Ayrshare access, Stripe access).
3. Fill `RTM.md` as each requirement gets a test; run `node tools/check-rtm.js` before calling
   anything done.
4. Only after REQUIREMENTS.md is frozen and self-reviewed, move to implementation planning.

## Traps for a fresh session

- Don't start writing product code — `REQUIREMENTS.md` is still a skeleton (see its Status
  line). Freezing requirements comes first.
- "Let the creator choose per video" (clone vs faceless) was raised as a scope risk during
  brainstorming — Day-1 is faceless-only; don't quietly build the clone path too.
- Scraping TikTok links directly was rejected as the trend-input mechanism (ToS/feasibility
  risk) — creator uploads the clip themselves instead.
