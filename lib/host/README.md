# lib/host: the job container, on Docker or on Modal

One interface (`./types.ts`: `WorkerHost.start` -> `JobContainer`), two implementations:

| Setting | Host | For |
|---|---|---|
| `JOB_HOST=docker` (also unset) | `DockerHost` (`./docker.ts`): one hardened local Docker container per job | tests, development |
| `JOB_HOST=modal` | `ModalHost` (`./modal.ts`): one Modal Sandbox per job (DECISIONS-PENDING 89) | production (REQ-TECH-89) |

`hostFromEnv()` (`./select.ts`) picks one; lib/render (`renderer.ts`, its default host) and lib/commands
(`index.ts`, its default host) call it. A caller that passes its own `host` is unaffected. The Modal host loads the
npm package `modal` (0.12.0, Node 22 or later) only when it starts its first container, so nothing that uses Docker
needs it or Modal's settings.

## The Modal host's settings

| Variable | Meaning | Default |
|---|---|---|
| `MODAL_TOKEN_ID`, `MODAL_TOKEN_SECRET` | Modal's token, read by Modal's package. Never passed on: the credential guard (`./secrets.ts`) refuses their values anywhere a container would see them | none |
| `MODAL_IMAGE_ID` | the processor-only worker image (`worker/Dockerfile`), by id: the command container, a software render | none (required for such a container) |
| `MODAL_GPU_IMAGE_ID` | the graphics-card worker image (`worker/Dockerfile.gpu`), by id: `RENDER_MODE=sandbox-gpu` | none (required with `gpu`) |
| `MODAL_GPU` | the card a `gpu` container gets | `T4` (the cheapest) |
| `MODAL_APP` | the Modal app the Sandboxes belong to | `viralfarm-jobs` |
| `MODAL_ENVIRONMENT` | Modal's environment | the token's own |
| `MODAL_LEASE_SECONDS` | a Sandbox whose starter has not renewed its lease for this long ends itself (30 to 3600) | 120 (placeholder) |
| `MODAL_CREATE_RETRIES` | more tries of a Sandbox's creation after a transient fault | 2 |
| `MODAL_USAGE_LOG` | a file: one JSON line per container when it ends (REQ-TECH-80's facts) | none |

The limits are lib/host's own (`./config.ts`: `JOB_CPUS`, `JOB_MEMORY_MB`, ..., per stage `JOB_<STAGE>_<NAME>`). The images
are built on Modal by `tools/modal/build-image.sh cpu|gpu <name>` (it prints the id to pin); the Docker tag a caller
passes as `image` selects nothing on Modal: the pinned id of the kind asked for (with or without the card) is used,
unless the caller passes a Modal id (`im-...`) itself. `tools/modal/sandboxes.mjs` lists and terminates ours;
`tools/modal/costs.mjs` sets Modal's own cost per Sandbox beside each container's record.

## Docker / Modal: every guarantee of the interface

How each guarantee (`./index.ts` 1 to 12, and each option and result in `./types.ts`) is met. "Measured" points at
`docs/research/modal-probe-2026-12-04.md` (probe), `docs/research/modal-function-probe-2026-12-05.md` (function probe)
or this task's live tests (`tests/req-tech-89.spec.ts` live part, and the host suites run with `JOB_HOST_TESTS=modal`;
results in `docs/handover/modal-adapter.md`).

