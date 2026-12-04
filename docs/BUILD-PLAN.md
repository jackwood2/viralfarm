# BUILD-PLAN — the overnight build of 2026-12-04

The Orchestrator's task list (`ORCHESTRATION.md`). Authoritative over nothing: where it disagrees
with `REQUIREMENTS.md` or `RTM.md`, they win. Kept current as tasks finish, so a fresh session or
agent can pick up from the repo alone.

## What this is

Yesh asked (2026-12-04) for the parts that do not depend on an outside account (a cloud host,
Stripe, a posting provider) to be researched, specified, built and tested before Saturday, on a
**side branch**, `yesh/overnight-2026-12-04`. `main` is untouched; Yesh and Jack decide on
Saturday what is merged. Nothing is pushed by an agent.

Two rules were agreed for the night:

1. **Product code on the side branch only.** `HANDOFF.md` said "no product code yet; the build
   is Saturday". Whether merging pre-built code fits the hackathon's rules is for Yesh and Jack.
2. **A product decision met overnight is proposed, marked and built against**, not chosen
   silently and not skipped. Every one is listed in `docs/DECISIONS-PENDING.md` with the
   alternatives and why they lost, and its requirement row's Source cell says
   `Proposed overnight, 2026-12-04 — pending Yesh/Jack`. Reversing one means editing the row
   first, then the code.

## Rules for every agent working from this plan

- Read `CLAUDE.md`, `docs/REQUIREMENTS.md`, `docs/ORCHESTRATION.md` and this file first. Work
  only on the `REQ-ID`s and the directories your task names.
- Test first: the test named in `RTM.md` for a `REQ-ID` is written before the code.
- Do not `git commit`, `git push`, switch branch or rewrite history. The Orchestrator commits.
- Do not add an npm dependency unless the task cannot be done without it; if you add one, say so
  in your report. Do not run `npm install` while another agent might be (ask in your report
  instead, if unsure).
- Nothing personal goes into the repo: no absolute paths from a developer's machine, no names
  of private folders, no voice recordings, notes, or outputs from Yesh's own films, no keys.
- A third-party fact (a price, a limit, how a service behaves) is used only if a file in
  `docs/evidence/` says it, with a URL, a retrieval date and the quoted words. Only the Source
  curator adds files there. Our own measurements go in `docs/research/`.
- Do not mark anything `passing` in `RTM.md` unless you are the Verifier for it. An
  Implementer's report is a claim.
- The package is CommonJS by default (the existing `tools/check-rtm.js` needs that). Write Node
  scripts as `.mjs` or TypeScript, not `.js` with `import`.
- Say plainly in your report what you ran, what passed, what you did not check.

## Layout

| Path | What | Requirements |
|---|---|---|
| `engine/` | The launch style's engine: reusable three.js scene parts, the frame contract, a sample scene, the short guide | `A5`, `REQ-TECH-14` |
| `worker/` | What runs in the per-job container: the render pipeline, the image | `REQ-TECH-12`, `13`, `REQ-PROD-47` |
| `lib/ledger/` | Budget ledger: credits, caps, reservations | `REQ-TECH-08`, `REQ-PROD-42`–`45`, `51`–`53`, `REQ-MON-11` |
| `lib/jobs/` | Jobs: stages, resume, attempts, the concurrency limit | `REQ-PROD-49`, `50`, `56` |
| `lib/agent/` | The agent-runner interface, ceilings, a scripted stand-in | `REQ-PROD-46`, `48`, `REQ-TECH-14` |
| `supabase/migrations/` | SQL, applied to local Postgres in tests and to Supabase when deployed | `REQ-TECH-10` |
| `tests/` | One file per requirement, named as `RTM.md` names it | all |
| `tools/render-bench/` | The render benchmark's scripts | — |
| `docs/research/` | Our own measurements and design research | — |
| `docs/evidence/` | Third-party facts (Source curator only) | `REQ-EVID-01` |

Run: `npm install`, `npm run db:up` (local Postgres in Docker, port 54329), `npm test`,
`npm run typecheck`, `node tools/check-rtm.js`.

## Tasks

Status: `todo` · `running` · `built` (Implementer's claim) · `verified` (a Verifier re-ran it) ·
`blocked`.

| # | Task | Role | Depends on | Status |
|---|---|---|---|---|
| 1 | Scaffold: package, test runner, local database, this plan | Orchestrator | — | built |
| 2 | Evidence: worker-host candidates for `A4` | Source curator | — | running |
| 3 | Evidence: provider prices for every paid step (`REQ-PROD-44`) | Source curator | — | running |
| 4 | Research: ledgers, charging once, queues on Postgres; headless-Chrome rendering and joining segments | Source curator | — | running |
| 5 | `A5`: the engine, a sample scene and the short guide into `engine/` | Implementer | — | running |
| 6 | Requirements: break down `REQ-TECH-08`, `12`, `13` (`REQ-TECH-15`–`44`, v1.3-proposed), RTM rows; `02`/`14` still to do | Orchestrator | 2, 3, 4 | built — to be revised against the research notes |
| 7 | Budget ledger | Implementer | 6 | todo |
| 8 | Render pipeline and worker image | Implementer | 5, 6 | todo |
| 9 | Jobs: stages, resume, attempts, concurrency | Implementer | 7 | todo |
| 10 | Agent-runner interface, ceilings, scripted stand-in; one job end to end with stand-ins | Implementer | 8, 9 | todo |
| 11 | Verifier pass on 5, 7, 8 | Verifier | 5, 7, 8 | todo |
| 12 | Verifier pass on 9, 10 and the whole | Verifier | 9, 10 | todo |
| 13 | Web app skeleton (Next.js): the routes and a plain page to exercise them | Implementer | 7, 9 | todo |
| 14 | `docs/DEPLOYMENT.md` and `HANDOFF.md` brought up to date | Orchestrator | all | todo |

Not started tonight, and why: `REQ-TECH-01` (waits on `A2`), `REQ-TECH-06` (waits on `A3`),
anything in `REQUIREMENTS.md` §4.2.
