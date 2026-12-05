COMPLETE. Five forks of this Verifier did the slices; every FAULT file was re-run by the parent.

# Verification: the web app (4ef0cd5, 7c6ab58), the day-2 fixes (e07c0b8), projects, db and ops (7c6ab58)

Role: Verifier (`docs/ORCHESTRATION.md`, role 3). Under review, seen by no Verifier before:
A `4ef0cd5` with its later changes in `7c6ab58` (web/, tools/worker/); B `e07c0b8` (the faults of
`docs/verification/day2-2026-12-05.md` in payments, the command tool, the graphics card watchdog; one render per card;
the automatic render refund); C `7c6ab58` (stopping a turn, the current step, re-making a version, signed links with a
ceiling, counting stored and sent data, lib/db's `servicePool`, lib/ops). Judged against the current words of
`docs/REQUIREMENTS.md` (HEAD 29bb203) and `docs/DECISIONS-PENDING.md` 69 to 95. The Implementers' accounts were not used.

Setup: `npm --prefix web run build` at HEAD; `viralfarm-worker:test` and `:gpu-test` rebuilt from this tree. Work split
among five forks, each with its handover `docs/handover/verify-day2-web-{w1,w2,b1,b2,c}.md`.

## Plain answers

**(a) May the web app go on a public address for a pilot with real people's accounts? No, not yet.** What held is the
core: no forged session, cross-creator request, cross-site request or hostile string got through; no secret, key,
database address or cost is in any page, script chunk or response; personal answers are not cached; framing and type
sniffing are refused. Before a pilot: close the open redirect after sign-in (A1 fault 1); bound request bodies before
reading them (A1 fault 2: Vercel's own limit would, any other host would not); stop showing ffmpeg's command line and
server paths (A1 fault 3); add a content security policy and HSTS (neither is sent today); limit polling per creator
(A2 fault 1); confirm on the real Supabase project with Google set up that Google sign-in works and reaches the same
account, and that the reset and confirmation links expire, work once and reveal nothing (only the stand-in has played
them); decide REQ-PROD-74's rule for a message sent during work (the code refuses it); re-run this pass's FAULT files
on the fixes now being made.

**(b) Payments with real money once the key is live? No, not yet.** Day-2 faults 1 (two plan pages, two subscriptions),
2 and 4 are closed, also in Stripe's real test mode. Before live money: one creator's Subscribe presses must not hold the
database connections through Stripe's calls (B1 fault 1, medium: every creator's pages and Stripe's notices wait); the
overdue creator sent to the portal by the web app, not a 500 (B1 fault 2); the owner decides what happens to plan credits
when a plan ends (day-2 fault 3, still open); one notice signed by Stripe itself verified at a registered endpoint; a
plan, a pack, a declined card and 3-D Secure paid in a browser in test mode; a person reading the `payment_*` alerts
daily, because a duplicate subscription is cancelled automatically but refunded only by hand.

**(c) The command tool switched on for customers? Yes,** once its price per block and block length are set. Isolation
held on day 2; all four day-2 money faults are closed. Remaining: a slow charge written after the container stopped is
paid for at most one block in which nothing ran; the production wiring of the balance check is untested (mutant K2).

**(d) The renderer.** **On a machine of our own with one job per card: yes, with conditions:** one worker process per
machine (render slots and the watchdog are per process: B2 fault 2); one card per machine or one worker per card (B2
fault 1); never `RENDER_GPU_DEVICES=all` or local-gpu mode with more than one render (mutant L2); about 1 GB of host
memory spare per render beyond the container's limit (the burst still spills 0.7 to 1.0 GB); the host's memory reserve
well above what the containers may use (B2 fault 3: otherwise a render becomes free); the card drives no desktop; the
in-page WebGL cap counted as no bound at all (one line of film code gets round it); and the owner accepts or removes the
automatic render refund (against REQ-PROD-58's words). **On a shared host: no,** for day 2's reasons (the whole driver
exposed, no per-tenant bound on card memory or time) and because a film that stalls the driver would get every card
container on the machine destroyed and refunded (read, not run).

**(e) Is every back-end statement on the real database running with limited rights? Yes, for everything run.** The web
server and the worker on the owner's real project: 645 statement calls on our tables, all as `service_role`, none as the
owner; through the transaction pooler too, with no role leaking to other clients. The scheduler proved locally under a
login that can do nothing itself. Latent: one SQL text holding several statements could run part as the login (no caller
does it today); the pool does not check the pooler's TLS certificate.

**(f) For the owner to decide:** what happens to plan credits when a plan ends (REQ-MON-14); keep or remove the automatic
render refund (REQ-PROD-58, decision 72); confirm REQ-PROD-74's new rule (the code refuses a message during work) and
REQ-PROD-78 (not built; needs a tombstone for the link counts); whether stored and sent data is charged (REQ-TECH-80:
counted, not charged; a link fetched many times counts once); whether re-making a kept, paid, undelivered final should
deliver it rather than render again; that a stop just after the final render shows "stopped" and no video; that a
normal shutdown of the worker is a charged crash for every running turn; REQ-TECH-92's linking of Google to an email
account to be confirmed from Supabase's pages; REQ-MON-06, 07, 08 to reword.

## B1. e07c0b8: payments (fork B1, handover `docs/handover/verify-day2-web-b1.md`)

Re-run by the parent: `payments-verify7-attacks` (1 FAULT fails, 9 pass), `payments-verify7-web` (2 FAULT fail),
`payments-verify6-attacks` (fault 3 fails, 20 pass). Implementer's `payments-fix-day2` 22/22. Stripe's real test mode
(`payments-stripe-test-mode`, `STRIPE_TEST_MODE_TESTS=1`) 4/4, including the duplicate cancel and the page expiry.

| Day-2 fault | Now | Evidence |
|---|---|---|
| 1 (medium) two plan pages, two subscriptions | closed | a new plan page expires the creator's open one at Stripe under the creator's lock; a second subscription that exists anyway is cancelled at Stripe on its first notice, its paid invoice grants nothing and is raised for a hand refund; also in real test mode |
| 2 (low) past_due offered a new subscription | closed in lib/payments; the web app answers 500 (new fault 2) | `plan_needs_payment` returned; `web/server/http.ts` does not map it |
| 3 (low) an ended plan keeps its credits for ever | **open**; the README now leaves it to the owner | test kept failing: it asserts REQ-MON-14's words |
| 4 (low) reads before `set role` | closed | every statement in a transaction after the role switch; a NOINHERIT login that may only become `service_role` works; removing the switch is now caught |

**New faults:**
1. **FAULT (medium): one creator can stall every other creator.** Opening a plan page holds a pooled database
   connection and the creator's lock through 4 to 14 Stripe calls (each with a 30 s timeout). Sixteen Subscribe presses
   at once by creator A, Stripe answering in 250 ms: creator B's credits page took 17.7 s (16 ms alone); Stripe's notices
   share the pool and wait too. Tests: `payments-verify7-web`, "FAULT (medium): one signed-in creator pressing Subscribe
   many times at once…"; `payments-verify7-attacks`, "FAULT (medium): one creator asking for the plan page many times at
   once…".
2. **FAULT (low): an overdue creator who presses Subscribe gets "Something went wrong on our side" (500)**, not Stripe's
   portal. Test: `payments-verify7-web`, "FAULT (low): a creator whose plan is overdue…".

**Risks (tests pass):** Stripe failing part-way: listing, expiring and creating pages all fail closed (nothing opens).
Stripe refusing to cancel a duplicate: every notice for that creator answers 500, the kept plan's paid month is not
granted meanwhile, and no alert row says so (recovers on Stripe's retry). The oldest subscription in good standing is
kept even if set to end, so the newer one just paid is cancelled. Two subscriptions created in the same second: every
notice keeps the same one (deterministic). A creator whose only subscription is `incomplete` is sent to the portal;
whether the portal can finish that first payment is not shown. A paid duplicate is refunded by hand only (decision 92):
"the customer never pays twice" depends on a person reading the alert. Read, not run: if the event's transaction is
retried after Stripe cancelled a duplicate, the alert is lost (a month already granted still blocks a double grant);
each click makes up to about 14 Stripe calls against a rate limit shared by all creators.

**Earlier Verifier tests:** the three closed FAULTs of `payments-verify6-attacks` retitled under plain titles (old
titles in comments); fault 3 kept failing.

**Mutation (`tmp/v7-b1/`): 25 of 36 killed.** Survivors that matter: C10, C11 (a new plan page would also expire the
creator's open credit-pack page; no money lost); S6, S7 (each check hides the other's removal: with both gone, a
duplicate Stripe did not cancel would be recorded cancelled while it keeps charging). Low value: C5, C8, C12, S1 (over
100 subscriptions half-read instead of refused), S2 (equivalent), S3.

**Stand-in gap:** the Stripe stand-in plays the REST API with lists that never lag; real test mode covers set-up, the
hosted pages, renewals, the duplicate cancel and the page expiry. Nothing covers a notice signed by Stripe itself,
paying in a browser, or the portal settling an overdue or incomplete plan.

## A2. 4ef0cd5 + 7c6ab58: the web app at run time, the worker entry point, the named web tests (fork W2, handover `docs/handover/verify-day2-web-w2.md`)

Re-run by the parent: `worker-verify7-entry` (2 FAULT fail, 3 pass), `web-verify7-runtime-load` (1 FAULT fails, 3
pass); no agent or worker process left afterwards.

**Named tests, each run alone, all pass:** req-prod-38 5/5, 73 3/3, 74 2/2, 75 1/1, 76 1/1, 77 3/3, req-tech-92 3/3.
What each asserts and what it rests on:
- REQ-PROD-38: asserts the row (the password goes through our route to the sign-in service only; in no table or log).
  The Google half rests on `tests/helpers/auth-standin.ts`, which links Google to the user with the same email itself;
  no test touches real Supabase Google sign-in (not set up).
- REQ-TECH-92: one account row and zero balance at first sign-in, also under 24 requests at once: real. "The other
  method with the same verified email reaches the same account": only the stand-in's own linking; the row itself says it
  is still to be confirmed from Supabase's pages; the remote test cannot cover Google.
- REQ-PROD-73: asserts the row; every listed state is covered.
- REQ-PROD-74: asserts the row, except "a message sent while the agent works is handled as `REQ-PROD-64` says":
  REQ-PROD-64 is the team's refund, so the reference is wrong (owner); the test asserts the code's choice (Send disabled
  while the agent works; the server refuses with 409).
- REQ-PROD-75 (rewritten in 7c6ab58): matches the row's new words (another creator: 404 and no link; the owner's link
  fails after its time; a re-make goes through the render tool). It does not assert the re-make is charged as a render
  (stand-in renderer).
- REQ-PROD-76: Stripe is the stand-in, its hosted pages faked by browser route interception, notices signed locally;
  within that it asserts the row.
- REQ-PROD-77: "never shows a cost" is checked by field names only: mutant V4 (the spending table showing provider
  dollars) survives.

**New faults:**
1. **FAULT (low): one creator hammering the polling route slows every other creator in proportion.** GET
   `/api/projects/:id`: another creator's page 15 ms alone, 0.86 s with 150 requests at once, about 3 s with 600. No
   limit per creator; one pool of 8 with no wait limit (the database itself stayed protected: never above 10 app
   connections). Test: `web-verify7-runtime-load`, "FAULT (low): one creator hammering the polling route…".
2. **FAULT (low): SIGKILL of the worker mid-turn leaves the Agent SDK's program running** (alive after 120 s, about 210
   MB): every worker crash leaks one process. Test: `worker-verify7-entry`, "FAULT (low): SIGKILL of the worker…".
3. **FAULT (low): the sweep that carries paused projects on looks only at the 50 oldest** (`order by updated_at limit
   50`): fifty paused projects of creators still in deficit keep every other paused project waiting for ever, against
   REQ-PROD-77's "goes on by itself when they arrive". Test: `worker-verify7-entry`, "FAULT (low): the sweep that
   carries paused projects on…".

**Risks (tests pass):** SIGTERM is handled as a crash: the loop's signal does not end the running turn, the worker exits
after 5 s with the turn open and the lease held; the next worker waits out the lease, raises `project_turn_crashed` and
charges the redone work again (allowed by REQ-PROD-58, but a plain deploy becomes a charged crash for every running
turn; a model call cut off stays unconfirmed). Two tabs sending at once: one queued, one 409, but both screened and
charged; the 409 message reads "A answer cannot be sent while the project is queued". Cookies deleted mid-turn: the turn
goes on and its video is kept; the page goes to sign-in at its next poll. 200 projects: about 970 database transactions
and 0.56 s per list poll (every 5 s). The pages' polling has no guard against requests piling up; the pool has no
connect timeout (read). The fixed default `SCREENING_PORT` 4790: a second worker on one machine cannot start.

**What held:** two workers at once: every turn run once, both did work. The screening service: bound to 127.0.0.1 only,
only POST `/screen` with the exact secret, refused with 403 before the body is read, the secret never logged. The agent's
process holds no database address, screening secret, Supabase, Stripe or ElevenLabs value. The worker holds no Stripe
key; the web server no Anthropic or ElevenLabs key. Both hold `DATABASE_URL`, `SCREENING_SECRET` and
`SUPABASE_SERVICE_ROLE_KEY`; the web server needs the service key on the Supabase store (signing links, uploading
references); `web/scripts/run.mjs` passes it to both even with the local store.

**Mutation (`tmp/v7-w2/`): 5 of 17 valid mutants killed.** Survivors that matter: V4 (the spending table shows provider
cost in dollars, no test notices); S5 and R3 (a refused message reported to the creator as "Sent" / send answers 200 for
a refusal: no web test sends a refusal); S2 (the 8,000-character message cap removed; lib/projects bounds nothing); R1
(the stop route without its same-origin check: req-tech-91 does not cover stop); V2 ("the team has been told" always
shown). Low value: S3, V3, V8, M1 to M3.

## A1. 4ef0cd5 + 7c6ab58: the web app's security surface (fork W1, handover `docs/handover/verify-day2-web-w1.md`)

Re-run by the parent: `web-verify7-surface` (3 FAULT fail, 15 pass), `web-verify7-pages` 6/6. Named tests, each alone:
req-prod-39 3/3, req-prod-40 1/1, req-prod-41 5/5, req-tech-91 5/5. Note: `tests/req-tech-91.spec.ts` rebuilds
`web/.next` in place; do not run it while another process serves the app.

**New faults, most serious first** (all in `tests/web-verify7-surface.spec.ts`, each fails now):
1. **FAULT (low): open redirect after sign-in.** `safeNext` turns `/.//evil.example` into `//evil.example`;
   `/auth/callback` with a valid `token_hash` then redirects to `http://evil.example/`. That path needs no PKCE
   verifier, so an attacker can use a link made for their own account. Through the sign-in page it is safe (the page and
   the route each clean `next`). Against REQ-PROD-38. Test: "/auth/callback sends the visitor to another site when next
   is "/.//host"".
2. **FAULT (low): unbounded bodies before any size check, without sign-in.** With no `content-length` (chunked), the
   Stripe webhook and sign-in routes read a whole 256 MB body before answering 413; `readJson`, the uploads and the
   new-project form read whole bodies the same way. Vercel's own request limit (about 4.5 MB, not evidenced here) would
   bound it; any other host would not. Test: "with no content-length (chunked)…".
3. **FAULT (low): internal paths shown to the creator.** A picture ffmpeg cannot decode is refused with ffmpeg's whole
   command line, including the server's `/tmp/vf-ref-*/in.png` paths. Against REQ-PROD-77. Test: "a picture ffmpeg
   cannot decode…".

**Risks (tests pass):** a token-hash link made for another account signs the visitor in as that account (login
forgery; it combines with fault 1). A user deleted from Supabase Auth keeps working until their token expires (up to an
hour). The session cookie is readable by page scripts (not HttpOnly; `@supabase/ssr`'s default), SameSite=Lax, and the
app sets no Secure flag (on HTTPS the host must). GET `/api/projects/:id` signs and counts a video link without an
origin check (a cross-site GET can make the server count links; it cannot read them). Email-limit enumeration, shown
against a model of Supabase's limit only: once the email limit is spent, reset answers 429 for a known email and 200 for
an unknown one, sign-up the reverse. One creator's 10 concurrent uploads of a 143 KB picture declaring 49 megapixels ran
6 decoders at once, about 220 MB each. **There is no Content-Security-Policy and no Strict-Transport-Security header
from the app.** A database outage makes app pages redirect to sign-in (looks like being signed out).

**What held:** every forged session token refused and none created an account row (subject swapped, `alg: none`, HS256
with the publishable key, unknown key id, validly signed with role anon or service_role, expired, a non-UUID subject).
Every other Origin refused on the routes that check it (missing, `null`, another site, trailing slash, upper case, a
localhost alias, Referer alone, Sec-Fetch-Site not same-origin). Wrong methods 405, wrong content types 415, malformed
JSON 400, declared bodies over 64 KB 413. Creator B could not re-make A's version, cite A's picture, or reach A's project
under another spelling of its id; A's link handed to B works (REQ-PROD-75 now allows it). Uploads: SVG, HTML, a PNG with
HTML appended and a GIF declaring 65535 x 65535 refused; six uploads racing for three places kept at most three. The
webhook gets the raw bytes (a signature over non-ASCII, CRLF and tabs verifies); live-mode and tampered notices refused.
Checkout and portal return addresses come from the server's settings only. Cross-site scripting: hostile text through
every field a page shows (title, messages, the agent's outputs including the plan's Markdown, refusals, the error and
sign-in pages' query strings): no script ran, no element injected (DOM asserted). Headers: `nosniff`, `X-Frame-Options:
DENY`, `Referrer-Policy: same-origin` on every response; personal answers `private, no-store`. No source maps built or
served; nothing outside the app served. A separate build with a marker for every `.env` name and app secret: no marker
anywhere outside `.next/cache`, no setting name in the browser's scripts, no absolute path. With the database refusing
the app's role, every API answer was a plain 500.

**Stand-in gap (REQ-PROD-38, 41, TECH-91):** `tests/helpers/auth-standin.ts` fakes token signing and checking, the
emailed links (expiry, single use), refresh and the rate limits. The app checks tokens by signature against the
published key, so its session checks are the same against the real service; but REQ-PROD-41's expiry, single use, same
answers and slowing are exactly what the stand-in fakes, and `web-supabase-remote` checks only sign-up with an existing
email (and accepts "Too many attempts" as a pass).

**Mutation (`tmp/v7-w1/`, a built copy with copied tests): 13 of 21 killed.** Survivors that matter: M3 (the check that
withholds any reply containing a secret switched off: no test notices), M17 (the database password alone dropped from
that check's list), M10, M11, M12 (the origin check removed from the references, stop and sign-out routes: only
SameSite=Lax stands behind them), M18 (the media route serving files as `text/html`). M6 equivalent apart from fault 1;
M8 and M9 hide each other.

## B2. e07c0b8: the command tool, the card watchdog, render slots, the in-page WebGL cap (fork B2, handover `docs/handover/verify-day2-web-b2.md`)

Re-run by the parent (each alone, card checked idle, host above 20 GB available): `host-verify7-gpu-watch` (3 FAULT
fail, 1 passes), `engine-verify7-gpu-cap` (1 FAULT fails, 2 pass), `host-verify6-gpu-watch` 6/6 (see the burst below).
Run by the fork, each alone, all passing: commands-verify6-container 12/12, commands-verify6-money 5/5 (one test
rewritten), render-verify6-blocks 3/3, render-verify7-slots 3/3, commands-verify7-record 1/1, the Implementer's
commands-fix-day2 29/29, commands-fix-day2-credits 1/1, host-fix-day2-gpu-watch 15/15, render-fix-day2 7/7,
engine-fix-day2-gpu-cap 7/7, commands-units 14/14, req-tech-79 7/7, req-prod-72 3/3, req-prod-58 21/21, req-tech-12
1/1, req-tech-41 14/14, req-tech-43 22/22, render-gpu-container 8/8; req-tech-42 6/7 (unchanged: library files of jose
and the Agent SDK match its scan; not keys).

| Day-2 fault | Now | Evidence |
|---|---|---|
| Watchdog 1 (medium) a burst spills past the container's limit | **reduced, not closed** | three fork runs: 1,042, 731 and 995 MiB of host memory beyond what the container counts (was 1.5 to 2.8 GB); the test's bound is 1 GB, so it fails about one run in three (the parent's run passed) |
| Watchdog 2 (medium) two jobs on one card kill each other | closed within one worker process | render slots: one render per card; it returns between two processes (new fault 2) |
| Watchdog 3 (low) fails open when it cannot list processes | closed | it now destroys; see the driver-stall risk |
| Commands 1 (medium) a container that cannot start is charged | closed | |
| Commands 2 (low) a read-only folder disables the tool, still charged | closed | the container is replaced |
| Commands 3 (low) a record cut inside a character is lost | closed | 3,000 random commands over the limit, Postgres' `octet_length` at most 4,096 |
| Commands 4 (low) a slow then refused charge runs unpaid | closed | |

**The disputed test (`commands-verify6-money`, slow then refused, expecting `credits` within 2 s): the Implementer is
right.** Its set-up built the session without the balance check (`canCover`), so the session cannot know the slow charge
will be refused; it stops the container within 1.5 s and ends `error` ("not confirmed in time"). The time bound the test
was about holds. Rewritten under a plain title (old title in a comment); it also asserts `credits` with the balance check
wired in, as production does.

**New faults, most serious first:**
1. **FAULT (medium): with several cards, the watchdog blames the wrong job.** It reads free memory and processes of all
   cards together: when a film fills a small card, an innocent job holding more memory on a large card with plenty free
   is killed and blamed (its customer pays); the film is untouched. Test: `host-verify7-gpu-watch`, "FAULT (medium): two
   cards…" (stand-in machine).
2. **FAULT (low): two worker processes on one machine.** Render slots and the watchdog are per process and nothing stops a
   second worker: process 1's innocent job is killed "not at fault" for process 2's film, and refunded (ViralFarm pays).
   Test: same file, "FAULT (low): two worker processes, one card…" (stand-in machine).
3. **FAULT (low): a free render on a host near its memory reserve.** A container using memory within its own limit gets
   every card container destroyed "not at fault", itself included, so its own render is refunded; each container's
   control group counts its own memory, so it could be attributed. Test: same file, "FAULT (low): on a host near its
   reserve…" (real card).
4. **FAULT (low): one line of film code gets round the in-page WebGL cap.** With a 768 MiB cap, 1,536 MiB made (the
   card's used memory rose about 2.1 GB) by any of five routes: replacing `getParameter`, poisoning `Map.prototype.get`
   or `Function.prototype.call`, `copyTexImage2D` (not wrapped), deleting textures still attached to framebuffers. Held:
   an iframe's window carries the guard too; WebGPU gives no adapter in this browser (a browser that did would be
   unbounded: RISK). Test: `engine-verify7-gpu-cap`.

**Requirements drift (owner):** the automatic render refund (`render_host_return`, a render stopped through no fault of
the film) is the alternative decision 72 rejected ("needs logic that decides what 'our fault' is"); REQ-PROD-58 says
nothing is returned except as REQ-PROD-61 and 64 (by hand) say. Faults 2 and 3 and the driver-stall risk are exactly
that logic misjudging.

**Risks (tests pass):** no fairness between creators: one creator's queued renders hold the card while another's waits
and is refused at its time limit (`render-verify7-slots`). A slow charge written after its container was stopped is paid
for a block in which nothing ran (at most one block; `commands-verify6-money`). Read, not run (it could hang the owner's
desktop card): a film that stalls the driver so `nvidia-smi` takes over 5 s gets every card container on the machine
destroyed "not at fault", every one refunded.

**Mutation (`tmp/v7-b2/`): 38 of 46 killed, plus G16 killed by the new card test.** Survivors that matter: L2
(`RENDER_GPU_DEVICES=all`, or local-gpu mode, lets two renders run on the card at once: no test notices); K2 (the
production factory built without the balance check); G17 ("at fault" not kept once set); R7 (a technical refusal not
turned into an error when the watchdog left notes); K1 (block 1 charged after the turn ended); G10 (the reading interval
untested). L4, R6 equivalent.

## C. 7c6ab58: stop, step, re-make, counting, the pool, alerts, the real database (fork C, handover `docs/handover/verify-day2-web-c.md`)

Re-run by the parent: `projects-verify7-stop-step-remake` (2 FAULT fail, 5 pass). Run by the fork, each alone, all
passing: on the owner's real project with `SUPABASE_REMOTE_TESTS=1`: supabase-remote 8/8, req-tech-90 17/17,
web-supabase-remote 3/3, `supabase-verify7-remote` 2/2; locally: projects-stop-step-remake 9/9, projects-media-usage
7/7, service-pool 5/5, db-verify7-pool 5/5, ops-verify7-scheduler-role 1/1, req-prod-63 2/2, req-prod-69 6/6,
req-tech-74 8/8, 75 5/5, 76 3/3, 62 11/11, 64 9/9, project-store 22/22, project-store-supabase 13/13, projects-db,
projects-fix5, projects-fixes, projects-media, projects-verify5-final-and-files 15/15 and the older projects-verify
files, the ops watch and scheduler files, req-prod-40 1/1, req-prod-75 1/1, runner-turns "abort" and "lease loss" on the
real Agent SDK (the run's credential ends at once on a stop).

| Day-2 fault | Now | Evidence |
|---|---|---|
| (low) a passing storage error destroys an intact paid final | closed | a read error other than "missing" checks the stored size and keeps the final; the Supabase store checks the length |
| (medium) nothing counts per creator what is sent or stored | closed as counting | each link handed out is a row in `project_media_links`; stored bytes come from `project_files`. Nothing is charged for either (REQ-TECH-80, owner) |
| `MEDIA_LINK_SECONDS` without a ceiling | closed | at most 900 s (901 refused) |
| No project deletion | **open** | REQ-PROD-78 not built; no `tests/req-prod-78`. `project_media_links` is append-only and points at projects: deletion will need a tombstone |
| The back end running as the owner | closed | below |

**New faults (in `tests/projects-verify7-stop-step-remake.spec.ts`, each fails now):**
1. **FAULT (low): re-making a version whose final is already rendered, paid and kept (not yet delivered) renders and
   charges it again** instead of delivering the kept final: "the customer never pays twice". The REQ-PROD-75 page offers
   that version. Mutant W6 (a re-make that also deletes the latest film's kept, paid final) survives every test. Test:
   "FAULT (low): remaking a version whose final is already rendered, paid and kept…".
2. **FAULT (low): `currentStep` returns an object or a function for tool names such as `__proto__`, `constructor`,
   `hasOwnProperty`** (its label table is a plain object); the page writes `{v.step}`, so the creator's page should
   break while that is the last tool (reasoned from the code; not run in a browser). Test: "FAULT (low): a tool name that
   is a property of every object…".

**Risks (tests pass):** medium and latent (no caller does it today): in `servicePool` one SQL text holding several
statements runs whatever follows an inner `commit` as the login, and `begin; …; commit` sent as one text leaves the
client believing a transaction is open, so the next statement runs as the login (on Supabase, the owner)
(`db-verify7-pool`). Low: the source scan that enforces the pool matches spellings only: an aliased import, `require()`,
`pg.native`, `Reflect.construct` or a dynamic import make a pool it misses, and it does not scan lib/ or `.cjs`/`.cts`
files; a wider search found none today. A link is counted once, but whoever holds it may fetch it any number of times
for up to 900 s: what is counted is less than what is sent. A stop just after the final render: the creator sees
"stopped" and no video (the real runner reports every aborted turn as failed; the README says otherwise); the paid final
stays kept and the next turn gets it back free. A project paused for credits cannot be stopped; it goes on by itself
once credits arrive. `currentStep` reads every entry of the running turn on every poll (600 entries, 57 MB: 54 ms and 66
MB read per poll, per open page). Read only: the pool connects to the pooler over TLS without checking the certificate
(`rejectUnauthorized: false`); lib/ops' `health()` and `jobHistory` read `ops_private`, which `service_role` cannot read
(no entry point calls them; the team's tools would need the owner login).

**Every back-end statement on the real database with limited rights: yes, for everything run.**
`supabase-verify7-remote` compares Postgres' per-role statement statistics before and after driving the built app and
the `--dry` worker through sign-in (the account row made), balance, a plan, a video and its link, a stop and a re-make:
645 statement calls on our tables in a 54 s window, all as `service_role`, none as `postgres` (a positive control sees an
owner read). Through the transaction pooler (port 6543), 120 statements under load all ran as `service_role` and plain
clients always saw role `none`. The scheduler: proved locally only (on the real project it would change real rows):
under a login that can do nothing itself, all 8 tasks succeed and an alert is delivered (`ops-verify7-scheduler-role`).
Alert delivery now reads `public.alerts` and `public.alert_delivery_attempts`; no grant changed, and `supabase-remote`
shows a creator reads neither table, nor `project_stop_requests`, `project_media_links` or the `render_request` column.
Switching delivery back to the private view is caught only by the new scheduler-role test.

**Earlier Verifier tests rewritten (new behaviour right; old titles in comments):** `projects-verify6-final` (the
storage-error test), `projects-verify6-links` (the counting test; the ceiling test now asserts 901 s refused, 900 s
signed). None kept failing.

**Mutation (`tmp/v7-c/`): 34 of 40 killed.** Survivor that matters: W6 (above). Low: R5 (the step label ignores the
turn's start), U3 (storage time counted from the file's creation, not the period's start), W9, W10. Equivalent: W5, D4.

**Remote clean-up:** 0 users, 0 creators, projects, links or stop requests; bucket `project-files` private and empty; no
trigger left disabled. No key, project reference or machine path written to a file.

## REQ-PROD-74 as corrected in 45f4337

Re-read after the Orchestrator's correction: "a message sent while the agent works is kept and handled, in order, when
the agent next stops; to change course at once the creator stops the work first" (proposed, not yet confirmed by Yesh).
The committed code does the opposite: lib/projects' `allowed()` refuses any message while the project is queued or
working (`not_allowed`, 409), and the page disables Send while the agent works; a second tab's message is screened and
charged, then refused (`web-verify7-runtime-load`, RISK "two tabs"). The named test `req-prod-74` asserts the code's
choice. Verdict: failing against the row as now worded (or the owner keeps the refusal and the row is changed).

## Verdict per row (the Status cells set in docs/RTM.md by this pass)

Stand-ins, for every web row: the named web tests run the built app against `tests/helpers/auth-standin.ts` (it signs
and checks tokens, sends the emailed links with their expiry and single use, links Google to the user with the same
email, and plays the rate limits) and `tests/helpers/stripe-standin.ts`. The app checks a session by its signature
against the published key, so session checks behave the same against the real service; `web-supabase-remote` (3/3 on the
real project) covers sign-up, sign-in, the account row, and creator B refused A's project and link on the real Auth and
database. It does not cover Google, the reset or confirmation links' expiry and single use, the "same answer" rule or
the slowing of repeated attempts.

| Row | Status | Why |
|---|---|---|
| REQ-PROD-38 | failing | open redirect through `/auth/callback` (`/.//host`); Google only through the stand-in |
| REQ-PROD-39 | passing | 3/3; its list still names two removed routes (`/api/media/file` answers 401 signed out in `web-verify7-surface`) |
| REQ-PROD-40 | passing | 1/1, rewritten to REQ-PROD-75's "whoever holds the link"; still asserts B can read, change, stop or link nothing of A's; covered on the real project by `web-supabase-remote` |
| REQ-PROD-41 | planned | the stand-in fakes exactly what the row is about (expiry, single use, same answers, slowing); the remote test does not cover it |
| REQ-PROD-58 | failing | the automatic render refund contradicts the row's words (decision 72); the named test proves the model-call half only |
| REQ-PROD-63 | passing | the storage-error fault closed; named test 2/2 |
| REQ-PROD-69 | failing | re-making a kept, paid, undelivered final charges it again |
| REQ-PROD-72 | passing | 3/3; all four command money faults closed |
| REQ-PROD-73 | passing | 3/3, every state; Auth stand-in only for sign-in |
| REQ-PROD-74 | failing | a message sent during work is refused, the row now says kept; `currentStep` can return an object |
| REQ-PROD-75 | failing | the page offers a re-make that charges a kept, paid final again; otherwise the test asserts the row |
| REQ-PROD-76 | failing | an overdue creator's Subscribe answers 500, not the portal; Stripe's hosted pages only through the stand-in |
| REQ-PROD-77 | failing | ffmpeg's command line and server paths shown; the resume sweep looks at the 50 oldest only; the "no cost" check is by field name (mutant V4) |
| REQ-PROD-78 | planned | not built; no test |
| REQ-MON-06 | planned | row to reword (no free tier, no gated feature); no fault |
| REQ-MON-07 | failing | one creator's Subscribe presses stall every creator's pages and Stripe's notices (medium); overdue answers 500 |
| REQ-MON-08 | failing | role faults closed; no notice signed by Stripe itself verified; "renewal out of scope" contradicts REQ-MON-12, 14 |
| REQ-MON-12 | passing | unchanged; Stripe's real test mode 4/4 |
| REQ-MON-13 | passing | unchanged; a completed pack only through the stand-in |
| REQ-MON-14 | failing | an ended plan still keeps its credits (owner to decide; test kept failing) |
| REQ-TECH-79 | passing | 7/7; the record fault closed (the named test does not assert the processor or disk limits or the lifetime; `commands-verify6-container` covers a fork bomb, a full disk and memory) |
| REQ-TECH-80 | planned | no named test; storage and transfer counted, nothing charged; the provider comparison not built |
| REQ-TECH-89 | planned | the Modal half uncommitted, not judged; on Docker: slots per process, several cards misjudged |
| REQ-TECH-90 | failing | no project deletion (REQ-PROD-78); counting closed |
| REQ-TECH-91 | passing | 5/5; every statement as `service_role` on the real project; secrets absent from every page, chunk and response; origin checks held in `web-verify7-surface` on every route (the named test covers three: mutants M10 to M12, M3 survive it) |
| REQ-TECH-92 | planned | first sign-in real and once under 24 requests; "the other method, same verified email" rests on the stand-in's own linking, unconfirmed (the row says so) |
| Unchanged: REQ-PROD-61 failing; REQ-TECH-42 failing; REQ-TECH-12, 41, 43, 64, 74, 75 passing (re-run) | | |

## Not checked

Google sign-in against the real provider; Supabase's own link expiry, rate limits and timing; Vercel's limits and headers;
a notice signed by Stripe itself; paying in a browser on Stripe's pages; the portal for overdue or incomplete plans;
Stripe's rate limits; live mode. A real model (the worker ran `--dry`); a real render or command container during a stop
or a SIGTERM; whether the Agent SDK process left by a SIGKILLed worker makes further charged calls; load against the
remote database; the scheduler on the real project. Hand-made driver calls, CUDA, a real driver stall, several real
cards, Modal; the burst against a real render; the Docker command tests against the command mutants; the web page with
an object as the step. The web, payments and worker fixes an Implementer is making now (uncommitted): this pass judged
the committed code and did not re-test those areas against the changing tree.

## State

Tests ran on a working tree that also held another Implementer's uncommitted Modal adapter (`lib/host/modal.ts`,
`select.ts`, one host-selection line in lib/commands and lib/render, `package.json`; Docker stays the default) and,
late in the pass, uncommitted fixes in web/, lib/payments and tools/worker. Containers at the end: `viralfarm-db-1` and
the old `magical_chebyshev`, as at the start; no image built or removed beyond the two rebuilt test images. No product
code, requirement or decision changed; nothing committed. `node tools/check-rtm.js` passes; `npx tsc --noEmit` shows no
error in this pass's tests.
