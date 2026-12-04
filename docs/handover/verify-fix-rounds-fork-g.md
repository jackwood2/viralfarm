# Handover: fork G (lib/gateway, fe411a6) of the fix-rounds Verifier pass

IN PROGRESS.

Scope: lib/gateway's request-body budgets, credential check before the body, worker-thread body check, stall
timer, spill keyed checksum; re-judging gateway tests. Parent: docs/handover/verify-fix-rounds.md.

## Done
- gateway-verify4-money: 13/14 passed; the clientStallMs RISK failed (closed in fe411a6) -> rewritten as a plain
  test (dropped while the provider streams, < 10 MB held), passes.
- gateway-verify4-requests: 8/8 pass, the G4-1 and G4-2 FAULT tests now pass -> retitled "closed in fe411a6",
  assertions unchanged.
- req-tech-70 45/45, req-tech-72 12/12, req-prod-58 21/21, req-tech-73 5/5, req-tech-71 10/10, req-tech-69 8/8,
  gateway-verify3-money 7/7, -requests 7/7, gateway-verify2-money 15/15, gateway-verify-{crash,edges,fuzz,money,sse}
  all pass.
- tests/gateway-verify5-bodies.spec.ts: 11/11 pass (each load test run alone). Load at defaults, child process:
  8x60 MiB peak RSS 451 MiB, 64x8 MiB (1 creator) 323, (64 creators) 455, 500x2 MiB 459; threads +2 workers;
  lag <= 66 ms; another creator's stream max gap 30/33/69/209 ms; another creator's 4 MiB body 0.5/0.6/2.3/4.8 s
  (queued behind the FIFO pool: RISK). No 429 at these loads.
- tests/gateway-verify5-spill.spec.ts: 7/7 pass (4 RISK).
- Real Agent SDK: 429 (no room), 408, 503 as the gateway writes them: not retried, one request each.
- Worker crash/hang on a COPY (tmp/fr5-gw/copy, body-worker.mjs edited): exit -> 503 and pool recovers; a throw
  after replying -> no effect; a HANG -> the request never answered, its bytes held for ever (6 MiB stayed after
  the clients left), the next large body of ANOTHER creator queued behind it never answered, g.close() never
  resolves. No input known to hang checkBody (worst found: 53 MiB of 500k keys, 1.4 s) -> RISK.

## Findings
- RISK (low): two creators at their own bound fill the total; a third waits requestBodyWaitMs, 429, turn fails.
  Declared Content-Length holds budget with no byte sent for 120 s.
- RISK: no per-job timeout in BodyCheckPool (above).
- RISK: FIFO pool shared by all creators: one creator's queue of large bodies delays another's (4.8 s at 500x2 MiB).
- RISK: spill key rotated -> old lines rejected (raised, settled by hand).
- RISK: truncated spill line dropped with only a log line (no .rejected, no alert).
- RISK (low): a `null` spill line with a spillKey makes replaySpill throw TypeError; the rest stranded in
  .replaying-* (the stranding itself was in the fourth report).
- RISK: spill path followed through a symlink; mode of the target set 600.

## Remaining
- ~25 mutants on copies under tmp/fr5-gw/ (server.ts body/spill parts, body-check.mjs, body-pool.ts).
- Final report to parent.

## Files changed
- docs/handover/verify-fix-rounds-fork-g.md
- tests/gateway-verify4-money.spec.ts (clientStallMs RISK rewritten)
- tests/gateway-verify4-requests.spec.ts (two titles)
- tests/gateway-verify5-bodies.spec.ts, tests/gateway-verify5-spill.spec.ts, tests/helpers/gateway-verify5-child.ts (new)
- tmp/fr5-gw/ (copies; not in git)
