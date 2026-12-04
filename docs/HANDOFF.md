# HANDOFF

Session bridge only — authoritative over nothing. Where this disagrees with `REQUIREMENTS.md`
or `RTM.md`, they win.

## ▶▶ Side branch, Linux machine, 2026-12-04 (late evening): read THIS first

Written by the Orchestrator session on Yesh's x86 Linux machine (16 cores, 31 GB, RTX 2060, Docker
with NVIDIA's runtime, Node 22, Chrome 158). It replaces, for the side branch, the plan in the
section below and parts B and C of `docs/HANDOVER-PROMPT.md`: the design changed during the day.
The rules in `docs/HANDOVER-PROMPT.md` still hold. Read them. The ones most easily broken: every
commit under Yesh's name only, no AI attribution; push only when Yesh says "push"; no shorthand
with Yesh (full terms: "a request to Anthropic's model", "the customer's credits"); one idea at a
time with a recommendation; video quality and engine features wait for Yesh's lead; Opus for
agents (Sonnet only for small, tightly scoped tasks); agents keep a file in `docs/handover/`
current as they work, because a usage limit has already cut every agent off once.

**The design changed (Yesh's decisions 69 to 85 in `docs/DECISIONS-PENDING.md`; rows marked
v1.4-proposed in `docs/REQUIREMENTS.md` sections 3.1.5, 3.1.6, 5.2, 5.3, and `REQ-TECH-78`).** One
credit balance per customer, credits taken as they are spent, no reservations, ViralFarm absorbs
no provider cost and the customer never pays twice; plan credits trimmed to a cap and re-granted
in one step when a billing month starts; bought credits last 12 months; no free tier for now; a
project is an open loop (the customer sends, the agent works, the agent shows a question, a plan
or a video); one resumable agent conversation per project on Anthropic's Agent SDK, whose requests
to Anthropic pass through our billing proxy; out of credits is a pause; checks on a video report
to the agent and only technical faults refuse it. The OLD design's code (`lib/ledger`, `lib/jobs`,
`lib/pipeline`'s stage machine, `lib/agent`) is still in the tree, untouched and not retired; its
rows are to move to section 9 when it is (not done).

**State of each part.** "Verified" means a separate Verifier agent's report in
`docs/verification/`; "built" means an Implementer's tests pass and the Orchestrator re-ran some.

| Part | Where | State |
|---|---|---|
| Credit balance, plan and bought credits, month start, reports, scheduled sweeps | `lib/credits/`, `lib/ops/`, `tools/ops/run-scheduler.ts`, migration `20261204060000` | four Verifier passes (reports 1 to 4); bookkeeping confirmed right against an independent model; fourth verdict "not yet for customers' money" for two faults; fix round `fe411a6` answers them; **fifth verification running** |
| Billing proxy for the agent's requests to Anthropic (code name "gateway"; Yesh agreed it should be renamed "Anthropic billing proxy": not done) | `lib/gateway/` | same as above |
| Projects: send, work, show; pause and resume; storage; crash report; read functions | `lib/projects/`, migration `20261204070000` | verified once (`projects-runner-render-2026-12-04.md`: six medium faults); fix round `99ebcac`; **being verified again** |
| The real agent for one turn, on the Agent SDK | `lib/runner/` | same |
| Voice on ElevenLabs, with word timings | `lib/voice/` | same. Rule now built: a voice charge is returned only when the provider is known not to have billed; an unknown outcome keeps the charge and alerts the team. **Whether the customer or ViralFarm should carry that uncertainty is a question for Yesh** (the Verifier was asked for its view) |
| Harmful-content check of each input | `lib/screening/` | same; now charged through `lib/credits` with kind `screening` |
| The renderer as the agent's tool, charged by blocks, checks as reports | `lib/render/` | built; its attack tests (`tests/render-verify-tool-*`) were written and never run: the running Verifier is to run them |
| The job container on the graphics card (`RENDER_MODE=sandbox-gpu`, image `viralfarm-worker:gpu-test` from `worker/Dockerfile.gpu`) | `worker/`, `lib/host/`, `lib/render/` | built `e5772fe`, Orchestrator re-ran its test (8/8); not verified. Sample film's final: 227 s (software in the container: 917 s). The card is 5 to 13 % busy: saving each frame as a PNG is the slow part. A 60 s film projects to about 44 minutes draft plus final (not rendered); `RENDER_TIMEOUT_MS` (30 minutes) is too short for a 60 s final |
| A local page to drive a project by hand | `tools/studio/` | built, verified once, fixed (`99ebcac`, `e953f55`); dry mode works; **the real mode has never been run** |
| Render fixes on x86 | `engine/`, `lib/host/` | built `6d9604e`, re-run by the Orchestrator, not verified |

