# HANDOFF

Session bridge only — authoritative over nothing. Where this disagrees with `REQUIREMENTS.md`
or `RTM.md`, they win.

## Current state (2026-12-03)

- `docs/REQUIREMENTS.md` is **frozen (v1.0)** — 55 live requirements (the original 9 `REQ-PROD`
  + 3 `REQ-MON` acceptance-level statements, each now decomposed additively into granular,
  precisely testable sub-requirements with a `Refines` column back to its parent — nothing
  renumbered, nothing reworded). All 55 have an RTM row (`node tools/check-rtm.js` passes). Two
  assumptions remain genuinely open: `A2` (posting provider: Ayrshare vs. fallback) and `A3`
  (Stripe mode), both with a Saturday-morning decision deadline — see REQUIREMENTS.md §0. Note
  `REQ-PROD-34`: autopilot has its **own separate budget cap**, distinct from the channel's
  manual-generation cap — a deliberate decision, not an oversight.
- `docs/RTM.md` rows are all `planned` or `n/a` — no code exists yet. Every test named there
  still needs to be written before its requirement can be implemented (test-first, per
  `docs/ORCHESTRATION.md`'s Implementer role).
- `docs/evidence/competitors.md` and `docs/evidence/ayrshare.md` are filed. The Ayrshare
  evidence file flags the real cost/signup risk ($149/mo minimum, trial terms unconfirmed) —
  this is what `A2` needs resolved against.
- `docs/ORCHESTRATION.md` defines the four build roles (Orchestrator, Implementer, Verifier,
  Source curator) for tomorrow's autonomous build.
- `tools/check-rtm.js` had a real bug during this session (a regex lookahead combined with `/m`
  `$` silently truncated the §9 section match to empty, and separately, substring-matching the
  whole §9 blob would have falsely flagged any REQ-ID merely *mentioned* in a rejection's
  reasoning as itself rejected). Both are fixed — rejected IDs are now only ones that are the
  first cell of a table row within a correctly-bounded §9 slice. Re-verified against a synthetic
  rejected row before trusting it.

## What to do next

1. Resolve `A2` and `A3` (Saturday morning) — see REQUIREMENTS.md §0 for exactly what each
   needs confirmed.
2. Hand `REQUIREMENTS.md` + `RTM.md` + `ORCHESTRATION.md` to the Orchestrator role to break the
   24 live requirements into a dependency-ordered task list. Likely order: `REQ-PROD-02`
   (channel creation) and `REQ-TECH-07` (Next.js scaffold) first since nothing else has
   meaningful dependencies on them; `REQ-TECH-01`/`REQ-TECH-06` block on `A2`/`A3`.
3. Each Implementer writes the test named in `RTM.md` first, then the code; the Verifier re-runs
   it and checks any third-party claim against `docs/evidence/` before flipping a row to
   `passing`.
4. The real commercial-anchor pass condition (§1/§6) is a real Stripe charge from the named
   customer (`REQ-AUD-02`) — track this explicitly, it's not satisfied by tests alone.

## Traps for a fresh session

- Don't start writing product code before `A2`/`A3` are resolved if the work touches
  `REQ-TECH-01` or `REQ-TECH-06` specifically — everything else in §4.1 is unblocked.
- Don't build anything from §4.2 (Future) even if it looks easy or obviously useful — flag it as
  a possible new requirement instead of building it silently (`ORCHESTRATION.md`'s scope-creep
  guard exists specifically for this).
- `RTM.md` rows marked `planned` are not evidence anything works — only a Verifier-confirmed
  `passing` after re-running the test counts.
- The original "share a trending TikTok link to remix" mechanic is **rejected** (§9) — the
  product takes a plain text idea, not a reference video. Don't resurrect it as Day-1 scope.
