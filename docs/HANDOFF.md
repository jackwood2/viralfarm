# HANDOFF

Session bridge only — authoritative over nothing. Where this disagrees with `REQUIREMENTS.md`
or `RTM.md`, they win.

## ▶ Side branch `yesh/overnight-2026-12-04`: read this first if you are on it

**This section describes the side branch only. `main` is as the section below it says.** Nothing
on this branch is pushed, merged, or confirmed by Jack. Written by Yesh's Claude during the night
of 2026-12-04; kept current as work lands.

**What the branch holds.** Yesh asked for the parts that need no outside account to be
researched, specified, built and tested ahead of Saturday. It follows this repo's method:
requirement rows first, a named test per row, Implementers build, separate Verifiers re-run and
attack, only a Verifier sets a row to `passing`.

- `docs/BUILD-PLAN.md`: the task list and the state of each part. Start there.
- `docs/DECISIONS-PENDING.md`: **every choice made without Yesh and Jack, about fifty of them.**
  Read it before relying on anything here. Nothing in it is final.
- `docs/DEPLOYMENT.md`: where each part runs, what is and is not built, what must be running
  for no job to get stuck, every configuration value and whether it is decided, and the things
  that need lead time before the day.
- `docs/verification/`: each Verifier's report. They are blunt and specific; several rows
  failed more than once.
- `docs/evidence/`: four new files (worker hosts, provider prices, Supabase, platform upload
  limits). `docs/research/`: our own benchmark and four design notes.
- Code: `engine/` (the launch style's engine, a sample film, the short guide: this is `A5`,
  done as an extraction, not a copy of Yesh's films), `worker/` (the render pipeline and the
  worker image), `lib/ledger/`, `lib/jobs/`, `lib/agent/`, `lib/host/`, `lib/pipeline/`,
  `lib/ops/`, `supabase/migrations/`, and about 130 test files under `tests/`.

**`REQUIREMENTS.md` on this branch is "v1.3-proposed"**: §5.1 is new (`REQ-TECH-15`–`66`).
No existing row's wording was changed. `RTM.md` statuses are the Verifiers'; `planned` still
means "not proven".

**The four open assumptions.**
- `A5` (engine in the repo): done on this branch, in a narrower form than `A5`'s wording
  (`DECISIONS-PENDING` 2). No LICENSE exists and nothing states the engine's terms (23).
- `A4` (worker host): **Yesh chose Modal first, AWS EKS later, on 2026-12-04** (`DECISIONS-PENDING` 63; Jack not yet asked; no adapter yet). `docs/evidence/worker-hosts.md` has sixteen candidates;
  `lib/host/index.ts` lists what a host must guarantee; and one measured fact bears on it: a
  60-second final render does not finish inside the present per-job limits in software on 2
  cores (47).
- `A2`, `A3`: untouched.

**Things found tonight that matter for Saturday whether or not this branch is merged**
(details and sources in `docs/DEPLOYMENT.md`):
- Supabase's built-in mail sends only to the project's own team members, 2 an hour: the
  customer cannot sign in by magic link until a custom SMTP sender is set up.
- TikTok keeps posts from an unaudited app private; whether Ayrshare's approval covers us is
  not confirmed.
- A finished video at the present bitrate is over Supabase free's 50 MB file limit from about
  22 seconds, and over Ayrshare's simple upload route at any length.
- `REQ-PROD-17` and `REQ-PROD-44` conflict (26). No row says what a job blocked by budget
  becomes (24; `REQ-TECH-55` proposes it).

**Traps on this branch.**
- The whole test suite renders video and takes many minutes; some tests need Docker and the
  worker image (build command in `worker/README.md`) and skip clearly without them. Some
  Verifier tests are **meant** to fail: each is named in a report as a fault not yet fixed.
- The test database is plain Postgres in Docker (`npm run db:up`), with a shim for Supabase's
  roles. **No migration has ever been applied to a real Supabase project.**
- Nothing calls a provider. The model and the voice are stand-ins. There is no real Claude
  runner, no voice provider, no web app, no Stripe, no posting.
- Three config values have no default and the code throws without them: `PLAN_MONTHLY_CREDITS`,
  `FREE_TIER_CREDITS`, `MAX_CONCURRENT_JOBS`.
- Commits on this branch are under Yesh's name only, by his instruction of 2026-12-04; the
  earlier ones tonight carry a co-author line.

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
