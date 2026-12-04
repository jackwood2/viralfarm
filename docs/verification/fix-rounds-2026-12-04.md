Complete except one item: the gateway fork's mutation run (section 8) had not reported when this report was closed.

# Verification: the two fix commits (99ebcac, fe411a6), 2026-12-04

Role: Verifier (`docs/ORCHESTRATION.md`, role 3). Under review: commit A `99ebcac` "fix(projects,runner,voice,
screening,studio)" and commit B `fe411a6` "fix(gateway,credits,ops)", seen by no Verifier before this one, answering
`docs/verification/projects-runner-render-2026-12-04.md` and `docs/verification/credits-gateway-4-2026-12-04.md`.
Judged against the current words of `docs/REQUIREMENTS.md` §3.1.5, §3.1.6, §5.2, §5.3 and `docs/DECISIONS-PENDING.md`
69 to 85, and the owner's standing rules: ViralFarm absorbs no provider cost; the customer never pays twice for one
thing; out of credits is a pause; the agent has no access to storage or keys. The Implementers' accounts were not read.
Four forks of this Verifier took the gateway (G), credits and the scheduler (C), the render tool (R), and the runner
and studio (S); their handovers are `docs/handover/verify-fix-rounds-fork-{g,c,r,s}.md`. No product code was changed,
no real provider was called, nothing was committed.

## (a) Is it safe to run ONE real video on this machine now, real Anthropic key, free-plan ElevenLabs key, USD 3 limit?

**Yes, with these precautions.** The studio's real mode now starts (S1 closed); its limit counts what the database
records, not only `spend.json` (S3 closed); dry and real sessions have their own customer, so dry work is not run on the
real model (S2 closed); and a real start without `AGENT_MAX_OUTPUT_TOKENS` is refused. Nothing found lets spending pass
the limit by more than the requests in flight when it is reached.

1. Set `AGENT_MAX_OUTPUT_TOKENS` (required now; it bounds the overshoot: that many tokens per request in flight).
2. Renderer `standin` or `sandbox`. Not `local-gpu-test-only`: film code there runs in this machine's Chrome and reaches
   127.0.0.1 servers through `sendBeacon` and `fetch(..., {keepalive})` (fork R). Not `sandbox-gpu` either: that is
   another agent's uncommitted work, not verified here. The sandbox is slow (about 16 minutes for a 7 s final).
3. Do not kill the worker with SIGKILL during a render: its render container keeps running (fork R). If it happens,
   `docker ps` and stop it by hand.
4. Paste no very long text into the studio: 64 KiB of `<a…` blocks the process (and the gateway in it) for 4 to 5 s.
5. Read the `alerts` table after the run. A `voice_unconfirmed` row means the studio counted a voice attempt ElevenLabs
   may not have billed (the error is on the safe side: the studio over-counts). On a free ElevenLabs plan a quota
   refusal makes the voice "unavailable" with the charge returned; the agent is told to go on without it.

## (b) Would I trust the credits and the billing proxy with customers' money?

**Yes, lib/credits and lib/gateway on their own, deployed like this:** the scheduler (`tools/ops/run-scheduler.ts`)
running, one or two copies, with a database connection that cannot hang silently (TCP keepalive, a connect and a
statement timeout) and someone watching its heartbeats; a `spillKey` of at least 32 characters, never rotated while the
spill file holds lines; the gateway behind a proxy that limits connections per client; the default body budgets and
about 0.5 GiB of memory for the gateway process; and the alerts read by a person. All four faults of the fourth report
are closed and no new fault was found; what remains are risks (section 3). Two things still stop selling **extra**
credits and **channel** work: no price per extra credit exists (REQ-MON-13), and lib/pipeline and lib/jobs still pay
from lib/ledger's per-channel caps (REQ-PROD-57).

## (c) The same question for the project loop, the voice and the renderer

