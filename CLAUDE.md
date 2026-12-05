# CLAUDE.md

## Read this first

**Starting a fresh session? `docs/HANDOFF.md` is the session bridge** — current state, what the
last session changed and why, what to do next, and any traps a new session would fall into. It is
not a document of record; where it disagrees with the files below, they win.

**Working alongside someone else? `docs/COORDINATION.md` says who holds which part right now.**
Read it before you change anything, take a part by adding your row, and update it before you
stop. It is authoritative over nothing.

**`docs/REQUIREMENTS.md` is the single source of truth for this project.** Read it before
making any product, scope, or architecture decision. Where anything conflicts with it — including
your own instincts about what the product should do — that file wins.

Supporting documents, all authoritative in their own area:

| File | Authority over |
|---|---|
| `docs/REQUIREMENTS.md` | Everything. Scope, market positioning, functionality, done-criteria |
| `docs/RTM.md` | Traceability — every `REQ-ID` maps to the test(s) that prove it, and their status |
| `docs/ORCHESTRATION.md` | Agent roles and build discipline for the autonomous build — who may implement, who may mark done, who may cite an external source |
| `docs/evidence/` | Market/competitor research and customer conversations a requirement cites — only the Source-curator role (see `ORCHESTRATION.md`) adds files here |
| `docs/HANDOFF.md` | Session bridge only. Authoritative over nothing |
| `docs/COORDINATION.md` | Who is working on what right now. Authoritative over nothing |
| `docs/BACKLOG.md` | Things decided or noticed and not yet done. Authoritative over nothing |

## What this project is

**ViralFarm** — a tool that lets a solo operator run AI-generated "channel farms": connect social
accounts, describe a video idea (or set a channel to fully autonomous), and have AI handle
scripting, generation, captioning, and scheduling/posting. Built for a one-day hackathon
(AccelerateME) where the goal is a real, closed sale by end of day — not just a demo.

## Non-negotiables

Full requirement list in `docs/REQUIREMENTS.md` §3. Until that section is frozen, treat it as
unwritten — **do not write product code against assumptions this file doesn't yet state.**

## Working rules

- **Do not add scope.** `docs/REQUIREMENTS.md` §4 fixes what is Day-1, Future, and Rejected.
  Team-workspace collaboration, analytics/AI feedback, and face/voice-clone personalization are
  explicitly **Future** — do not build them even if they seem easy, until §4 says otherwise.
- **Do not silently drop a requirement.** To remove one, move it to §9 (Rejected) with a reason.
- **Changing a requirement means editing `docs/REQUIREMENTS.md` first**, then the code.
- **No requirement is done until it has a row in `docs/RTM.md`** mapping it to a real,
  currently-passing test. A requirement with no test is unverified, not implicitly met.
- Every claim in `docs/REQUIREMENTS.md` about the market or a competitor should trace to
  `docs/evidence/` (a note on what was found and where) — same discipline as citing a source.
- **Tomorrow's build runs with the roles in `docs/ORCHESTRATION.md`.** A `REQ-ID` is not done
  because an implementer reports success — only the Verifier role re-running the actual test and
  checking the claim against real evidence can flip it to done in `RTM.md`.

## Run it

_To be filled in once the stack is chosen in `docs/REQUIREMENTS.md` §5._

## Check it

```
node tools/check-rtm.js    # every REQ-ID in REQUIREMENTS.md has a traceable row in RTM.md
```

A pass only proves traceability exists — not that the underlying tests are good. Read the test
itself before trusting a green row.
