# HANDOFF

Session bridge only — authoritative over nothing. Where this disagrees with `REQUIREMENTS.md`
or `RTM.md`, they win.

## ▶▶ Side branch, Linux machine, 2026-12-04 (later the same day): read THIS first

Written by the Orchestrator session on Yesh's x86 Linux machine (16 cores, 31 GB, RTX 2060, Docker
with NVIDIA's runtime, Node 22, Chrome 158). It replaces, for the side branch, the plan in the
section below and parts B and C of `docs/HANDOVER-PROMPT.md`: the design changed during the day.
The rules in `docs/HANDOVER-PROMPT.md` still hold (read them: commits under Yesh's name only, no
shorthand with Yesh, video quality waits for Yesh's lead, Opus for agents).

**The design changed (Yesh's decisions 69 to 85 in `docs/DECISIONS-PENDING.md`; rows marked
v1.4-proposed in `docs/REQUIREMENTS.md` sections 3.1.5, 3.1.6, 5.2, 5.3).** One credit balance per
customer, credits taken as they are spent, no reservations, ViralFarm absorbs no provider cost;
a project is an open loop (the customer sends, the agent works, the agent shows a question, a plan
or a video); one resumable agent conversation per project on Anthropic's Agent SDK, whose requests
to Anthropic pass through our billing proxy; out of credits is a pause; checks on a video report to
the agent and only technical faults refuse it. The OLD design's code (`lib/ledger`, `lib/jobs`,
`lib/pipeline`'s stage machine, `lib/agent`) is still in the tree, untouched and not retired; the
new code sits beside it. Its rows are to move to section 9 when it is retired (not done).

**What was built today, and its state.** "Verified" means a separate Verifier agent's report in
`docs/verification/`; "built" means an Implementer's tests pass and the Orchestrator re-ran them.

| Part | Where | State |
|---|---|---|
| Credit balance, plan and bought credits, month start, reports | `lib/credits/`, migration `20261204060000` | three fix rounds; third Verifier: bookkeeping right, "not yet for customers' money"; **fourth verification was running when this was written** (`docs/handover/credits-gateway-verify-4.md`) |
| Billing proxy for the agent's requests to Anthropic (code name "gateway"; Yesh wants it renamed, e.g. "Anthropic billing proxy": not done) | `lib/gateway/` | same as above |
| Projects: send, work, show; pause and resume; storage; crash report | `lib/projects/`, migration `20261204070000` | built; **verification running** (`docs/handover/projects-runner-render-verify.md`) |
| The real agent for one turn, on the Agent SDK | `lib/runner/` | built; one real request made; verification running (same file) |
| Voice on ElevenLabs, with word timings | `lib/voice/` | built; checked with a free key (2 requests); verification running |
| Harmful-content check of each input | `lib/screening/` | built against a scripted model only; still uses a wrapper charger and its own table: `lib/credits` now accepts `kind: 'screening'` on a run credential, so the wrapper can go (three lines, listed in the commit message of `4a63054`'s Implementer report: change `screener.ts` to pass `kind`, give the host `new CreditsCharger(pool)`) |
| The renderer as the agent's tool, charged by blocks, checks as reports | `lib/render/` | built; verification running. Modes: `sandbox` (container, software drawing, far too slow: 131 s per second of film) and `local-gpu-test-only` (no container, 35 to 39 s per second of film) |
| Graphics card inside the job container (`RENDER_MODE=sandbox-gpu`) | `worker/`, `lib/host/`, `lib/render/` | **being built when this was written** (`docs/handover/render-gpu-container.md`). Yesh wants this instead of rendering without a container |
| A local page to drive a project by hand | `tools/studio/` | built; dry mode works; the real-run path has never been run |
| Render fixes on x86 (road missing from small drafts, container left on abort, Chrome on the card) | `engine/`, `lib/host/` | built, re-run by the Orchestrator, not seen by a Verifier |

Evidence and measurements added: `docs/evidence/agent-sdk.md`, `elevenlabs-credits.md`,
`elevenlabs-api.md`; `docs/research/agent-sdk-gateway-probe-`, `runner-smoke-`, `voice-probe-`,
`render-tool-2026-12-04.md`.

**Agents that may have been cut off.** Each was told to keep a file in `docs/handover/` current.
Read it, check `git status` for their uncommitted files (Verifier tests are named `*-verify*`),
and continue or restart that agent. Nothing uncommitted of theirs has been reviewed.

**Next steps, in order.**
1. Take the fourth credits-and-proxy verification to a plain "yes, with customers' money" (fix
   round, then verify again). Known and not fixed: the `credit_balances` view a customer reads
   still counts an expired purchase until the sweep runs.
2. Take the projects/runner/voice/render verification's faults through a fix round.
3. Finish the graphics card in the container; then decide the render route for Modal.
4. **The first real video** (never run). Yesh approved a limit of USD 3 and the model
   `claude-sonnet-5-5`. Settings are prepared in `tmp/studio/real.env` and the idea in
   `tmp/studio/first-idea.txt` (both git-ignored, so on this machine only; the idea: a kid in a
   town where everyone turns into a cat at night, suspense, then he feeds them a fake brand's cat
   food; funny in the pictures as well as the narration). Start with "plan first". Wait for the
   Verifier's answer on whether one real run is safe, and use the container with the card, not the
   mode without a container, unless Yesh says otherwise. Command in `tools/studio/README.md`.
   Its purpose is to prove the machinery and measure the cost, not to make a good film.
5. Small, known: keep `renders/draft.*` between turns (`lib/projects`); `lib/projects` lacks read
   functions the page works around (list projects, conversation for display, code versions,
   ranged read of the video); upgrade vitest to version 5 (npm audit: 6 warnings, all from the
   test runner, none from the SDK); `tests/ledger-verify4-split.spec.ts` picks migrations by
   position and fails; re-label the adversarial FAULT tests in `render-verify3/4` (decision 65).
6. `REQ-TECH-78` (compare our records with each provider's own figures): needs an evidence file on
   Anthropic's, ElevenLabs' and Modal's usage reports first.
7. Retire the old design's code and move its rows to section 9.
8. Deployment, needing Yesh's accounts: Supabase, Modal (with a graphics card), Stripe (starting
   a billing month is `startBillingMonth`, to be called when a plan payment arrives), web host.

**Open with Yesh** (ask one at a time, with a recommendation): the rollover cap (recommended: one
month of the plan's credits); `RENDER_BLOCK_SECONDS`; `CREDIT_COVERS_USD_MICROS` and the other
prices (after the first real video's measured cost); whether the customer-facing reminder before
bought credits expire is in scope; plan credits being spent before bought ones was the
Orchestrator's addition.

**Money spent so far:** under one cent at Anthropic (about USD 0.002), 53 characters of a free
ElevenLabs plan. Keys are in `.env` (`ANTHROPIC_API_KEY`, limit USD 10 set by Yesh;
`ELEVENLABS_API_KEY`, free plan: non-commercial, testing only).

**Docker:** two agents at once are safe for memory on this machine (one render uses about 5.6 GB);
they slow each other, so timings taken together are not clean. One test file per invocation.

## ▶ Side branch `yesh/overnight-2026-12-04`: read this first if you are on it

**This section describes the side branch only. `main` is as the section below it says.** Written
by Yesh's Claude; last updated 2026-12-04 when the work moved from Yesh's Mac to a Linux machine.
A fresh agent should start from `docs/HANDOVER-PROMPT.md`, which says what to read and do.

**What the branch holds.** The parts of the video back end that need no outside account,
specified, built and attacked by separate Verifiers in four phases. Nothing is deployed; nothing
has called a real provider; no web app exists.

| Part | Where | State at the handover |
|---|---|---|
| Engine, sample film, short guide (`A5`) | `engine/` | verified; one new fault below |
| Render pipeline, worker image | `worker/` | verified three times; last two commits unverified |
| Sandbox host (local Docker) | `lib/host/` | `REQ-TECH-41`–`43` passing |
| Budget ledger | `lib/ledger/` | verified four times; `8c21c6f` unverified |
| Jobs | `lib/jobs/` | verified four times; `8c21c6f` unverified |
| Agent interface, per-call cost gate, scripted stand-in | `lib/agent/` | verified three times; `8c21c6f` unverified. **No real agent exists** |
| Pipeline: one job end to end with stand-ins | `lib/pipeline/` | resumes after a crash at every stage (phase 3); phase 4 incomplete; `d09a4c1` barely tested |
| Ops: health, job history, alerts, scheduler, cost report | `lib/ops/` | verified twice; `8c21c6f` unverified |
| Crash-proof provider cost records (`REQ-TECH-67`, `68`) | `lib/ledger/calls.ts`, `lib/ops/reconcile.ts` | built, unverified, **not wired into `lib/pipeline`** |

`RTM.md` at the last Verifier pass: 46 passing, 14 failing, 64 planned (134 live rows).
`docs/BUILD-PLAN.md` has the task table; `docs/verification/` has every report.

**Unfinished at the handover (the next work, in order).**

1. Commit `d09a4c1` (sampled time-only check, probes at every frame, colour draft comparison)
   was stopped mid-run. Passing after its edits: `req-tech-33` (19/19), `req-tech-34` (5/5).
   Edited after its last run: `req-tech-39`. **Not run after the changes:** `req-tech-56`, `57`,
   `60`, `pipeline-verify-final`, `pipeline-verify2-sly`, `pipeline-verify2-resume` (these two
   have never been run at all), `ops-verify-log-worker`, every `render-verify*` file.
2. **A fault found at the stop:** in the software renderer the sample film's late frames (81,
   90–92, 98, 100, 102, 104 at 15 fps) are drawn without the road at scale 0.5 and 0.25, and a
   real draft of frames 90–104 is refused as `draft-mismatch` (2 of 2 runs). Cause not found;
   likely the engine or the sample film (layers laid flat on the ground). `worker/README.md`.
3. Verifier tests expected to need attention under decision 65 (checks catch accidents, not
   films written to cheat): the history FAULT tests in `render-verify3-history` and the
   order-aware one in `render-verify4-draft` are adversarial and should be re-labelled out of
   scope; `render-verify2-time` › "history only between grid points" needs
   `TIME_CHECK_MODE=full` or re-labelling; `render-verify4-draft` › unhashed and
   `pipeline-verify2-sly` need rewriting (the Implementer's reasons are in the commit's
   report, summarised in `worker/README.md`). `ledger-verify4-split` picks migrations by
   position and fails since two newer migrations were added; it should pick by file name.
4. Wire `REQ-TECH-67` into `lib/pipeline`. In an agent stage's run request:
   `beforePaidCall` calls `openProviderCall(pool, {callId: intent.callId, jobId, stage, attempt:
   claim.attempt, provider, unit: 'tokens', worstCaseMicros: intent.worstCaseMicros})` and
   answers `{ok:false, reason:'claim lost'}` when it is refused; `onCall` calls
   `closeProviderCall(pool, {callId, actualMicros: call.costMicros, units, providerRequestId,
   confirmed: call.usage !== null})`; `onCallNotSent` closes the call at 0. Await all closes
   before `finishStage` or `failAttempt`; a failed close is not fatal. The voice call opens with
   `stage: 'voice'`, `unit: 'characters'` and its worst case, and closes with the real cost, or
   `confirmed:false` if the send throws. `tests/req-tech-67.spec.ts` has a working example.
5. A Verifier pass over `8c21c6f` and `d09a4c1`.
6. Rows to amend, wording proposed by the Implementers:
   - `REQ-TECH-33`: "A frame depends only on its time. Each chunk's keyframe-grid frames and the
     frame after it are drawn first by a fresh browser and must equal the run's. By default
     (`TIME_CHECK_MODE` sampled) one more fresh page also draws the chunk's last frame, its
     first, and `TIME_CHECK_SAMPLES` − 2 frames at random, each without drawing the frames
     before it, and each must equal the delivered frame. `full` redraws every frame. A film
     that fails any of these fails the render. The check targets accidental state (carried
     state, unseeded randomness, stepped simulation); a dependence confined to unsampled
     frames, or a film written to tell checks from the run, is not guaranteed to be caught."
   - `REQ-TECH-39`: add "compared with the full-size picture in colour, per channel, at
     `DRAFT_MATCH_FRAMES` frames a segment; a small faint mark (under about 60 px) can pass."
   - `REQ-TECH-56`: add "inspected at every frame of the draft (subjects, geometry), and the
     final at every frame of the final; the final passes the same checks."
   - `REQ-TECH-57`: add "from the files the passing check saw, with nothing of the job's
     running in between; every file the film's page can load is in the film hash, and the page
     is refused any file the hash leaves out."

**Decisions Yesh made on 2026-12-04 (Jack not yet asked), all in `DECISIONS-PENDING.md`:**
- 1: the hackathon's rules allow code built beforehand.
- 51: an overshoot of the agent's spend limit is recorded and covered by a small extra in the
  hold. **Later the same day Yesh asked for a hard limit to be investigated first.**
- 63: worker host is Modal now, AWS EKS later. No Modal account exists yet.
- 65: render checks catch accidents, not films written to cheat; sampled check by default.
- 66: provider costs must survive a worker crash (built as `REQ-TECH-67`, `68`).
- 67: the first real agent runs on Anthropic's Agent SDK in our worker, with only our tools.
- 68: proposed change to `REQ-PROD-49`: one conversation per job, stages as save points, one
  generic review pause. **Not built; `lib/jobs` and `lib/pipeline` follow the old row.**

**Measured facts that drive the next choices.**
- Software render of the sample on 4 cores: about 48 s of drawing per rendered second at full
  size, plus 17 s of checks in sampled mode (70 s in full mode). A 60-second film is still about
  an hour in one software container. A graphics card on the Mac drew a heavy frame in 0.7 s
  against 12 s in software on 2 cores. Nothing has been measured on a Linux graphics card or
  on Modal.
- The development Mac ran out of memory with two agents running render tests at once.

**The four open assumptions.** `A5`: done here as an extraction (2); no LICENSE (23). `A4`:
Modal chosen by Yesh (63), no adapter. `A2`, `A3`: untouched.

**Things that matter for the launch whether or not this branch is merged** (details in
`docs/DEPLOYMENT.md`): Supabase's built-in mail reaches only the project's team (a custom SMTP
sender or Google sign-in is needed); TikTok keeps posts from an unaudited app private; file
size against Supabase's and the posting provider's upload limits (Yesh: lower the bitrate to
what the platforms recommend, and pay for storage if needed); `REQ-PROD-17` and `REQ-PROD-44`
conflict (26).

**Traps on this branch.**
- The suite renders video and takes hours; run one file at a time. Some Verifier tests are
  meant to fail: each is titled FAULT and named in a report.
- Everything was built and measured on an Apple-silicon Mac. On x86 Linux the image identity,
  and possibly pixel-level thresholds, will differ.
- The test database is plain Postgres with a shim for Supabase's roles. **No migration has ever
  been applied to a real Supabase project.**
- Three config values have no default and the code throws without them:
  `PLAN_MONTHLY_CREDITS`, `FREE_TIER_CREDITS`, `MAX_CONCURRENT_JOBS`.
- Commits are under Yesh's name only (his instruction); the first eighteen of the branch carry
  a co-author line and are already pushed.

---

## ▶ Pick up here (next session — Yesh's Claude, or anyone)

**Two things are due Friday 2026-12-04, before any more requirements work matters:**

- **`A5`:** commit Yesh's code-video engine (`hamster/`) and the launch style's short guide into
  this repo, with the "shrink film" as reference output. The whole generation step (§3.1.4) now
  depends on it.
- **`A4`:** pick the worker host for the per-job sandboxed containers (`REQ-TECH-13`), checked
  against an evidence file.

**Then the next requirements task: break down `REQ-TECH-08` (budget enforcement).** After that,
continue down the `REQ-TECH` list in "What to do next". No product code yet; the build is Saturday.

Before starting, read `docs/REQUIREMENTS.md` in full (especially §3.1.3, §3.1.4, §5) and
`docs/RTM.md`. `docs/design/video-service.md` is Yesh's engine design that v1.2 merged; where it
and `REQUIREMENTS.md` differ, `REQUIREMENTS.md` wins (several of its "proposed" points were
decided differently, e.g. no top-ups, no markup on Day-1).

How the breakdown has been done so far — keep doing it the same way:

1. **Add rows; change existing rows only deliberately.** A breakdown adds rows with the next free
   ID (next free: `REQ-PROD-57`, `REQ-MON-12`, `REQ-TECH-15`) and a `Refines` column naming the
   parent. A `REQ-TECH` breakdown goes in a new `### 5.1 Granular breakdown` table under §5. If a
   decision really changes an existing row: amend it in place and say so in its Source cell, or
   move it to §9 with the ID as the first cell (`` `REQ-X-NN` ``) and a reason. Never delete one.
2. **Decisions belong to the humans, not Claude.** Where a sub-requirement needs a product
   choice, ask the person you're working with (AskUserQuestion, a recommended option first,
   each question standalone) — don't pick silently. Record the choice and *why the alternatives
   lost* in the Source column, as `Decision, <date> — <reason>`.
3. **Every new row gets an RTM row** in `docs/RTM.md`: `tests/req-<area>-<nn>.spec.*` with
   a one-line concrete assertion, status `planned` (or `n/a` with a reason if not testable). A row
   moved to §9 keeps its RTM row, marked `n/a — rejected`.
4. **Run `node tools/check-rtm.js`** after each batch. It must print "All N live requirements
   have an RTM row." (currently 80). Rejected IDs are excluded from N.
5. **Third-party facts need evidence.** Any claim about a provider's price, limit, or behavior
   must trace to a file in `docs/evidence/` (`REQ-EVID-01`). If it doesn't exist yet, write the
   requirement as "must be decided against an evidence file", list it under "Evidence needed",
   and don't state the number.
6. Bump the version line at the top of `REQUIREMENTS.md` (v1.2 → v1.3) once a batch lands,
   update this file, then commit.

For `TECH-08` specifically, already fixed: the period (calendar month UTC, `PROD-42`), credits
(`PROD-43`), worst-case reservation (`PROD-44`), atomicity (`PROD-45`), agent ceilings
(`PROD-48`), one charge per stage ID with reruns/failures/refusals at ViralFarm's cost
(`PROD-51`–`53`), and the plan allowance that all caps must fit inside (`MON-11`). Still open:
what a ledger entry and a reservation record contain, how manual and autopilot caps stay separate
in the data, what happens to a reservation left open by a crashed worker (it must not lock budget
forever, and it must fit `PROD-49`'s resume), and how spend-vs-cap (`PROD-32`) is computed.

## Current state (2026-12-03, end of second session)

- `docs/REQUIREMENTS.md` is **v1.2**, 80 live requirements, all with an RTM row.
  - **v1.1** decided: magic-link accounts; monthly UTC budget period; credits (1 = $0.01
    provider cost) with worst-case reservation; $19/month subscription activated only by a
    verified webhook; free video counts against the cap, preview-only with Post opening
    Checkout; Vercel + Supabase.
  - **v1.2** merged Yesh's `design.md`: **code-made video** (an agent writes three.js against the
    style's engine, headless Chrome + ffmpeg render it, in a sandboxed container per job)
    replaces stock B-roll. Jobs move through saved stages and resume after a crash; up to 3
    attempts per stage; failed/refused work costs the creator nothing. Added revisions,
    prompt screening, a check stage, a concurrent-job limit, and a monthly plan credit
    allowance (`MON-11`). Businesses as an audience, top-ups/markup and a multi-style picker
    went to Future (§4.2).
- `tools/check-rtm.js` had a second bug, fixed this session: it didn't recognise backticked
  IDs in §9, so rejected requirements were still counted live. Verified both ways (a rejected
  ID's RTM row can be removed, a live one can't).
- `docs/RTM.md` rows are all `planned` or `n/a`. No code exists yet.
- **Open:** `A2` (posting provider) and `A3` (Stripe mode), Saturday morning; `A4` (worker host)
  and `A5` (engine in repo), Friday.
- **Two config values have no number yet:** `PLAN_MONTHLY_CREDITS` and `FREE_TIER_CREDITS`
  (`MON-11`). They must be set from one real measured job's cost, before the customer is charged.

## What to do next

1. Resolve `A5` and `A4` (Friday), then `A2` and `A3` (Saturday morning).
2. **Measure one real job's cost** on Yesh's engine, then set `PLAN_MONTHLY_CREDITS`,
   `FREE_TIER_CREDITS` and `MAX_CONCURRENT_JOBS`. That cost also answers whether $19/month
   leaves any margin.
3. **Break down `REQ-TECH-*`**, in this order:
   - `TECH-08` budget ledger (see "Pick up here").
   - `TECH-13` worker/sandbox: container lifecycle, what the container can reach, how a job is
     handed to a fresh worker (`PROD-49`). Needs `A4`.
   - `TECH-12` render: output spec (1080×1920, codec, duration bounds), frame rate, draft vs.
     final render.
   - `TECH-02` + `TECH-14` LLM/agent: the timeline's output schema (beat type, text, duration),
     validation, model per stage, the ceiling values for `PROD-48`.
   - `TECH-06` Stripe: subscription-mode Checkout, webhook signature verification, duplicate
     webhook delivery handled safely. `A3` only picks live vs. test mode.
   - `TECH-03` TTS: voice choice, sync data for `PROD-47`.
   - `TECH-01`: hold until `A2` is resolved.
4. **Evidence needed** (Source curator role): provider price constants for every paid step
   (`PROD-44`), worker-host candidates and their limits (`A4`), and how Ayrshare (or the
   fallback) receives a video file (`TECH-11`).
5. Then hand to the Orchestrator for the dependency-ordered task list (`ORCHESTRATION.md`).
6. The commercial pass condition is a real $19 charge from the named customer (`REQ-MON-03`),
   which tests alone don't satisfy.

## Traps for a fresh session

- Credits are **never sold** on Day-1. The plan includes an allowance (`MON-11`); don't build
  top-ups, packs, or a markup (Future, §4.2).
- Don't unlock the plan from the Checkout success redirect, only from the verified webhook
  (`REQ-MON-08`).
- Don't add a download button to the free video (`REQ-MON-10`). It's the paywall moment.
- Stock footage is **gone** (§9). Don't build Pexels/Pixabay or a B-roll assembler.
- Generation never runs inside a Vercel function. It runs in the per-job worker (`TECH-13`).
- Don't start `REQ-TECH-01`/`06`/`13` code before `A2`/`A3`/`A4` are resolved.
- Don't build anything from §4.2 (Future). Flag it as a possible new requirement instead.
- `RTM.md` `planned` rows are not evidence anything works. Only a Verifier-confirmed `passing` is.
- The "share a trending TikTok link" mechanic is **rejected** (§9). Don't resurrect it.