**No, not yet for paying customers left alone; yes for a pilot whose team reads the alerts and refunds by hand.** Every
fault of the earlier report in these parts is closed, but the new code has its own: a project stops for good when its
kept final's object is missing (P5-1, medium); a killed worker's render container runs on, unpaid (R-orphan, medium);
render blocks are not topped up to the running time after a database stall (R-blocks, medium: ViralFarm absorbs it); a
crash in the middle of the voice's reconcile charges one take twice with nobody told (V5-1, low); and the voice rule for
attempts of unknown outcome needs the owner's decision (section 4.1). The hosted worker, Supabase Storage and a network
fence around the agent are still not built.

## 1. What I ran

All on the shared Postgres (databases of their own), stand-ins for Anthropic and ElevenLabs, `npx tsc --noEmit` clean,
`node tools/check-rtm.js` passing. Each test file run alone.

- Re-judged (section 2): every earlier Verifier test in scope. Each that failed because behaviour changed on purpose
  was judged right and rewritten under a plain title (14 files). None was kept failing as a new FAULT; the render
  tool's five faults (fork R) were never fixed and still fail as titled.
- New attacks: `tests/voice-verify5-reconcile.spec.ts` (21: 1 FAULT), `tests/projects-verify5-final-and-files.spec.ts`
  (15: 3 FAULT), `tests/runner-verify5-input.spec.ts` (13: 1 FAULT), `tests/studio-verify5-money.spec.ts` (2),
  `tests/credits-verify5-view.spec.ts` (11), `tests/ops-verify5-scheduler.spec.ts` (6),
  `tests/gateway-verify5-bodies.spec.ts` (11), `tests/gateway-verify5-spill.spec.ts` (7). FAULT tests fail now; RISK
  tests pass.
- Named requirement tests, all passing: req-prod-57 to 60, 62 to 70, req-mon-12 to 14, req-tech-69 to 77.
- `tests/render-tool-e2e.spec.ts` (only its import and charger lines changed to `CreditsCharger`): 3/3 in 29 minutes.

## 2. Earlier tests re-judged

The new behaviour was right in every case; each was rewritten under a plain title, the old title noted in a comment:

- credits-verify4-money and projects-verify-screening-money: the screener's charges are now lib/credits'
  `CreditsCharger` with kind `screening`. The new tests: a call abandoned with its measured cost, raced four ways (two
  sweeps, a restarted charger's close, the team's hand settlement) over five rounds, ends with exactly one `screening`
  entry and the balance right to the millionth; an open one is raised and counted stale. The view RISK became "the view
  leaves out an expired purchase before the sweep".
- voice-verify-money: V1, V1b, V2, V3, V6, V7 closed under the new rule (section 4).
- projects-verify-storage, -fence, -resume: P1 to P4 closed; the decompression bomb is refused before ffmpeg; the
  lease-loss RISK became "no request after the worker knows; the one in flight charged once" (the test also drains
  steps an earlier test left in the shared scripted model; that was an order dependence, not a fault).
- gateway-verify4-money, -requests (fork G): G4-1, G4-2 closed; the stall-timer RISK became a plain test.
- runner-verify-reach, -injection, -resume, studio-verify-real, -money (fork S): R1, R2, R3, S1 to S4 closed.
- render-verify-tool-blocks (fork R): the "late" half of the late/tie FAULT was a fixture mistake (the fake process
  really ended at 10.5 s); rewritten as a RISK about the exact tie.

## 3. Credits, the gateway, the scheduler (commit B)

**Closed:** C4-1, C4-2 (screening abandoned or open), G4-1 (bodies unbounded), G4-2 (large bodies stall others'
streams), the view RISK (expired purchases counted until the sweep), "no process starts a scheduler".

