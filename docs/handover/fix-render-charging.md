# Handover: render charging fix (no automatic refund; watchdog per card; slots across processes; Modal's card per container; REQ-TECH-80's charging facts), 2026-12-05

Role: Implementer (docs/ORCHESTRATION.md role 2). Uncommitted. Keep this file current after EVERY step: the session can
be cut off without warning, and anything left running on Modal costs money.

## The task (stands alone)

1. Remove the automatic render refund (decision 72, REQ-PROD-58): what ran is charged; the ending's cause is recorded
   and an alert raised to the team (creator, project, cause, credits it cost) so a person can refund by hand
   (REQ-PROD-64). A container that never STARTED costs nothing. The Verifier's fault "a host near its memory reserve
   makes a render free" must pass as closed.
2. Verifier faults (docs/verification/web-and-fixes-2026-12-05.md B2): watchdog per card device; refuse
   RENDER_GPU_DEVICES=all with more than one card; a per-card lock across processes (lock file); in-page WebGL cap
   (honest: bound or not); mutation survivors L2, G17, K2.
3. Modal: host says a container gets its own card (`cardPerContainer`); up to RENDER_MAX_CONCURRENT at once there.
4. RENDER_MAX_CONCURRENT across processes and machines: a count in Postgres (NEW migration), the in-process count
   otherwise.
5. REQ-TECH-80: price of a container-second from its resources and Modal's rates (settings, no product values);
   each container's record in the database; tests/req-tech-80.spec.ts; tools/modal/costs.mjs our record beside Modal's.
