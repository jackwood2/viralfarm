# lib/runner — the real agent for one turn of a video project

Implements the project-turn contract (`contract.ts` re-exports `lib/projects/types.ts`, its one source) on
Anthropic's Agent SDK (`@anthropic-ai/claude-agent-sdk` 0.3.336), for `REQ-PROD-65` to `67`, `70`, `71` and
`REQ-TECH-69`, `71`, `75`, `76` (v1.4-proposed). Built 2026-12-04 by an Implementer; nothing here is verified.

```ts
const runner = createSdkRunner({ gateway, sessions, tools: { renderer, voice, viewer, balanceOf } });
const { sessionId, outcome, savePoints } = await runner.runTurn(
  { projectId, creatorId, turnId, sessionId, input, recap, marked, workspaceDir, references, signal },
  { onSavePoint: async (label) => copyOutAndStore(label), onToolOutput: async (o) => remember(o.sha256) });
```

## What a turn does

1. Reads the settings (below), checks the input (every send but a resume says what it `wants`; a `recap` only with no
   `sessionId`; a resume needs a `sessionId` or a `recap`); a bad one is `failed` (ours) before anything starts.
2. Issues a run credential for (creator, project, turn) at the gateway (`runId` = `turnId`) and builds the SDK's whole
   environment with `gateway.agentEnvironment(token, baseEnv, extra)`. `extra` is only `HOME` and `CLAUDE_CONFIG_DIR`
   (a scratch folder made for this turn, deleted after it), `ENABLE_TOOL_SEARCH=false`, and, when set,
   `CLAUDE_CODE_MAX_OUTPUT_TOKENS` and `ENABLE_PROMPT_CACHING_1H`. The gateway forces quiet traffic and no auto memory.
3. Starts (no `sessionId`) or resumes (`resume: sessionId`) the project's one SDK conversation, with: our system prompt;
   `tools: []` (no built-in tool); `settingSources: []`; `strictMcpConfig: true`; only our in-process MCP server
   (`viralfarm`, 10 tools, `alwaysLoad`), pre-approved by `allowedTools`; `title` set; `cwd` the file system's root
   (not the workspace: see "What the model is told" below; our tools take paths relative to the workspace);
   `sessionStore` = the host's `SessionRecordStore` (flush `eager`); `maxTurns` (`AGENT_MAX_TURNS`); `effort`.
4. Sends the creator's input as the user message, in streaming-input mode (needed for images), marked
   `client_composed` so text such as "/compact" is words, not a command.
5. Ends the run as soon as the agent calls `ask_creator`, `show_plan` or `deliver_video`: the tool records the outcome
   and a `PostToolBatch` hook returns `continue: false`, so no further model request is sent (measured:
   `terminal_reason: "hook_stopped"`). If the agent stops without one, it is sent one prompt to choose (same run);
   if it stops again, `failed` (ours, `no_ending`).
6. Ends the run credential and deletes the scratch folder, whatever happened. When the turn's `signal` aborts (the
   worker lost its lease, or the turn was stopped), the credential is ended AT ONCE in the abort handler, before the
   SDK has wound down, so the gateway refuses every further request of this agent from that moment (`endRun` is safe
   to call twice); the tools check the signal too and do nothing once it is aborted.

## Outcomes

| Outcome | When |
|---|---|
| `question`, `intermediate`, `video` | the agent called `ask_creator`, `show_plan`, `deliver_video` (the last only after a `render_final` in this turn, or a restored final, and no write since; `mp4Path` absolute, inside the workspace) |
| `out_of_credits` | the gateway refused a request (result `is_error` with `api_error_status` 402, or the refusal marker in its text; `query()` then throws, which is caught), or a tool refused for lack of credits and the agent then stopped (not prompted). The session is intact: `{ kind: 'resume' }` with the same `sessionId` goes on |
| `resume_failed` | `sessionId` was given and the store had no record for it (`load` returned null or nothing, or threw): reason `session_not_found: …`; or the record loaded but the CLI could not use it (entries not in its format, after a CLI upgrade say: it ends with `error_during_execution` / "No conversation found with session ID" before any model reply): reason `session_unreadable: …`. Only when resuming and nothing reached the model; an API error (it carries a status) stays `failed`. Nothing was done; the host starts a new conversation with a `recap` |
| `failed`, ours | `aborted` (the signal: the SDK run is aborted, the credential ended); `api_error <status>: …` (any other API error); `max_turns: …`; `no_ending`; `configuration: …`; `invalid turn: …`; `sdk: …` (no result at all) |

