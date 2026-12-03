# HANDOFF

Session bridge only — authoritative over nothing. Where this disagrees with `REQUIREMENTS.md`
or `RTM.md`, they win.

## ▶ Pick up here (next session — Yesh's Claude, or anyone)

**Next task: break down `REQ-TECH-08` (budget enforcement) into granular sub-requirements.**
Then continue down the `REQ-TECH` list in "What to do next" below. No product code yet — this
is still requirements work, and the build itself is Saturday.

Before starting, read `docs/REQUIREMENTS.md` in full (especially §3.1.3 and §5) and `docs/RTM.md`.

How the breakdown has been done so far — keep doing it the same way:

1. **Additive only.** Never reword or renumber an existing row. New rows get the next free ID
   (next free: `REQ-PROD-46`, `REQ-MON-11`, `REQ-TECH-12`) and a `Refines` column naming the parent.
   A `REQ-TECH` breakdown goes in a new `### 5.1 Granular breakdown` table under §5.
2. **Decisions belong to the humans, not Claude.** Where a sub-requirement needs a product
   choice, ask the person you're working with (AskUserQuestion, a recommended option first,
   each question standalone) — don't pick silently. Record the choice and *why the alternatives
   lost* in the Source column, as `Decision, <date> — <reason>`.
3. **Every new row gets an RTM row** in `docs/RTM.md`: `tests/req-<area>-<nn>.spec.*` with
   a one-line concrete assertion, status `planned` (or `n/a` with a reason if not testable).
4. **Run `node tools/check-rtm.js`** after each batch — it must print "All N live requirements
   have an RTM row."
5. **Third-party facts need evidence.** Any claim about a provider's price, limit, or behavior
   must trace to a file in `docs/evidence/` (`REQ-EVID-01`). If it doesn't exist yet, write the
   requirement as "must be decided against an evidence file", list it under "Evidence needed",
   and don't state the number.
6. Bump the version line at the top of `REQUIREMENTS.md` (v1.1 → v1.2) once a batch lands,
   update this file, then commit.

For `TECH-08` specifically: `PROD-42`–`45` already fix the period (calendar month, UTC), the unit
(credits), worst-case reservation, and atomicity. What's still open is the shape: what a ledger
entry and a reservation record contain, how manual and autopilot caps stay separate in the data,
what happens to a reservation left open by a crashed operation (it must not lock budget forever),
and how the spend-vs-cap figure (`PROD-32`) is computed from them.

## Current state (2026-12-03, second session)

- `docs/REQUIREMENTS.md` is **frozen at v1.1** — 70 live requirements, all with an RTM row
  (`node tools/check-rtm.js` passes). v1.1 closed six gaps the v1.0 freeze left open, each a
  user decision recorded with its reason in the Source column:
  - **Accounts** (§3.1.2, `REQ-PROD-38`–`41`): email magic link, no passwords. Nothing had
    required accounts even though channels and the paid plan assumed them.
  - **Budget period** (`REQ-PROD-42`): both caps reset per calendar month, UTC.
  - **Spend unit and pre-check** (`REQ-PROD-43`–`45`): caps are in **credits** (1 credit =
    $0.01 provider cost, round up, measurement only — never sold). Each operation reserves its
    worst-case cost, then records actual and releases the rest; reservation is atomic per cap.
  - **Price** (`REQ-MON-07`–`08`): $19/month USD subscription, per creator. Plan is active only
    on a verified Stripe webhook. Renewal/cancellation handling is out of Day-1 scope.
  - **Free video** (`REQ-MON-09`–`10`): counts against the cap; preview only, no download;
    Post/Schedule opens Checkout and returns to the same video.
  - **Hosting** (`REQ-TECH-09`–`11`): Vercel + Supabase (Postgres, Auth, Storage).
- §4.1 now explicitly includes every sub-requirement that refines a Day-1 parent.
- `docs/RTM.md` rows are all `planned` or `n/a` — no code exists yet.
- Still open: `A2` (posting provider) and `A3` (Stripe mode), Saturday morning — see §0.

## What to do next

1. **Break down `REQ-TECH-*`**, additively with a `Refines` column, in this order:
   - `TECH-08` budget enforcement — mostly covered now by `PROD-42`–`45`; what's left is the
     ledger/reservation data model and per-cap separation.
   - `TECH-05` render pipeline — output spec (1080×1920, H.264/AAC MP4, duration bounds) and
     **where rendering runs**: Vercel function time limits may be too short (open risk noted
     under §5). Needs an evidence file with the real limits before deciding.
   - `TECH-02` LLM — a fixed output schema for the timeline (beat type, text, duration, B-roll
     query), validation, and whether malformed output is a `PROD-24` sub-step failure.
   - `TECH-06` Stripe — subscription-mode Checkout, webhook signature verification, duplicate
     webhook delivery handled safely. `A3` only picks live vs. test mode.
   - `TECH-03`/`04` — voice choice; beat → footage query; Pexels/Pixabay licensing (needs an
     evidence file).
   - `TECH-01` — hold until `A2` is resolved.
2. **Evidence needed** (Source curator role): provider price constants for every paid step
   (`PROD-44` requires them traced to `docs/evidence/`), Vercel function limits, stock-footage
   licensing terms, and how Ayrshare (or the fallback) receives a video file (`TECH-11`).
3. Then hand to the Orchestrator for the dependency-ordered task list (`ORCHESTRATION.md`).
4. The commercial pass condition is a real $19 charge from the named customer (`REQ-MON-03`) —
   not satisfied by tests alone.

## Traps for a fresh session

- Credits are a **measurement unit only** — don't build a credit balance, packs, or a plan
  allowance. The plan unlocks features; each channel's cap is set by the creator.
- Don't unlock the plan from the Checkout success redirect — only from the verified webhook
  (`REQ-MON-08`).
- Don't add a download button to the free video (`REQ-MON-10`) — it's the paywall moment.
- Don't start `REQ-TECH-01`/`06` code before `A2`/`A3` are resolved; everything else is
  unblocked.
- Don't build anything from §4.2 (Future) — flag it as a possible new requirement instead.
- `RTM.md` `planned` rows are not evidence anything works — only a Verifier-confirmed `passing`.
- The "share a trending TikTok link" mechanic is **rejected** (§9) — don't resurrect it.