| # | Guarantee | Docker (`./docker.ts`) | Modal (`./modal.ts`) |
|---|---|---|---|
| 1 | One container per job from the worker image, empty work folder; one job cannot read another's files or processes | `docker run` per job, `--pull never`, the configured image; the work folder a fresh tmpfs | One Sandbox per job (gVisor: its own kernel), from an image **pinned by id**; the work folder made empty by root at start (`install -d -o 1001 -g 1001 -m 0700`), on the Sandbox's own disk. Isolation is Modal's (one Sandbox, one gVisor). Measured: a second job sees none of the first's files or processes (REQ-TECH-41 suite on Modal) |
| 2 | Nothing written inside survives `destroy` or the lifetime | `--rm`, read-only root, tmpfs only | No volume, no snapshot: the Sandbox's disk goes with it. **Differs**: Modal keeps the main process's log for 1 day (Starter) and an exec's output for 10 minutes; nothing the adapter runs prints a credential, and a job's own output is the job's |
| 3 | Commands run as a user without administrator rights, with no way to gain them | `docker exec -u 1001:1001`, `--cap-drop ALL`, `no-new-privileges`, Docker's seccomp | **Modal cannot give it**: every exec starts as root. **Our code**: every command of the job is wrapped in `setpriv --reuid --regid --clear-groups --inh-caps=-all --bounding-set=-all --no-new-privs`. Measured: uid 1001, CapPrm/CapEff/CapBnd/CapAmb 0, NoNewPrivs 1. Only the adapter's own housekeeping (work folder, lease) runs as root, never anything a caller passes. **Differs**: no seccomp filter of ours (Seccomp 0; gVisor's own system-call layer is the boundary). **The root file system is writable** (no read-only root on Modal), and the worker image leaves the job's user `/ms-playwright` (the browser itself) and `/home/pwuser`, with `/var/tmp` and `/run/lock` world-writable (measured; Docker hides all this with `--read-only`). **Our code**: root's start-up step (`setupScript`) gives to root everything the job's user owns outside the work folder and `/tmp`, and takes the others' write bit from every world-writable folder but `/tmp` and `/dev/shm` (one `find` of the image, about 2 s per start). Left writable to the job: the work folder, `/tmp`, `/dev/shm`, as on Docker. **User namespaces**: gVisor lets the job's user make one (`unshare -r` worked, measured); writing 0 to `/proc/sys/user/max_user_namespaces` as root is not honoured (measured: `unshare -U` still worked, the attack file's check fails on Modal), and no seccomp filter of ours can be put in. **Accepted**: a user namespace gives no right outside itself (no capability in the Sandbox, no new privileges, gVisor between it and the host); Docker blocks it with its seccomp profile. Not `noexec`: a job can run a program it wrote (Docker's tmpfs is noexec); it gains nothing by it (no capability, no new privileges) |
| 4a | Processor limited | `--cpus` (logical CPUs) | `cpu` = `cpuLimit` (Modal throttles at the limit). **Differs**: Modal counts **physical cores, 2 logical CPUs each**, so `JOB_CPUS=2` gives about twice Docker's processor. Measured: with 0.5 the Sandbox's cgroup says 50000/100000, yet two spinning threads used 1.93 CPUs over 3 s (REQ-TECH-43's check fails on Modal); larger values matched `nproc` |
| 4b | Memory limited; going over stops that job only | `--memory`, no swap; the kernel kills the offending process, the container carries on | `memoryMiB` = `memoryLimitMiB`. **Differs (measured)**: at a 256 MiB limit the job's allocation stalled at 176 MiB and the **whole Sandbox stopped answering** (no process killed; no exec, no kill, and `terminate` took no effect) until its lifetime ended it. Other jobs are not affected (their own Sandboxes). **Our code**: the command's time limit fires, the kill waits 10 s, the Sandbox is terminated (each call bounded to 15 s), and the hard lifetime is the backstop: the job is stopped, but its Sandbox is billed until it ends. A Sandbox Modal ends for its memory limit (`memory_limit`) is reported `gone`, not host-caused. REQ-TECH-43's memory check fails on Modal |
| 4c | Process count limited | `--pids-limit` | **Modal offers none. Our code**: `prlimit --nproc=<pids>` on every command of the job's user. Measured: limit 64 -> "fork: Resource temporarily unavailable". **Differs**: it counts the job user's processes, not threads of other users; a kill or the lease still runs (they are not under it) |
| 4d | Disk limited (work folder, `/tmp`, `/dev/shm`) | size-limited tmpfs (bytes and inodes) for each | **Modal offers none** (512 GiB per Sandbox, not lowerable; no mount of our own: root has no CAP_SYS_ADMIN). **Our code**: `prlimit --fsize` = the larger of `workDiskMb` and `tmpDiskMb` (one file can be no larger; measured: stopped at 16,777,216 bytes) and copy-out's own limits (guarantee 9). **Accepted, unbounded**: the total a job writes across many files and the number of files (bounded only by Modal's 512 GiB quota and the lifetime; it costs no money and harms only that Sandbox); `/dev/shm` counts against the memory limit (function probe) |
| 4e | Total time limited; at the end everything is destroyed | `sleep <maxSeconds>` as the main process, `--rm` | `timeoutMs` = `maxSeconds` (Modal kills the Sandbox). **Differs**: 10 s to 24 h only (Modal refuses less than 10 s, measured; the adapter refuses it as `bad-input`) |
| 5 | No network by default; an allow-list enforced by the host or refused | `--network none`; a non-empty allow-list refused | `blockNetwork: true` always (measured: only `lo`, DNS and TCP fail; with a GPU too). A non-empty allow-list is **refused** (`allow-list-unsupported`) though Modal could enforce one (an `OutboundPolicy`, outside the box): no requirement asks for it yet; REQ-TECH-90's agent container will |
| 6 | Only `env` reaches the container, after the credential guard; the image's settings checked | `-e` only what was passed; `checkImage` reads the image's settings and history at start | Only `HOME=/tmp` and what was passed (`env` at creation, per-command `env`), after the same guard; the whole creation request is guarded too. Modal adds its own variables to every process (measured: `MODAL_*` ids, and its image builder's `PIP_*`, `PYTHONPATH`, `PYTHONHASHSEED`, `SOURCE_DATE_EPOCH`, `SSL_CERT_DIR`, `UV_*`; none a credential, but the Python ones change what the job's Python does): **our wrapper unsets them** before the command runs (a name the caller passed itself is kept). Left: `TERM` (Modal sets it), no `HOSTNAME` (Docker sets it); `NVIDIA_*` with a card. No identity token (Sandboxes get none unless asked). **The image's settings are checked at build time, not at start**: `tools/modal/build-image.sh` refuses a Dockerfile whose ENV/ARG/LABEL is named like a credential and a build context holding any file git does not track; the id it prints is the only image used |
| 7 | Copy-in and copy-out through the control plane; regular files only; never a link | tar through `docker exec`; `./tar.ts`'s strict reader | **The same**: tar through exec standard input and output (binary), the same strict reader (`StrictTarStream`) and `./files.ts` (O_NOFOLLOW); tar runs as the job's user. A link, a special file, a name with `..` or an absolute name fails the copy and nothing is returned; sockets are named and left out |
| 8 | A command's time limit kills every process the job started; copy-out kills them first | `kill -9 -1` as the job's user (the main process runs as another user); else the container is destroyed | **Modal cannot give it**: an exec's own timeout leaves its children running (measured). **Our code**: the adapter keeps its own clock; at the limit `kill -9 -1` runs as the job's user (not under `prlimit`, so it starts even at the process limit), twice; if it cannot run, the Sandbox is terminated. Root's lease is out of its reach. Measured: a command whose children left its group (`setsid`, a subshell, `nohup`): all gone, the lease untouched |
| 9 | Copy-out bounded by what the control plane will receive, never held whole | streamed, checked per entry before its bytes are read, cut on a limit | **The same reader and limits**; on a refusal the stream is cut at once (the exec's output cancelled) and the `tar` still running in the Sandbox is killed (or the Sandbox terminated) |
| 10 | Limits can differ by stage | `JOB_<STAGE>_<NAME>` | **The same** (`hostConfig(env, stage)`), each a per-Sandbox parameter |
| 11 | A container does not outlive the process that started it; a sweep removes orphans | a lease (`docker exec -i` whose input closes when the owner dies: gone within 3 s); a sweep of dead owners on the same machine | **Our code**: the Sandbox's main process (root) ends it when a file only root can touch was not touched for `MODAL_LEASE_SECONDS`; the owner touches it every quarter of that. Measured: 30 s lease not renewed -> ended after 31.9 s (Modal: `failed`, exit 3). **Differs**: within the lease (default 120 s + 5 s), not 3 s, so an orphan costs at most that long; it works whatever machine the owner was on. The sweep at the first start terminates at once the Sandboxes whose owner (tag `vf_owner`: a hash of the machine's name, the pid and its start time) was a process on this machine that has ended (measured: a SIGKILLed owner's Sandbox terminated). The hard lifetime is the last backstop |
| 12 | With the card, its memory bounded so the driver does not spill into memory the limit does not count | the card watchdog (`./gpuwatch.ts`), per card: a container is judged on the card it was given (`all` refused with several cards); another container holding the most of a card is left to its own watchdog for 3 s; the host's memory under its reserve is attributed to the container whose own control group holds the most | **Not needed and not done**: each Sandbox has a card of its own and nothing else of ours on it; a spill past the card would take memory on Modal's host, not ours, and nothing here measures whether Modal counts it. **Accepted** |
| — | `gpu`: the card or `gpu-unavailable`, never a container without it | `--gpus` + NVIDIA runtime checked first | `gpu: MODAL_GPU` (T4). A card Modal cannot give (scheduling/resource-exhausted) -> `gpu-unavailable`; never started without one. `devices` is accepted and means nothing (one card per Sandbox). **Differs**: the driver is Modal's (620.70.06 measured), so the worker's run-time identity differs from a local render's: segments drawn on Modal and locally are never joined (by design) |
| — | One render per card | the card is shared by every container on the machine (`cardPerContainer = false`): lib/render's slots allow one render per card in a process, and `./cardlock.ts` (a kernel `flock` per card, held by a child process, freed when its holder dies) across processes | **Automatic**: one Sandbox, one card (`ModalHost.cardPerContainer = true`): lib/render then limits renders by `RENDER_MAX_CONCURRENT` only |
| — | `hostCaused`: work ended for a cause not provable against the job. A RECORD OF THE CAUSE ONLY: what ran is charged (DECISIONS-PENDING 72); lib/render and lib/commands record it and alert the team | the card watchdog's acts (`WatchVerdict`: once at fault, always at fault) | **Our code**: a Sandbox that ends on its own is asked why (Modal's termination reason). `preempted` (a GPU Sandbox; Modal: "GPU Sandboxes are subject to preemption"), a platform fault, memory contention on Modal's side, a scheduling timeout, our app stopped, the spend limit, a termination nobody here asked for, the lease ended (our control plane lost it), or no reason readable -> `hostCaused`, with a note. The job's own memory limit or its lifetime -> not host-caused. Preemption itself was not seen (it cannot be caused on purpose) |
| — | `run`: argv, no shell; `timeoutMs`; `env`; `cwd`; `stdin`; output capped at `maxOutputBytes` (rest dropped); `exitCode` null on timeout; `gone` when the container is gone | `docker exec` | **The same**, through exec (`workdir`, `env`, standard input in 256 KiB pieces); output read to the end but kept only to the cap |
| — | `destroy`: safe twice, calls at once wait for one removal, never throws | `docker rm -f` until Docker no longer knows it (60 s) | `terminate` until Modal reports it ended (60 s), the lease stopped |
| — | Errors and retries | Docker client faults -> `host-unavailable` | Creation tried again after a transient fault (gRPC UNAVAILABLE, a deadline, a dropped connection), `MODAL_CREATE_RETRIES` times; a Sandbox an unanswered creation may have made anyway is ended by its lease. Commands are not retried (not idempotent). Modal unreachable -> `host-unavailable`; an unknown image -> `start-failed` |
| — | REQ-TECH-80's facts | `hostId` (Docker's container id); `./records.ts` | `hostId` (the Sandbox id); each container's `usage` (what it asked for, when creation was asked, when Modal answered, when its end was seen, and why); every Sandbox tagged `vf_job`, `vf_stage`, `vf_name`, `vf_owner`, `vf_prefix`; `MODAL_USAGE_LOG` writes a line per container. The record in the database (`./records.ts`, table `container_runs`) is written by lib/render and lib/commands. Modal's own figure per Sandbox (`sandboxGetStats`) and per tag (`app.sandboxes.stats`) is readable on the Starter plan (measured): `tools/modal/costs.mjs` sets it beside our record |

