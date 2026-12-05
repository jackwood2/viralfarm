# Handover: model differences (Source curator, 2026-12-05)

Task: write `docs/evidence/model-differences.md`: from Anthropic's own documentation and our code,
would `claude-opus-5-5` and `claude-fable-5-2` run correctly through our agent (Agent SDK in
`lib/runner`, billing proxy `lib/gateway`, prices in `lib/agent/prices.ts`), as `claude-sonnet-5-5`
does, and what must change first. Only that file and this one may be written. No model requests,
no API key, no `.env`, no commits.

## Done

- Read role (`docs/ORCHESTRATION.md` §4) and house style (`agent-sdk.md`, `provider-costs.md` §1).
- Downloaded (`curl`, `.md` copies) and read the platform and Claude Code pages listed at the top of the
  evidence file, the Covered Models support article, and the installed SDK's `sdk.d.ts` (0.3.336, CLI
  2.1.336) where the documentation is silent.
- Read our code: lib/runner (config, runner, README), lib/gateway (server timers and checks, usage,
  meter, agentEnvironment), lib/agent/prices.ts, lib/projects/worker.ts (failed turns),
  tools/worker/run-worker.ts (timeouts). Mid-change files per git status (another agent): lib/gateway
  server.ts, meter.ts, types.ts, index.ts, README; lib/credits; run-worker.ts. Quoted lines unaffected.
- Wrote `docs/evidence/model-differences.md`: sections 0 (our system), 1 to 8, A (would it run), B (what
  must change), C (what only a real request could confirm), not-found list. Checked: no machine paths;
  cited line numbers re-checked.

## Findings in one line each

- Prices: all three agree with `prices.ts` to the cent; fallback models (opus-5, opus-4-8, sonnet-5)
  are not in the table.
- Requests: the same five 400 rules on all three; nothing the runner sends for Sonnet is rejected by
  Opus or Fable, except every Fable request if the organisation lacks 30-day retention.
- Refusals: the CLI's automatic fallback re-runs on unpriced models (gateway 400), the runner ignores
  `stop_reason`, the creator sees "something went wrong", and retries re-trigger: stuck. Affects Sonnet
  today too.
- Switching: documented to work with losses (thinking dropped one way); SDK silent on `resume` with
  another `model`. Fable 400s on a failed prefix check; the CLI drops old thinking and retries.
- Time limits: gateway 60 s / 120 s are below Claude Code's own 180 s / 300 s.

## In the middle of

- Nothing.