**Agents running when this was written** (each keeps a handover file; if cut off, read it, check
`git status` for their uncommitted files, and resume or restart):
- Verifier over both fix rounds: `docs/handover/verify-fix-rounds.md`, report
  `docs/verification/fix-rounds-2026-12-04.md`. It answers three questions at the top: is one real
  video safe to run now; can the credits and proxy be trusted with customers' money; the same for
  the project loop, voice and renderer. It is also re-judging about seventeen earlier Verifier
  tests that fail because behaviour was changed on purpose.
- Modal measurement: `docs/handover/modal-probe.md`, note `docs/research/modal-probe-2026-12-04.md`,
  scripts `tools/modal-probe/`. Its own limit is USD 3. **Anything it left running on Modal costs
  money: its handover file says what exists there and how to remove it. Check that first.**

**Next steps, in order.**
1. **The first real video** (never run), as soon as the Verifier says one run is safe. Yesh
   approved USD 3 and `claude-sonnet-5-5`. Everything is prepared on this machine in git-ignored
   files: settings in `tmp/studio/real.env` (renderer `sandbox-gpu`, a fresh database and data
   folder, voice "George", `AGENT_MAX_OUTPUT_TOKENS` set), the idea in `tmp/studio/first-idea.txt`
   (a kid in a town where everyone turns into a cat at night except him; suspense, it looks as if
   they will attack; he feeds them a fake brand's cat food and they love him; funny and unhinged
   in the PICTURES as well as the narration; a promo example). Command:
   `npx tsx --env-file=tools/studio/example.env --env-file=tmp/studio/real.env --env-file=.env tools/studio/server.ts`
   (check `tools/studio/README.md` for the order in which files win). Start with "plan first".
   Its purpose is to prove the machinery and measure the cost, not to make a good film. Do not
   delete `tmp/` between sessions. The ElevenLabs key is a free plan: non-commercial, tests only.
2. Take the Verifier's remaining faults through a fix round and verify again, until the answer on
   customers' money is a plain yes. Its deployment conditions so far: the scheduler process runs;
   the proxy's spill file is writable only by the proxy and replayed at start; the payment side
   calls only `startBillingMonth`; the team watches the alerts.
3. Modal: from the measurement, decide the render route (a container with a graphics card, or
   split across containers), then the adapter behind `lib/host`'s interface, then the host's
   requirement tests against it.
4. Small, known: rename "gateway"; `docs/DEPLOYMENT.md` should point to
   `tools/ops/run-scheduler.ts`; nothing schedules `lib/projects`' `sweepStrays`; raise
   `RENDER_TIMEOUT_MS`; the voice tool wants from `lib/credits` a charge that cannot be refused
   and an atomic swap from the upfront charge to the reconciled amount; upgrade vitest to version
   5 (npm audit: 6 warnings, all from the test runner); `tests/ledger-verify4-split.spec.ts` picks
   migrations by position and fails; `tests/req-tech-42` fails because the worker image now holds
   Agent SDK files its allow-list does not know; re-label the adversarial FAULT tests in
   `render-verify3/4` (decision 65).
5. `REQ-TECH-78` (compare our records with each provider's own figures): needs an evidence file on
   Anthropic's, ElevenLabs' and Modal's usage reports first.
6. Retire the old design's code and move its rows to section 9.
7. Deployment, needing Yesh's accounts: Supabase, Stripe (a plan payment calls
   `startBillingMonth`), a web host, a paid ElevenLabs plan before anything is sold.

**Open with Yesh** (ask one at a time, with a recommendation): who carries an unknown voice
outcome (above); the rollover cap (recommended: one month of the plan's credits);
`RENDER_BLOCK_SECONDS` (60 used as a test value); `CREDIT_COVERS_USD_MICROS`,
`RENDER_USD_MICROS_PER_SECOND` and the other prices (after the first real video and Modal's
price); whether a reminder before bought credits expire is in scope; plan credits being spent
before bought ones was the Orchestrator's addition; the extra kernel-driver surface of giving the
job container the graphics card (reported to him as an acceptable, normal trade; he has not
objected).

**Money.** Anthropic: about USD 0.002 spent of the USD 10 on the key; Yesh approved USD 3 for the
first real video. ElevenLabs: 53 characters of a free plan. Modal: Yesh's limit is **USD 10 for
all Modal testing, to be used sparingly**; the first measurement may use USD 3 of it. Keys are in
`.env` (`ANTHROPIC_API_KEY`, `ELEVENLABS_API_KEY`, `MODAL_TOKEN_ID`, `MODAL_TOKEN_SECRET`); never
print them; only the two Modal values may reach Modal.

**Docker:** two agents at once are safe for memory here (one render uses about 5.6 GB); three
containers on the one card worked; timings taken together are not clean. One test file per
invocation. Yesh also has a copy on his Mac (needs `npm install` and `npm run db:up` after
pulling; `npm run db:down` deletes the local database's data).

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