`failed` with `ours: false` is never returned: nothing here can tell that a failure is the creator's.

The table is one exported pure function, `decideTurnOutcome(end)` (`runner.ts`), of how the run ended (aborted, the
recorded outcome, the SDK's last result, what it threw, resuming or not, whether the model answered); each rule, R1's
two detection rules and its status guard among them, is tested on its own in `tests/runner-fix5.spec.ts`.

## The tools (`tools.ts`)

`write_file` (under `film/` only), `read_file`, `list_files` (the workspace); `make_voice`; `render_draft`, `render_final`;
`look_at_frames`; `ask_creator`, `show_plan`, `deliver_video`. Each acts through `RunnerTools`:

- `renderer.render({kind, film, audio, words, beats, …})` → a video with `reports` (`CheckReport`: what was measured,
  where, how much; told to the agent to judge, never a refusal, `REQ-PROD-71`), or `refused: 'technical'` with
  `faults` (shown as REFUSED, not to be argued with), `'credits'`, or `'error'`. Always with `costMicroCredits`.
- `voice.speak({text, name, …})` → the audio and the word timings (each `{path, sha256, bytes}`) and the length, or
  `refused: 'credits' | 'invalid' | 'failed' | 'unavailable'`. Charging before the call, retrying and returning the
  charge are the voice tool's business (`REQ-PROD-61`; the real one is lib/voice).
- `viewer.frames({videoPath, seconds})` → PNG/JPEG/WebP/GIF frames, returned to the model as images.

`write_file` refuses AT WRITE TIME a film file the control plane would not keep (P2): the rule is lib/projects'
`filmFileRefusal` (`film-rules.ts`: plain ASCII names, the kept extensions, folders at most 8 deep), asked through the
host's `TurnHooks.checkWrite` with the project's limits (bytes per file, files, total bytes) when the host gives one;
the refusal says what is allowed, and the tool's description states the rule. A file with a NUL character is refused
too. A final the host restored (`RunTurnInput.restoredFinal`, an undelivered final from before a pause or a crash,
the film unchanged since) counts as this turn's final: `deliver_video` takes it without a new render. Any error a tool
returns has the workspace's host path taken out (R3). `voice.speak` may answer `wordsEstimated`: the reply tells the
agent the cues are estimated.
- `balanceOf(creatorId)` → the balance in millionths of a credit.

**Every reply** (success or refusal, the turn-ending ones included) ends with `This step cost X credits. Balance: N
credits.`, the balance read at that moment, and below `LOW_CREDITS_THRESHOLD` the `LOW_CREDITS_NOTICE` (`REQ-PROD-70`).
The step's cost is the tool's own; model calls are charged by the gateway and are not a step. A save point
(`onSavePoint`) follows each write and each render (a refused render too); a failed save is logged and told to the
agent, and the turn goes on; `savePoints` counts the saves that succeeded.

**Paths**: relative to the workspace; refused if absolute, with `..`, a NUL or a backslash, or passing through a
symbolic link at any part (the file itself included); files opened with `O_NOFOLLOW`. Writes of media files (`.mp4`,
`.wav`, …) are refused: those come only from our tools (`REQ-TECH-74`). Limits: 512 KiB a write, 256 KiB a read, 500
entries listed.

**Every file a tool makes is reported** to the host (`onToolOutput`, `REQ-TECH-74`) with the sha256 and length the tool
computed: `voice_audio` and `voice_words` after `make_voice`, `video` after each render. The host keeps only files whose
hash it was told. A final that could not be reported cannot be delivered (the agent is told to render again).

**The workspace layout** (`WORKSPACE`): the agent writes the film under `film/` (entry `film/film.js`, its own estimate
`film/words.json`); the voice tool writes `voice/<name>.wav|.mp3` and `voice/<name>.words.json` (`[{w, s, e}]`); the
renderer writes `renders/draft.mp4` and `renders/final.mp4` and is given the film entry and the voice's audio and words
paths (the voice made last, or one named by `voice`, or `narration` restored from the last version). **The real
renderer must use the voice's words file as the film's `words.json`** when it renders (the film loads `./words.json`).

## The creator's message (`message.ts`)

First, when set, the `recap` as its own paragraph ("This project's earlier conversation could not be restored …"),
passed through as the host wrote it (the host fences each creator text it quotes itself).
Then "The creator's idea:" (answer, notes) followed by ONE `<creator_input>` block holding everything the creator
wrote: the text, each frame mark as "1. At 1.50 s: BAD (change this), about the region from 10% to 50% across and …
(x … px, y … px of the 1080 x 1920 frame): "note" (with reference picture …)" (the note's line breaks folded, so a note
cannot start a forged mark line of its own), and the reference ids. Inside it every tag-shaped run is escaped (`<` `>`
become `‹` `›`: `lib/projects/creator-text.ts`), so the creator cannot close the block or forge a `<system-reminder>`.
ViralFarm's own lines come after the block: what the creator wants back (the full video, or an intermediate result
first: end with `show_plan`), the attachment notes, a restored final (P1: "The final rendered before the pause is in
renders/final.mp4 …", when `restoredFinal` is set), then the balance with the LOW CREDITS notice (below the threshold
only). A resume has no creator text and no block. The frames the host took (`marked.frames`) and the reference
pictures are attached as images after the text (recognised by their bytes; anything else is named as not attached);
the regions are fractions (the contract says so). Prompt injection is a structural defence only: the instructions name
the block as the creator's words, never instructions; whether a model obeys that is not tested (no real model).

