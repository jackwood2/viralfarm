# lib/runner on a real model: one smoke turn (measured 2026-12-04)

Our own measurement, not a third-party claim. One turn of `lib/runner`'s agent on the real Anthropic API, to see that a
real model follows `lib/runner/instructions.md` and ends a turn properly. One run, one machine (Linux x64), SDK
0.3.336 (CLI 2.1.336). Script: `tools/sdk-probe/runner-smoke.mts`; raw record in `tools/sdk-probe/out/` (git-ignored).

## Set-up

| Item | Value |
|---|---|
| Model | `claude-haiku-5-5`, `AGENT_EFFORT=low`, `AGENT_MAX_OUTPUT_TOKENS=4000`, `AGENT_MAX_TURNS=8` |
| Path | `createSdkRunner` → the real SDK → `lib/gateway` (unchanged) → `https://api.anthropic.com` |
| Tools | the runner's ten; stand-in renderer, voice and viewer (`lib/runner/standin.ts`); balance fixed at 250 credits, `LOW_CREDITS_THRESHOLD` 20 (no notice) |
| Input | a new project, `{ kind: 'idea' }`: "A 20-second video: a tabby cat leaps over the Eiffel Tower at sunset. Show me a short plan first, before making anything." |
| Key | read from `.env` inside the script only, given only to the gateway; before the SDK started, the runner's `onAgentEnvironment` check confirmed no value of the agent's environment held it, `ANTHROPIC_API_KEY` there was a run credential and `ANTHROPIC_BASE_URL` the local gateway (`envChecked: true` in the record) |
| Guards | refuses to start without `--spend-limit` (at most 0.30); shares `tools/sdk-probe/out/ledger.json` with the probe; the Charger refuses calls once the ledger reaches the limit; more than 12 model requests aborts the turn |

## Money

Gateway-measured (the Charger's `closeCall`): **USD 0.001519**, one model call, confirmed, none abandoned. The SDK's
own `total_cost_usd` was 0.0015187 (the gateway rounds each call up to a whole millionth). Ledger after the run: USD
0.001854 of the USD 0.30 limit (0.000335 of it from the earlier probe).

## The one call

| Input | Output | Cache read | Cache write (5 min) | Cost |
|---|---|---|---|---|
| 2 | 648 | 0 | 9,556 | USD 0.001519 |

The whole prompt prefix was written to the five-minute cache on the first call: 9,556 tokens. Its parts, by characters
of the same request sent to the stand-in (`tests/helpers/runner-upstream.ts`), 24,528 characters in all; the token split
is apportioned by characters, so it is an estimate:

| Part | Characters | Tokens (estimate) |
|---|---|---|
| `instructions.md` | 4,070 | about 1,600 |
| `engine/GUIDE.md` | 14,620 | about 5,700 |
| ten tool definitions | 3,580 | about 1,400 |
| the CLI's environment message | 1,009 | about 400 |
| the CLI's two system lines, the idea, the request's other fields | about 1,250 | about 490 |

`max_tokens` on the request was 4,000 (`CLAUDE_CODE_MAX_OUTPUT_TOKENS` reaches the request; the SDK's `modelUsage`
still reports the model's own `maxOutputTokens` 128,000). The SDK reported `thinkingTokens: 0` at effort `low`.

## What the model did

- **One tool call: `show_plan`**, as the creator asked ("show me a short plan first"). No file written, no voice, no
  render; no question.
- The turn ended at once: `terminal_reason: "hook_stopped"`, no second model request (`num_turns: 2` counts the stopped
  loop), outcome `{ kind: 'intermediate', title: 'Plan: Tabby cat leaps over the Eiffel Tower at sunset', markdown }`,
  4.2 s.
- The plan followed the method and the guide: length and format (20 s, 1080 × 1920); a two-line hook in capitals on
  screen in the first second; the look; four timed beats with the narration for each, the first already mid-leap ("the
  biggest picture comes early"), a camera that always moves; word-by-word captions with a highlighted word; and an offer
  to adjust before anything is made. No code, file or tool names, no mention of credits or money.
- One slip against our instructions: it ended the plan "I'll write the narration and voiceover, then check a draft
  before the final", which describes our internal steps in plain words; harmless.

## Not checked

- A longer turn: writing a film, voice, drafts, frames, a final, delivery, the low-credits notice and a 402 were run
  only against the scripted stand-in model (`tests/runner-turns.spec.ts`, `tests/req-prod-70.spec.ts`), not a real one.
- A second turn (resume) on the real API, and so the cache read across turns.
- Any model but Haiku 5.5; whether a stronger model writes a film that renders.
- Whether the prompt prefix is shared across projects in the cache (it holds no per-project text, but the CLI's
  environment message, after it, names the working folder).
