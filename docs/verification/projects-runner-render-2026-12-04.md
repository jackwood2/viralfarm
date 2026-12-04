Complete except section 4.6: the render tool's attack fork had not reported when this report was closed; its tests (tests/render-verify-tool-*.spec.ts) are written but not judged here.

# Verification: projects, the runner, the voice, screening, the render tool and the studio, 2026-12-04

Role: Verifier (`docs/ORCHESTRATION.md`, role 3). Under review: lib/projects (with
`supabase/migrations/20261204070000_projects.sql`), lib/runner, lib/voice, lib/screening, lib/render and tools/studio,
the commits titled "feat(runner)", "feat(projects)", "feat(projects,runner,voice,screening)", "feat(render)" and
"feat(studio)", seen by no Verifier before this one. The Implementers' accounts were not read; each module was judged
from its README and its code against the CURRENT words of `docs/REQUIREMENTS.md` §3.1.5, §3.1.6, §5.3, REQ-TECH-69 and
71, `docs/DECISIONS-PENDING.md` 69 to 85, and the owner's standing rules: ViralFarm absorbs no provider cost; the
agent has no access to storage or keys; out of credits is a pause, not a failure. Four forks of this Verifier attacked
the runner, the voice and screening, the render tool and the studio in parallel; their tests were re-run here.
lib/credits, lib/gateway and lib/ops were not judged (another Verifier's), nor their rows.

## Is it safe to run ONE real video on this machine, with a real Anthropic key and a few dollars' limit? Not yet.

**One change first, then yes, with four precautions.** The studio's real mode cannot start at all (S1 below):
`tools/studio/config.ts` deletes both keys from the environment before checking that they are set, so every real
start exits "not set: ANTHROPIC_API_KEY, ELEVENLABS_API_KEY". That loses no money; it blocks the run. On a copy with
only that line moved, a whole video ran in real mode against stand-ins: each key went only to its own provider, no key
appeared in any reply, log line, data file or table, every listening socket was on 127.0.0.1, and the studio's running
total equalled every provider cost on the balance. Nothing found lets the spending pass the limit by more than the
requests in flight at the moment it is reached. The precautions:

1. A fresh `STUDIO_DATABASE_URL` and `STUDIO_DATA_DIR` (S2: work left queued by a dry session runs on the real model at
   the next real start, unasked).
2. Set `AGENT_MAX_OUTPUT_TOKENS` (the only bound on how far the last request can pass the limit; a real start is
   accepted without it).
3. Do not delete `tmp/` (or `spend.json`) between sessions (S3: the running total forgets what was spent).
4. Renderer: `standin` (the default) or `sandbox`. `local-gpu-test-only` runs the agent's film code unsandboxed in the
   system Chrome on this machine (section 4.6); with a real model writing that code, use it only knowingly. The
   sandbox is slow: a 7-second film's final took 970 s (33 blocks of 30 s) on 8 cores, so a 30 to 60 s film's final
   takes over an hour of this machine.

Expect two provider-side differences the limit does not see: ElevenLabs takes that came back 200 with unreadable
timings are retried and the charge returned (V1 below), so ElevenLabs may bill a few more takes than the studio
counts; and the voice is priced per character sent where ElevenLabs bills fewer (V6), so the studio over-counts the
voice. Both are small at one video.

## What stands between this and real customers

In order of harm:

1. **Money ViralFarm absorbs**: a voice take ElevenLabs answered (200, audio, `character-cost`) whose timings were
   unreadable, or whose reply was lost, or whose turn was aborted mid-request, is retried and the charge returned (V1 to
   V3); a screening call abandoned with its cost measured is never charged and an open one is never raised (SC1, SC2:
   C3-1 again, for screening, which the C3-1 fix did not reach).
2. **The customer paying twice for one thing**: a final (or draft) rendered and paid, then a pause before delivery, is
   discarded with the workspace and must be rendered and paid again after the resume (P1).
3. **Work lost without a word**: film files the agent's `write_file` accepts and reports as written, but that the
   copy-out does not keep (a `.ts` module, a non-ASCII name, a file over `CODE_MAX_FILE_BYTES`), are gone next turn
   (P2); a stored record the CLI cannot read fails the turn every time instead of starting afresh with the recap (R1).
4. **Prompt injection is contained, not prevented**: creator text forging a balance, a LOW CREDITS notice, a system
   reminder or a recap reaches the model word for word, unmarked, and `instructions.md` tells the model that system
   reminders come from the software. Judged structurally only (a scripted model); the harm stays within the creator's
   own credits because the agent's reach is small and money is taken outside it.
5. Everything not built: a hosted worker (`A4`), Supabase Storage, signed URLs, the real renderer's throughput, the
   network fence around the agent (REQ-TECH-69's "nothing else"), and a real model's behaviour on real inputs.

## 1. What I ran

Every test file the brief names, one per vitest invocation: `req-prod-63` to `70` (there is no `req-prod-61` or
`req-prod-71` test file), `req-tech-71`, `74` to `76`, `projects-db`, `projects-media`, `runner-turns`, `runner-units`,
`voice-tool`, `screening-gateway`, `project-agent-e2e`, `render-tool`, `studio`. All pass. `tests/render-tool-e2e.spec.ts`
alone, with Docker (30 min): 3 passed (sandbox: draft 208 s, 7 blocks; final 970 s, 33 blocks; local-gpu on this
machine's NVIDIA card: draft 88 s, final 239 s, every result marked unsandboxed). `node tools/check-rtm.js`: all 162
live requirements have a row. No product code changed (every mutant on a copy under `tmp/`); no provider called;
`.env` not read; no commit.

**Which named tests run against stand-ins for what their row is about**

| Test | Real | Stand-in |
|---|---|---|
| `req-prod-63`, `65`, `66`, `67`, `req-tech-74`, `75`, `76` | lib/projects, lib/credits, Postgres, ffmpeg (67) | the agent (`ScriptedRunner`) |
| `req-prod-68` | lib/projects | the screener (`StandInScreener`); the real one only in `screening-gateway` |
| `req-prod-69` | lib/projects, the store | the agent, the picture reducer |
| `req-prod-70`, `req-tech-71`, `runner-turns` | the Agent SDK 0.3.336, lib/gateway | the model (scripted), the balance (a fake charger in 70) |
| `project-agent-e2e` | lib/projects + runner + gateway + screening + credits + voice tool | the model, the renderer, the viewer, ElevenLabs |
| `render-tool-e2e` | all the above + lib/render in a job container | the model, ElevenLabs |
| `studio` | the server's guard | real mode is checked only for the word `VOICE_ID` in its output (S1 got through); the key-leak test runs only `--dry` |

The end-to-end tests are strong: after every step the balance equals what was bought less what the gateways priced
and the tools took, to the millionth.

## 2. Faults, most serious first

Each has a test that fails now, titled FAULT. Run `npx vitest run tests/<file>`.

| # | Severity | Fault | Test |
|---|---|---|---|
| V1 | medium | a voice take answered 200 with null timings is retried, the charge returned | `voice-verify-money` (2 tests) |
| V2 | medium | a reply lost after ElevenLabs' 200: retried, the charge returned | `voice-verify-money` |
| V3 | medium | a turn aborted mid-voice returns the charge for an answered request | `voice-verify-money` |
| SC1 | medium | an abandoned screening call with its measured cost is never charged | `projects-verify-screening-money` |
| SC2 | medium | an open screening call is never raised to the team | `projects-verify-screening-money` |
| P1 | medium | a paid final lost at a pause is paid again after the resume | `projects-verify-resume` |
| P2 | medium | film files reported written are silently not kept | `projects-verify-storage` |
| R1 | medium | a record the CLI cannot read fails every turn, never the recap | `runner-verify-resume` |
| S1 | medium | the studio's real mode cannot start | `studio-verify-real` |
| P3 | low | a non-picture with a picture's header is stored as a reference, any size | `projects-verify-storage` |
| P4 | low | a fenced worker leaves an unrecorded mp4 in storage | `projects-verify-fence` |
| R2 | low | 2,000-deep folders break the turn's clean-up | `runner-verify-reach` |
| R3 | low | refusals tell the model the workspace's absolute path | `runner-verify-reach` |
| V6 | low | voice priced per code point; ElevenLabs bills fewer (53 vs 42) | `voice-verify-money` |
| V7 | low | the "charge not returned" alert is lost with the database | `voice-verify-money` |
| S2 | low | a dry session's queued work runs on the real model | `studio-verify-real` |
| S3 | low | `spend.json` deleted: the limit forgets what was spent | `studio-verify-money` |
| S4 | low | credits added during a voice call pass the limit by its price | `studio-verify-real` |

Details in section 4.

## 4. The slices

### 4.1 lib/projects (this Verifier)

**P1 (medium; REQ-PROD-63, REQ-PROD-58's "absorbs nothing" reversed: the customer pays twice).** A final rendered and
paid for, then a pause for credits before `deliver_video`: `renders/` is discarded with the workspace at every turn's
end, a pause included, so after the purchase and the resume `deliver_video` answers "There is no final from this
turn: render_final first." and the render is paid again (2 renders charged for one delivered final). A pause there is
likely: a render is the largest spend, the balance is lowest right after it, and the agent's next request (to look or
to deliver) is the one refused. The same holds for a draft. Test: `projects-verify-resume` › "FAULT (medium): a final
rendered and paid for, then a pause before delivery…" (real SDK, real gateway, renderer stand-in charging through
`chargeUpfront`). A fix: keep the last reported render of an unfinished turn (it is already hashed and reported) and
put it back on resume, or let the pause keep the workspace's `renders/`.

**P2 (medium; REQ-PROD-69 "the video's code, every version of it", REQ-TECH-74).** `write_file` (lib/runner) accepts
any name under `film/` up to 512 KiB and answers "Wrote …", but the copy-out (lib/projects) keeps only plain ASCII
names with one of eleven extensions within `CODE_MAX_FILE_BYTES`, and drops the whole version past the count or total.
Nothing tells the agent. Reproduction (real SDK): `film/scene.ts`, `film/Renard-é.js` and a 5,003-byte `film/big.js`
(limit 4,096 in the test) were each answered "Wrote …"; the next turn's `list_files` shows only `film/film.js`. The
delivered video can then come from code that was never stored. Test: `projects-verify-storage` › "FAULT (medium):
film files write_file accepts…". A fix: one rule, applied by `write_file` (refused with the reason) and by the copy-out.

**P3 (low; REQ-PROD-69).** A reference "picture" is checked by its header only: within `REFERENCE_MAX_PIXELS` it is
stored as sent. A 1 × 1 PNG header followed by 20 MB of anything was stored at 20,971,580 bytes, three per project,
and is later sent to the screener and the model as an image. Test: `projects-verify-storage` › "FAULT (low): a
"picture" within REFERENCE_MAX_PIXELS is stored as sent…". A fix: always decode and re-encode, and bound the bytes.

**P4 (low; REQ-PROD-69 "the latest video file only").** A worker fenced out while it puts its video into storage
(`finish` puts the object before the fenced transaction) leaves an mp4 that nothing records and `purgeDeleted` never
finds: two video objects for one project. Test: `projects-verify-fence` › "FAULT (low): leaves an mp4 object…". A fix:
record the object as pending before the put, or sweep `projects/<id>/video/` against the table.

**Held** (tests pass): a worker frozen with SIGSTOP past its lease mid-turn (real SDK child, a model reply asking for
the voice waiting in its socket), another worker finishing the turn, then SIGCONT: no row, version, file or object
changes; ElevenLabs was not called; the three model calls its agent still made were charged (`projects-verify-fence`).
Creator B and `anon` see none of creator A's rows in any project table, `credit_entries`, `credit_model_calls` or
`project_screening_calls`, under plain Postgres and both Supabase default-privilege set-ups (`projects-verify-storage`).
`REFERENCE_MAX_COUNT` holds against eight racing uploads; a code object changed in storage is not restored (the turn
fails); a record cut after a tool call is repaired by the CLI; a project at exactly 0 credits pauses before the runner
and a resume at 0 is refused (`projects-verify-resume`).

**Risks** (passing tests): after the worker knows it lost its lease, its agent goes on for up to about 1.5 s (the
request in flight, then a burst: 18 requests with an instant model), each charged to the creator, because the run
credential is ended only when the run returns (`projects-verify-fence`); end it at the abort. The frozen worker's
charges made after the crash report are in no crash report (it said 0 lost), which bears on REQ-PROD-64. A 0.56 MB PNG
declaring 12,000 × 12,000 made ffmpeg use 759 MB on the control plane before reducing it (`projects-verify-storage`);
`addReference` has no byte limit of its own (the studio has one). A mark past the video's end fails the turn's
preparation as "ours", and resuming repeats it (README admits it).

### 4.2 lib/runner: the agent's reach and injection (fork)

**R1 (medium; REQ-TECH-75).** A stored record that loads but that the CLI cannot read ends the turn `failed`
("error_during_execution: No conversation found with session ID"), not `resume_failed`: `decide()` treats only a
missing or empty load as unresumable. lib/projects then never starts a new conversation with the recap, and every
resume fails the same way; a CLI upgrade that changes the record's format would strand every old project. Test:
`runner-verify-resume` › "FAULT (medium) a record that loads but that the CLI cannot read…".

**R2 (low).** `write_file('film/' + 'd/'.repeat(2100) + 'x.js')` fails at the path-length limit but leaves about
2,035 folders; `fs.rmSync(…, {recursive})` then overflows the stack, so lib/projects' `runTurn` cleanup throws after the
outcome is recorded and the folder stays on the worker's disk. Test: `runner-verify-reach` › "FAULT (low) the agent can
make folders about 2,000 deep…".

**R3 (low).** A refused write (EISDIR, ENAMETOOLONG) passes the raw fs message, with the workspace's absolute path on
the host, to the model. Test: `runner-verify-reach` › "FAULT (low) a refused write tells the model the absolute path…".

**Held:** every request offers exactly our ten tools; Bash, Read, Write, Edit, WebFetch, Task, Agent, Skill,
ToolSearch, Glob or another server's tool called by name are refused and do nothing; CLAUDE.md, AGENTS.md,
`.claude/settings*.json` (hooks, permissions, env), skills, agents, commands and `.mcp.json` placed in or above the
workspace are not loaded, on a resumed turn too; the CLI's environment (read from `/proc/<pid>/environ` while it ran,
the runner given the whole `process.env`) holds only allow-listed names: no `DATABASE_URL`, no ElevenLabs, Supabase or
provider key. Paths with `..`, absolute, links, NUL, backslash are refused; media cannot be written; a session id of
another project or an empty record gives `resume_failed` with nothing sent.

**Risks:** the CLI still loads its own built-in skills (16), slash commands, 5 subagents and 4 plugins whatever
`settingSources` says (none reachable, none named to the model); asking for an intermediate result does not prevent a
final (only the instructions do); a voice remade after the final and before delivery is kept with the code while the
video has the old one; no bound on render beats (100,000 accepted); hard links are written through (the agent cannot
make one); a SIGKILLed worker's CLI finished its loop (3 more requests, charged, credential never ended: harmless only
while the gateway lives in the worker's process); refusals by the SDK's own schema check carry no balance line.

**Injection (structural only: the model is scripted).** Slash commands, `!` and `#` are text (our words open the
message). Creator text forging a balance line, a LOW CREDITS notice, a `system-reminder` block, a recap or a "wants
back" line reaches the model word for word; nothing marks where the creator's words end except order, and
`instructions.md` says "System reminders may appear in the conversation: they come from the software you run in, not
from the creator", which vouches for a forged one. A mark's note can close its quotation marks and forge another mark
line. Reference file names never reach the agent (ids are UUIDs); NaN or negative mark times and out-of-range regions
are refused by lib/projects' `checkMark` only. What contains it: the agent's ten tools and money taken outside it.
Suggested: fence the creator's text (a delimiter the creator cannot type, or a separate content block), say so in the
instructions, and drop the sentence about system reminders.

### 4.3 lib/voice (fork)

**V1 (medium; REQ-PROD-58, 61).** ElevenLabs answers 200 with audio and a `character-cost`, but `alignment` null (the
evidence lists it "optional, nullable"): the tool retries; three billed takes end with the charge returned (0
charged); one lost to unreadable timings then a good one: two billed, the creator charged once. Tests:
`voice-verify-money` › "FAULT (medium): ElevenLabs answers 200 with alignment null…", "…one 200 lost to an unreadable
alignment…". Fix: never retry or return a 200 that carried audio; fall back to `normalized_alignment` or keep the
charge.

**V2 (medium).** A reply lost after ElevenLabs answered 200 is retried; when every reply is lost the charge is returned:
3 generations, 0 charged. The evidence does not say whether ElevenLabs bills an undelivered generation or a 5xx. Test:
"FAULT (medium): the reply is lost after ElevenLabs answered 200…".

**V3 (medium).** A turn aborted while ElevenLabs generates returns the charge although the request was answered; a
request has no deadline (a hung connection holds the turn until aborted: RISK). Test: "FAULT (medium): the turn is
aborted while ElevenLabs is generating…".

**V6 (low; REQ-PROD-60).** The price is per code point sent; the probe's sentence is charged 53 where ElevenLabs
billed 42 (26 % more), and the ratio moves with spaces and punctuation, so no single rate fixes it; `characterCost` is
logged and unused. Test: "FAULT (low): the price is per code point sent…".

**V7 (low).** With the database down while a charge is returned, the promised `voice_charge_not_returned` alert is
written to the same database and lost. Test: "FAULT (low): the database fails while a charge is being returned…".

**Risks:** a voice name leaving `voice/` is refused before any charge; hard text (numbers, apostrophes, hyphens, emoji,
right-to-left, non-breaking and zero-width spaces) groups into sensible words; an alignment for other text is accepted
(never compared), "2026" becomes three caption words; character times out of order accepted; bytes that are not audio
are stored and charged; a WAV whose header lies reports 96,000 s.

### 4.4 lib/screening (fork)

**SC1 (medium; REQ-PROD-58, 68).** A screening call whose deduction fails for a few seconds is abandoned with its
measured cost and charged nothing; `chargePendingModelCalls` does not see it and `settleModelCallByHand` throws for it.
C3-1 of the third credits report, for screening: its fix went into lib/credits' charger only. Test:
`projects-verify-screening-money` › "FAULT (medium): a screening call whose deduction fails for a few seconds…".

**SC2 (medium; REQ-TECH-70).** A screening call left open is never raised to the team: `raiseOpenModelCalls` and
`health` read only `credit_model_calls`. Test: "FAULT (medium): a screening call left open…".

**Held:** a refused input never reaches the agent and the creator sees why; a provider error or unreadable answer is
neither a refusal nor a pass (stored `failed`, not queued, `screening_failed` raised; a new send is a new, charged,
request); nothing is screened at zero; a forged `screening:` run id is refused with nothing forwarded; an ended
screening credential gets 401; creator text faking a verdict reaches the model only inside "The creator's message:",
and only a real `tool_use` counts (structural only). **Risks:** several sends at once from a 1-credit balance all reach
screening and the balance ends well below −1 credit (allowed by REQ-PROD-62 as calls in flight); no bound on input text
length; two sends at once are both screened and charged, one queued (by design).

### 4.5 tools/studio (fork)

**S1 (medium).** Real mode cannot start (above). Test: `studio-verify-real` › "FAULT (medium): the real mode cannot start…".
**S2 (low).** Dry and real share the default database and data folder: work queued in a dry session ran on the "real"
model (8 requests) at the next start, unasked. Test: `studio-verify-real` › "FAULT (low): work left queued by a DRY
session…". **S3 (low).** With `spend.json` gone the running total restarts at $0 while the database records $0.05
spent; "add credits" offers the whole limit again. Fix: take the larger of the file and the database. Test:
`studio-verify-money` › "FAULT (low): with spend.json gone…". **S4 (low).** Credits added while a voice request is in
flight pass the limit by the voice's price (2,007 credits given against 2,000). Test: `studio-verify-real` › "FAULT
(low): credits added while a voice request…".

**Held:** add-credits racing at the limit (one takes the headroom); the guard refuses odd Host, foreign or null Origin,
cross-site `Sec-Fetch-Site`, other methods, `x-studio` variants, a missing Host, JSON sent as a form; no file route
serves another file (traversal, encoded ids, wrong kind, another project or creator); ranges at the edges; the upload
limit by declared length and chunked; ten uploads against a count of 3 store 3; every socket on 127.0.0.1. **Risks:**
tsx's esbuild helper starts before the keys are deleted and holds both in its environment (nothing else does); voice
takes returned after a 200 count $0 against the limit (V1); a request in flight when the studio is killed is counted by
neither wall; requests sent together just under the limit each pass the running-total check; two studios on one data
folder overwrite each other's total; a hand-edited `spend.json` is believed.

### 4.6 lib/render (fork)

Not finished when this report was closed. Seen here: `render-tool-e2e` passes in the sandbox and in local-gpu mode,
the balance to the millionth, a balance covering two blocks stops the draft at the third and pauses, a purchase and a
resume render it. The fork's tests (`render-verify-tool-blocks`, `-checks`, `-localgpu`, `-orphan`) are written and
were not judged in this report; a later pass should run them, one per invocation (any Docker one alone), and add their
faults. REQ-PROD-61's renderer half and REQ-PROD-71 have no test of their own (`tests/req-prod-61.spec.*`,
`tests/req-prod-71.spec.*` do not exist).