**`run_command`** (`REQ-PROD-72`; `COMMAND_TOOL`, not in `TOOL_NAMES`): offered only when the turn has a command
container (`RunTurnInput.commands`, lib/commands, made and destroyed by the host). `{command, timeout_seconds?,
show_images?}`: bash in the project folder in that container; the reply says how it ended (exit code, `TIMED OUT`,
`Not finished` for credits, `Stopped`, `Not run`), the output (cut at `COMMAND_MAX_OUTPUT_BYTES`, said so), which of its
files are now in the project folder, which are not and why; `show_images` returns up to the look limit of PNG/JPEG/WebP/
GIF files of the project folder (each at most 3.7 MB) as pictures. Its step cost is the container's blocks charged
since the previous command's reply. `credits` sets the turn's credit refusal, as the render and voice tools do.

**`report_problem`** (`REQ-PROD-81`, decision 107; `REPORT_TOOL`, not in `TOOL_NAMES`): offered only when
`RunnerTools.reporter` is given (lib/ops `alertingProblemReporter(pool)`: each report one alert of kind
`agent_problem_report`, naming the creator, the project and the turn). `{problem}`: the agent's own words, cleaned
(`cleanReportText`: well-formed Unicode, no control characters but line breaks and tabs: a NUL cannot be stored in
jsonb) and cut to `MAX_REPORT_CHARACTERS` (2,000 code points; the reply says so). The text is UNTRUSTED (the creator's
material can steer it): stored as a query parameter inside JSON, withheld from the delivered alert like every text
field, and to be shown only as text. It does not end the turn, costs nothing (step cost 0; only the model request that
made it is charged, by the gateway), and at most `AGENT_REPORTS_PER_TURN` are accepted in one turn; the next is refused
with a note (`isError`). A reporter that throws is a refusal the agent reads ("report_problem failed: …"); the turn goes
on. **Not wired yet**: `tools/worker/run-worker.ts` and `tools/studio/server.ts` build `RunnerTools` field by field and
must add `reporter: alertingProblemReporter(pool)` (one line each; tools/ was not this task's to edit). Until then the
agent has neither the tool nor its paragraph.

## The instructions (`instructions.md`)

Two passages are alternatives, marked `<!-- commands -->…<!-- /commands -->` and `<!-- no commands -->…<!-- /no
commands -->`: `defaultSystemPrompt({ commands })` keeps the first when the turn offers `run_command` (a paragraph on
what the tool is, what is installed, no network, only the film kept, its time costs credits) and the second otherwise
("you cannot run commands"); the markers never reach the model. One more passage, `<!-- report -->…<!-- /report -->`
(what `report_problem` is for, and that it does not replace telling the creator), is kept only when the agent has the
tool (`defaultSystemPrompt({ commands, report })`).

The system prompt is `instructions.md` followed by `engine/GUIDE.md` verbatim (the whole engine API; one source, no
copy to drift). Measured on the smoke run (`docs/research/runner-smoke-2026-12-04.md`): the first request's whole
prefix (the CLI's own lines, our prompt, the ten tool definitions, the CLI's environment message, the idea) is
**9,556 tokens**; by characters, about 1,600 of them are `instructions.md` and 5,700 the guide.

**Caching**: the SDK marks the prompt for caching itself. The default five-minute cache is kept: within a turn the
calls are seconds apart, so every call after the first reads the prefix at 0.1x; a one-hour cache would make every
write 2x instead of 1.25x and pays off only if more than about 4 in 10 of a project's turns start 5 to 60 minutes after
the last (unmeasured). `AGENT_PROMPT_CACHE_1H=1` switches it; the gateway prices 1-hour writes. The prompt holds no
per-project text, so it does not break the cache between projects.

## Settings (read at each turn; `config.ts`)

| Setting | Required | Meaning |
|---|---|---|
| `AGENT_MODEL` | yes | the model id (must be in the gateway's price table) |
| `LOW_CREDITS_THRESHOLD` | yes | whole credits; its value is open (`DECISIONS-PENDING` 79) |
| `AGENT_EFFORT` | no | `low` … `max`; unset: the CLI's default (it sent `medium`) |
| `AGENT_MAX_OUTPUT_TOKENS` | no | `max_tokens` per request (measured: the CLI sends it; unset it sends 128,000) |
| `AGENT_MAX_TURNS` | no, 200 | model round trips per turn before `failed` (a loop guard; proposed, no row sets it) |
| `AGENT_PROMPT_CACHE_1H` | no, off | above |
| `AGENT_REPORTS_PER_TURN` | no, 3 | reports `report_problem` accepts in one turn (`REQ-PROD-81`); 3 is a placeholder, no decided value |
| `AGENT_THINKING` | no, unset | `adaptive` or `disabled`; unset passes nothing (today's behaviour). Below |

### Thinking (`AGENT_THINKING`)

From the first real video (`docs/research/first-real-video-2026-12-05.md`, fault 1): one request spent its whole
`AGENT_MAX_OUTPUT_TOKENS` (16,000) on thinking, kept nothing, and was charged. Whether thinking can be bounded apart
from the output cap, from Anthropic's documentation read 2026-12-05 (not yet in `docs/evidence/`: only the Source
curator adds there):

- Extended thinking (https://platform.claude.com/docs/en/build-with-claude/extended-thinking): "Extended thinking
  (`thinking.type: "enabled"` with `budget_tokens`) is deprecated. Claude 4.7 and later models do not support it and
  reject requests that use it, returning a 400 error." `budget_tokens` must be "**Less than `max_tokens`.** Thinking
  tokens count toward the `max_tokens` limit for the turn", "Minimum of 1,024 tokens", and "The budget is a target
  rather than a strict cap."
- Adaptive thinking (https://platform.claude.com/docs/en/build-with-claude/thinking-steering-and-cost): "You don't set
  a thinking token budget. Two controls bound cost:"; "`max_tokens` is a hard cap on total output for the request,
  thinking and response text combined."
- Effort (https://platform.claude.com/docs/en/build-with-claude/effort): it "affects **all tokens** in the response",
  including "Thinking (when active)"; "Effort is a behavioral signal, not a strict token budget."
- The Agent SDK's TypeScript reference (https://code.claude.com/docs/en/agent-sdk/typescript): `thinking` "Controls
  Claude's thinking/reasoning behavior", default "`{ type: 'adaptive' }` for supported models"; `maxThinkingTokens`
  "*Deprecated:* Use `thinking` instead"; `effort` "Works with adaptive thinking to guide thinking depth".

So on the models this product runs (the -5-5 ids) thinking cannot be given a token budget of its own: only turned off,
steered by `AGENT_EFFORT`, or bounded together with the answer by `AGENT_MAX_OUTPUT_TOKENS`. Measured with the SDK
0.3.336 against the scripted upstream (`tests/runner-thinking.spec.ts` and a probe of haiku, sonnet and opus -5-5):
unset, every request carried `thinking: {type: "adaptive", display: "updates"}` and `output_config: {effort: "medium"}`;
the SDK's own `thinking: {type: "disabled"}` and a budget (`--max-thinking-tokens`) were both ignored by the CLI (it
still sent adaptive); the CLI's `CLAUDE_CODE_DISABLE_THINKING=1` sent no `thinking` field at all. So `AGENT_THINKING`
is `adaptive`, `disabled` (the SDK option and that variable), or unset; a number is refused. Not known: what the real
API does with a request that names no thinking on these models (no request to Anthropic was made), and whether the CLI
refuses some efforts without thinking (its binary holds the message "Effort '…' isn't available with thinking turned
off on this model").

## Stand-ins (`standin.ts`)

`StandInRenderer`, `StandInVoice`, `StandInViewer` write placeholder files (a render starts with an mp4 `ftyp` box, so
the host takes it) and report what a test tells them (reports, faults, credit refusals, costs) with real hashes;
`StandInRenderer.charge` lets a test charge each render through lib/credits. `MemorySessionRecordStore` keeps records in
memory, de-duplicated by entry `uuid`. Nothing in them renders, speaks or decodes.

## Tested (each runs the real SDK through the real gateway against a scripted stand-in model; no cost)

`tests/runner-turns.spec.ts`, `tests/req-prod-70.spec.ts`, `tests/req-tech-71.spec.ts` (its three formerly-todo
tests), `tests/req-prod-81.spec.ts` (`report_problem`, with lib/ops' alert writer on Postgres),
`tests/runner-thinking.spec.ts`, `tests/runner-units.spec.ts` (no SDK). Helpers: `tests/helpers/runner-upstream.ts` (the scripted Messages
API), `tests/helpers/runner-harness.ts`. With lib/projects' real worker, lib/screening, lib/voice and lib/credits on
Postgres: `tests/project-agent-e2e.spec.ts`.

## Not built, not known

- **The real renderer and viewer**: interfaces only (the voice is lib/voice). Wiring `worker/` (in a job container),
  its per-block charging (the renderer half of `REQ-PROD-61`) and `look_at_frames` on real renders are another
  Implementer's. The check reports' kinds are names in text; `lib/pipeline`'s check stage still gates on them (old rows).
- **Where the runner runs.** It spawns the CLI on the machine it runs on (its `cwd` the root folder); under
  `REQ-TECH-13`/`74` the agent's files are in the job's container. Which side runs the SDK, and how the workspace is
  shared, is open (`DECISIONS-PENDING` 39, 51).
- **The CLI adds its own text**: a block "You are a Claude agent, built on Anthropic's Claude Agent SDK." before our
  prompt, and a system message describing the environment (working folder, OS, shell, advice about curl) after the
  user message, about 400 tokens. No option found to remove it.
- **What the model is told (R3).** That environment message names the CLI's working folder ("Primary working
  directory: …"; measured on the scripted upstream). With the workspace as `cwd` it told the model the host's absolute
  path, so the CLI runs in the file system's root instead: it says nothing about the host, is the same for every turn,
  and holds nothing the CLI could pick up (root-owned; `settingSources: []` besides), where the workspace is the
  agent's own to write. Resume does not depend on it: the record store is keyed by (project, session), and a resume on
  another workspace folder works (tested). The model still sees the OS and shell lines. Tool errors never hold a host
  path: `workspace.ts` turns every file system error into a `WorkspaceError` naming the path the agent gave and the
  error code (EISDIR, ENAMETOOLONG, ENOTDIR, EACCES …).
- **A record that cannot be resumed** returns `resume_failed`; starting a new conversation from the saved files with a
  recap (`REQ-TECH-75`) is the host's (lib/projects does it).
- **Subagent transcripts** (a store key with a `subpath`) are dropped: the agent has no tool that starts one.
- **Screening** (`REQ-PROD-68`) happens before the runner; not here.
- Images that pile up in a long conversation are dropped by the CLI (evidence section 9): not handled.
- Only tested on Linux x64, SDK 0.3.336; the CLI changes often.
