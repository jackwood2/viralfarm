# Handover: fork W2 (web runtime, worker entry point, named web tests)

Parent: `docs/handover/verify-day2-web.md`. Do not rebuild web/.next. Tests: `tests/web-verify7-runtime-*.spec.ts`,
`tests/worker-verify7-*.spec.ts`. Mutation copy: `tmp/v7-w2/`.

## Steps
- [x] Read tools/worker/run-worker.ts, web/server/*, routes, run.mjs, helpers.
- [x] Named tests run alone, all pass: req-prod-38 5/5, 73 3/3, 74 2/2, 75 1/1, 76 1/1, 77 3/3, req-tech-92 3/3.
  Judgement notes: 92's "other method same account" and 38's Google half are the auth stand-in linking by email
  itself (not proven on real Supabase); 74's row says a message during work is "handled as REQ-PROD-64" (64 is refunds:
  wrong reference, owner); 75 asserts the new wording (no charge of the remake asserted: stand-in renderer).
- Leads to test: SIGTERM = crash (loop signal does not abort the turn; process.exit after 5 s; lease runs out; crash alert,
  redo charged); resume sweep `limit 50 order by updated_at` can starve (deficit creators' paused projects stay first);
  polling with no rate limit and pool 8 without connection timeout; two sends at once screen+charge both.
- Mutation: tmp/v7-w2/ (copy with real lib, tools, web/node_modules, pg; `python3 mutate.py [ids]`), log mutate.log.
- Pending: run the new "200 projects" RISK in web-verify7-runtime-load after the mutation run (not concurrently).
- Remote web test left to fork C (C runs web-supabase-remote; its handover says so).
- [x] Runtime attacks: polling load, two tabs, cookies deleted mid-turn, worker SIGTERM/SIGKILL, two workers, screening service.
- [ ] Key separation.
- [ ] Mutation testing.

## Results so far
- tests/web-verify7-runtime-load.spec.ts: FAULT (low) load (150 loops: victim p50 863 ms; 600 loops: 2.9 s; base 15 ms;
  app connections stay <= pool); RISK two tabs (one 200, one 409, both screened and charged); RISK cookies cleared
  mid-turn (turn goes on, page goes to sign-in, video kept). Passes except the FAULT.
- tests/worker-verify7-entry.spec.ts: RISK SIGTERM = crash (exit at 5 s, turn open, lease held; next worker after lease
  marks crashed, alert raised, redo charged); FAULT (low) SIGKILL leaves the Agent SDK CLI child alive >120 s (~210 MB);
  two copies: each turn once, both work, a fixed port clashes; screening service holds (127.0.0.1, exact secret, 403
  before body); FAULT (low) resume sweep `limit 50` starvation (50 paused deficit projects block another creator's).

## Mutation (tmp/v7-w2/, results-all.json, mutate.log): 5 of 17 valid killed (R4 did not compile)
Killed: S1 (the wants mapping), V1, V7, ST1, R2. Survivors that matter: V4 (spending table shows provider cost in
USD micros: req-prod-76/77 check names, not values), S5 (a screening refusal reported as "sent": no web test of a refusal),
S2 (the 8000-character cap removed: lib/projects bounds nothing), R1 (stop route without the origin check: req-tech-91
does not cover stop), R3 (send answers 200 for a refusal), V2 (team-told always shown). Low: S3, V3, V8, M1, M2, M3.

## DONE. Final: load FAULT (low) and worker FAULTs (low) x2 fail as titled; everything else passes. No process of mine
left; test databases and roles dropped by the helpers.