6. Apply nothing remotely; name the migrations to apply.
Limits: do not touch lib/projects, lib/runner, lib/credits, lib/gateway, lib/payments, lib/db, web/, tools/worker,
tools/studio, existing worker/ files (except page.mjs if needed), engine/src, existing migrations, REQUIREMENTS, RTM,
evidence, verification, tests/*-verify*. Modal: at most USD 0.60. No commit. Host free memory above 8 GB.

## Steps done

- Read the brief's documents and code (ORCHESTRATION, BUILD-PLAN rules, DECISIONS 72/80/86/88/89, the rows, the
  verification B2 section and fork B2's handover, modal-adapter handover, provider-costs section 3, lib/render,
  lib/host, lib/commands). Note: docs/handover/modal-adapter.md has no section titled "what REQ-TECH-80 still needs";
  its README row and lib/host/README.md "lib/render on Modal" say what is missing.

- Ran tests/host-verify7-gpu-watch.spec.ts BEFORE any change: 3 FAULT fail (two cards; two processes; host near
  reserve), 1 passes. As the Verifier reported.

## Plan (design chosen)

- lib/host: gpuwatch per card (process list split by the `GPU <bus id>` headings of `nvidia-smi -q -d PIDS`, in index
  order; Watched.card optional); host memory under the reserve -> the watched container whose own cgroup memory is the
  largest is destroyed, at fault (all destroyed, not at fault, only if a cgroup cannot be read); another CONTAINER
  holding the most of a card -> ours wait up to 3 s (its own watchdog acts), a non-container process (the desktop) ->
  ours killed not at fault as before. `WatchVerdict` (sticky at-fault, G17). DockerHost: `all` refused with >1 card;
  `cardPerContainer=false`; ModalHost `true` (already). `cardlock.ts`: a `flock` child process per card device (kernel
  lock; freed when the holder dies). `price.ts`: Modal rates as settings, pico-dollars. `records.ts`: container_runs.
- lib/render: no refund; alert `render_stopped_by_host` (and `container_not_started`); cards [] when the host gives
  each container its own card; card lock (Docker card / local-gpu) after the in-process slot; RENDER_MAX_CONCURRENT
  through Postgres (`render_slot_claims`, lease + heartbeat, FIFO, leave on stop or on credits) when set; Modal
  price per block from resources; container record opened at start, closed at end.
- lib/commands: Modal price; records; alert `command_container_stopped_by_host`; K2 test through the factory.
- Migrations: 20261205080000_render_slots.sql, 20261205080100_container_runs.sql.

## In the middle of

- Writing tests/host-fix-charging.spec.ts (watchdog per card, host memory attribution, verdict, card lock, price).

## Modal ledger (this task)

| # | What | Start (UTC) | End (UTC) | Resources | Cost |
|---|---|---|---|---|---|
| 1 | tests/req-tech-80 live: two drafts of the 7 s sample AT ONCE, two Sandboxes (sb-KAr0220SD1KhE0s5LcGfZv, sb-PEHrfq7gCeOxXx5l3fdvrg) | 06:04:45 | 06:07:01 | T4, 8 cores, 16 GiB each, 131 s each | Modal: USD 0.03604 + 0.03604 = 0.07209 (SandboxGetStats; billing report hour 06:00 for viralfarm-jobs: 0.072085). Ours charged: 2 x 5 blocks x 0.00871 = 0.0871 |

| 2 | tests/req-tech-80 live: one command session (sb-01M92D3GS0N9EMPXKC2T5M0BSR) | 06:08:45 | 06:09:00 | 1 core, 2 GiB, no card, 13.7 s | Modal 0.00061636 (settled figure); ours 0.001054 |
| 3 | the same again, with the settling wait (sb-01M92DDZYADQQ1TD88WVP3ZBMZ) | 06:14:24 | 06:15:44 | 1 core, 2 GiB, no card, 14.0 s | Modal 0.00062629; ours 0.001054 |

TOTAL: USD 0.0734 (Modal's own figures: 0.07209 + 0.00062 + 0.00063). Budget USD 0.60. No more paid runs planned. After the run: `sandboxes.mjs list` -> [],
`modal container list --json` -> []. Billing summary metered 0.62014 -> 0.76014: the +0.147 is mostly late data of
the 05:00 hour (earlier task's work: report shows 05:00 = 0.1319); the 06:00 hour is exactly 0.072085.

## Progress log (newest last)

- lib/host written: types.ts (`hostId`, `cardPerContainer`, hostCaused = record only), gpuwatch.ts (per card,
  host memory by cgroup, other container -> wait, WatchVerdict), docker.ts (gpuCard, verdict, hostId,
  cardPerContainer=false), cardlock.ts (flock), price.ts (Modal rates), records.ts (container_runs + 3 alert kinds),
  modal.ts (hostId, comment), index.ts exports. Typecheck clean for lib/host.
- Migrations written: 20261205080000_render_slots.sql, 20261205080100_container_runs.sql.
- lib/render written: dbslots.ts (shared count), config.ts (Modal price, RENDER_SLOTS, lease, poll), renderer.ts
  (no giveBack; waitForSlots: in-process slot -> shared count -> card lock; record open/close; container_not_started
  alert), box.ts (hostId, limits), index.ts exports. Typecheck clean.
- NEXT: lib/commands (price, records, alerts), then tests (host-fix-charging, render-fix-charging, req-tech-80),
  update render-fix-day2 and host-fix-day2 tests, READMEs, costs tool, live Modal run.
- lib/commands written: config.ts (Modal price when JOB_HOST=modal), index.ts (configFor(host): Modal price for a
  Modal host; ledger wired in the factory), session.ts (record opened after start, before block 1; end + alerts in
  `account`; close() waits for it). Typecheck clean.
- tests/host-fix-charging.spec.ts NEW: 14/14 pass. tests/host-verify7-gpu-watch.spec.ts (Verifier): 4/4 pass now
  (3 FAULT closed). tests/host-fix-day2-gpu-watch.spec.ts: one test changed (its "not ours" holder was a container;
  now a process outside any container; the container case is in host-fix-charging): 15/15.
- NEXT: tests/render-fix-charging.spec.ts (render: charged + alert + record; never started; Modal concurrency;
  L2; shared slots; K2 and command alerts through the factory), then update render-fix-day2.
- tests/render-fix-charging.spec.ts NEW: 14/14 pass. Mutants applied by hand and restored (scratch script mut.py):
  K2 (no canCover in the factory) KILLED, L2 ('*' clashes with nothing) KILLED, G17 (at-fault not sticky) KILLED.
- tests/render-fix-day2.spec.ts: the refund test rewritten (charged, nothing given back, cause recorded): 7/7.
- NEXT: tests/req-tech-80.spec.ts (Modal stand-in, provider report stand-in), req-tech-89 env update, costs tool,
  READMEs, live Modal run (budget USD 0.60).
- tests/req-tech-80.spec.ts NEW: 5/5 pass (render: life 2.8 s, stand-in provider 361 micro-USD, charged 384 in 3
  blocks of 128; command: life 3.8 s, provider 160, charged 168 in 4 blocks of 42). Tolerance: charged >= provider,
  and < provider + one block + 1 micro-USD.
- tests/req-tech-89.spec.ts: live envs given Modal's published rates (LIVE_RATES) since JOB_HOST=modal now prices
  from them; offline 16 passed, 5 live skipped. tools/modal/costs.mjs extended (--records file or DATABASE_URL;
  ours beside Modal's SandboxGetStats; difference).
- LIVE RUN PLAN (Modal, budget USD 0.60): tests/req-tech-80.spec.ts live block only (-t "REQ-TECH-80 live"): two
  drafts at once, T4, 8 cores, 16 GiB, lifetime 600 s, prefix vf-fixch-live-. Expected Modal cost about USD 0.08.
  Images used (not rebuilt): MODAL_IMAGE_ID im-cpLbx6aA24QLbkiXatWp8O, MODAL_GPU_IMAGE_ID im-tt1oHRnO1egU2ISZcLW1Sx.
  How to check/stop: tools/modal-probe/with-modal-env.sh node tools/modal/sandboxes.mjs list|terminate --tag vf_prefix=vf-fixch-live-
- LIVE RUN 1 started 06:04:45 UTC
- LIVE RUN 1 done 06:07:01 UTC, passed: both drafts ok (renderer ANGLE Tesla T4), waited 125 ms and 7 ms (ran at
  once), each 5 blocks of USD 0.00871 = 0.04355 charged; Modal 0.03604 each; ours - Modal 0.0075 each (< one block).
  Modal bills GPU Sandbox CPU at the LIST rate (CPU 0.01303 for 8 cores x ~124 s = 0.0000131/core-s): confirmed.
  tools/modal/costs.mjs --records tmp/fix-render-charging/records.json printed the same. Nothing left on Modal.
- LIVE RUN 2 (one command session, 1 core 2 GiB, about 30 s, prefix vf-fixch-live-) started 06:08:40 UTC
- LIVE RUN 2 done 06:09:00 UTC (sb-01M92D3GS0N9EMPXKC2T5M0BSR, 1 core, 2 GiB, life 13.7 s requested-to-ended):
  ours 2 blocks x USD 0.000527 = 0.001054; Modal's SandboxGetStats right after: 0.00010547 (CPU 0.00007881 + Memory
  0.00002666 = exactly 2 s at the 3x Sandbox rates). The test's tolerance assertion FAILED on that figure. Re-reading
  after a few minutes to see whether Modal's figure was late (Modal: "collection delays"). Nothing left on Modal.
- Re-read at 06:13:18: Modal's figure for the command Sandbox became USD 0.00061636 (about 11.7 s at the 3x rates):
  the first read was LATE data. Ours - Modal = 0.000438 < one block (0.000527). The 3x Sandbox multiplier for a
  Sandbox without a card is confirmed by Modal's own figure. Live test changed to wait until Modal's figure stops
  changing (two reads 30 s apart agree). LIVE RUN 3 (the command part again, about USD 0.001) next.
- LIVE RUN 3 started 06:14:23 UTC
- LIVE RUN 3 done 06:15:44 UTC, passed: Modal 0.00062629 (CPU 0.00046799 + Memory 0.00015830: 11.9 s at 3x), ours
  0.001054 (2 blocks of 10 s), difference 0.000428 < one block. sandboxes.mjs list -> []. Paid work finished.
- Not mine, left alone: a Docker container named `magical_chebyshev` (default name; another agent's or the owner's).
- 06:1x UTC: stopped app viralfarm-jobs ap-u64FxO6Oxkjg106JmmoBpK (created by my run 1 at 06:04:47; 0 tasks). All apps stopped.
- render-fix-charging +1 test (RENDER_GPU_DEVICES=all with 2 cards refused, nothing charged): 15/15.
- npm run typecheck: 0 errors. node tools/check-rtm.js: "All 183 live requirements have an RTM row".
- FINAL SWEEP running (scratchpad sweep.sh; summary in the scratchpad sweep/summary.txt): every covering test file,
  one per vitest run, each skipped if the host has under 10 GB available.

## Decisions no requirement settles (for the owner)

1. The host's memory under its reserve is attributed to the watched container whose own control group holds the most,
   and that container is marked AT FAULT even if it stayed within its own memory limit (the Verifier's test asks for
   exactly this). Only when a container's memory cannot be read are all destroyed, not at fault.
2. Another container holding the most of a card: ours wait 3 s for its own watchdog, then are destroyed (not at
   fault). A process outside any container (the desktop) holding the most: ours killed at once (not at fault).
3. Every render the host stopped raises an alert, at fault or not (`atFault` in the alert), so the team sees all.
4. A Modal Sandbox that was created but whose set-up failed (lib/host throws from start): Modal billed a few seconds;
   no record row, nothing charged, an alert `container_not_started` (says nothing ran). Modal's cost is in the
   usage log and Modal's own figures only. Same as before: block 1 refused after a container started -> its few
   seconds are paid by nobody.
5. On Modal our charge exceeds Modal's by up to one block plus our clock's overhead (about 7 s per render: the
   creation request, the image check, waiting for termination). Measured: USD 0.0075 per draft at 30 s blocks
   (17 to 21 % of Modal's figure); 0.0004 per command container at 10 s blocks. The block length decides it.
6. GPU Sandbox CPU and memory priced at Modal's LIST rate; a Sandbox without a card at 3x: both confirmed by Modal's
   own per-resource figures on this run (CPU 0.01303 for 8 cores x ~124 s; command CPU 0.00046799 for ~11.9 s).
7. Placeholders: RENDER_SLOT_LEASE_SECONDS 150 (above Modal's default 125 s container lease), RENDER_SLOT_POLL_MS 1000.
8. The card lock needs util-linux `flock` on a Docker card host (fails closed without it).
9. RENDER_MAX_CONCURRENT, when set, is counted in Postgres by default (RENDER_SLOTS=process keeps it per process).
- FINAL SWEEP done (host above 23 GB available throughout). All pass except: engine-verify7-gpu-cap 1 FAULT (by
  design: the in-page cap cannot be a bound, README says so); req-tech-42 1 (known: Agent SDK/jose library files in
  the image); projects-verify7-stop-step-remake 2 FAULT (lib/projects, not this task's). render-gpu-container and
  render-verify5-gpu-states each failed 1 on MY new card message wording; wording restored ("is not available on this
  machine"); re-run: 8/8 and 4 passed + 1 skipped; host-fix-charging 14/14; typecheck 0 errors.
- Local Docker: no container of mine left (only `magical_chebyshev`, not mine). Modal: nothing running, all apps stopped.

## Status
DONE. Migrations to apply to the remote project (not applied): 20261205080000_render_slots.sql,
20261205080100_container_runs.sql.
