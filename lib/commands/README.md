# lib/commands: the agent's command container (REQ-PROD-72, REQ-TECH-79)

The agent's `run_command` tool (lib/runner) runs a bash command on the project's files in ONE container per project
turn, so it can cut and analyse audio, pull frames from a render and look at them, analyse a video, and write and run
its own check scripts. v1.4-proposed rows; decision 86 of `docs/DECISIONS-PENDING.md`.

## Interface

- `CommandSession` (`session.ts`) implements lib/projects' `TurnCommandSession`: `run({command, timeoutSeconds?,
  signal})` → `CommandRun` (how it ended, exit code, bounded stdout and stderr, duration, the step's cost, which files
  came back and which did not), and `close(reason)`. Commands run one at a time.
- `commandSessions({db, host?, env?, namePrefix?})` → the `CommandSessionFactory` lib/projects' worker takes
  (`ProjectWorkerOptions.commands`); `commandSessionsFromEnv(...)` returns it only when `AGENT_COMMANDS=1`, else null.
- `creditsBlockCharger(...)`: a block through lib/credits' `chargeUpfront`.
- The container is lib/host's (`WorkerHost.start` with `stage: 'command'`): the local Docker host here; a hosted one
  under A4 is one more `WorkerHost`.

## The container

lib/host's hardened container, unchanged: the worker image (`COMMAND_IMAGE`, default `viralfarm-worker:test`), no
network at all (`--network none`), no environment but `HOME` (nothing of the control plane's: no key, no credential,
no setting), a user without rights, read-only root, all capabilities dropped, a size-limited writable work folder
(`/app/job`) and `/tmp`, limits on processors, memory, processes, disk and lifetime (`JOB_COMMAND_*`), and NO graphics
card (the `gpu` option is never passed; a render runs in its own container, lib/render).

Its life: started at the turn's first command (block 1 charged first); kept for the turn, while the agent thinks too;
destroyed at `close` (the worker calls it when the runner returns and again in its clean-up), when the turn's signal
aborts (the turn stopped, or the worker lost its lease), after `COMMAND_CONTAINER_IDLE_SECONDS` without a command, at
lib/host's lifetime limit (`JOB_COMMAND_MAX_SECONDS`), and when a block is refused for lack of credits. The next
command after an idle or lifetime stop starts a new container with the project folder copied in again.

## Files: copied, not mounted

lib/host offers no mount (and a bind mount of the turn's folder would let a command plant a link our side then reads
through). So:

1. **In, once**: when the container starts, every file of the project folder (`film/`, `voice/`, `renders/`,
   `references/`, `frames/`, and anything a command brought back earlier) is copied in through lib/host's `copyIn`.
2. **Before each command**: only the files our own tools changed since (a new `renders/draft.mp4`, a `write_file`) go
   in. Two commands in a row see the same files with no second copy (tested).
3. **After each command**: our own clean-up runs as the job's user: every process the command left is killed (no
   process outlives its command), links and special files are removed, and hard links broken. Then lib/host's
   `copyOutTo` streams what changed through its strict tar reader (regular files and folders only, bounded) into a
   scratch folder, and each file is sorted:
   - **outside the five layout folders** (`work/`, a top-level `frame.png`, ...): written into the project folder
     (never through a link: lib/host's `openSafeFile`), where `read_file`, `list_files`, `run_command`'s
     `show_images` and later commands see it. A file the command removed is removed here too. None of it is kept: a
     save keeps only `film/` and `voice/`, by lib/projects' own rules, and the workspace is deleted with the turn.
   - **inside them**: never brought back, and undone in the container (our copy put back, or the command's new file
     removed); the reply names each and why. The film's code is written with `write_file` only; voice, renders and
     the creator's pictures only by our tools.

So a command cannot make a file our side stores or delivers as the video: it never writes `renders/` on our side, and
the worker still keeps a video only if its hash is one the render tool reported (lib/projects' `takeVideo`). Attacked
in tests/req-tech-79.spec.ts (overwrite `renders/final.mp4`, replace it with a link, a hard link, a FIFO, a writer
racing in the background while our side reads) and tests/req-prod-72.spec.ts (the same command in the same tool
batch as `deliver_video`: the stored video is the render tool's).

Cost of copying: each command's copy-out streams the whole work folder (lib/host's tar), so a large `work/` makes
every command slower; files already brought back are recognised by hash and not written again.

## Money

The container is charged for its whole life (REQ-TECH-80), in blocks of `COMMAND_BLOCK_SECONDS` at
`COMMAND_USD_MICROS_PER_SECOND`, with lib/render's block clock (`runInBlocks`, imported, not copied): block 1 before
the container starts, block k + 1 when its time begins, the container running on between charges; the clock stops
when the container is destroyed. A refused block destroys the container (and refuses the command if none is running):
the reply says `Not finished`, the turn's credit refusal is set, and when the agent stops the turn pauses
(`out_of_credits`, REQ-PROD-63). Charged through lib/credits' `chargeUpfront` with kind `renderer` (the only kind of
machine time lib/credits and its migration take) and the key `command:<container>:<n>`. Each `run_command` reply
carries the blocks charged since the previous reply as the step's cost, and the balance (REQ-PROD-70). Blocks charged
after the last command (until the idle limit or the turn's end) are on the balance and in the turn's cost, not in any
reply.

## Records

Each command: the container's id, its number in the turn, what was run (cut to 4096 bytes), when it started, how long
the step took (start of the container and copies included), how it ended (`exit`, `timeout`, `credits`, `stopped`,
`error`), the exit code, the output size and whether it was cut. lib/projects' worker writes them to
`project_commands` (team-only); the container's life (started, blocks, ended and why) goes to the worker's log.

## Settings (`config.ts`; no product value has a default)

`AGENT_COMMANDS` (`1` = on; off by default), `COMMAND_IMAGE`, `COMMAND_TIMEOUT_SECONDS`, `COMMAND_MAX_OUTPUT_BYTES`,
`COMMAND_CONTAINER_IDLE_SECONDS`, `COMMAND_BLOCK_SECONDS`, `COMMAND_USD_MICROS_PER_SECOND`; limits through lib/host's
`JOB_COMMAND_CPUS`, `JOB_COMMAND_MEMORY_MB`, `JOB_COMMAND_PIDS`, `JOB_COMMAND_WORK_DISK_MB`, `JOB_COMMAND_WORK_FILES`,
`JOB_COMMAND_TMP_DISK_MB`, `JOB_COMMAND_SHM_MB`, `JOB_COMMAND_MAX_SECONDS` (read by lib/host from the process's own
environment).

## What the agent's environment has (the worker image, measured 2026-12-05)

bash, ffmpeg and ffprobe 6.1, node 24, python3 (standard library only), coreutils, sed, awk, grep, find, timeout,
Chrome (the engine's). Not installed: sox, jq, ImageMagick, numpy, `file`, `xxd`. No network, so nothing can be
installed.

## Not built, not known

- A block is charged before `host.start`; if the start fails (ViralFarm's fault) that block stays charged. lib/render's
  block clock is gaining `open`/`release` (another agent, uncommitted at the time of writing), which would start the
  container before block 1 and charge nothing for a failed start; not used here yet.
- The price of a second of the container (`COMMAND_USD_MICROS_PER_SECOND`) and the block length have no value.
- Data transfer and the copy time are inside the container's life, so charged; nothing else of REQ-TECH-80 is here.
- Hosted hosts (A4): only the local Docker host is implemented and tested.