## lib/render and lib/commands on Modal

- `RENDER_MODE=sandbox-gpu` with `JOB_HOST=modal` renders in a T4 Sandbox from `MODAL_GPU_IMAGE_ID` (`RENDER_GPU_IMAGE` is
  still required by lib/render's config and selects nothing on Modal).
- **Each render has its own card** (`cardPerContainer`): lib/render takes no card slot or card lock on Modal; up to
  `RENDER_MAX_CONCURRENT` renders run at once, counted across every worker process and machine in Postgres
  (`lib/render/dbslots.ts`, `render_slot_claims`). Set it at or under Modal's plan limit (Starter: 10 cards at once,
  docs/evidence/provider-costs.md section 3.2). Past Modal's limit a creation waits and then fails
  (`ResourceExhaustedError`), which the adapter reports as `gpu-unavailable`.
- **Price** (`./price.ts`, REQ-TECH-80): on Modal a block costs what the container asks for at the settings
  `MODAL_CPU_USD_PER_CORE_SECOND`, `MODAL_MEMORY_USD_PER_GIB_SECOND`, `MODAL_GPU_USD_PER_SECOND` (by card) and, for a
  Sandbox without a card, `MODAL_SANDBOX_CPU_MEMORY_MULTIPLIER`. No defaults; each rate's quoted source is in
  `./price.ts`. `RENDER_USD_MICROS_PER_SECOND` and `COMMAND_USD_MICROS_PER_SECOND` stay for Docker only.
