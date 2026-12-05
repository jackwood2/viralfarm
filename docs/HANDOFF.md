# HANDOFF

Session bridge only — authoritative over nothing. Where this disagrees with `REQUIREMENTS.md`
or `RTM.md`, they win.

## ▶▶ Side branch, Linux machine, 2026-12-05 (hackathon day): read THIS first

Written by the Orchestrator session on Yesh's x86 Linux machine (16 cores, 31 GB, RTX 2060, Docker
with NVIDIA's runtime, Node 22). The rules in `docs/HANDOVER-PROMPT.md` hold: every commit under
Yesh's name only, no AI attribution; push only when Yesh says "push" (the branch is far ahead of
GitHub, nothing pushed since 603b2fc); no shorthand with Yesh (full terms, every new word
explained); one idea at a time with a recommendation; video quality waits for Yesh's lead; Opus for
agents (Sonnet only for small scoped tasks); every agent keeps a file in `docs/handover/`.
**Requirements first** (decision 93): a row in `docs/REQUIREMENTS.md` and `docs/RTM.md` before code,
tests first, only a Verifier sets `passing`.

**Decisions 86 to 95** (`docs/DECISIONS-PENDING.md`) were made on 2026-12-05: the agent runs
commands in a container of its own per project (86, built); the agent's own program is to MOVE
INTO that container (90; requirements written as `REQ-TECH-81` to `89`, nothing built; until then
it runs in the worker); every Modal cost is charged to the customer (88, not built); Modal
Sandboxes for both kinds of container (89, measured); posting to social accounts later, sign-in
ours (91); Stripe test mode and its hosted payment page (92); requirements first (93); the SDK's
own tools in the container (94); sign-in by email and password and by Google (95).

**What exists now** ("verified" = a Verifier's report in `docs/verification/`; latest is
`day2-2026-12-05.md`):

| Part | Where | State |
|---|---|---|
| Credits, billing proxy for Anthropic requests | `lib/credits`, `lib/gateway`, `lib/ops` | verified five times: yes with conditions for customers' money |
| Projects, the agent on the Agent SDK, voice, screening | `lib/projects`, `lib/runner`, `lib/voice`, `lib/screening` | verified three times; fine for a watched pilot, not unattended |
| Renderer, incl. the job container on the graphics card | `lib/render`, `lib/host`, `worker/`, `engine/` | fix rounds 6 and day-2 in (`e7d9d94`, `e07c0b8`); one render per card; safe on our own machine, NOT on a shared host (graphics memory can spill about 0.7 to 0.9 GB into the host before the watchdog acts) |
| "Run a command" tool | `lib/commands` | built `eaf5d2a`, verified once (safe as a wall), money faults fixed in `e07c0b8`, not re-verified; OFF by default |
| Payments | `lib/payments`, `tools/payments` | built `9a61378`, verified once ("no, not yet"), faults fixed in `e07c0b8`, not re-verified. Ran against Yesh's real Stripe TEST account |
| Database on real Supabase | `supabase/migrations/` | applied unchanged to Yesh's project; access tested as real users; **back-end code must `set role service_role` itself: the session pooler connects as the owner, who bypasses row-level security** |
| Files on Supabase storage | `lib/projects/supabase-store.ts` | built `539278b`; one private bucket `project-files`; Free plan caps a file at 50 MB |
| The creator's web app | `web/` (Next.js, own package file), `tools/worker/` | built `4ef0cd5`, NOT verified; the Orchestrator built and started it and saw the sign-in page. Run: `npm --prefix web run build`; `node web/scripts/run.mjs worker --dry`; `node web/scripts/run.mjs web` → http://localhost:3000 |
| Modal | `tools/modal-probe/`, `docs/research/modal-*` | measured only: our image builds there, Chrome draws on a T4 with the network blocked, about USD 1 per 60-second film. The adapter behind `lib/host` is NOT started |
| First real video | `docs/research/first-real-video-2026-12-05.md`, `tmp/first-video/` | done: 21.6 s, USD 0.80 cost to us, 18 minutes |
| Every provider's charges | `docs/evidence/provider-costs.md` | written |

**Agent running when this was written:** "projects additions and web wiring"
(`docs/handover/projects-web-wiring.md`): stop / current step / re-make in `lib/projects`, the web
app on the Supabase store and signed links, counting stored and sent data per creator, one shared
helper for a database pool that always runs as `service_role` (`lib/db/`), two new migrations to
apply to the remote project. Its files are uncommitted in `lib/projects`, `lib/db`, `lib/runner`,
`web/`, `tools/`, `supabase/migrations/2026120506*`, `tests/`. When it reports: re-run, scan for
keys and the Supabase project's reference id, commit by explicit path.

**Next, in order:** (1) a Verifier over the web app, the day-2 fixes and the wiring; (2) the Modal
adapter behind `lib/host` with the whole container's life charged (`REQ-TECH-80`, `89`); (3) the
agent into the project's container (`REQ-TECH-81` to `88`): three unknowns to measure on Modal
first (a Sandbox whose network reaches chosen addresses only; the Agent SDK's program in it as an
ordinary user; memory per copy); (4) a host for the always-on programs (Yesh agreed it can wait
until near the end; bring two or three options with evidence); (5) retire the old design's code.

**Open with Yesh** (one at a time, with a recommendation): what happens to plan credits when a
plan ends (today: kept for ever); the voice request of unknown outcome (recommended: no automatic
retry, keep the one charge, settle from ElevenLabs' records); refunds and disputes (today: alert
only); prices (`CREDIT_COVERS_USD_MICROS`, render and command seconds, credit packs: all test
values); the rollover cap; whether to add "look at the final before delivering" to the agent's
instructions now (the first video's delivery message claimed things not in the film); the
one-hour prompt cache (recommended: a setting, decide after more videos); how storage and data
transfer enter the price; rewording REQ-MON-06/07/08/12 and REQ-PROD-61/69 to the current design;
a requirement for deleting a project or an account (none exists).

**Yesh still has to do:** Google sign-in set-up when he wants it (`docs/setup/google-sign-in.md`);
add to `.env` the lines the web app needs (`STRIPE_PLAN_PRICE_ID`, `CREDIT_PACKS`,
`STRIPE_WEBHOOK_SECRET`: see `docs/handover/web-app.md`); in Supabase's dashboard allow the
redirect address `/auth/callback`.

**Keys in `.env`** (never print; names only): `ANTHROPIC_API_KEY` (USD 10 on it; about 0.51
spent), `ELEVENLABS_API_KEY` (free plan, tests only), `MODAL_TOKEN_ID`/`_SECRET` (Yesh's limit:
USD 10 of testing in all; about 0.38 metered, all inside the free credits), `STRIPE_SECRET_KEY`
(test mode), `SUPABASE_URL`, `SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY`, `SUPABASE_DB_URL`
(session pooler, port 5432). Never write the Supabase project's reference id into a file.

**Docker images:** `viralfarm-worker:test` and `:gpu-test` were rebuilt by the day-2 Verifier;
`:gpu-fix7` holds the latest watchdog and WebGL cap (rebuild `:test`/`:gpu-test` from the tree
before the next verification). Nothing is left running on Modal.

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
