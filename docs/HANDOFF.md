# HANDOFF

Session bridge only — authoritative over nothing. Where this disagrees with `REQUIREMENTS.md`
or `RTM.md`, they win.

## ▶▶ Side branch, Linux machine, 2026-12-05 (later): read THIS first

Written by the Orchestrator session on Yesh's x86 Linux machine (16 cores, 31 GB, RTX 2060, Docker
with NVIDIA's runtime, Node 22). The rules in `docs/HANDOVER-PROMPT.md` hold: every commit under
Yesh's name only, no AI attribution; this session may push THIS branch (`yesh/overnight-2026-12-04`) without asking (Yesh, 2026-12-05: "you can push without asking"); never `main`, never a force-push;
no shorthand with Yesh (full terms, every new word explained, short, one idea at a time, a
recommendation with every choice); video quality waits for Yesh's lead; Opus for agents; every
agent keeps a file in `docs/handover/`. **Requirements first** (decision 93). **Where ElevenLabs
has a rule, copy it** (106). **Never build "whose fault" logic or automatic refunds of provider
cost** (72; the Orchestrator broke this once and had it removed).

**Yesh's goal now: production ready as soon as possible**: nothing that crashes takes the rest
down, everything recovers, customers' money is right (decision 104, `REQ-TECH-93`).

**Decisions 86 to 121** are in `docs/DECISIONS-PENDING.md`. `docs/DECISIONS-REVIEW.md` lists 64
decisions and gaps the agents settled without Yesh, each with research and a verdict; its top ten
have mostly been answered by him (see decisions 106 to 121).

**Agents running when this was written** (each has a handover file; their work is uncommitted in
the tree; when one reports: re-run some of its tests, scan for keys, the Supabase project's
reference id and absolute paths, commit by explicit path):
- `docs/handover/fix-chaos-findings.md`: fixes for what the failure suite found (a dropped
  database connection kills the workers and scheduler; one creator's hung model requests stop
  everyone; a conversation record resumed with entries missing; leftovers after a crash;
  heartbeats and alerts when a program is down). Touches lib/db, lib/projects, lib/gateway,
  lib/ops, tools/worker, tools/ops.
- `docs/handover/accounts-plans-team.md`: email confirmed before work; the free allowance
  (`REQ-MON-15`); changing plan (`REQ-MON-16`); logs and blocking on the team's page; the read-only
  tool for the team's coding agents (`REQ-TECH-94`); the database certificate. Touches web/,
  lib/payments, lib/credits, tools/support, lib/projects.
- `docs/handover/report-tool-bitrate.md`: the agent's report tool (`REQ-PROD-81`); the cap on the
  final's bitrate (`REQ-TECH-95`); an alert for a voice attempt cut off by our own crash; a setting
  to bound the model's thinking. Touches lib/runner, lib/voice, lib/render, worker/, lib/ops.

**Built and committed since the last verification** (none of it verified): the Modal adapter
(`da71a1f`), the web and payments fixes (`7006735`), the renderer's charging and no automatic
refund (`ce9020a`), small projects fixes (`7e4a448`), the review's fixes with plan end, plans as a
list and the duplicate refund (`334ad77`), deletion and the team's page (`d047f7a`), the failure
suite (`e17c858`). **A full Verifier pass over all of it is owed** once the three agents report.

**The remote Supabase project** holds the schema up to `20261205110300` (recorded with hashes),
one empty private bucket, no data. Migrations added after that are NOT applied. lib/db now refuses
a remote database without `DATABASE_CA_FILE` (being set up).

**Not built:** the agent's own program in the project's container (`REQ-TECH-81` to `88`); charging
for stored files and downloads (counted only); a "report a problem" form for customers (proposed
to Yesh, unanswered); retiring the old design's code; anything on a public address.

**Waiting on Yesh:** his look at Fly.io for the always-on programs (118; evidence in
`docs/evidence/production-choices.md`); Supabase's paid plan and an email-sending service before
real customers (the built-in sender reaches only the project's team); Google sign-in set-up
(`docs/setup/google-sign-in.md`); the real prices (after about ten more real videos); values for
the free allowance; confirming the Orchestrator's readings in `REQ-MON-15` (spending order, no
expiry) and `REQ-MON-16` (the trim at a downgrade); a customer-facing problem form; who receives
alerts.

**Money:** Anthropic about USD 0.51 of 10; Modal about USD 0.70 metered, all inside free credits
(Yesh's limit USD 10); Stripe test mode; ElevenLabs free plan. Keys are in `.env` (never print;
never write the Supabase project's reference id into a file).

**To see it run:** `npm --prefix web run build`; `node web/scripts/run.mjs worker --dry`;
`node web/scripts/run.mjs web` → http://localhost:3000. The failure suite:
`npx vitest run tests/req-tech-93.spec.ts` (quick, 4 minutes; `CHAOS_FULL=1` about 2 hours).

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
