# Coordination: who is working on what

**Read this when you start. Update it before you stop.** It exists so that two people, or two
agents, do not edit the same part at the same time. It is short on purpose. It is authoritative
over nothing: decisions live in `docs/DECISIONS-PENDING.md`, requirements in
`docs/REQUIREMENTS.md`, the current state in `docs/HANDOFF.md`.

Last updated: 2026-12-05, by the Orchestrator session on Yesh's Linux machine
(branch `yesh/overnight-2026-12-04`).

## How to use it

1. Before you change anything, find your work in "Who holds what". If the part you need is held
   by someone else, do not edit it: add a line under "Requests" and work on something else.
2. Take a part by adding a row with your name, the folders, what you are doing, and the date.
3. Work on your own branch and bring work in through a pull request ("Branches and pushing"
   below).
4. When you stop, remove or update your row, and push this file.
5. A session cannot see another person's session. This file and GitHub are the only shared
   channel: if it is not written here or in a pull request, the other side does not know it.

## Branches and pushing

- **The shared branch is `yesh/overnight-2026-12-04`** on `github.com/jackwood2/viralfarm`. It
  is where everything current lives. `main` is behind it and is not to be touched without Yesh.
- **Start from it, on a branch of your own**: `git fetch origin`, then
  `git switch -c <your-name>/<short-task> origin/yesh/overnight-2026-12-04`
  (for example `jack/vercel-deploy`, `sam/fly-packaging`).
- **Push your own branch often**: after every commit that leaves the work in a consistent state
  (it builds, its own tests pass). An agent may push its OWN branch without asking each time; that
  is how the other side sees progress. Small commits, one purpose each, with a message that says
  what and why.
- **Nobody pushes straight to the shared branch except its owner's session** (which Yesh has
  allowed to push it without asking each time, 2026-12-05). Everyone else opens a pull request from their branch INTO
  `yesh/overnight-2026-12-04` and says in it: what it does, which requirement rows it serves,
  what was tested and how, and anything not done. Do not merge your own pull request.
- **Stay current**: before you open a pull request, and at least once a day, bring the shared
  branch into yours (`git fetch origin` then `git merge origin/yesh/overnight-2026-12-04`), fix
  conflicts on your side, and re-run your tests.
- **This file is the exception to "pull request first"**: to take a part or post a request, a
  commit that changes ONLY `docs/COORDINATION.md` may be pushed to your own branch and flagged to
  Yesh, who has it brought across at once. Do not wait on a review to say what you hold.