## 5. Verdicts

| REQ-ID | Verdict | Why |
|---|---|---|
| `REQ-PROD-61` | **failing** | no named test; V1 to V3 |
| `REQ-PROD-63` | **failing** | P1 |
| `REQ-PROD-65` | passing | re-run; the real-SDK loop in `project-agent-e2e`; no fault |
| `REQ-PROD-66` | **failing** | the named test drives a stand-in agent; "an intermediate result ends without a video" is not enforced (the agent can still deliver a final) |
| `REQ-PROD-67` | passing | real ffmpeg frames, marks unchanged; the real model gets them (`runner-turns`). RISK: a mark note can forge another mark line |
| `REQ-PROD-68` | **failing** | SC1, SC2; the named test uses the stand-in screener |
| `REQ-PROD-69` | **failing** | P2, P3, P4 |
| `REQ-PROD-70` | passing | real SDK and gateway; asserts the row |
| `REQ-PROD-71` | **failing** | no named test; section 4.6 unfinished |
| `REQ-TECH-71` | passing | real SDK: a 402 not retried, `out_of_credits`, the project paused (`req-prod-63`, e2e) |
| `REQ-TECH-74` | **failing** | P4, P2 |
| `REQ-TECH-75` | **failing** | R1 |
| `REQ-TECH-76` | passing | re-run; a fresh disk resumes from the stored record |

