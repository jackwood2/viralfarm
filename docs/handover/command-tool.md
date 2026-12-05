# Handover: the agent's command tool (REQ-PROD-72, REQ-TECH-79)

Implementer's running note. Updated after every step; the session can be cut off. Not a document of record.

## Task

Build `run_command` (decision 86): a shell command on the project's files, in ONE container per project turn
(lib/host's Docker container: no network, no key, limits, no graphics card), started lazily, destroyed at turn end,
abort, lease loss and after `COMMAND_CONTAINER_IDLE_SECONDS` idle; charged in blocks (lib/render's `runInBlocks`,
imported, not edited) at `COMMAND_USD_MICROS_PER_SECOND`; records per command; tests against real Docker.

Do not edit: lib/render, lib/host, worker/ (existing), engine/, lib/gateway, lib/voice, tools/studio,
docs/REQUIREMENTS.md, docs/RTM.md, docs/verification/, tests/*-verify*.

## Decisions taken (so far)

- Copy, not mount: lib/host offers no bind mount (and may not be edited). The workspace is copied in once when the
  container starts; before each command, host files that changed since (a render, a write_file) are copied in;
  after each command, every process is killed, links/special files removed and hard links broken (our own clean-up
  command), and the changed files streamed out with lib/host's strict tar reader into a scratch folder.
- What comes back to the project folder: files OUTSIDE the five layout folders (film/, voice/, renders/,
  references/, frames/), e.g. work/, a top-level frame.png. Changes a command makes INSIDE those folders are undone
  in the container (host copy put back, or the new file removed) and reported. So a command can never change the
  film code, the voice, or a render our side delivers. The agent writes film code with write_file only.
- Charging: lib/credits `chargeUpfront`, kind `renderer` (the only machine-time kind the migration allows; adding a
  kind would mean editing lib/credits and its migration), idempotency key `command:<container uuid>:<block>`.
  Block length `COMMAND_BLOCK_SECONDS` (new setting, no default), price per second `COMMAND_USD_MICROS_PER_SECOND`.
- Limits: lib/host's per-stage variables with stage `command` (JOB_COMMAND_CPUS, ...).

## Steps

1. [done] Read the documents and code.
2. [done, untested] lib/commands: config.ts, session.ts (CommandSession), index.ts (creditsBlockCharger,
   commandSessions, commandSessionsFromEnv). README not yet written.
3. [done, untested] lib/projects: types.ts (CommandRun, TurnCommands, RunTurnInput.commands, CommandRecord,
   TurnCommandSession, CommandSessionFactory); worker.ts (option `commands`, session made after prepare, closed after
   the runner returns and in finally, closes itself on abort; recordCommand, fenced); migration
   supabase/migrations/20261205010000_project_commands.sql.
4. [done, untested] lib/runner: tools.ts run_command (only when ctx.commands; COMMAND_TOOL, not in TOOL_NAMES; option
   show_images returns pictures); runner.ts passes input.commands, system prompt variant by markers in
   instructions.md (`<!-- commands -->` / `<!-- no commands -->`).
5. Tests:
   - [done, 14 pass] tests/commands-units.spec.ts with tests/helpers/commands-fakes.ts (FolderHost stand-in).
   - [done, 7 pass] tests/req-tech-79.spec.ts (real Docker, prefix vf-test-cmd-), incl. the final.mp4 attacks.
   - [done, 3 pass] tests/req-prod-72.spec.ts (real SDK runner + worker + Docker + Postgres credits): cut, frame
     shown, script output, nothing kept, blocks on the balance, delivery race, out of credits.

Note: another agent is changing lib/render/blocks.ts (runInBlocks gains optional open/release/canCover/maxUnpaidMs);
lib/commands uses only the old options, so it keeps working; `open`/`release` would let a failed container start go
uncharged (today block 1 is charged before host.start).
6. [done] READMEs (lib/commands/README.md new; lib/runner, lib/projects a note).
7. [done] typecheck OK. Every file run one at a time: all pass except runner-verify5-input's FAULT (low) test on
   lib/projects/creator-text.ts (a Verifier's fault test; that file is untouched here). req-tech-74 failed once (the
   worker passed `commands: null` always); fixed to pass the key only when on; rerun passes. No vf-test-cmd- or
   vf-cmd- container left. Task complete; report sent.

## What the studio needs to switch it on (tools/studio not edited)

In tools/studio/server.ts, where the ProjectWorker is made: `commands: commandSessionsFromEnv({ db: pool, env })`
(import from lib/commands). It returns null unless `AGENT_COMMANDS=1`, so the tool stays off by default. With it on,
set COMMAND_TIMEOUT_SECONDS, COMMAND_MAX_OUTPUT_BYTES, COMMAND_CONTAINER_IDLE_SECONDS, COMMAND_BLOCK_SECONDS,
COMMAND_USD_MICROS_PER_SECOND (no defaults), optionally COMMAND_IMAGE and JOB_COMMAND_* (lib/host reads those from
the process environment), and apply supabase/migrations/20261205010000_project_commands.sql to the studio's database.

## Decisions no requirement settles (for the report)

- Copy, not mount; what comes back (outside the five folders) and what is undone (inside them).
- Charge kind `renderer` for command blocks; a separate block length `COMMAND_BLOCK_SECONDS`.
- Step cost = blocks charged since the previous command reply (idle time lands on the next command's reply).
- `show_images` on run_command (how the agent sees frames it pulled).
- A record table `project_commands` (team-only).
- Duration recorded = the whole step (container start and copies included).
