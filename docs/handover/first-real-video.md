# Handover: the first real video (2026-12-05)

Agent running the first real video through tools/studio (real Anthropic, free-plan ElevenLabs, limit USD 3.00,
model claude-sonnet-5-5, idea in tmp/studio/first-idea.txt). Report goes to
docs/research/first-real-video-2026-12-05.md. Nothing committed.

## Setup
- Clean copy of HEAD (12b8896): `git worktree add --detach tmp/video-run HEAD`, node_modules symlinked from the main tree.
- Studio started from tmp/video-run with env files from the main tree: tools/studio/example.env, then
  tmp/studio/real.env (wins over example.env: Node's later --env-file wins, checked), then .env (holds only the four
  keys; no setting overlaps).
- STUDIO_DATA_DIR is given on the command line as the main tree's tmp/studio-real (absolute), so the data survives the
  worktree's removal. Database: viralfarm_studio_real (did not exist before; the studio creates it).
- Studio log: tmp/first-video/studio.log. Memory watch log: tmp/first-video/memwatch.log.

## How to stop it
- Studio: `kill -TERM <pid>` (pid below) — never -9 mid-render. Then `docker ps --filter name=vf-job-` and
  `docker rm -f` any left.
- Memory watcher: `kill <pid>` (pid below).
- Then `git worktree remove tmp/video-run` (from the main tree).

## State (updated after every step)
- Step 0: reading done.
- 00:41Z worktree tmp/video-run created (detached 12b8896), node_modules symlinked (shows as untracked there: remove
  the symlink before `git worktree remove`, or the remove needs --force).
- 00:41Z memory watcher started: tmp/first-video/memwatch.sh, pid 3756412 (parent shell 3756409). Log
  tmp/first-video/memwatch.log.
- 00:41Z studio started by tmp/first-video/start-studio.sh, port 4787. Node pid 3756524 (tsx 3756513, npm 3756500).
  Printed: mode "REAL (spends money)", renderer sandbox-gpu, spendLimitUsd 3, spentUsd 0. Database
  viralfarm_studio_real created and migrated. Customer 361d2c97-757c-4e15-a0bd-dc2ee9931d06 given 6000 credits at
  first start (all the limit buys: 1 credit covers USD 0.0005 of provider cost, sells for USD 0.001). Add-credits
  headroom is 0, so no manual top-up was needed or possible.
- 00:42Z project 4fb07808-aafb-4b43-9634-f5034e063878 created ("First real video: the cat town").
- 00:42:27Z sent message 1: the idea text verbatim, kind idea, wants intermediate (plan first). Screening (haiku)
  USD 0.000165, 3.1 s. Turn 40849e81: ONE sonnet request (14 s, USD 0.039109), outcome intermediate at 00:42:45Z.
  Plan: "Nobody Told Me About Nights in Mewton", about 40 s vertical, 7 beats, fake brand "Purrfecto Chunks"
  (the plan text literally shows "MEOWMIX DELUXE... no," — a real brand name left in the plan). Saved in
  tmp/first-video/view-after-plan.json. Spent so far (studio): USD 0.039274; balance 5921.45 credits.
- 00:43:03Z sent message 2 (kind notes, wants video): "Approved, go with Purrfecto Chunks. Please make the full
  video about 20 to 30 seconds long." Queued. Waiting through voice, drafts, looks, final.
  Helpers: tmp/first-video/poll.sh (one-line status), tmp/first-video/wait.sh (exits when not working or spend >= 2.50).
- Turn 81a06cc1: 00:43:14Z make_voice (230 characters billed, USD 0.046; upfront hold of 288 returned); 00:43:15 to
  00:45:28 one long sonnet request (USD 0.164) writing film/film.js (saved 00:46:16), words.json 00:46:17;
  00:46:19Z DRAFT render 04a42b74 started, sandbox-gpu, container vf-job-render-04a42b74-ad9d15a3, block 1 charged.
  Spent (studio) USD 0.3807 at 00:46:21; host MemAvailable 22278 MB. No alerts yet.
- 00:49:19Z draft 04a42b74 done: 178 s running, 3 blocks, 108 credits. Lowest MemAvailable during it 19680 MB.
  Container gone. Spent USD 0.4167. Turn still running (agent looking / revising).
- 00:49:51Z film.js rewritten (version 4); 00:49:53Z DRAFT 2 render 7ea80410 started; done 00:52:53Z (178.7 s,
  3 blocks, 108 credits).
- 00:52:56Z FINAL render 55f3c78a started, container vf-job-render-55f3c78a-745273c0. Spent USD 0.5902.
- Transcript readable with: `docker exec viralfarm-db-1 psql -U viralfarm -d viralfarm_studio_real -Atc "select
  entry::text from project_session_entries order by seq" | python3 tmp/first-video/tools.py 400`. Seen so far:
  the 00:43-00:45 request hit the 16000 output-token cap (all thinking, nothing kept; the SDK said "Output token
  limit hit. Resume directly"); look_at_frames called once (6 frames of draft 1); draft reports were
  subject_out_of_frame; no look at draft 2 before the final.
- 01:00:48Z final 55f3c78a done: 466.4 s running, 8 blocks, 288 credits. 01:00:54Z turn ended, outcome VIDEO
  (code version 4). Status awaiting_input. Spent (studio, source database) USD 0.803539; balance 4392.92 credits.
- 01:01Z video copied: tmp/first-video/first-video.mp4 (11,375,960 bytes, 1080x1920, 30 fps, 21.57 s, AAC stereo
  48 kHz, mean -26.8 dB). Plan: tmp/first-video/plan.md. Frames: tmp/first-video/frames/ (6 + 2 extra). Team view,
  summary, final view, transcript saved in tmp/first-video/.
- 01:01:43Z studio stopped with SIGTERM (clean "studio.stopping"); no vf-job- container left; memory watcher
  stopped (61 samples, lowest 19680 MB, never acted); worktree removed. NOTHING IS RUNNING.
- Key check done: both key values searched (loaded into shell variables, never printed) in tmp/studio-real,
  tmp/first-video, this file, the research note, and a data-only dump of viralfarm_studio_real: 0 matches.
- Research note written: docs/research/first-real-video-2026-12-05.md. DONE. Only db container running.
- Traps for a next session: the database viralfarm_studio_real and tmp/studio-real hold this run (spend.json counts
  USD 0.803539 against the USD 3 limit; a restart of the studio with real.env continues from there, USD 2.20 left).
  The main tree's HEAD moved to b442394 during the run (another agent's commit); this run used 12b8896.
