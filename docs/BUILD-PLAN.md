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
| `lib/agent/` | The agent-runner interface, ceilings, a scripted stand-in, the timeline's shape | `REQ-TECH-52`–`54` |
| `lib/host/` | The worker-host interface and a hardened local Docker host | `REQ-TECH-41`–`43` |
| `lib/pipeline/` | The worker, stage runners, the voice interface, the check stage | `REQ-TECH-56`–`60` |
| `lib/ops/` | Health report, job history, alert delivery, scheduler, logger, cost report | `REQ-TECH-61`–`66` |
| `supabase/migrations/` | SQL, applied to local Postgres in tests and to Supabase when deployed | `REQ-TECH-10` |
| `tests/` | One file per requirement, named as `RTM.md` names it | all |
| `tools/render-bench/` | The render benchmark's scripts | — |
| `docs/research/` | Our own measurements and design research | — |
| `docs/evidence/` | Third-party facts (Source curator only) | `REQ-EVID-01` |
| `docs/verification/` | Each Verifier's report | — |
| `docs/DECISIONS-PENDING.md` | Every choice made overnight, for Yesh and Jack | — |

Run: `npm install`, `npm run db:up` (local Postgres in Docker, port 54329), `npm test`,
`npm run typecheck`, `node tools/check-rtm.js`.

## Tasks

Status: `todo` · `running` · `built` (Implementer's claim) · `verified` (a Verifier re-ran it; the
row-by-row verdicts are in `RTM.md` and `docs/verification/`) · `blocked`. Updated 2026-12-04,
at the move to another machine (`docs/HANDOVER-PROMPT.md`); `git log` and `docs/verification/` are the record.

| # | Task | Role | Status |
|---|---|---|---|
| 1 | Scaffold: package, test runner, local database, this plan | Orchestrator | built |
| 2 | Evidence: worker-host candidates for `A4` (`docs/evidence/worker-hosts.md`) | Source curator | done |
| 3 | Evidence: provider prices (`provider-prices.md`), Supabase (`supabase.md`), platform upload limits (`platform-upload-limits.md`) | Source curator | done |
| 4 | Research: ledger, job queue, render and join, agent runtimes (`docs/research/`) | Source curator | done |
| 5 | `A5`: the engine, a sample film and the short guide in `engine/` | Implementer, Verifier | verified, fixed, re-verified once; a third guide test is in task 12 |
| 6 | Requirements: `REQ-TECH-15`–`66` proposed (v1.3-proposed), RTM rows | Orchestrator | built; every row waits on Yesh and Jack |
| 7 | Budget ledger (`lib/ledger/`, `REQ-TECH-15`–`30`) | Implementer, Verifier | verified twice; third fix round built; verified three times; a fix round from the third report is running (task 20) |
| 8 | Render pipeline and worker image (`worker/`, `REQ-TECH-31`–`40`, `44`) | Implementer, Verifier | verified twice; second fix round built (`e853d93`); verified three times; a fix round from the third report is running (task 20) |
| 9 | Jobs (`lib/jobs/`, `REQ-TECH-45`–`51`, `55`) | Implementer, Verifier | verified twice; third fix round built; verified three times; a fix round from the third report is running (task 20) |
| 10 | Agent interface, ceilings, timeline (`lib/agent/`, `REQ-TECH-52`–`54`) | Implementer, Verifier | verified once; fix round built (`c46a6bc`); verified twice; a fix round from the second report is running (task 20) |
| 11 | Sandbox and host interface (`lib/host/`, `REQ-TECH-41`–`43`) | Implementer, Verifier | verified once; fix round built (`1cd7775`); verified twice; a fix round from the second report is running (task 20) |
| 12 | Second-phase verification of 8, 10, 11 | Verifier | done (`docs/verification/render-host-agent-phase2-2026-12-04.md`) |
| 13 | Pipeline: worker, voice interface, check stage, one job end to end with stand-ins (`lib/pipeline/`, `REQ-TECH-56`–`60`) | Implementer | built; verified once; a fix round is running (task 20) |
| 14 | Watching the system (`lib/ops/`, `REQ-TECH-61`–`66`) | Implementer | built; verified once; a fix round is running (task 20) |
| 15 | Third-phase verification, three Verifiers: ledger, jobs and ops (database only); render, host and pipeline (the only one using Docker containers); the agent interface. Reports: `docs/verification/*-phase3-2026-12-04.md` | Verifier | done: 41 rows passing, 17 failing, 64 not yet built or not yet proven (`RTM.md`) |
| 16 | The real Claude runner behind `lib/agent`'s interface | Implementer | todo — needs an Anthropic API key and a yes to spending; how it is hosted is `docs/DECISIONS-PENDING.md` 39 and 51 |
| 17 | Web app skeleton (Next.js): the routes and a plain page to exercise them | Implementer | todo |
| 18 | A hosted implementation of `lib/host`'s interface | Implementer | blocked on `A4` |
| 19 | `docs/DEPLOYMENT.md` and `HANDOFF.md` kept current | Orchestrator | running |
| 20 | Fix rounds from the three phase-3 reports: the agent gate (`lib/agent`); the ledger, jobs and ops; the pipeline and render (the only one using Docker containers) | Implementer | done |
| 21 | Fourth-phase verification of task 20's fixes | Verifier | done for ledger, jobs, ops, agent (28 of 35 rows pass); **incomplete for pipeline and render** (stopped by a memory shortage; `docs/verification/pipeline-render-phase4-2026-12-04.md` lists what was not run). `RTM.md`: 46 passing, 12 failing, 64 planned |
| 22 | Fix round: phase-4 low faults in ledger, jobs, ops, agent; provider costs that survive a worker crash (`DECISIONS-PENDING` 66) | Implementer | built (`8c21c6f`); not verified |
| 23 | Fix round: sampled time-only check as the default (`DECISIONS-PENDING` 65); subject check on every draft frame; the unrun phase-4 tests. One Docker-using agent at a time: the development machine runs out of memory otherwise | Implementer | **stopped early for the move to another machine** (`d09a4c1`); `docs/HANDOFF.md` lists what was not run and one new fault |
| 24 | Wire task 22's in-flight cost rows into `lib/pipeline` | Implementer | todo, after 22 and 23 |
| 26 | Verifier pass over `8c21c6f` and `d09a4c1` | Verifier | todo |
| 27 | The real agent on Anthropic's Agent SDK, a hard spending limit investigated first, and a local test mode (`DECISIONS-PENDING` 67) | Source curator, Implementer | todo; needs an API key to run |
| 28 | `REQ-PROD-49` reworked: one conversation per job, stages as save points, a generic review pause (`DECISIONS-PENDING` 68) | Orchestrator, Implementer | blocked until Yesh and Jack confirm |
| 29 | Render speed on a Linux graphics card and at 4, 8, 16 cores | Implementer | todo |
| 25 | Modal host adapter (`DECISIONS-PENDING` 63; `docs/DEPLOYMENT.md`, "Getting the workers onto Modal") | Implementer | todo; needs Node 22 and Yesh's Modal account to run |

Not started, and why: `REQ-TECH-01` (waits on `A2`), `REQ-TECH-06` (waits on `A3`), the account,
channel, caption and posting requirements (`REQ-PROD-01`–`03`, `06`, `07`, `09`–`16`, `25`–`41`),
anything in `REQUIREMENTS.md` §4.2.
