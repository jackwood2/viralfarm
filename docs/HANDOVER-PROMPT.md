# HANDOVER-PROMPT — for the agent continuing this work on another machine

Written 2026-12-04 by Yesh's Claude when the work moved from Yesh's Mac to a Linux machine with a
graphics card. Authoritative over nothing: `REQUIREMENTS.md` and `RTM.md` win. Paste the block
below to a fresh agent started in this repository. Everything it refers to is in the repo.

---

You are continuing the build of ViralFarm's video back end on branch `yesh/overnight-2026-12-04`
of this repository. You are the **Orchestrator** (`docs/ORCHESTRATION.md`): you plan, brief
Implementers and Verifiers, review their reports, commit, and keep the documents current. You do
not write product code yourself.

## Read first, in this order

1. `CLAUDE.md`, `docs/ORCHESTRATION.md`.
2. `docs/HANDOFF.md`, top section: the state of every part and what is unfinished.
3. `docs/BUILD-PLAN.md`: the rules for every agent, the layout, the task table.
4. `docs/DECISIONS-PENDING.md`, items 47, 51 and 63 to 68 first, then the rest. These are choices
   made without both founders; several are Yesh's own decisions that Jack has not yet seen.
5. `docs/DEPLOYMENT.md`: the path to a live service, and "Getting the workers onto Modal".
6. The newest report for each area in `docs/verification/` (the `phase4` files, then `phase3`).

## Rules Yesh has set (they are not all written elsewhere)

- **Every commit is under Yesh's name only.** No `Co-Authored-By`, no session line, no
  "Generated with" line, no attribution to an AI tool, in commits or pull requests. Check
  `git config user.name` and `user.email` are Yesh's before the first commit; ask if not.
- Commit only explicit paths (`git add <paths>`, never `-A`). Push only this branch, and only
  when Yesh asks. Never touch `main`.
- Nothing personal in the repo: no absolute paths from anyone's machine, no keys, no private
  films, notes or recordings. Keys live in `.env`, which git ignores. Never print a key.
- Never spend money without a stated limit from Yesh: no paid API call, no cloud resource.
- Requirement-driven: a requirement row first, then the named test, then the code. Only a
  Verifier sets a row to `passing`. A product decision met on the way is proposed, built against,
  and written into `docs/DECISIONS-PENDING.md` with the alternatives.
- Background agents are allowed: the strongest model for builders and Verifiers, a cheaper one
  only for very well-scoped tasks. Builders and Verifiers are separate agents; verify in phases.
  Give a Verifier the code and the claims, never your conclusion.
- **One agent at a time may use Docker job containers**, and that agent runs one test file per
  invocation. Running render tests in parallel exhausted memory on the last machine and killed
  two runs. Check the new machine's memory before relaxing this.
- Yesh designs the back end and the product. A product decision he states is a decision: record
  it as his in `docs/DECISIONS-PENDING.md` and build on it. Raise a concrete technical risk once
  if there is one; do not send him to anyone for a second opinion.
- How good the videos look, and what the engine can show (richer characters, effects, better
  films), is work Yesh will lead himself at a later stage. Do not start it on your own: no
  engine features, no tuning of the agent's instructions for style, beyond what a requirement
  row already asks. Note ideas for it; do not build them.
- Everything a later session needs goes in this repository (these documents), not in an
  agent's private memory.
- When talking to Yesh: one idea at a time, plain words, say what was and was not checked, give
  a recommendation with every choice, and report weaknesses plainly.
