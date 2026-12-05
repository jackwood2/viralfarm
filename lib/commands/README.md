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
- `creditsBalanceCheck(...)`: the plain balance read the block clock makes when a block's charge waits (`canCover`).
- `cutBytes(s, max)`: `s` cut to at most `max` bytes at a character boundary (the record's command).
- The container is lib/host's (`WorkerHost.start` with `stage: 'command'`): the local Docker host here; a hosted one
  under A4 is one more `WorkerHost`.

## The container

lib/host's hardened container, unchanged: the worker image (`COMMAND_IMAGE`, default `viralfarm-worker:test`), no
network at all (`--network none`), no environment but `HOME` (nothing of the control plane's: no key, no credential,
no setting), a user without rights, read-only root, all capabilities dropped, a size-limited writable work folder
(`/app/job`) and `/tmp`, limits on processors, memory, processes, disk and lifetime (`JOB_COMMAND_*`), and NO graphics
card (the `gpu` option is never passed; a render runs in its own container, lib/render).

Its life: started at the turn's first command (then block 1 is charged; refused: it is removed before the command
runs); kept for the turn, while the agent thinks too;
destroyed at `close` (the worker calls it when the runner returns and again in its clean-up), when the turn's signal
aborts (the turn stopped, or the worker lost its lease), after `COMMAND_CONTAINER_IDLE_SECONDS` without a command, at
lib/host's lifetime limit (`JOB_COMMAND_MAX_SECONDS`), when it dies under a command, when a block is refused for lack
of credits, and when a block's charge cannot be confirmed in time (below). The next command after any of these starts a
new container with the project folder copied in again.

**Replaced when our files cannot go in.** A copy-in that fails (lib/host's `copy-in-failed`: a command made `film/` or
`renders/` read-only, say, so our new render cannot be written there), or an undo after a command that could not be
done (our copy could not be put back): the container is destroyed and a new one started with the whole project folder,
once per command; the command then runs in it. If the new one fails the same way the command is refused plainly ("could
not be copied into the command container, nor into a new one") and the next command tries again. Each replacement is a
new container: its block 1 is charged like any start (the old one's blocks stay paid; it was the command's own doing).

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
`COMMAND_USD_MICROS_PER_SECOND`, with lib/render's block clock (`runInBlocks`, imported, not copied): the container is
started first (the clock's `open`) and block 1 charged once it runs, its time counted from its start; block k + 1 when
its time begins, the container running on between charges; the clock stops when the container is destroyed. **A
container that cannot start (no image, Docker down: ViralFarm's machine) costs nothing**, however often the agent
tries; block 1 refused, the container is removed (`release`) before any command ran.

A block whose charge goes unanswered (a lock held, a slow database) is bounded as the renderer's is: after 100 ms the
balance is read (`creditsBalanceCheck`: the balance first, then which waiting charges are already written) and if it
cannot pay the waiting blocks the container is stopped at once and the command ends `credits`; whatever the read says,
a charge still unanswered for the smaller of `CONTAINER_MAX_UNCONFIRMED_SECONDS` (default 15, a placeholder) and half
a block stops the container, and the command ends `error` ("not confirmed in time ... run it again"). **One rule,
shared with lib/render** (`lib/render/blocks.ts` `maxUnconfirmedMs`, R-2 of `docs/DECISIONS-REVIEW.md`;
`tests/containers-unconfirmed.spec.ts`); with the owner's blocks of a minute or more (decision 111) it is 15 s. A charge
that throws stops the container too (`error`, ViralFarm's fault). A refused block destroys the container (and refuses the command if none is running):
the reply says `Not finished`, the turn's credit refusal is set, and when the agent stops the turn pauses
(`out_of_credits`, REQ-PROD-63). Charged through lib/credits' `chargeUpfront` with kind `renderer` (the only kind of
machine time lib/credits and its migration take) and the key `command:<container>:<n>`. **On Modal** (`JOB_HOST=modal`
or a Modal host passed in) a block's price is what the container asks for (`JOB_COMMAND_CPUS`, `JOB_COMMAND_MEMORY_MB`,
no card) at Modal's rates with the Sandbox multiplier (lib/host/price.ts; `COMMAND_USD_MICROS_PER_SECOND` is then not
needed); on Docker it is `COMMAND_USD_MICROS_PER_SECOND × COMMAND_BLOCK_SECONDS`.

**A container the host stopped** (Modal ending the Sandbox under a command) is charged for what it ran like any other;
nothing is given back automatically (DECISIONS-PENDING 72). Its record says so and the team gets one alert
`command_container_stopped_by_host` naming the creator, the project, the cause and the credits it cost (a person may
refund by hand, REQ-PROD-64). A container that never started costs nothing; the alert is `container_not_started`. Each `run_command` reply
carries the blocks charged since the previous reply as the step's cost, and the balance (REQ-PROD-70). Blocks charged
after the last command (until the idle limit or the turn's end) are on the balance and in the turn's cost, not in any
reply.

## Records

Each command: the container's id, its number in the turn, what was run (cut to at most 4096 bytes at a character
boundary, so the table's `octet_length` check always takes it), when it started, how long
the step took (start of the container and copies included), how it ended (`exit`, `timeout`, `credits`, `stopped`,
`error`), the exit code, the output size and whether it was cut. lib/projects' worker writes them to
`project_commands` (team-only); the container's life (started, blocks, ended and why) goes to the worker's log and,
through the factory, to `container_runs` (lib/host/records.ts, REQ-TECH-80): written when the container has started
and before block 1 (a record that cannot be written stops the container, nothing charged), its end written once.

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

- Block 1 refused after the container started: its few seconds of start are paid by nobody (as for the renderer).
- A slow charge that is stopped for not being confirmed may still be written afterwards: that block is then paid for
  time the container did not run (at most one block).
- The price of a second of the container (`COMMAND_USD_MICROS_PER_SECOND`) and the block length have no value.
- The copy time is inside the container's life, so charged. Network egress and stored files are not charged (the
  container has no network; how they enter the price is the owner's open decision, REQ-TECH-80).
- Hosts: local Docker and Modal (lib/host; JOB_HOST).