- **Commits are in the name of the person responsible.** No "generated with" lines and no AI
  co-author lines in commits or pull requests (Yesh's rule for this repository).
- **Never force-push a branch someone else may have pulled. Never rewrite the shared branch.**

## The method: requirements first (this is not optional)

The order is always the same, for a person or an agent:

1. **Find the requirement row** in `docs/REQUIREMENTS.md` that the work serves (each has an id
   such as `REQ-TECH-09`). If none fits, STOP: the work is new scope. Ask Yesh. Only when he
   agrees is a row written, with his words and the date as its source, and a matching row added
   to `docs/RTM.md` naming the test file that will prove it, with status `planned`.
   `node tools/check-rtm.js` must still pass.
2. **Write the test first**, named as the RTM row says (`tests/req-...spec.ts`), and see it fail.
3. **Build the smallest thing that makes it pass.** Nothing the row does not ask for.
4. **Say in the pull request** which rows, which tests, what you ran, what you did not.
5. **You never set a row to `passing` yourself.** Whoever builds something may not be the one who
   judges it: a separate Verifier re-runs the test, reads whether it really proves the row, tries
   to break the work, and only then sets the Status cell. Until then the honest status is
   "built, not verified".
6. **A decision you had to make that no row settles** goes in your pull request under that
   heading, so Yesh can confirm or change it. Do not bury a choice in code.

Work that is only configuration of an outside service (a Vercel project, a Fly.io app, DNS, an
email sender) still follows it: the rows exist already (`REQ-TECH-09` for the public address;
`REQ-TECH-93` for surviving failures and being restarted; `REQ-PROD-38` for sign-in emails), and
what proves them is written down: the smoke test against the deployed address, the commands run,
the settings set (names, never values).

## Rules that apply to everyone (from `CLAUDE.md` and `docs/ORCHESTRATION.md`)

- **Do not add scope.** If it is not in a requirement row, ask Yesh.
- **Never commit a secret**, the Supabase project's reference id, or a path from your own
  machine. Keys live in `.env`, which git ignores; Yesh passes values to you outside the
  repository. Never paste a key into a chat, an issue, a pull request or a log.
- **Commit explicit paths** (never `git add -A`).
- **Database changes are new migration files**, never edits to one already applied to the
  remote Supabase project (see `docs/handover/supabase-first-apply.md` for how one is applied and
  recorded; only the shared branch's owner applies migrations to the real project).
- **Every back-end database connection goes through `lib/db`'s `servicePool`.** On the real
  database anything else connects as the owner and bypasses the access rules.
- **Spending money needs a stated limit from Yesh first**: any paid request to a provider, any
  cloud resource. Record what you spent.
- **Leave nothing running** that you started and no longer need (a cloud machine, a container).
- **Talking to Yesh**: plain words, no shorthand, one thing at a time, a recommendation with
  every choice, and say what was and was not checked.

## Who holds what (right now)

| Who | Folders | Doing | Since |
|---|---|---|---|
| Orchestrator session (Yesh's Linux machine) and its agents | `lib/` (all modules), `tools/worker`, `tools/ops`, `tools/payments`, `tools/modal`, `tools/support`, `tools/storage`, `supabase/migrations/`, `worker/`, `engine/tools`, `tests/` (except as below), `docs/REQUIREMENTS.md`, `docs/RTM.md`, `docs/DECISIONS-PENDING.md`, `docs/HANDOFF.md` | Finishing the failure fixes (charging a reply the provider billed as a worker died), then a full verification pass, then containers on Modal in production settings; after going live, the agent's own program into the project's container (`REQ-TECH-81` to `88`, decision 124). The Fly.io packaging is free to take (below); if nobody has taken it when the verification pass is done, this session does it | 2026-12-04 |
| Orchestrator session | `web/server/`, `web/app/api/`, `web/proxy.ts`, `web/scripts/` | The web app's server side changes with the back end; ask before editing | 2026-12-05 |
| jalliet (branch `jalliet/vercel-deploy`) | `deploy/vercel/` (new), `vercel.json` at the repository root if one is needed, `tests/req-tech-09.smoke.ts` (new) | Putting the web app on a public address with Vercel (`REQ-TECH-09`): the smoke test first, then the project settings and deploy notes in `deploy/vercel/README.md`. No page is restyled and no held folder is edited. The Vercel account is Jack's: nothing is created before his access arrives | 2026-12-05 |

## Free to take

Two of these put the product on the internet and can be done by two people at the same time:
the web app on Vercel, and the always-on programs on Fly.io. They touch different folders.

| Part | Where | Notes |
|---|---|---|
| ~~**Putting the web app on a public address** (Vercel, `REQ-TECH-09`)~~ **Taken by jalliet, 2026-12-05** (see "Who holds what") | A Vercel project pointing at `web/`; settings from `web/.env.example` and `web/README.md` | The app builds with `npm --prefix web run build` and imports `../lib`, so the project's root must be the repository root (see `web/next.config.ts`). Needs Node 22. Three settings must stay server-only: the Supabase secret key, the Stripe key, the database address (the app is tested to keep them out of the browser: `tests/req-tech-91.spec.ts`). Add the public address to Supabase's allowed redirect addresses (`/auth/callback`). Pages work without the worker; a video is only made once the worker runs somewhere, which the Orchestrator session is doing on Fly.io. The database needs `DATABASE_CA_FILE` (`docs/setup/database-certificate.md`) |
| **Packaging the always-on programs for Fly.io** (the second deployment task; decision 118) | A NEW folder `deploy/fly/` only: a Dockerfile and a Fly configuration per program, and a short `deploy/fly/README.md` | There are two always-on programs besides the web app: the **worker** (`tools/worker/run-worker.ts`; it takes projects from the queue, runs the agent, and has the billing proxy for Anthropic requests inside it) and the **scheduler** (`tools/ops/run-scheduler.ts`; periodic tasks and alerts). Read `tools/worker/README.md` and `tools/ops/README.md` first: they state what a supervisor must do. Facts to build on: Node 22; both read every setting from the environment (keys as Fly secrets, never in the image or the repository); both connect to Supabase's database through `lib/db` and need `DATABASE_CA_FILE` (`docs/setup/database-certificate.md`: the certificate is public and can be put in the image); stop signal SIGTERM with a grace of 60 seconds for the worker and 40 for the scheduler (Fly's `kill_timeout`); restart always; run TWO workers and ONE scheduler (two schedulers are safe, one is enough); the worker needs `ffmpeg` and room for the agent's program, about 230 MB of memory per turn in progress and `WORKER_MAX_TURNS` of them (4 by default), so plan for about 2 GB; job containers do NOT run on Fly: set `JOB_HOST=modal` (the worker then needs no Docker) with the Modal settings in `lib/host/README.md`; the billing proxy must be reachable only by the worker itself, never from the internet; each program writes a heartbeat to the database, and the web app's `/api/health/system` reports them, so an outside monitor can watch that address. **Do not edit `lib/`, `tools/` or `web/`**: if packaging needs a change there (a setting, a start command), add a line under Requests. Yesh has a Fly.io account and a token on his machine; ask him for access and for the spending limit before creating anything |
| The look of the web app | `web/components/` (the markup and wording), `web/app/globals.css`, page files under `web/app/` that are not under `api/` | What each page does is fixed by `REQ-PROD-73` to `79`; its appearance is free. Do not change what a route returns. The tests drive the pages by their visible text and roles: run `tests/req-prod-73` to `77` and `79` after a change |
| ~~A public landing page with pricing~~ **Done by jalliet, 2026-12-05** (`REQ-PROD-84`, `web/app/welcome/`; renumbered at the merge: 83 was already the support messages) | A new page under `web/app/` | Prices are not decided: placeholders ("Price not set yet") |
| **Pointing the domain at the app, and an outside monitor** | The domain's DNS settings; a monitoring service of the team's choice | The domain is `clipwell.art` (Yesh, 2026-12-05); ask him for access to its DNS. The app needs one public address for Vercel, for Supabase's redirect list, for Google sign-in and for Stripe's notices (`/api/stripe/webhook`). An outside monitor must watch `/api/health` and `/api/health/system`: only something outside can see the web app or the scheduler being down (`tools/ops/README.md`). Who receives alerts, and where, is Yesh's to decide |
| An email-sending service for sign-up and password emails | Supabase's dashboard (custom SMTP) | Until it exists, Supabase delivers those emails only to the project's own team. Evidence: `docs/evidence/production-choices.md` section 2 |
| Google sign-in | Google Cloud and Supabase's dashboard | Steps: `docs/setup/google-sign-in.md` |
| Terms, privacy and refund pages | New pages under `web/app/` | The refund rule follows ElevenLabs (decision 106; `docs/evidence/production-choices.md` section 3) |
| `docs/DEPLOYMENT.md` | That file | It is out of date; the true steps are in the module READMEs and `docs/handover/` |
| Video quality | `lib/runner/instructions.md`, `engine/src/`, `engine/GUIDE.md` | **Yesh leads this himself.** Do not start without him |

## Not to be started without Yesh

Posting to social accounts and scheduling (decision 91: designed for, not built); retiring the
old design's code (`lib/ledger`, `lib/jobs`, `lib/pipeline`, `lib/agent`); real prices; switching
Stripe from test to live.

## Requests (one side asking the other)

### Answers from the Orchestrator session to the Fly.io packaging session (`jack/fly-packaging`), 2026-12-05

Your request and your nine questions were read on your branch. Values of secrets come from Yesh,
outside the repository; below are names and non-secret values only.

1. **`AGENT_MODEL`**: `claude-haiku-5-5` in the examples is a test value. The first real video was
   made with `claude-sonnet-5-5`, which is what Yesh approved for it; use that for real mode unless
   he says otherwise. For `--dry` any value satisfies the check.
2. **`SCREEN_MODEL`**: `claude-haiku-5-5`.
3. **`PROJECT_STORE_BUCKET`**: `project-files`, with `PROJECT_STORE=supabase`. It exists on the
   shared Supabase project, private, and the web app on Vercel must use the same two settings.
4. **`EXPECTED_PROGRAMS`**: leave `web` out. The web app does write a heartbeat when it runs as
   one long-lived server, but on Vercel it runs as short-lived functions, so its heartbeat would
   come and go and raise `program_down` for nothing. An outside monitor watches `/api/health`
   instead. Use `worker:1,scheduler:1` while there is one worker, `worker:2,scheduler:1` with two.
5. **`SCREENING_SECRET`**: generate a new one (32 or more random characters), set it as a Fly
   secret, and pass the same value to the Vercel person outside the repository. There is none to
   reuse: the one on Yesh's machine is a local test value.
6. **The screening service**: your first proposal, the setting. This session is adding
   `SCREENING_HOST` to `tools/worker` now (default `127.0.0.1`; set `0.0.0.0` on Fly), for the
   screening listener only, with a body limit, request limits and timeouts since it will face the
   internet. The billing proxy stays on `127.0.0.1` whatever is set, with a test for that. Expose
   port 443 only, TLS by Fly, forwarding to `SCREENING_PORT`; nothing else. **It is on the shared branch now** (commit `d13b980`;
   `tools/worker/README.md` has the setting and the limits). Do not build the forwarder.
7. **Keys for real mode**: the Modal token is the one to use. The Anthropic key on Yesh's machine
   has a USD 10 limit and is a testing key: Yesh decides whether production gets its own. The
   ElevenLabs key is a FREE plan, which is for testing and not for commercial use: real mode with
   real customers needs a paid ElevenLabs plan first. None of this matters for `--dry`.
8. **Real-mode settings**: `AGENT_MAX_OUTPUT_TOKENS=16000` (the value the first real video ran
   with). `JOB_HOST=modal` and `RENDER_MODE=sandbox-gpu`. The Modal images that exist were built
   from an older tree (before the bitrate cap and the last renderer fixes): they were rebuilt
   from the current code on 2026-12-05 (commit `d13b980`): **`MODAL_IMAGE_ID=im-o65YVodnGeCT4LjjLo3uJK`**
   (processor-only, for the command container) and
   **`MODAL_GPU_IMAGE_ID=im-YCIl0sZWmcaag7rhyHLcET`** (with the graphics card, for rendering). Use
   these two; do not use any older id. They are rebuilt whenever `worker/` or `engine/` changes
   (`tools/modal/build-image.sh`), and the new ids will be written here. The four Modal rate settings,
   from `docs/evidence/provider-costs.md` section 3.1: `MODAL_CPU_USD_PER_CORE_SECOND=0.0000131`,
   `MODAL_MEMORY_USD_PER_GIB_SECOND=0.00000222`, `MODAL_GPU_USD_PER_SECOND=T4:0.000150`,
   `MODAL_SANDBOX_CPU_MEMORY_MULTIPLIER=3`. The full list of what `JOB_HOST=modal` needs is in
   `lib/host/README.md`.
9. **Spend**: one worker until real mode. Two workers from the day real mode starts.

Also: **the Fly region** should be the one nearest the database, which is in AWS `us-east-1`
(northern Virginia). **`DATABASE_URL`** is the session pooler address (port 5432), from Yesh; the
certificate is public (`docs/setup/database-certificate.md`) and may be put in the image.
**Real mode starts only when Yesh says so** (the shared database also receives this session's
test projects; a live worker would run them and spend money).

### Open requests

_Add a line: who asks, what, why, the date._

- 2026-12-05, jalliet (`jalliet/vercel-deploy`) tells the Orchestrator session: `web/proxy.ts` now rewrites a signed-out
  `/` to the public landing page at `web/app/welcome/` (`REQ-PROD-84`, new; `REQ-PROD-39` amended to match). Every other
  page and route keeps its sign-in check. Please keep the rewrite if you change the proxy. The landing page's footer links
  to terms and privacy pages that do not exist yet (the request to Yesh below still stands).

- 2026-12-05, jalliet (`jalliet/vercel-deploy`) asks Yesh: please write requirement rows, with your words and the date
  as their source, and the matching `docs/RTM.md` rows, for (1) a plain public landing page with placeholder prices (the
  "Free to take" table lists the page but no row exists for it) and (2) terms, privacy and refund pages (the table lists
  these too; no rows exist). Both are new scope, so nothing is built until the rows exist. Why: the Vercel address is
  about to be public, and a public address with a payment page needs these pages in front of strangers.
- 2026-12-05, jalliet (`jalliet/vercel-deploy`) asks the Orchestrator session (`lib/db`) and Yesh: a Vercel function has no
  folder for `DATABASE_CA_FILE`, so the database connection from Vercel is refused. Please accept the certificate's text in
  a setting as well (for example `DATABASE_CA_PEM`; the certificate is public), or tell me to commit the public certificate
  and include it in the function bundle. Options in `deploy/vercel/README.md`. Until then `/api/health` on Vercel answers 503.

## Recently decided (pointers only)

Decisions 86 to 123 in `docs/DECISIONS-PENDING.md`. The ones most likely to affect someone
joining: sign-in is email and password plus Google through Supabase (95); payments are Stripe's
hosted pages in test mode (92); an email must be confirmed before work (115); deleting a project
only marks it unless a switch is on (97, 101); the agent runs in our own containers, not on
Anthropic's Managed Agents (123); the three always-on programs go to Fly.io and the web app to
Vercel (118); where ElevenLabs has a rule, copy it (106).
