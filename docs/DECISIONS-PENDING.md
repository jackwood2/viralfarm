# DECISIONS-PENDING — choices made overnight for Yesh and Jack to confirm or reverse

`HANDOFF.md`: "Decisions belong to the humans, not Claude." Yesh agreed on 2026-12-04 that a
decision met overnight is proposed, marked and built against, and listed here. Nothing here is
final. To reverse one: edit its row in `REQUIREMENTS.md` first, then the code and its test.

| # | Row | The choice | Alternatives, and why they lost | State |
|---|---|---|---|---|
| 1 | — | Product code written before Saturday, on the side branch `yesh/overnight-2026-12-04`; `main` untouched | Waiting for Saturday (Yesh chose the branch). Whether merging it fits the hackathon's rules is not settled | **for Yesh and Jack** |
| 2 | `A5` | The engine is **extracted** into `engine/`: reusable parts, a new small sample film, a new short guide. Yesh's films, voice recordings, notes and outputs are not committed, and the "shrink film" is not the committed reference | Committing `hamster/` whole, as `A5` words it (Yesh, 2026-12-04: "don't commit any personal files… only include what is needed") | proposed |
| 3 | `REQ-TECH-16` | The ledger is append-only; taking spend back is a new offsetting entry | A `spent` counter per cap: cannot be audited | proposed |
| 4 | `REQ-TECH-17` | What a ledger entry holds | — (open in `HANDOFF.md`) | proposed |
| 5 | `REQ-TECH-21` | If an operation costs more than was reserved, the cap is charged the reserved amount, ViralFarm bears the excess, the team is alerted | Recording the true amount (could exceed the cap); failing an operation already paid for | proposed |
| 6 | `REQ-TECH-24` | A separate internal log of every provider cost, including what ViralFarm bears | Not asked for in v1.2. Without it the cost of failures and screening is invisible, and `REQ-MON-11`'s values cannot be set from a measured job | proposed — **new scope, needs a yes** |
| 7 | `REQ-TECH-26` | A reservation lives as long as its job; a stuck job is failed and released after `RESERVATION_MAX_AGE` | A lease per worker on the reservation: would free budget in the middle of a job | proposed |
| 8 | `REQ-TECH-27` | A reservation counts in the month it was opened, and settles into that month | The month of settlement: checked against one month, spent from another | proposed |
| 9 | `REQ-TECH-31` | 1080 × 1920, 30 frames a second, H.264, AAC; length bounds as config constants not yet set | — | proposed; platform limits need an evidence file |
| 10 | `REQ-TECH-34` | A film can be rendered in chunks and joined without re-encoding | One long render | proposed |
| 11 | `REQ-TECH-39` | The check stage inspects a small draft; the full-size render happens once, after it passes | Checking at full size: too slow without a graphics card | proposed |
| 12 | `REQ-TECH-40` | "In sync" means within `SYNC_TOLERANCE_MS`, 100 until measured | — | proposed |
| 13 | `REQ-TECH-41` | The control plane copies a job's files in and out; the container gets no storage key | A storage key limited to the job | proposed |
| 14 | — | Build choices: TypeScript, vitest, tests named `tests/req-<area>-<nn>.spec.ts`; tests run against plain Postgres 17 in Docker, with the SQL kept in `supabase/migrations/` | A local Supabase stack (heavier to run; nothing tonight needs Auth or Storage) | proposed |
| 15 | `REQ-TECH-45` | The job record's fields and states (`queued`, `running`, `waiting_approval`, `done`, `failed`, `refused`) | — | proposed |
| 16 | `REQ-TECH-48` | A failed job writes an alert record; how the team is told (email, chat) is left open | — | **open** |
| 17 | `REQ-TECH-52` | One runner interface for the agent, with a scripted stand-in for tests | Calling the provider from tests (costs money, not repeatable) | proposed |
| 18 | `REQ-TECH-54` | The timeline's shape and what makes one valid | — (asked for in `HANDOFF.md`) | proposed |
| 19 | `REQ-TECH-30` | The internal cost log and the alerts are not readable by a creator at all (they show what ViralFarm pays providers) | Letting creators read their own cost-log rows: needs a creator column and a policy | proposed (the ledger Implementer's reading) |
| 20 | `REQ-TECH-21`/`26` | Settling a reservation that was already released (its job ended, or the backstop fired) charges nothing: the cost is logged as ViralFarm's and an alert is written | No row says this; refusing the settle would lose the cost record | proposed |
| 21 | `REQ-MON-11` | If a plan lapses and the allowance falls below the creator's existing caps, nothing shrinks the caps; only new changes are checked | Shrinking caps automatically: renewal and cancellation are out of Day-1 scope (`REQ-MON-08`) | **open** |
| 22 | `REQ-TECH-22` | A refused reservation stores nothing, so the same key tried again is checked afresh; replay applies only to granted reservations | Storing refusals: `REQ-TECH-18` has no such state | proposed |
| 23 | — | **The repo has no LICENSE, and nothing says on what terms Yesh's extracted engine is in it.** The repo's remote belongs to Jack. Found by the engine Verifier | — | **open — for Yesh and Jack before anything is pushed** |
| 24 | `REQ-TECH-45` | **Requirements gap: no state for a job blocked by budget.** Built: the job stays `queued` with a "blocked" mark and the shortfall, holds no lease, counts no attempt, and waits until something unblocks it. Nothing unblocks it automatically yet (a cap change, a new month) | Failing the job: `REQ-TECH-25` would then hand back its finished stages' spend, so lowering a cap would get finished work free. Proposal: add a `blocked` state | **open — needs a row** |
| 25 | `REQ-TECH-50` | **Requirements gap: no state for a discarded timeline.** Built: `done` with a discarded mark | `failed`: would refund the timeline's spend, which `REQ-PROD-20` forbids | **open — needs a row** |
| 26 | `REQ-PROD-17` / `REQ-PROD-44` | **These two rows conflict.** `17` blocks the timeline call only when remaining budget is zero or less; `44` reserves every operation's worst case and blocks if it does not fit. Built to `44` | — | **open — one row must change** |
| 27 | `REQ-TECH-26` / `REQ-PROD-49` | `TECH-26` (written overnight) calls the timeline call "a reservation outside a job"; `PROD-49` makes the timeline a job stage. Built as a charged job stage; `TECH-26`'s example is wrong and should name the caption call instead | — | proposed fix to the overnight row |
| 28 | `REQ-PROD-54` | A revision's stages are not specified. Built: the same stage list as a first generation, on the same project, waiting for approval in the manual flow | — | **open** |
| 29 | `REQ-TECH-49` | Between stages a job is `queued`, so it can lose its place among the creator's running jobs to another of that creator's jobs. This is the literal reading | Holding the slot for the whole job | **open** |
| 30 | `REQ-TECH-53` / `REQ-PROD-44` | **How the token ceiling is counted is not stated, and the two rows differ.** `PROD-44` says the worst case is "input tokens plus `max_tokens`"; `TECH-53` gives one token ceiling per stage. Built: the ceiling caps the sum of every billed token kind over the whole stage, and the worst case prices all of them at the dearest kind (more cautious) | Output tokens only; a separate input estimate | **open — the rows should be reconciled** |
| 31 | `REQ-TECH-54` | The model's timeline must be a bare list of beats; `{beats: [...]}` is rejected | Accepting either | proposed |
| 32 | `REQ-TECH-34` | The video is encoded at a fixed quality step (`ENCODE_QP`, 23) with a fixed thread count, so that chunks joined equal the film encoded in one piece, frame for frame. The researched constant-quality setting (`crf`) did not: 75 of 90 frames decoded differently. **Cost: the full-size sample is 17.8 Mbps, about twice YouTube's suggested rate** (15.6 MB for 7 s) | `crf` with "the same frames" relaxed to "visually the same"; a lower quality step | **open — a trade between exact chunking and file size** |
| 33 | `REQ-TECH-39` | A draft is drawn at full size and scaled down when encoded, because the engine's canvas is fixed at 1080 × 1920. So `DRAFT_SCALE` saves no drawing time; only `DRAFT_FPS` does. Drawing drafts small needs an engine change | — | **open — the row's purpose (a cheap draft) is only half met** |
| 34 | `REQ-TECH-40` | A film declares its beats as pairs of a shot and the index of the word that starts it; the render refuses to start without beats and word timings | — | proposed |
| 35 | `REQ-TECH-38` | The request allow-list did not cover WebSocket connections. **Corrected by the render Verifier: the browser tool in use can intercept them (`page.routeWebSocket`), and a test shows a WebSocket to another address getting through; this is now a fault to fix, not a limit.** WebRTC remains uncovered. Until the container itself has no outside network (`REQ-TECH-43`), a film could open one | — | **open — closed properly only by `REQ-TECH-43`** |
| 36 | `REQ-TECH-11` / `REQ-TECH-31` | **A full-size video may not fit Supabase's free plan.** Its stored-file limit is 50 MB (`docs/evidence/supabase.md`). At the encoder's present 17.8 Mbps a 60-second video is about 133 MB (our arithmetic); at YouTube's suggested 8 Mbps it is about 60 MB. Either the paid plan (from $25 a month), or a lower bitrate, or a shorter maximum length | — | **open — ties to decision 32** |

Config constants still without a value, and what each waits on: `PLAN_MONTHLY_CREDITS`,
`FREE_TIER_CREDITS`, `MAX_CONCURRENT_JOBS` (one real job's measured cost, `REQ-MON-11`);
`RESERVATION_MAX_AGE`, `OPERATION_TIMEOUT`; `MIN_VIDEO_SECONDS`, `MAX_VIDEO_SECONDS` (platform
limits, evidence needed); `DRAFT_SCALE`, `DRAFT_FPS`; the agent ceilings of `REQ-PROD-48`.
Tests use stated test values; none is a product decision.