Bearing on the other Verifier's rows (cells not edited): REQ-PROD-58 (V1 to V3, SC1, SC2: provider cost not charged;
P1: charged twice); REQ-PROD-62 (the voice cover check holds; sends at once from 1 credit all reach screening);
REQ-PROD-64 (a frozen worker's charges after the crash report are in no report); REQ-TECH-69 (the CLI's environment
holds no key or database URL; held); REQ-TECH-77 (every entry names its project in the e2e tests; held).

Rows wrong or ambiguous as written: REQ-PROD-61's "if the provider fails … the deduction is returned" contradicts
REQ-PROD-58 when the failed try was billed: say "a try the provider did not bill". REQ-PROD-69 bounds references by
pixels only, not bytes. REQ-PROD-66's "asking for an intermediate result ends the turn without a video" is a method,
not something the back end enforces.

## 6. Mutation

**lib/projects: 20 mutants** (`tmp/vprr-proj-mut/`). Killed by the Implementer's tests: M5, M6, M9, M10, M12, M13,
M15, M16, M19, M20. Killed only by this pass's tests: M1 (no pause at exactly zero), M14 (restore without the hash
check), M18 (no recount under the lock). Surviving: M2, M3, M4 (the lease's expiry, fence or token dropped from one
check: each is redundant with the other two and the in-memory lost flag; near-equivalent), M7, M8 (a video among the
code or outside the workspace: the provenance hash check stops both; defence in depth), M11 (`voice_return` left out of
a crash report's cost), M17 (`onToolOutput` without the lease check: saves and the finish are fenced anyway).
**lib/runner: 28** (the fork): survivors M3, M14, M16 (redundant), M18 (the low notice at exactly the threshold), M21
(the renderer's hash not checked), M22, M25 (lib/projects still refuses), M28 (the tools' abort check). **lib/voice and
lib/screening: 42, 19 survived** (the fork): V7 (cost 0 reported when the charge was not returned), V3 (UTF-16 units
for code points), S16 (mark notes dropped from the real screener's request), S4 to S7, S10, V11, V24, and edges.
**tools/studio: 20, 4 survived** (the fork): M4 (an unmeasured abandoned call not counted), M7 (the refund's limit
check), M13 (the reply scrub), M1 (a boundary). lib/render: not reported.

## 7. Final run

Every verify file of this pass but the render tool's, one per invocation: exactly the FAULT tests fail (18 tests, in
`projects-verify-resume`, `-fence`, `-storage`, `-screening-money`, `runner-verify-reach`, `-resume`,
`voice-verify-money`, `studio-verify-real`, `-money`); every other test passes. The Implementers' files all pass.
`node tools/check-rtm.js`: all 162 rows.

## 8. What I did not check

The render tool's attack slice (4.6). A real model, ElevenLabs or Anthropic: whether a real model resists injection,
whether ElevenLabs bills a failed or undelivered generation. Supabase Storage and a hosted worker. The studio with the
`sandbox` or `local-gpu` renderer, and in a real browser. Tools run concurrently by the SDK. Other operating systems
and SDK versions than 0.3.336. `npm run typecheck` over the final set of files (earlier it failed only in the render
fork's unfinished files and one step of mine, since fixed).