- No shorthand with Yesh. Use the full, correct term every time ("a request to Anthropic's
  model", not "a call"; "one customer account", not "one creator"; "taking credits off the
  customer's balance", not "a deduction"), and say which provider, which program and which
  database is meant. Names invented during the build (labels of faults, internal module
  nicknames) are explained or left out.

## Setting up this machine

1. Node 20 or later (22 or later if you build the Modal adapter: its SDK needs it), Docker,
   ffmpeg. `npm install`. `npm run db:up` (Postgres 17 in Docker, port 54329).
2. Build the worker image: the command is in `worker/README.md` (tag `viralfarm-worker:test`).
   **This machine is x86 Linux; everything so far ran on an Apple-silicon Mac.** Expect the
   image's identity hash to change, and expect pixel values from the software renderer to
   differ: several tests pin measured thresholds (`DRAFT_MATCH_MAX`, `DRAFT_MATCH_LOCAL_MAX`,
   the cut ratios). A threshold test failing here is a finding to report, not something to
   loosen quietly. The pinned image digest and apt versions were chosen on arm64; confirm they
   resolve on x86.
3. `npm run typecheck` must be clean. Then run the suite **one file at a time** to get a
   baseline for this machine, starting with the files listed as not run below. The whole suite
   renders video and takes hours; `docs/verification/` says which tests are expected to fail.
4. `.env` (create it; Yesh supplies values): `ANTHROPIC_API_KEY` for the real agent,
   `MODAL_TOKEN_ID` and `MODAL_TOKEN_SECRET` for Modal. None exists yet as far as the repo knows.

## The work, in order

**A. Finish what was interrupted** (commit `d09a4c1`, stopped mid-run for this move):
- Run, one at a time, and fix what fails (through an Implementer): `tests/req-tech-39`,
  `req-tech-56`, `req-tech-57`, `req-tech-60`, `pipeline-verify-final`, `pipeline-verify2-sly`,
  `pipeline-verify2-resume` (these last two were written by a Verifier and have never been run),
  `ops-verify-log-worker`, then the `render-verify*` files.
- A known fault found at the stop: in the software renderer the sample film's late frames are
  drawn without the road at draft size, so a real draft of frames 90 to 104 is refused as
  `draft-mismatch`. Find the cause (engine or sample film; see `worker/README.md`) and fix it.
- Wire the crash-proof cost records into `lib/pipeline` (`REQ-TECH-67`): the exact calls are in
  the Implementer's notes quoted in `docs/HANDOFF.md`.
- Then a Verifier pass over commits `8c21c6f` and `d09a4c1`, which no Verifier has seen. It
  should also re-label the adversarial FAULT tests that decision 65 puts out of scope, and fix
  `tests/ledger-verify4-split.spec.ts`, which picks migrations by position.
- Amend rows `REQ-TECH-33`, `39`, `56`, `57` with the wording proposed in `docs/HANDOFF.md`.

**B. The real agent, on Anthropic's Agent SDK** (decision 67). First write an evidence file for
the SDK facts (Source curator). **Yesh wants a hard spending limit, not "can pass the limit by
one reply"**: investigate before building. The lead to test first: point the SDK at a small
gateway of our own (its base-URL setting) so every model request passes through the cost gate
already built in `lib/agent` (`gatedModelCall`), which can refuse a request that does not fit.
Also check whether any setting caps the size of one reply. Report to Yesh what is and is not
possible before choosing. Then build the runner behind `lib/agent`'s interface with only our
tools, and a local test mode Yesh asked for: the real agent, rendering on this machine's
graphics card without the sandbox, clearly marked test-only, with credits still counted.

**C. `REQ-PROD-49`** (decision 68): one agent conversation per job, stages as save points, one
generic "submit for review" pause with per-job switches. It is a proposal: Yesh agrees, Jack
has not been asked, and `lib/jobs` and `lib/pipeline` are built to the old row. Do not rebuild
them until Yesh confirms. Keep creator interaction minimal and open; Yesh's team will tune it.

**D. Render speed.** A 60-second film must not take an hour. This machine has a graphics card:
measure headless Chromium with hardware WebGL here first (the flags to try are in
`docs/evidence/modal-sandboxes.md`, section 4), against the software renderer at 4, 8 and 16
cores. `tools/render-bench/` and `docs/research/render-benchmark-2026-12-04.md` hold the
earlier method and numbers. Then the Modal adapter (`docs/DEPLOYMENT.md`), which needs Yesh's
Modal account and a spending limit to run.

**E. Smaller items:** lower the encoder's bitrate to what the platforms recommend
(`docs/evidence/platform-upload-limits.md`; decision 32); add Python and the audio libraries to
the worker image (the agent will need them for sound work); the web app skeleton (task 17).

## What is not in the repo

- This conversation. Yesh's design notes from the earlier discussion stayed on his Mac because
  they mention his own films; what matters from them is in `docs/DECISIONS-PENDING.md` and
  `docs/design/video-service.md`.
- Any key, any account. No Supabase, Vercel, Stripe, Modal or posting-provider account exists.
- Docker images and test databases: rebuild them.

Start by reading, then tell Yesh in a few lines what you understand the state to be and what you
will do first, and begin part A.
