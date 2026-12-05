# Handover: Verifier day 2, fork C (commit eaf5d2a, the command tool)

DONE. Parent: docs/handover/verify-day2.md. Report section goes back to the parent (it writes
docs/verification/day2-2026-12-05.md and RTM).

## Scope
lib/commands, run_command in lib/runner/tools.ts, lib/projects/worker.ts changes, migration
20261205010000_project_commands.sql. Rows REQ-PROD-72, REQ-TECH-79 (+80, 74, 41-43 as they bear).
New tests: tests/commands-verify6-*.spec.ts. Mutation copies: tmp/v6-c/.
viralfarm-worker:test already rebuilt by the parent (b6998651c3f6). Do not rebuild.

## Done
1. Read the diff in full (lib/commands, runner tools/README/instructions, projects worker/types, migration),
   lib/host/docker.ts, lib/render/blocks.ts (e7d9d94's open/release NOT used by lib/commands).
2. Named tests, each alone: commands-units 14/14, req-tech-79 7/7 (real Docker, 33 s), req-prod-72 3/3
   (real worker + real SDK runner with scripted model + real gateway/credits + real Docker). All pass.
   Only production caller of commandSessions: none in lib/ or committed tools/ (off by default holds).

## Suspicions to test (attack file tests/commands-verify6-attacks.spec.ts, prefix vf-v6c-)
- record's command cut by bytes then toString: a multibyte char at byte 4096 -> 4097/4098 bytes ->
  the migration's octet_length check refuses -> record lost (logged only).
- start failure keeps block 1; each retried command charges another block (open/release unused).
- no canCover/maxUnpaidMs: a slow/refused charge leaves the container running unpaid.
- chmod 0 on the work folder: cleanUp/killAll fail -> a background process outlives its command.
- output flood not aborted on overflow (runs to the time limit).
- syncIn holds every file in memory (Map + packTar) on the control plane.

3. Attack files written and run (each alone):
   - tests/commands-verify6-container.spec.ts (real Docker, prefix vf-v6c-cmd-): 12 tests, 10 pass, 2 FAULT fail:
     FAULT (medium) start failure charges a block per try (3 tries = 3 blocks, no container);
     FAULT (low) `chmod 0500 renders film` bricks every later command ("ViralFarm's fault",
     copy-in "File exists") while the container lives on, charged. Held: links/hard links/fifo/socket/
     device; five protected folders undone; odd names; no process survives (setsid, nohup, double fork,
     chmod 0 .); fork bomb, disk, /tmp, shm, OOM contained; killed worker -> container gone in 0.4 s.
     RISKs: non-UTF-8 name renamed; `yes` runs to the time limit, ~1.2 cores of the control plane
     (lag 3 ms); 20,001 files -> 2.4 s per later command (0.25 s empty).
   - tests/commands-verify6-money.spec.ts (stand-in host): 4 tests, 2 FAULT fail:
     FAULT (low) record cut mid-character -> 4098 bytes > the table's 4096 check -> record lost;
     FAULT (low) slow-then-refused block charge: container ran 5.0 s on 1 s paid (no canCover/maxUnpaidMs).
     RISK: idle time charged, last blocks in no reply. Off-by-default holds.
   - helper tests/helpers/commands-verify6-child.ts (orphan child).
   No container of vf-v6c- left (checked).

4. req-tech-74 re-run: 8/8 (does not exercise commands; the command attacks found nothing against 74).
5. Mutation harness tmp/v6-c/mutate.mjs (36 mutants over session.ts, config.ts, run_command in tools.ts),
   log in the scratchpad (mutate.log); running in background.

## Verdicts drafted
- REQ-PROD-72: failing — a container that cannot start charges a block per command tried; one command
  (chmod of film/ or renders/) makes every later command fail as "ViralFarm's fault" while charged.
- REQ-TECH-79: failing — a command over 4096 bytes cut inside a character loses its record (table check);
  named test passes and runs on real Docker; CPU and disk limits and lifetime not asserted by it.
- REQ-TECH-80: planned — no tests/req-tech-80; provider-cost comparison, data transfer, storage not built;
  commands: start failure charged, a slow-then-refused charge leaves the container unpaid (no bound).
- REQ-TECH-74: passing as far as commands go (fork E judges the store side).

6. Mutation done: 21 of 36 killed. Survivors: S11 lifetime timer, S16 abort listener (equivalent: the block
   clock's own signal), S18 copy-out-refused retry, S20 copy-out without stopping (near-equivalent: clean-up
   kills first), S21 copyInto via plain write (defence in depth, no host link occurs), S22 command size limit,
   S25 a gone container not stopped, C2 timeout 0 allowed, C5 negative price (equivalent: the regex), and all six
   run_command tool mutants T1-T6 (credit pause flag, show_images guards, error flag). S1 was killed only through
   the stand-in host's matching of the clean-up script. tsc: no error in my files. No vf-v6c- or vf-test-cmd-
   container left.

DONE. Handed back to the parent.