Evidence (forks C and G): the view equals `balance()` and an independent model on 60 random histories as the owner,
`service_role` and the creator, and at 1 ms before, at and after every expiry; a creator reads exactly the granted
columns (no cost, rates, giver, key or cap), another creator nothing, `anon` is refused. The scheduler as a child
process: six tasks and heartbeats, no password printed, a task that throws reported each run, two copies expire 1,500
due purchases exactly once each, SIGTERM lets a run finish, connections reset for 5 s survived. The gateway at 8 x 60 MiB,
64 x 8 MiB and 500 x 2 MiB bodies: peak memory 451 / 323-455 / 459 MiB, two check workers, event-loop lag at most 66 ms,
another creator's stream at most 209 ms between events; the gateway's 429, 408 and 503 are not retried by the real Agent
SDK (one request each). The credential is checked before any body byte is read. Spill lines signed under one key are
settled once across processes; a changed cost, creator, call id or moved mac is rejected and nothing deducted.

**Risks (passing tests):**
- The scheduler stalls entirely when the database goes silent (connections accepted, nothing answered): no line for 8 s
  even with a 2 s task timeout; the pool has no connect or query timeout (medium; `ops-verify5-scheduler`).
- Two creators at their own body bound fill the total; everyone else's request with a body waits 30 s, gets 429 and the
  turn fails. A declared Content-Length holds budget for 120 s with no byte sent (low).
- The body-check pool has no per-job timeout: a worker that hangs holds its request and every large body queued behind
  it for ever, and `close()` never resolves (shown on a copy with a hang injected; no input found that hangs it; worst
  53 MiB in 1.4 s). One FIFO pool for all creators: another creator's 4 MiB body waited 4.8 s at 500 x 2 MiB.
- The spill: a rotated key rejects every line written under the old one (kept and raised, settled by hand); a line cut
  short is dropped with only a log line; a `null` line makes `replaySpill` throw and strands the rest; the spill path
  is followed through a link and the target's mode set to 600.
- The view replays the creator's history while a purchase is due and unswept, quadratic in voice charges: 40,000 voice
  entries 25.7 s (100,000 model entries 0.28 s). Only the displayed balance; money checks are linear.
- A purchase row with no months (only a write that skips the trigger) is dated 12 months by the view and
  `BOUGHT_CREDITS_MONTHS` by `balance()`; `purchase_expires_at` runs with the caller's search path (a creator can only
  mislead their own display).

## 4. The voice (lib/voice)

### 4.1 The new rule, and what the owner must decide

99ebcac replaces "return the charge when every try fails" with "return a charge only when it is known ElevenLabs did not
bill the attempt". Measured, one `speak` with `VOICE_RETRIES` 2 (`voice-verify5-reconcile`, the outcome table):

| What ElevenLabs did | Charged (net) | Raised |
|---|---|---|
| 200 with audio | 1 x price (then reconciled to `character-cost`) | none |
| 429 then 200 | 1 x (the charge carried) | none |
| 500, 503, 429 | 0 (carried, returned once) | voice_failed |
| 402 / quota_exceeded | 0 | voice_provider_out_of_credits |
| 400 refused | 0 | voice_request_refused |
| connection refused (ECONNREFUSED) x3 | 0 (carried, returned once) | none |
| connection dropped, then 200 | 2 x | voice_unconfirmed |
| 200 without audio x3 | 3 x, no voice made | 3 voice_unconfirmed, voice_failed |
| socket reset (ECONNRESET) x3 | 3 x, no voice made | 3 voice_unconfirmed, voice_failed |
| unreadable 200, 500, 200 | 2 x | voice_unconfirmed |

