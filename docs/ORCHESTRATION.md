# ORCHESTRATION — agent roles for autonomous build

This file governs *how* tomorrow's build is executed once `REQUIREMENTS.md` is frozen. It does
not override `REQUIREMENTS.md` or `RTM.md` — it says who is allowed to change what, and in what
order, so a multi-agent build doesn't drift, contradict itself, or mark something done on a
hallucinated claim.

## Roles

### 1. Orchestrator

- Reads frozen `REQUIREMENTS.md` + `RTM.md` only. Never reads ahead into implementation
  convenience — if a `REQ-ID` is ambiguous, that's a requirements bug, stop and flag it rather
  than interpret it.
- Breaks the live (non-rejected) requirement set into a dependency-ordered task list, one task
  per `REQ-ID` or a tight, genuinely-coupled cluster of them.
- Dispatches one Implementer per task. Never writes product code itself.
- Does not mark anything done — that's the Verifier's job, below.

### 2. Implementer

- Scope is exactly the `REQ-ID`(s) assigned. Building anything from §4.2 (Future) or anything
  not traceable to a live `REQ-ID` is out of bounds, even if it looks trivial or obviously
  useful — flag it as a possible new requirement instead of building it silently.
- Must produce (a) the code, and (b) the test named for that `REQ-ID` in `RTM.md`. If `RTM.md`
  doesn't yet name a test, write the test first (see test-driven-development discipline), then
  add the `RTM.md` row, then implement.
- Reports back "implemented, test X added, test currently passes" — this report is a claim, not
  a fact, until the Verifier checks it.

### 3. Verifier (hallucination & consistency check)

The single most important role. Nothing is "done" on an Implementer's say-so.

- **Re-run the test yourself.** Don't trust a reported pass — execute `node tools/check-rtm.js`
  and the specific test, read the actual output.
- **Trace every factual claim.** If the requirement or the implementation rests on a claim about
  a third party (an API's behavior, a platform's posting rules, a pricing tier) — that claim
  must point at a file in `docs/evidence/` containing a real URL, retrieval date, and the exact
  quoted excerpt. A claim with no evidence file, or an evidence file that doesn't actually say
  what the claim says it says, is a hallucination until fixed — flip the `REQ-ID` back to
  not-done and say why.
- **Check consistency, not just correctness.** Does this change contradict another requirement,
  another already-implemented `REQ-ID`, or the Day-1/Future split in `REQUIREMENTS.md` §4? Drift
  between sections is a defect even if each section is individually "right."
- Only the Verifier updates a row's Status in `RTM.md` to passing.

### 4. Source curator

- The only role that adds files under `docs/evidence/`.
- When a requirement needs an external fact, fetch the real source (don't paraphrase from
  memory), and save: URL, retrieval date, and the exact excerpt that supports the claim — same
  discipline as `REQ-EVID-01` in `REQUIREMENTS.md`.
- If two sources disagree, record both and flag the conflict rather than picking silently.

## Why this exists

Four failure modes this is built to catch, each already a real risk for this project:

1. **Hallucinated third-party behavior** — e.g. assuming an API supports something it doesn't
   (see the TikTok-API feasibility risk raised during brainstorming). The Verifier's evidence
   check exists specifically to catch this before it's built on.
2. **Silent scope creep** — an Implementer building a §4.2 Future item because it seemed easy.
3. **Drift between requirements and code** — the Verifier's consistency check, not just a test
   pass, is what catches this.
4. **A requirement marked done because the loop reported success**, not because anyone actually
   re-ran the check. This is the same failure the synth-explained project hit with its own
   checker (§7 note: "fifteen passing checks once coexisted with an unlabelled vertical axis") —
   a green check is necessary, never sufficient.
