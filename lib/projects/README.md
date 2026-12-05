# lib/projects — the control plane for a video project

Built to the v1.4-proposed rows `REQ-PROD-63` to `69`, the crash-report half of `REQ-PROD-64`, `REQ-TECH-74`
to `76` and the project parts of `REQ-TECH-77` (`docs/REQUIREMENTS.md` §3.1.5, §3.1.6, §5.3). Replaces, for
the new design, what `lib/jobs` and `lib/pipeline` do for the old one (fixed stages, reservations); it
imports nothing of theirs. Money is `lib/credits`' (the balance, `charge`, `refund`). Tables:
`supabase/migrations/20261204070000_projects.sql` (additive: no existing object is touched).

## The loop

A project belongs to one creator. The creator **sends** (`sendInput`): an idea, an answer, notes (with
marks on frames of the latest video), or a resume; each says what it wants back (`wants: 'video' |
'intermediate'`). The send is screened by one charged model call (a `Screener`; the real one is
lib/screening's), stored, and queued. A
**worker** (`ProjectWorker.runOnce` / `loop`) claims the project, runs one turn of the agent through the
`Runner` interface, keeps what is to be kept, and records the outcome: a question, an intermediate
result, a video, a pause for credits, or a failure. The back end has no stage list: every kind of review is
the same send → work → show step.

| Status | Meaning | The creator may (`projectState().mayDo`) |
|---|---|---|
| `awaiting_input` | new, or the agent stopped and showed something | send an idea, answer or notes; add a reference; mark frames (if a video exists) |
| `queued`, `running` | work waiting or under way | wait |
| `paused_no_credits` | the balance ran out (`REQ-PROD-63`); saved | add credits; resume (when the balance is above zero) |
| `failed` | the last turn failed | send something new, or resume (try the same work again) |

At a balance of zero or below, nothing is screened or queued and only `add_credits` is offered.

## Public API (`index.ts`)

- `createProject(db, {creatorId, title?})`.
- `addReference({db, store, shrinker, env}, {projectId, creatorId, bytes})` — a PNG, JPEG, GIF or WebP,
  checked whole before anything decodes it (`pictureStructureFault`: PNG chunks with correct CRCs, IHDR
  first, an IDAT, IEND last and nothing after; a JPEG ending at its end-of-image marker; a GIF at its trailer;
  a WebP whose RIFF length is the file's) and refused if it declares more than `MAX_DECODE_PIXELS` (50 million:
  a decompression bomb never reaches ffmpeg, which is also run with `-max_pixels`). It is then ALWAYS decoded
  and encoded again (PNG, or JPEG for a JPEG), reduced to at most `REFERENCE_MAX_PIXELS` (width × height,
  proportions kept) if over it: the upload's bytes are never stored. The result's size is read again from its
  own header and must be the size asked for (the reducer is not trusted). Refused past `REFERENCE_MAX_COUNT`
  (counted again under the project's row lock).
- `sendInput({db, store, screener, env}, {projectId, creatorId, input})` → `{ok: true, inputId}` or
  `{ok: false, reason: 'refused' (with the creator-facing reason) | 'no_credits' | 'screening_failed'}`. A send while work
  is queued or running, or while another message of the creator's is being screened for the project, is refused
  (`not_allowed`, `BUSY_MESSAGE` for the latter) BEFORE any screening request: nothing is charged (REQ-PROD-74;
  docs/DECISIONS-REVIEW.md R-9). The project is taken for the message being screened under its row lock
  (`projects.sending_input_id`, `sending_until`; `supabase/migrations/20261205110200_project_sending.sql`), given back
  when the message is queued, refused or failed, and lapses by itself after `SEND_HOLD_SECONDS` (600). A resume and a
  remake wait for it too.
- `deleteProject({db, store, env, stopWaitMs?}, {projectId, creatorId, deletedBy})` (`REQ-PROD-78`, `delete.ts`): in one
  transaction, queued work is taken off the queue, a running turn is asked to stop (the existing stop), a pause for
  credits is ended, and the project is marked deleted (`deleted_at`, `deleted_by` = the Supabase user id that asked);
  then it waits up to `stopWaitMs` (`DELETE_STOP_WAIT_MS`, 30 s) for a running turn to end. From then on `assertOwner`
  and `lockProject` (every read, send, re-make, stop, reference, link of this module) and `listProjects` treat it as not
  found for everyone; the worker never claims its work (a dead worker's open turn is closed as crashed and the project
  waits); a turn that ends anyway leaves it waiting; the database refuses to queue or claim it again; the creators' RLS
  hides its rows. Nothing is removed unless `PROJECT_DELETE_REMOVES_CONTENT` is on (`deleteRemovesContent(env)`: off by
  default; on/off words only). With it on, `removeProjectContent({db, store}, projectId)` → `'done' | 'pending'`: every
  object under `projects/<id>/` removed from the store; `project_code_versions`, `project_sessions`,
  `project_session_entries` rows deleted; `project_inputs.payload` (`'{}'`, a remake keeps its version) and
  `refusal_reason` (`'[removed]'`), `project_turns.outcome_detail` (`'{}'`) and `internal_reason`,
  `project_files.render_request`, `project_commands.command` (`''`), `projects.title` and `session_id` emptied; every
  file row marked deleted and purged; `content_removed_at` written last. KEPT: every credit entry, model call, container
  record, media link, stop request and alert, and of the emptied rows their ids, kinds, times, costs, sizes, hashes and
  outcomes. Safe to repeat; resumes after a crash half-way (storage first, then one transaction); `'pending'` while a
  turn is open. `removeDeletedProjectsContent({db, store}, {limit?})`: the same for every project marked and not yet
  removed (for a later job; nothing schedules it). The database allows the removal only for a project marked deleted and
  only in a transaction that sets `viralfarm.remove_project_content` to its id
  (`supabase/migrations/20261205110000_project_deletion.sql`).
- `blockCreator(db, {creatorId, reason, by})`, `unblockCreator(...)`, `blockState(db, creatorId)`, `isBlocked`
  (`REQ-PROD-79` as amended, decision 121; `block.ts`): the team blocks an account with a reason. In one transaction (the
  creator's projects locked, then the creator's row): a `block` row in `creator_blocks` (who, why, when; append-only),
  queued work taken off the queue (the project waits), a running turn asked to stop (the existing stop: charges stay,
  files saved). No credit entry. While blocked: `sendInput` and `requestRemake` refuse (`not_allowed`, `BLOCKED_MESSAGE`)
  BEFORE any screening request (nothing charged); the database refuses to queue or claim the creator's projects, whoever
  writes (`supabase/migrations/20261205130100_creator_blocks.sql`: a guard that waits for a block being written); the
  worker's claim skips their queued work; tools/worker's resume sweep skips their paused projects. `unblockCreator`
  writes an `unblock` row: everything works again. Tested: `tests/req-prod-79-block.spec.ts`.
- `projectState(db, {projectId, creatorId})` — status, what the agent last showed (or the pause / failure
  message), the last refusal, the latest video's storage key, the latest code version, references, the
  balance, and `mayDo`.
- `codeVersion(db, projectId, n)` and `restoreVersion(store, projectId, manifest, dir)` — an earlier
  version's files, exactly (to render it again).
- `requestStop(db, {projectId, creatorId})` (`REQ-PROD-74`) → `{ok: true, stopping: 'queued' | 'running'}` or
  `{ok: false, reason: 'nothing_to_stop'}`. Queued: taken off the queue at once (status `awaiting_input`), nothing runs.
  Running: a row in `project_stop_requests` for the open turn; the worker holding it polls it (`STOP_POLL_MS`, 1 s) and
  aborts the turn's signal. The turn is recorded with outcome `stopped` (ours null, `STOPPED_MESSAGE` shown), the files
  are saved as at any stop, nothing is refunded or raised, the project waits for the creator (same conversation). A real
  outcome the runner returned anyway is kept. A dead worker's turn that was asked to stop is closed as crashed by the next
  claim and the work does not go on.
- `currentStep(db, {projectId, creatorId})` (`REQ-PROD-74`): while work is queued or running, a fixed label
  (`STEP_LABELS`, keyed by the last tool's name in the running turn's record; `STEP_WAITING`, `STEP_STARTING`,
  `STEP_STOPPING`, `STEP_REMAKING`, `STEP_WORKING` for an unknown tool, including names such as `__proto__` or
  `constructor`: only `STEP_LABELS`' own entries count); null otherwise. Always a string. Never text, thinking, inputs or paths.
- `requestRemake({db}, {projectId, creatorId, version})` (`REQ-PROD-69`, `75`) → `{ok: true, inputId}` or `{ok: false,
  reason: 'no_credits' | 'not_remakeable' | 'already_latest'}`; `remakeableVersions(db, {projectId, creatorId})`. A queued
  input of kind `remake` (not screened); the worker claims it like a turn, restores that version's files and calls
  `ProjectWorkerOptions.renderer` (lib/runner's Renderer: it charges the render itself, kind `renderer`) with the render
  request recorded when that version's video was made (`project_files.render_request`, from `ToolOutput.render`). The
  result is the latest video, under that version; no new code version; the conversation is untouched, and so is the kept
  undelivered final of another version. A render of that version already paid for and still kept (its undelivered final,
  or the latest video) is delivered as it is: nothing is rendered or charged ("Version N is the latest video again. It
  was already rendered, so nothing was charged."), and that final, now delivered, is no longer kept apart. If it is known
  to be lost (missing, or not its recorded bytes or length) it is dropped and raised (`kept_final_lost`) and the version is
  rendered again; a storage error that may pass fails the remake on our side and charges nothing (a resume tries again).
  Refused for credits: paused, and a resume runs the remake again.
- `new ProjectWorker({pool, store, runner, sessions, workRoot, workerId, frames, env, creatorId?})`,
  `.runOnce()`, `.loop({signal, idleMs})` (`creatorId`: claim only that creator's projects, for a host serving
  one customer); `purgeDeleted(pool, store)` (a sweep for replaced files whose removal failed);
  `sweepStrays(pool, store)` (for projects no worker holds: a video left under its temporary key is removed,
  or moved to its key if it was recorded; a video or kept final no row records is removed; returns `{removed, moved,
  skipped, failed}`). Both are scheduled by lib/ops' `projectsTasks(pool, store)` (`sweep_project_strays`,
  `purge_deleted_project_files`), run by `tools/ops/run-scheduler.ts` when `PROJECT_STORE_DIR` is set.
- Reading back, each checking the project is the creator's (`not_found` otherwise), never showing cost or an
  internal reason (`read.ts`): `listProjects(db, {creatorId})`; `conversation(db, {projectId, creatorId})`
  (what was sent, how screening answered, what came back, which turn's video is still kept);
  `codeVersions(db, {projectId, creatorId})` (newest first, with their time and files);
  `readVideo({db, store}, {projectId, creatorId, fileId?, range?: {start, end?}})` (the kept video or a range
  of it, `end` included and clipped; only those bytes are read from storage); `readReference({db, store},
  {projectId, creatorId, referenceId})`; `videoLink({db, links, env}, {projectId, creatorId, fileId?})` and
  `referenceLink({db, links, env}, {projectId, creatorId, referenceId})` (`REQ-TECH-90`: a link the back end signs
  after the same ownership check, valid for `MEDIA_LINK_SECONDS`; another creator's project or no kept file:
  `not_found`, and nothing is signed; each answer carries the file's `bytes`, what one full fetch sends). Every link
  handed out is recorded in `project_media_links` (creator, project, file, kind, bytes, lifetime) before it is returned;
  a link that cannot be recorded is not returned. `MEDIA_LINK_SECONDS` is at most 900 (`SETTING_CEILING`).
- `mediaUsage(db, {from, to, creatorId?})` (for the team; REQ-TECH-90, 80): per creator and project, links signed and
  their bytes in the period, objects and bytes stored now, byte-hours stored over the period (from `project_files`).
  Counting only: nothing is charged.
- `LocalLinkSigner({store, secret, base})`, `openLocalLink(secret, token)`: the local store's stand-in for Supabase's
  signed links (HMAC token, bearer until it expires), served by the web app at `/api/media/file`.
- Storage (`store.ts`, `supabase-store.ts`): `ProjectStore` with two implementations, `LocalDirProjectStore` (a folder)
  and `SupabaseProjectStore` (`REQ-TECH-90`: one private bucket on Supabase Storage, its REST API through fetch and
  node:http, the secret key; also a `MediaLinkSigner`); `projectStoreFromEnv(env)` (`PROJECT_STORE=local` with
  `PROJECT_STORE_DIR`, or `supabase` with `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, `PROJECT_STORE_BUCKET`) →
  `{store, links}`; `mediaLinkSeconds(env)`; `removeProjectFiles(store, projectId)` (every file of a project);
  `isMissingObject(e)` (both stores throw code `ENOENT` for a missing object); `SupabaseProjectStore.ensurePrivateBucket`
  (run by `tools/storage/setup-supabase.ts`).
- `filmFileRefusal(path, bytes, limits?, others?)`, `filmRulesText(limits?)` (`film-rules.ts`): which film files
  are kept. ONE rule: the copy-out applies it at every save, and the agent's `write_file` asks it (through
  `TurnHooks.checkWrite`, with the project's limits and the film's other files) before writing, so a file the
  agent is told was written is a file that is kept.
- `creatorBlock(text)`, `escapeCreatorText(text)`, `CREATOR_TAG` (`creator-text.ts`): the creator's words as the
  agent receives them, in one `<creator_input>` block, tag-shaped runs inside escaped (‹ ›). The recap puts each
  earlier creator text in its own block; lib/runner's message does the same for the input.
- `PostgresSessionRecordStore` — the contract's `SessionRecordStore` on Postgres.
- The team: `crashReports(db, {since?, projectId?})`, `refundCrash(db, {turnId, givenBy, reason,
  microCredits?})`. A turn handed over at a normal stop of the worker (`ProjectWorker.drain`) is recorded with its own
  outcome `handed_over` (`HANDED_OVER_MESSAGE` shown; what it was charged recorded, nothing as lost; no alert; in no crash
  report; not refundable as a crash; `supabase/migrations/20261205110100_turn_handed_over.sql`, docs/DECISIONS-REVIEW.md
  R-7). Real crashes stay `crashed`.

## Guaranteed (tested)

| Row | Test | What |
|---|---|---|
| `REQ-PROD-63` | `tests/req-prod-63.spec.ts` | `out_of_credits` → `paused_no_credits`, not failed; files saved at the stop; no entry returned; the creator sees the pause and is offered `add_credits`; a resume at zero is refused; after credits, the same session resumes with `{kind:'resume'}` from the saved files. A project reaching a worker at zero pauses **before** the runner is called; its input, never delivered, is sent as made after the resume |
| `REQ-PROD-64` | `tests/req-prod-64.spec.ts` (second describe) | a worker process killed with SIGKILL → exactly one `project_turn_crashed` alert and one crash report, carrying what the turn cost and what was charged after its last save (the lost work), from `credit_entries` of that project; `refundCrash` writes one `refund` entry naming the project, with who and why, once per crashed turn |
| `REQ-PROD-65` | `tests/req-prod-65.spec.ts` | idea → question → answer → plan → notes → video → marks → video as the same step; no order enforced; one send at a time; a project is its creator's alone |
| `REQ-PROD-66` | `tests/req-prod-66.spec.ts` | every turn after the first gets the first turn's session id and sees all earlier entries; `wants` is stored and passed in the contract's input |
| `REQ-PROD-67` | `tests/req-prod-67.spec.ts` | marks (time, verdict, region in fractions, note, reference picture) reach the runner unchanged; `marked` names the stored latest video and its code version; the frame at each marked time is taken from that video by ffmpeg into `frames/` (checked by colour on a real red/green/blue video) |
| `REQ-PROD-68` | `tests/req-prod-68.spec.ts`; the real screener in `tests/screening-gateway.spec.ts` | one screening call per send, charged by the screener as a `screening` entry naming the project, refused or not; a refused input never reaches the runner and the creator sees why; mark notes and reference pictures go to the screener; nothing is screened at zero; a screener that throws queues nothing, records the input as `failed` and raises `screening_failed` (our fault, not a refusal) |
| `REQ-PROD-69` | `tests/req-prod-69.spec.ts` | after three versions: three code versions, one video object (earlier ones removed from storage), the voice audio, the record, references within both limits; an earlier version restored byte for byte; the database refuses a second live video |
| `REQ-TECH-74` | `tests/req-tech-74.spec.ts` | a video among the code, an oversized file, a binary, a link and stray files are not stored; a version over the count or total limit is not stored at all; save points make versions only when the code changed; a render replaces the stored video; a video outcome outside the workspace, through a link, not an mp4, among the code, too large, missing, or not hashing to a video the render tool reported in the turn is not stored (the turn fails, ours); voice files are kept only if the voice tool reported their hash (or they came with the restored version) |
| `REQ-TECH-75` | `tests/req-tech-75.spec.ts` | a killed worker: another goes on from the last save in the same conversation with `{kind:'resume'}`, every charge on the balance; with `load` throwing, a new conversation starts from the saved files with the input as sent and a `recap` beside it; a runner that answers `resume_failed` gets a new conversation with the recap at once, in the same turn (`session_record_unresumable` raised, `fresh_after_loss` set); a worker cut off from its lease writes nothing; one open turn per project in the database |
| `REQ-TECH-76` | `tests/req-tech-76.spec.ts` | a project paused on worker A resumes on worker B (fresh runner, empty disk) from the stored record; repeated entries kept once; a failed write raises `session_record_write_failed`, marks the record incomplete, and the turn finishes |
| `REQ-TECH-77` (project) | `tests/projects-db.spec.ts` | a project's screening and model entries name it; `lib/credits`' `projectReport` shows each kind; the turn's recorded cost matches |
| `REQ-TECH-90` | `tests/project-store.spec.ts`, `tests/project-store-supabase.spec.ts`; on the real project `tests/req-tech-90.spec.ts` (`SUPABASE_REMOTE_TESTS=1`) | the store's suite (`tests/helpers/project-store-suite.ts`) on the folder, on a local stand-in of the Storage API, and on the real project; a visitor, another creator and the owner, each through the Storage API with the publishable key and their own token, cannot list, read, sign or write the bucket; no storage policy names `anon`, `authenticated` or PUBLIC; a link signed for the owner works for `MEDIA_LINK_SECONDS` and then fails, another creator gets none; deleting a project's files removes them; retries with a limit, nothing secret in an error, a 60 MB file up and down with about 1 MB held |
| `REQ-PROD-74` (stop, step), `REQ-PROD-69`/`75` (remake) | `tests/projects-stop-step-remake.spec.ts` | a running turn stopped within about a second, charges kept, files saved, `stopped` recorded, nothing raised, the same conversation goes on; a stop after the work ended keeps what was shown; a queued project taken off the queue; a dead worker's stopped turn not carried on; the step's label for every tool (a name inherited by every object reads as an unknown tool) and never a secret part; a remake renders that version's files with its recorded request, charged by the render tool, latest video under that version, no agent turn, no new version; refused when already latest, never rendered, at zero; paused when the render is refused for credits and resumed; stoppable; a remake of an earlier version keeps another version's undelivered, paid final (row, object, bytes) and the next turn delivers it without paying; a remake of the version whose final is kept delivers that final with nothing rendered or charged; a lost paid final is dropped, raised and rendered again; a storage error that may pass charges nothing |
| `REQ-TECH-90`/`80` (counting) | `tests/projects-media-usage.spec.ts` | one `project_media_links` row per link handed out, none for a refusal, no link when it cannot be recorded; `mediaUsage` per creator and project (links, bytes, stored bytes, byte-hours); purge stops the count; the table team-only and append-only (owner included); `MEDIA_LINK_SECONDS` ceiling 900; the local link signer |
| `REQ-PROD-78` | `tests/req-prod-78.spec.ts` (the real bucket with `SUPABASE_REMOTE_TESTS=1`) | another creator cannot delete; marked (when, by whom); not listed; every read, send, re-make, stop, reference, link and delete not found for the creator and another; nothing removed with the switch off; with it on, storage, versions and the record gone, inputs, turns, files and commands emptied, every charge, cost, link count and report unchanged; safe to repeat; resumed after a crash in storage or inside the rows' transaction; a running turn stopped first; queued work never claimed; a dead worker's turn closed as crashed; pending while a turn is open; the database's guards (no removal unnamed, none of a live project, no charge record); RLS hides it; the web app's button, routes, pages and local links |
| R-7, R-9 (`REQ-PROD-74`) | `tests/projects-handover-busy.spec.ts` | a handed-over turn: `handed_over`, charged once, nothing lost, no alert, no crash report, not refundable, carried on in the same conversation; a real crash unchanged; a send while working or while another is screened: refused before screening, no request, no charge; the hold given back however screening ends, lapsing by itself |
| grants, RLS, guards | `tests/projects-db.spec.ts` | under plain Postgres and both Supabase default-privilege set-ups: private trigger functions, no sequence privilege for API roles, service_role without DELETE/TRUNCATE/REFERENCES/TRIGGER, the library working as service_role; a creator reads only their own projects and never a cost, a watermark, a lease token, an internal reason or the record; closed turns, inputs, versions and files change only as allowed; nothing deleted or truncated, the owner included |

Media helpers: `tests/projects-media.spec.ts`.

End to end with nothing faked between this module and lib/runner: `tests/project-agent-e2e.spec.ts` drives this
worker with lib/runner's real Agent SDK runner, through the real lib/gateway, lib/screening and lib/credits on
Postgres, with the real voice tool on an ElevenLabs stand-in (the model, the renderer and ElevenLabs are
stand-ins): idea → question → answer → plan → notes → video; out of credits mid-turn, a purchase and a resume
in the same conversation; a worker process killed mid-turn and another carrying on. After each step the
balance equals what was bought less what the gateways priced and the tools took, to the millionth.

## Workspace layout (the runner and its tools must agree)

Per turn, `<workRoot>/<projectId>/<turnId>/workspace`, deleted when the turn ends:

- `film/` — the video's code. Copied out at every save point and at the stop: text files with an allowed
  extension (`CODE_EXTENSIONS`), each within `CODE_MAX_FILE_BYTES`, never through a link; a version over
  `CODE_MAX_FILES` or `CODE_MAX_TOTAL_BYTES` is not stored at all (the last good one stands).
- `voice/` — the voice tool's audio (`VOICE_EXTENSIONS`) and word timings (`<name>.words.json`), within
  `VOICE_MAX_FILES` and `VOICE_MAX_FILE_BYTES`, kept with the version, and only those whose sha256 the voice
  tool reported through `onToolOutput` this turn or that came with the restored version.
- `renders/` — the render tool's drafts and finals. Drafts are never copied out. A FINAL is (see "An
  undelivered final" below).
- `references/<id>.<ext>`, `frames/mark-<i>.png` — put there before the turn; never copied out.
- A video is kept only if it is the file the `video` outcome names: inside the workspace, not under `film/`
  or `voice/`, not a link, an mp4 (`ftyp` box), within `VIDEO_MAX_BYTES`, and hashing to a `video` output the
  render tool reported this turn; copied privately before it is hashed and stored. Any other file anywhere
  is discarded.

Code and voice objects are content-addressed per project (`projects/<id>/code/<sha256>`), so an unchanged
file costs nothing in a new version.

### An undelivered final (P1 of docs/verification/projects-runner-render-2026-12-04.md)

A final the render tool reported (at `renders/final.mp4`, hashing to what it reported) is copied out at the next
save point as a `project_files` row of kind `final_render` (`projects/<id>/renders/<fileId>.mp4`), with the code
version saved at that point. One is kept per project (a unique index). It is:
- **kept only for the film it was rendered from** (P5-2 of docs/verification/fix-rounds-2026-12-04.md): when the render
  tool reports the final, the worker notes the film (code and voice, as a save would copy them out); a save keeps the
  final only if its own film is that one, under that save's code version. A final whose own save point failed is kept
  at the next save only if the film has not changed since (otherwise it is not kept: it could not be delivered);
- **restored** at the next turn's start into `renders/final.mp4`, and named to the runner in
  `RunTurnInput.restoredFinal`, only if the film is still that code version; the agent may deliver it without
  rendering (and paying) again, after a pause for credits or a crash;
- **dropped and raised** if it is known to be lost (P5-1): its object missing, or its bytes not its recorded hash (or not
  its recorded length, as the store reports it). A storage error that says neither (a 503, a timeout) drops nothing: the
  restore is skipped for that turn (`final.restore_skipped` logged) and the final stays kept. The row is marked deleted under the claim, the object removed, one `kept_final_lost` alert raised
  (projectId, creatorId, turnId, fileId, codeVersion, why), and the turn goes on without it (the agent renders again).
  A failure to drop it (the database away) is logged and the turn still goes on; only a lost lease stops it;
- **dropped** (marked deleted and removed from storage) when it is delivered (the delivered video is a `video`
  row: REQ-PROD-69 "only the latest video is kept" holds for the delivered video), when a newer final replaces
  it, or at the first save whose code version differs from its own (the film changed: it could no longer be
  delivered as it is).

### Storing a video (P4)

At the stop, the video is put under a temporary key (`projects/<id>/video/incoming/<fileId>.mp4`), recorded
under the claim with its final key, then moved there (`ProjectStore.move`). A worker that lost the project
removes its temporary object; a worker that died leaves one behind, which `sweepStrays` removes (or moves, if it
was recorded). Between the record and the move (milliseconds), a reader of the video finds no object.

`sweepStrays` is safe beside live workers (P5-3): it lists a free project's objects, then holds the project's row
(`for update`) and acts only if the project is still free with the fence it first read. Every claim raises the fence,
and recording a video or a final needs the row and an unexpired lease, so a worker that claimed the project after the
sweep looked makes the sweep skip it (`skipped`), and none can claim or record it while the sweep acts. An object it
cannot act on is reported in `failed`; the sweep goes on (the scheduled task then fails its run, so the heartbeat says
so). A recorded video the worker moved meanwhile is left where it is.

## Settings (no defaults; tests state their own)

`REFERENCE_MAX_PIXELS`, `REFERENCE_MAX_COUNT` (named in `REQ-PROD-69`); `CODE_MAX_FILES`,
`CODE_MAX_FILE_BYTES`, `CODE_MAX_TOTAL_BYTES`, `VOICE_MAX_FILES`, `VOICE_MAX_FILE_BYTES`, `VIDEO_MAX_BYTES`
(the "limits on size and number of files" of `REQ-TECH-74`; names are this module's); `PROJECT_LEASE_MS`;
`MEDIA_LINK_SECONDS` (`REQ-TECH-90`). The store: `PROJECT_STORE`, `PROJECT_STORE_DIR`, `PROJECT_STORE_BUCKET`, `SUPABASE_URL`,
`SUPABASE_SERVICE_ROLE_KEY`.

## Stand-ins (not the real thing)

- **The agent**: `ScriptedRunner` (`tests/helpers/projects-fakes.ts`); the real one is `lib/runner`'s.
- **Screening**: `StandInScreener` refuses text containing `HARMFUL` and charges its call itself, as the real
  one does. The real one is lib/screening's `GatewayScreener` (its call goes through the gateway and is charged
  by lib/credits' `CreditsCharger` as kind `screening`: the screener's run credential carries the kind).
- **Storage**: `LocalDirProjectStore` (a folder) in most tests; `SupabaseProjectStore` is the real one
  (`REQ-TECH-90`), tested on a local stand-in of the Storage API (`tests/helpers/storage-standin.ts`, shaped as
  measured on the real project) and on the real project.

### Supabase Storage: what to know (measured on the project, 2026-12-05; `docs/handover/supabase-storage.md`)

- **50 MB a file on the Free plan** (the project's global limit; a bucket limit above it is refused). The bucket is set to
  50 MiB, so `VIDEO_MAX_BYTES` must not exceed 52428800 there; a final video over it is refused (`EntityTooLarge`, not
  retried). Pro allows up to 500 GB.
- Uploads are single requests streamed from disk (not resumable). fetch is not used for a file upload: it held the whole
  60 MB body in memory; node:http holds about 1 MB.
- A move onto an existing key is refused by Storage; `move` then copies over it and removes the source (a reader sees
  the object at both keys for a moment, never at neither).
- A signed link stops at its time. A link already fetched is cached by Supabase's CDN: after its object is deleted it
  served the cached copy for up to about a minute (36 to 68 s measured); a link never fetched fails at once.
- **Picture reducing and frame taking**: `FfmpegMedia` runs `ffmpeg` on the control plane's machine.
- **Model charges** in tests are written by the fake through `lib/credits`' `charge`, as the gateway's
  Charger would.

## The runner contract (`types.ts`, the one source; lib/runner re-exports it)

- `CreatorInput` carries `wants` on every send but a resume (`REQ-PROD-66`); a mark carries a region in
  FRACTIONS of the picture and an optional `referenceId` (`REQ-PROD-67`).
- `RunTurnInput.marked`: the stored video the marks refer to (`fileId`, `codeVersion`) and the frame taken at
  each mark (`frames: {markIndex, seconds, path}[]`, in `frames/`).
- `RunTurnInput.recap`: set only for a new conversation that replaces one that could not be resumed
  (`REQ-TECH-75`): what happened before, from our records. Never folded into the creator's text.
- `TurnOutcome` `resume_failed`: the runner could not resume the stored conversation; the worker raises
  `session_record_unresumable` and runs the same turn at once in a new conversation with the recap.
- `TurnHooks.onToolOutput({kind: 'video' | 'voice_audio' | 'voice_words', path, sha256, bytes})`: a tool made
  a file. The worker keeps a video or voice file only if its hash was reported (`REQ-TECH-74`).
- `WORKSPACE` adds `renders/`.
- `RunTurnInput.restoredFinal`: an undelivered final restored at `renders/final.mp4` (above).
- `TurnHooks.checkWrite(path, bytes)`: the film-file rule with the project's limits; `null` or why not.
- `RunTurnInput.commands` (`REQ-PROD-72`, `REQ-TECH-79`): the turn's command container (`TurnCommands`, lib/commands),
  when `ProjectWorkerOptions.commands` (a `CommandSessionFactory`) is given; absent by default. The worker makes the
  session after the workspace is prepared (the container itself starts at the agent's first command), hands it the
  turn's abort signal (a lost lease destroys the container at once), closes it as soon as the runner returns (before
  the turn's cost is summed) and again in its clean-up, whatever happened. Each command is recorded in
  `project_commands` (what was run, cut to 4096 bytes; when; how long; how it ended; output size), written under the
  claim's fence. A command never writes `film/`, `voice/`, `renders/`, `references/` or `frames/` on our side
  (lib/commands undoes it), so what a save keeps and the video delivered are unchanged by it.

## Not built / not checked

- The real render tool (a stand-in renders in tests); the agent's gateway credential being ended when a
  worker DIES (a dead worker's still-running container could make calls; that is `lib/runner`/`lib/host`'s).
  A worker that LOSES its lease aborts the turn's signal at once, and lib/runner ends the run credential in its
  abort handler.
- A final rendered while the film was being written in parallel (two tool calls at once) is judged by the film as it
  was when the render tool reported it (after the render), not as it was when the render started; lib/runner's
  `finalWriteSeq` refuses it within the turn, but a restored one is judged by the code version only.
- Charging for what is stored and sent: it is counted (`project_media_links`, `mediaUsage`), not priced (the owner's
  open decision, `REQ-TECH-80`). What a link actually sends is the provider's to count (a link may be fetched in part,
  or more than once while it lives); the record holds what one full fetch sends.
- Deleting a single reference; retention of the conversation record of a live project (it grows for ever); a schedule
  for `removeDeletedProjectsContent` (and how long after deletion it should run: docs/DECISIONS-REVIEW.md R-46); deleting
  an account (the team's action, not built). A link to a deleted project's file signed by Supabase before the deletion
  works until it expires (`MEDIA_LINK_SECONDS`, at most 900) unless the content was removed: a signed link cannot be
  revoked (the local store's links are refused by the app at once).
- A sweep that reports a crashed turn when no worker claims anything: a crash is found when the next
  claim runs (any worker's `runOnce` claims a project whose lease ran out), so a project is reported as
  soon as any worker is running.
- Content-addressed objects written before a refused (fenced) save are left in storage unrecorded (a kept
  final put before a refused save is removed).
- `sweepStrays` and `purgeDeleted` are scheduled only where the scheduler is given the store (`PROJECT_STORE`, or
  `PROJECT_STORE_DIR` alone).
- `claim` reads the record through a second pool connection while it holds the project's row: the pool needs
  at least two connections per concurrent claim.
- Frames for marks beyond the video's end fail the turn's preparation (the turn fails, ours).