Under "absorbs nothing" this is right: an attempt that may have been billed is never given back silently, and a 200 with
audio is never retried (V1 closed). Under "never pays twice" it is not settled: a dropped connection or a reset socket
is charged even when ElevenLabs billed nothing, and the creator pays again for the retry. It is **visible** (one
`voice_unconfirmed` alert per such attempt, with the entry id), **bounded** (at most `VOICE_RETRIES` + 1 charges per
`make_voice`, and the agent's reply says how much stays charged), and **correctable only by hand** (`returnCharge` on
the entry, after checking ElevenLabs' history). No row allows it: REQ-PROD-61 deducts the voice once, "before the call,
at the price of the text to be spoken", and "only if every try fails is the deduction returned"; the code takes one
deduction per attempt of unknown outcome, keeps them when every try fails, and reconciles the kept one to what
ElevenLabs reports.

**The owner must decide**, and REQ-PROD-61 must then be reworded:
1. Who carries an attempt whose outcome is unknown: the creator (as now: kept and raised; the team returns it by hand or
   by a check against ElevenLabs' history, REQ-TECH-78), or ViralFarm (return it and accept a small leak).
2. Whether to retry after an unknown outcome at all (as now, at a new charge), or stop and tell the agent.
3. That the charge is reconciled to ElevenLabs' `character-cost` (the row prices it at the text sent).

### 4.2 New faults and risks

- **V5-1 FAULT (low): a crash between the reconcile's two writes charges one take twice, and nobody is told.**
  `reconcile` writes the billed charge (`voice_billed:<entry>`) and then returns the first charge in a second
  transaction. A process that dies between them leaves both: 5.8 credits for a take billed at 2; no alert; no scheduled
  task looks at voice charges. Fix: both writes in one transaction, or a sweep for a `voice_billed:<id>` whose `<id>`
  has no `voice_return`. Test: "a process that dies between the reconcile's two writes".
- RISK: `character-cost` is believed with no bound: 19,000 for 19 characters sent charged 3,800 credits, nothing raised.
- RISK: billed lower than charged while the balance cannot also take the billed charge (the swap takes the new charge
  before returning the old): the creator stays overcharged, raised `voice_overcharged`. Returning first, in one
  transaction, would fix this and V5-1 together.
- Plain: header absent or not a whole number, the estimate stands; "0", net 0; lower, exact; higher and not covered,
  the first charge stands and `voice_cost_not_covered` is raised (ViralFarm carries the difference, visibly). Estimated
  words are marked `est: true`, the result says `wordsEstimated`, the agent is told to check its cues; the renderer
  accepts the extra key.
- Still open from before: no deadline on an ElevenLabs request (an abort keeps the charge and raises one alert).

## 5. Projects (lib/projects)

### 5.1 Earlier faults

| Fault | Now | Test |
|---|---|---|
| P1 (medium) a paid final lost at a pause | closed: restored if the code is unchanged, delivered without a second render, dropped at delivery or at a code change | projects-verify-resume, -verify5 |
| P2 (medium) write_file "Wrote", then dropped | closed: refused at write time with the reason; fuzzed (5.3) | projects-verify-storage, -verify5 |
| P3 (low) a non-picture stored as a reference | closed: structure checked; a 12,000 x 12,000 bomb refused before ffmpeg runs | projects-verify-storage |
| P4 (low) a fenced worker leaves a second mp4 | closed for a worker that lives | projects-verify-fence |
| lease loss: agent kept sending | closed: no request after the steal; the one in flight charged once | projects-verify-fence |
| SC1, SC2 screening abandoned / open | closed | projects-verify-screening-money |

### 5.2 New faults

- **P5-1 FAULT (medium): one lost object stops a project for good.** If the kept final's object is missing (lost, or
  removed by the sweep race below), every later turn fails at "the workspace could not be prepared" (ENOENT); the row
  is never dropped, because only a save with new code drops it and no turn gets that far; each input the creator sends
  is still screened and charged. Fix: a missing kept final is dropped with a log line and the turn goes on.
- **P5-2 FAULT (low): a kept final can carry the wrong code version.** The final is kept at the first save point after
  `render_final` that succeeds, under that save's code version. If render_final's own save fails (the tool says "The
  host could not save this point" and goes on) and the agent then changes the film, the old film's final is recorded
  as the new film's and offered after the pause as deliverable. Fix: record the version the render started from.
- **P5-3 FAULT (low): `sweepStrays` races a worker.** It reads which projects are free, then each one's rows, then its
  objects. A worker that claims the project in between has its incoming video deleted before it is recorded; the
  recorded video then has no object. Nothing schedules `sweepStrays` yet. Fix: hold the project while it is swept, or
  leave incoming objects younger than the lease alone.
- Owner question: the undelivered final is a second mp4 kept beside the latest video. REQ-PROD-69 lists what is kept
  "and nothing else" and does not list it. It is the right trade (P1: the creator does not pay twice), but the row must
  say so.

### 5.3 write_file's rule, fuzzed

The real `write_file` tool (lib/runner's turnServer), the real worker's `checkWrite` hook and the real save, 10 seeds x
120 writes (plain, non-ASCII, full-width, 128/129-character, dot- or dash-led names, spaces, control characters, emoji;
the 11 kept extensions, upper case, `.ts`, `.png`, `.js.bak`, none, a trailing dot or space; `./film/`, `film//`,
`film/./`, `Film/`, `film/../film/`; depth 0 to 10; sizes around 4,096 bytes in 1-, 2- and 4-byte characters; NUL; lone
surrogates). The files answered "Wrote" equal the saved version's files and contents for every seed; the 20-file limit
was reached in each. No disagreement.

## 6. The runner and the studio (fork S)

Closed: R1 (an unreadable record on a resume now starts afresh; provider 400/500/529, a 500 after an answer, a
provider error naming "No conversation found", and the gateway down all end `failed` and keep the record), R2, R3 (the
CLI runs in "/"; no model request carried the workspace path, its real path or the temp root across every file tool and
error), S1 to S4. The creator-input block: for 11 well-formed tag forms (the closing tag in any case or spacing,
non-breaking space, a line break in the tag, doubled brackets, a system-reminder tag, tags in mark notes and reference
ids), every request held exactly one `</creator_input>` (ours) and ViralFarm's own lines after it were unchanged.

- **F-REDOS FAULT (low): escaping creator text is quadratic.** `TAG_SHAPED` in `lib/projects/creator-text.ts` backtracks:
  15,000 characters 0.2-0.29 s, 65,000 (the studio's request cap) 3.6-5.0 s of a blocked event loop. lib/projects
  bounds no text length. After a lost conversation the recap re-escapes every earlier input on the loop that renews the
  lease; in the studio the gateway shares that loop. Test: `runner-verify5-input`, "FAULT (low): escaping the
  creator's text is quadratic…".
- Risks: malformed tags (an unclosed `</creator_input`, a zero-width character after `<`, full-width brackets, HTML
  entities) reach the model as typed, still inside our block; "a < b and c > d" is altered, against the module's
  comment; requests sent together all pass the studio's running-total check; the request in flight when the studio
  crashes is never counted.

## 7. The render tool (fork R; not changed by these commits)

render-verify-tool-checks 10/10, render-tool 24/24, render-tool-e2e 3/3. Faults, all committed code (the working-tree
edits only add a `gpu` option no test used):
- **FAULT (medium):** 10 s after the worker is SIGKILLed its render container and the render in it still run, unpaid
  (`render-verify-tool-orphan`, with `VPRR_DOCKER=1`).
- **FAULT (medium):** `runInBlocks` charges one block per loop and never tops up to ceil(running time / block) at the
  end: a block charge slower than a block makes a 100 s render pay 5 blocks of 10 instead of 10; the creator's lock
  held 5 s makes a 4.2 s render pay 2 blocks of 1 s instead of 5.
- **FAULT (low):** a 35 s event-loop stall: a 33 s render pays 2 blocks instead of 4. **FAULT (low):** a charge that
  waits, then is refused, leaves the render running unpaid for the whole wait (2 s measured).
- **FAULT (low):** in `local-gpu-test-only`, film code reaches a 127.0.0.1 server past the fence by `sendBeacon` and
  `fetch(..., {keepalive})`.
- Risks: an exact tie at a block's end is charged the next block; 3 s of sound past a 3 s picture and sound only in the
  first 0.5 s pass `technicalFaults`.

## 8. Mutation testing (copies under tmp/, git-ignored)

- Voice (`tmp/fr5-vp`): 14 of 16 killed. Survivors: VM9 (an abort while reading a 200's body no longer rethrown: ends
  "unknown" either way, near-equivalent); VM13 (`normalized_alignment` tried before `alignment`: no test tells them
  apart).
- Projects and the runner's final (`tmp/fr5-vp`): 9 of 14 killed. Survivors: PM2 (the hash check of a restored final
  removed: no test tampers the stored object); PM5 (the kept final no longer checked against the hash the render tool
  reported: untested); PM10 (`deliver_video` no longer refused after a film write that follows the final: not killed by
  the files run, though runner-turns and runner-verify-reach mention it); PM1 (the restore's code-version check removed:
  redundant with the drop at a code-changing save); PM8 (the extension no longer lower-cased: `.JS` refused at write and
  at save alike); PM14 (the sweep moves even if the target exists: near-equivalent).
- Credits and the scheduler (fork C, `tmp/fr5-cr`): 22 of 28 killed after three edge tests were added; the six
  survivors differ only on malformed history, speed, or an `anon` grant `anon` cannot use.
- Runner and studio (fork S, `tmp/fr5-rs`): 24 of 29. Survivors: either of R1's two detection rules removed (each alone
  covers the one unreadable-record case); R1's provider-status guard (never reached: provider errors come back as
  subtype "success"); the path scrub in tool errors, removed or narrowed (an untested second layer behind `fsError`).
- Gateway (fork G, `tmp/fr5-gw`): about 44 mutants were still running when this report was closed; not judged here.

## 9. Verdict per row (docs/RTM.md Status cells set by this pass)

| Row | Status | Why |
|---|---|---|
| REQ-PROD-57 | failing | unchanged: lib/pipeline and lib/jobs pay from per-channel caps |
| REQ-PROD-58 | failing | V5-1; render blocks not topped up; orphan container |
| REQ-PROD-59, 60, 62 | passing | re-run (fork C); untouched by the faults |
| REQ-PROD-61 | failing | no named test; voice rule against the row's words (owner); render blocks |
| REQ-PROD-63 | failing | P1 closed; P5-1 |
| REQ-PROD-64 | failing | refund and crash report hold; a frozen worker's charges after its report are in no report |
| REQ-PROD-65, 67, 70 | passing | re-run |
| REQ-PROD-66 | failing | unchanged: stand-in agent; "intermediate ends without a video" not enforced |
| REQ-PROD-68 | failing | SC1, SC2 closed; the named test uses the stand-in screener |
| REQ-PROD-69 | failing | P2, P3, P4 closed; the kept final is not in the row's list (owner) |
| REQ-PROD-71 | planned | no named test; no technical refusal shown end to end through the real renderer |
| REQ-MON-12, 14 | passing | re-run |
| REQ-MON-13 | failing | unchanged: no price per extra credit |
| REQ-TECH-69 | planned | the real SDK inside a network fence not shown |
| REQ-TECH-70, 72 | passing | C4-2, G4-1, G4-2 closed; risks only |
| REQ-TECH-71, 73, 76, 77 | passing | re-run |
| REQ-TECH-74 | passing | P2, P4 closed; fuzzed; no fault against the row |
| REQ-TECH-75 | failing | R1 closed; F-REDOS; P5-1 |

## 10. What I did not check

The gateway in a separate process from the studio; a real network partition (simulated by a proxy); Supabase's real
roles beyond the test shim; a real model obeying the creator-input block; what the CLI may write in "/" as root in a
container; the `sandbox-gpu` render mode (uncommitted, another agent's); render timings; histories past 40,000 voice
entries; the 600 s timing test of credits-verify4-money; ElevenLabs' real behaviour on a dropped connection (whether it
bills).
