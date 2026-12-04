# tools/studio: a local page to drive a video project by hand

**A local test tool, not the product's web app.** No sign-in, one fixed test customer, bound to `127.0.0.1`
only, and it says so at the top of the page. It wires the real parts as `tests/project-agent-e2e.spec.ts`
does: lib/credits on Postgres, lib/gateway, lib/screening, lib/projects (local-folder store, its worker
loop in the same process), lib/runner's Agent SDK runner, lib/voice, and a renderer chosen by a setting.
No dependency beyond the repository's.

## Run it

Postgres must be up (`npm run db:up`, port 54329). `tools/studio/example.env` holds test values for every
setting except the keys and the voice's account settings; `.env`, read after it, wins.

```sh
# Dry run: the scripted model and the stand-in voice. Spends nothing; needs no key.
npx tsx --env-file=tools/studio/example.env tools/studio/server.ts --dry

# Real run: Anthropic and ElevenLabs, up to STUDIO_SPEND_LIMIT_USD. Needs the keys and VOICE_* in .env.
npx tsx --env-file=tools/studio/example.env --env-file=.env tools/studio/server.ts
```

Then open the address it prints (`STUDIO READY http://127.0.0.1:4777`). `--port N` picks the port (`0`:
any free one). Ctrl-C stops it. Its files are under `tmp/studio/` (git-ignored): `store/` (lib/projects'
store), `work/` and `scratch/` (each turn's workspace and SDK home, deleted after the turn), `spend.json`
(the running total), `gateway-spill.jsonl` (settlements the database could not take, replayed at start).

**The dry model** (`dry.ts`) answers by rules, so the page can be driven by hand: a screening request is
allowed unless the text holds `HARMFUL`; a message holding `ASK` gets a question; "plan first" gets a plan;
"full video" gets write → voice → render → deliver; a message holding `EXPENSIVE` makes the first reply
report 100,000 output tokens (to run out of credits and see the pause). The model's token counts are made up,
but the gateway prices them and the credits go down as in a real run.

## Settings

Every one marked required is checked at start; the start fails naming every one missing.

| Setting | Required | Meaning |
|---|---|---|
| `STUDIO_SPEND_LIMIT_USD` | always | The most the studio may spend, in US dollars, counted across restarts (below). The studio refuses to start without it |
| `STUDIO_DATABASE_URL` | always | `postgres://…/<name>`: the studio's own database on the local server. Created and migrated (the Supabase shim, then `supabase/migrations/`) when missing; a database the studio did not set up is refused |
| `STUDIO_UNMEASURED_CALL_USD` | always | Dollars counted against the limit for a model request the gateway could not measure (a reply cut before its usage) |
| `STUDIO_UPLOAD_MAX_BYTES` | always | Largest reference picture accepted, in bytes (one picture per upload; their number is lib/projects' `REFERENCE_MAX_COUNT`) |
| `STUDIO_START_CREDITS` | no | Whole credits given to the test customer at the first start, if fewer than the limit buys (default: all the limit buys). Lets the pause for credits be tried by hand |
| `STUDIO_RENDERER` | no | `standin` (default: lib/runner's stand-in renderer, its file replaced by a 4-second ffmpeg test picture so the player and the frames at marks work; charges nothing), `sandbox` (lib/render in a job container), `local-gpu-test-only` (lib/render UNSANDBOXED on this machine: test only). lib/render is loaded only for the last two, and the start fails with a clear message if it is missing or refuses its settings |
| `STUDIO_PORT` | no | Default 4777; `--port` wins |
| `STUDIO_DATA_DIR` | no | Default `tmp/studio` (relative to the repository) |
| `AGENT_MODEL` | always | lib/runner's model (must be in the gateway's price table) |
| `SCREEN_MODEL` | always | lib/screening's model |
| `LOW_CREDITS_THRESHOLD` | always | lib/runner: whole credits below which the agent is told to stop quickly |
| `AGENT_MAX_TURNS`, `AGENT_MAX_OUTPUT_TOKENS`, `AGENT_EFFORT`, `AGENT_PROMPT_CACHE_1H`, `SCREEN_EFFORT` | no | Passed to lib/runner and lib/screening. **Set `AGENT_MAX_OUTPUT_TOKENS` for a real run**: it bounds how far one request can pass the limit |
| `CREDIT_COVERS_USD_MICROS`, `CREDITS_PER_USD` | always | lib/credits' rates; the first also converts the limit into credits |
| `BOUGHT_CREDITS_MONTHS` | no | lib/credits (default 12) |
| `REFERENCE_MAX_PIXELS`, `REFERENCE_MAX_COUNT`, `CODE_MAX_FILES`, `CODE_MAX_FILE_BYTES`, `CODE_MAX_TOTAL_BYTES`, `VOICE_MAX_FILES`, `VOICE_MAX_FILE_BYTES`, `VIDEO_MAX_BYTES`, `PROJECT_LEASE_MS` | always | lib/projects' limits (its README) |
| `ANTHROPIC_API_KEY` | real run | Given to the gateway only. In a dry run it is not used (the gateway gets a placeholder) |
| `ELEVENLABS_API_KEY` | real run | Given to the voice tool only |
| `VOICE_MODEL`, `VOICE_ID`, `VOICE_USD_MICROS_PER_CHARACTER`, `VOICE_RETRIES`, `VOICE_MAX_CHARACTERS` | real run | lib/voice (its README); `VOICE_OUTPUT_FORMAT` optional |
| `RENDER_*`, `LOOK_MAX_FRAMES` and the render pipeline's settings | with a lib/render renderer | lib/render's README. With a real renderer every setting of the environment whose name does not look like a secret is passed to lib/render |

Keys are copied out of the environment at start and deleted from it, so no process started later inherits
them. Every line printed and every reply sent has any key's value replaced; a reply that held one is withheld.

## Money (`money.ts`)

Two walls, both from `STUDIO_SPEND_LIMIT_USD`:

1. **The running total** (`spend.json`, kept across restarts): every model request the gateway measured,
   agent and screening (a request it could not measure counts `STUDIO_UNMEASURED_CALL_USD`), plus what the
   voice and render tools reported taking, converted back to dollars. It is kept by the gateway's Charger
   (lib/screening's around lib/credits', wrapped): **once the total reaches the limit, `canSpend` is false and
   the gateway refuses every further request**, whatever the customer's balance.
2. **The customer's credits.** At the first start the test customer gets what the limit (less what was spent
   before) buys at `CREDIT_COVERS_USD_MICROS` (or `STUDIO_START_CREDITS`, if fewer). "Add credits" and the
   team's refund are refused beyond what the rest of the limit buys, less what the customer holds. So the
   balance reaches zero (and the gateway, the voice and the renderer refuse) at the limit.

Neither can stop a request already sent: the last one may pass the limit by its own cost (bounded by
`AGENT_MAX_OUTPUT_TOKENS`). A new database starts a new customer; the file's total still counts.

## The page

`public/index.html`, `app.js`, `app.css`; plain JavaScript, polling every 2 seconds. The bar: the balance
(credits), the owner's spend against the limit, "add credits" (bounded). Projects and "new project". For a
project: its status (working / waiting for you / paused: out of credits / failed); the conversation (inputs,
questions, plans as plain text, videos); one input area (idea, answer or notes; "full video" or "plan
first"; reference pictures uploaded first, one request each); the latest video with marking (pause, mark
good or bad with a note, "draw a region" to drag a rectangle kept as fractions of the picture, a reference
picture); when paused, "spend more?" with add credits and Resume; the stored code versions, read-only. No
dollars in a project's view. A separate **TEAM VIEW** panel: per project, lib/credits' `projectReport`
(cost to us, credits charged, what they sold for), turns that failed on our side with their internal
reason, and crash reports with a refund button.

## Safety of a local tool that can spend

Bound to `127.0.0.1`. Refused (403): a `Host` other than `127.0.0.1:<port>` or `localhost:<port>` (DNS
rebinding); an `Origin` other than the page's own; `Sec-Fetch-Site` other than `same-origin` or `none`
(another site, or another port of localhost); any method but GET, HEAD and POST; a POST without the
`x-studio: 1` header (a cross-site form cannot send it, and a cross-site script would need a preflight
the server never allows). Replies carry `X-Frame-Options: DENY`, `Cross-Origin-Resource-Policy:
same-origin`, a strict `Content-Security-Policy` and `no-store`. The page puts every server text in with
`textContent`.

## What lib/projects (and others) lack, worked around here

- **Reading the conversation for display**: no function; `views.ts` reads `project_inputs` and
  `project_turns` (outcome detail only, never the internal reason) directly.
- **Listing projects** and **listing code versions** with their time: no function (`codeVersion` reads
  one); read from `projects` and `project_code_versions`.
- **A ranged or streamed read of a stored file**: `ProjectStore` has `get` (whole) and `getToFile` only; the
  video is read whole into memory (bounded by `VIDEO_MAX_BYTES`) and the range sliced. No signed URL.
- **Reading a reference picture back** for display: by storage key from `project_files`.
- **The latest video's file id per turn**: joined from `project_files.turn_id`.
- lib/credits: no "total ever given" or per-customer grant cap; the bound is kept here.

## Tested

`tests/studio.spec.ts` (helper `tests/helpers/studio-server.ts`), against the server started with `--dry` on
a random port with its own database and data folder: the start refused without the limit (every missing
setting named; a renderer that cannot be made named); Host, Origin, `Sec-Fetch-Site` and header checks;
idea → plan; notes → video, fetched whole and by ranges; uploads capped in size and number and stored only
through lib/projects; marks with a region stored as fractions; out of credits mid-turn → paused → add
credits (refused past the limit) → resume → video in the same conversation; the balance shown equals
lib/credits'; the running total equals what the gateway charged; no dollars in a project's view; a restart
keeps the total, and below it the gateway refuses though credits remain; no reply or line printed holds
either (fake) key. Five SDK runs.

## Not done, not checked

- Never run against the real Anthropic or ElevenLabs API; the real-run path is untested.
- `sandbox` and `local-gpu-test-only` were only checked to fail cleanly on missing settings; no render was
  run through them. The dry model's film is not a real engine film, so a real renderer would refuse it.
- One worker in the process: projects run one at a time. Stopping the studio mid-turn leaves that turn open;
  at the next start it is closed as crashed (lib/projects) and shows in the team view with a refund button.
- The page was driven once in headless Chrome by hand (idea, plan, video, a drawn region, a mark, notes);
  there is no automated browser test.