- **The record** (`./records.ts`): one `container_runs` row per container, written when it has started and before its
  first block, its end written once; and the alerts `render_stopped_by_host`, `command_container_stopped_by_host`,
  `container_not_started`. Network egress and storage are not charged (measured or counted, the owner's open decision).

## Tests

- `tests/req-tech-89.spec.ts`: offline against `tests/helpers/modal-standin.ts` (always); live with
  `JOB_HOST_TESTS=modal`.
- `tests/req-tech-41`, `42`, `43` and `tests/host-verify-attacks.spec.ts`: Docker by default; on Modal with
  `JOB_HOST_TESTS=modal` (`tests/helpers/host-docker.ts`). Run them on Modal through
  `tools/modal-probe/with-modal-env.sh env JOB_HOST_TESTS=modal MODAL_IMAGE_ID=... npx vitest run <file>`.

### The host suites on Modal (2026-12-05, `JOB_HOST_TESTS=modal`)

| Suite | Passes on Modal | Fails on Modal, and why |
|---|---|---|
| `tests/req-tech-89.spec.ts` live | 3 of 3 (drop and in-box limits, lease, sweep) and the render and command runs | — |
| `tests/req-tech-41.spec.ts` | 13 of 14 | the work folder is a tmpfs mount, checked with `docker inspect` (Docker's mechanism; Modal's work folder is a folder on the Sandbox's disk) |
| `tests/req-tech-42.spec.ts` (the block that builds local Docker images left out) | 2 of 4: every refusal of a credential passed by mistake | the variable-name list (`HOSTNAME` is Docker's, `TERM` Modal's; past that line the test already fails on Docker for the Agent SDK's files in the image); the container's settings read with `docker inspect` |
| `tests/req-tech-43.spec.ts` | 9 of 22: the allow-list refused, the output flood cut, an endless fork bomb and a command's escaped children killed at the time limit, copy-out bounded (folder, tar bomb, per-file limit, a growing file, the reader) | Docker's own settings or files (`docker inspect`, cgroup files, seccomp mode 2, a read-only overlay, tmpfs "No space left", the inode limit): 9; Modal behaves otherwise: a user namespace can be made (row 3), memory (row 4b), processor (row 4a), a lifetime under 10 s (row 4e), and the 4 GB sparse file is never made (the file-size limit stops it), so there is nothing to refuse |
| `tests/host-verify-attacks.spec.ts` (its Docker-image-building test left out) | 4 of 5 | `unshare -U` works (row 3) |
