# The first real video: what happened and what it cost (2026-12-05)

The first end-to-end run of the product's machinery against real providers: tools/studio (real mode) from a clean
copy of commit 12b8896, Anthropic `claude-sonnet-5-5` for the agent and `claude-haiku-5-5` for screening, ElevenLabs
(free plan, voice "George", `eleven_multilingual_v2`), renderer `sandbox-gpu` (image `viralfarm-worker:gpu-test`, the
job container on this machine's RTX 2060) for both drafts and the final. Owner's limit USD 3.00 (studio
`STUDIO_SPEND_LIMIT_USD`), `AGENT_MAX_OUTPUT_TOKENS=16000`, `AGENT_MAX_TURNS=150`, `RENDER_BLOCK_SECONDS=60`,
`RENDER_USD_MICROS_PER_SECOND=300` (a placeholder, not Modal's price), voice priced at USD 0.0002 a character (the
Starter plan's rate; the key is a free plan). Settings: tools/studio/example.env, then tmp/studio/real.env (wins),
then .env (keys only). The idea: tmp/studio/first-idea.txt. Purpose: prove the machinery and measure the cost, not
make a good film; the agent was not coached and no product code was changed.

**Result: yes, a video came out.** 21.57 s, 1080x1920, 30 fps, H.264 with an AAC stereo 48 kHz audio track
(narration; mean level -26.8 dB, peak -5.5 dB), 11,375,960 bytes. Total provider cost **USD 0.803539**, of which
Anthropic USD 0.505539 and ElevenLabs 230 characters (USD 0.046 at the Starter rate); the rest is the renderer's
placeholder price. Wall time from the idea to the delivered video: 18 min 27 s. No turn failed, no alert, no crash.

Files (git-ignored): `tmp/first-video/first-video.mp4`, `plan.md`, `frames/`, `transcript.jsonl` (the agent's
session as stored), `team.json` (the team view), `studio.log`, `memwatch.log`.

## Timeline

| Time (UTC) | What |
|---|---|
| 00:41:47 | Studio started: database `viralfarm_studio_real` created and migrated; printed mode "REAL (spends money)", renderer sandbox-gpu, limit USD 3, spent 0. Test customer given 6000 credits |
| 00:42:27 | Message 1 sent: the idea verbatim, "plan first" |
| 00:42:30 | Screening (haiku, 3.1 s) allowed it; turn 1 claimed |
| 00:42:31-00:42:45 | Turn 1: ONE request (14.0 s) calling `show_plan`. Turn 1 wall time 18 s from sending |
| 00:43:03 | Message 2 sent (notes, full video): "Approved, go with Purrfecto Chunks. Please make the full video about 20 to 30 seconds long." Screening 2 s |
| 00:43:05-00:43:14 | Request (9 s), then `make_voice` (1.5 s): 20.94 s of narration, word timings |
| 00:43:15-00:45:28 | Request of 133 s that hit the 16,000 output-token cap; nothing kept (see "What went wrong") |
| 00:45:28-00:46:17 | Request (49 s): `write_file film/film.js` (9,051 bytes), `write_file film/words.json` |
| 00:46:19-00:49:19 | `render_draft` 1: 178.1 s running, 3 blocks; reports `subject_out_of_frame` at several beats |
| 00:49:19-00:49:25 | Request (5 s): `look_at_frames` on draft 1 at 1, 5, 9, 11, 13.6, 16.8 s (6 frames, about 1 s) |
| 00:49:25-00:49:51 | Request (26 s): `write_file film/film.js` (8,224 bytes) |
| 00:49:53-00:52:53 | `render_draft` 2: 178.7 s running, 3 blocks; still `subject_out_of_frame` reports |
| 00:52:56-01:00:48 | `render_final` (3 s request first): 466.4 s running, 8 blocks. The agent did not look at draft 2 |
| 01:00:48-01:00:53 | Request (5 s): `deliver_video` with a summary. Turn 2 ended 01:00:54 (17 min 51 s after sending) |
| 01:01:43 | Studio stopped with SIGTERM, cleanly; no job container left |

Counts: 12 requests to Anthropic (2 screening on haiku, 10 agent on sonnet), 1 voice request, 2 drafts, 1 final,
6 frames looked at by the agent (one `look_at_frames` call), 3 film-code saves (`film.js` twice, `words.json` once),
2 turns. No pause for credits (the balance never came near zero), so the pause-and-resume was not exercised.

## Every charge on the customer's balance

A credit covers USD 0.0005 of provider cost and sells for USD 0.001 (`CREDIT_COVERS_USD_MICROS=500`,
`CREDITS_PER_USD=1000`): credits charged = provider cost / USD 0.0005, so at the sale price the customer pays twice
the provider cost.

| Kind | Entries | Provider cost (USD) | Credits charged | At sale price (USD) |
|---|---|---|---|---|
| Agent model requests (sonnet) | 10 | 0.505232 | 1010.464 | 1.010 |
| Screening (haiku) | 2 | 0.000307 | 0.614 | 0.001 |
| Voice (230 characters billed; an upfront hold of 288 characters was returned in full) | 2 + 1 return | 0.046000 | 92.000 | 0.092 |
| Renderer (14 blocks of 60 s: 3 + 3 + 8) | 14 | 0.252000 | 504.000 | 0.504 |
| **Total** | | **0.803539** | **1607.078** | **1.607** |

The agent's requests by token kind (sonnet: input 2, 5-minute cache write 2.50, cache read 0.10, output 10 USD per
million tokens; every request's cost recomputed from its recorded usage matched the record to the micro-dollar):

| Model | Requests | Input | Cache write (5 min) | Cache read | Output | Cost |
|---|---|---|---|---|---|---|
| claude-sonnet-5-5 | 10 | 22 tok, USD 0.000044 | 64,566 tok, USD 0.161415 | 146,483 tok, USD 0.014648 | 32,912 tok, USD 0.329120 | USD 0.505232 |
| claude-haiku-5-5 (screening) | 2 | 2,034 tok, USD 0.000203 | 0 | 0 | 204 tok, USD 0.000102 | USD 0.000307 |

No 1-hour cache writes (`AGENT_PROMPT_CACHE_1H` unset). Per request (sonnet), USD: plan 0.0391; voice step 0.0170;
cut request 0.1644; film write 0.0740; draft-1 call 0.0220; look 0.0107; rewrite 0.0643; draft-2 call 0.0180;
final call 0.0086; delivery 0.0874.

**The studio's total against the database.** Studio spent total USD 0.803539, source "database"; `spend.json` says
the same (12 measured calls, 0 unmeasured, tools USD 0.298); the credit entries sum to the same; the two turns'
recorded costs (USD 0.039109 + 0.764123) plus screening (0.000307) give the same; the team view's `projectReport`
gives the same per kind. Balance after: 4392.922 credits = 6000 - 1607.078. All five agree.

**Alerts table:** empty. **Failed turns:** none. **Crash reports:** none.

**Renders.** Draft 1 178.1 s, draft 2 178.7 s, final 466.4 s running time for a 21.6 s film (about 8.3 s of
rendering per second of film for a draft and 21.6 s per second for the final). No other agent's container was seen
in `docker ps` during the run, so these timings are probably clean, but this was not proved. Host memory available
(sampled every 20 s): 28.4 GB before; lowest 19.7 GB during draft 1, 25.8 GB during draft 2, 26.1 GB during the final;
never near the 8 GB threshold, the watcher never acted. The card's memory reached 5,722 of 6,144 MiB at its peak.

## What the video shows (frames looked at by this agent)

Six frames spread evenly (1.8, 5.4, 9.0, 12.6, 16.2, 19.8 s), then four more (13.8, 15.0, 20.6, 21.3 s) to check
the delivery summary. A flat, low-polygon 3D street at dusk: an orange-and-green block building with blue windows,
a purple-to-orange sky, glowing yellow dots on the horizon. Bold one-word captions in white or yellow at the bottom
("CAT", "GOES", "ME", "THEY", "I", "PURRFECTO", "CHUNKS", "BECAUSE", "LONG"), and a counter at the top.
- 1.8 s: hook text across the top, "EVERYONE TURNS INTO A CAT AT NIGHT. EXCEPT ME."; a white stick-figure kid with
  arms out in the street; one small orange box-shaped cat beside him.
- 5.4 s: "CATS IN TOWN 19"; flat orange and black cat silhouettes crowd the camera, one cat with yellow eyes.
- 9.0 s: "CATS IN TOWN 581"; the stick kid surrounded by cats with glowing yellow eyes (the menace).
- 12.6 s and 13.8 s: "CATS IN TOWN 1000"; a motion-blurred black cat leaping at the camera; a wall of cats.
- 15.0 s and 16.2 s ("PURRFECTO", "CHUNKS"): cats fill the frame. No bag is visible.
- 19.8 s to 21.3 s: "CATS WHO LOVE ME 1000"; an empty street with the building and the sky. No kid, no bag.

It does resemble the idea in outline: a kid alone, a town filling with cats, eyes glowing, a pounce, the brand name
spoken and captioned, a "cats who love me" ending. It is crude: stick figure and flat cut-out cats, and the visual
jokes the idea asked for (the mayor's sash, the empty suit) were not visible at the sampled times. The agent's
delivery summary says the kid "pulls out the glowing orange Purrfecto Chunks bag" and the video "ends on a big bag
with the tagline": in ten frames, including both frames on the brand words and three in the last two seconds, there
is no bag.

## What went wrong (none of it stopped the run)

1. **A request cut at the output cap, paid and wasted.** The first film-writing request (00:43:15, 133 s) produced
   16,000 output tokens, all of it thinking (shown as empty thinking blocks in the transcript), and was cut by
   `AGENT_MAX_OUTPUT_TOKENS`. The Agent SDK then sent "Output token limit hit. Resume directly — no apology, no recap
   of what you were doing. Pick up mid-thought if that is where the cut happened. Break remaining work into smaller
   pieces." The next request wrote the file. The cut request cost USD 0.1644: a third of all model spend, charged to
   the customer (328.7 credits), with nothing kept.
2. **The prompt cache expired during the final render.** The final ran 7 min 52 s, past the 5-minute cache; the
   delivery request read 0 cached tokens and re-wrote 32,767 (USD 0.0819 of its 0.0874). With a cache read it would
   have cost about USD 0.009. The draft gaps (3 min) stayed within the cache.
3. **The delivery summary describes the plan, not the film** (above), and says the 21.6 s film is "a bit shorter
   than the 20–30 s you asked for", though it is inside that range.
4. **The agent did not look at draft 2 or the final** before delivering; the renderer's `subject_out_of_frame`
   reports (the mayor at 4.8 s, the kid at 8.2 s, the mayor 2 % in frame at 10.4 s, among others) stayed in the
   final. The agent mentioned them honestly in its summary.
5. **The plan shown to the customer names a real brand**: "MEOWMIX DELUXE... no, "PURRFECTO CHUNKS"".
6. Smaller: the plan proposed about 40 s and the film is 21.6 s (the customer asked for 20 to 30 s, so this is
   correct); most gags of the plan were cut (the agent listed which); the agent's look tool result quotes an
   internal scratch path of the SDK's (`/tmp/claude-resume-<id>/.claude/...`) into the session record.

## Product faults observed (not fixed)

- **F-A (medium, money): a customer pays for a request cut at `AGENT_MAX_OUTPUT_TOKENS` whose output is discarded.**
  Here USD 0.16 of USD 0.51 of model spend. With a 16,000 cap and a thinking model writing a whole film in one
  `write_file`, it is likely to recur on longer films. Whether this is a fault of the product (the cap, the
  instructions that ask for the film in one file, or the charge) or an accepted cost is the owner's decision.
- **F-B (low, money): long renders expire the 5-minute prompt cache**, so the request after every render longer than
  5 minutes re-writes the whole context (here USD 0.08; it grows with the context). `AGENT_PROMPT_CACHE_1H` exists
  but is off; whether it pays depends on the 1-hour write price (USD 4 per million against 2.50) and how many long
  renders a project has.
- **F-C (medium, quality/trust): the delivery summary claimed content not in the video** (the bag, the ending on the
  bag), and the final was delivered without the agent looking at it. A customer reading the summary is told
  something untrue. Nothing in the loop checks a summary against the film.
- **F-D (low): a real trademark in a customer-facing plan** ("MEOWMIX DELUXE", close to Meow Mix), though the idea
  asked for a fake brand.
- Not faults, noted: the voice's upfront hold (288 characters) and its reconcile to 230 worked and were returned in
  the same second; no `voice_unconfirmed` alert; the studio's limit, the file and the database agreed throughout.

## Estimate: one 60-second video at these prices (an ESTIMATE, not a measurement)

Assumptions: the same model, the same settings and prices (the renderer's price is still a placeholder of USD
0.018 a block, not Modal's); the same shape of work (one plan, one voice take, two drafts, one final, one look);
rendering time grows in proportion to film length (8.3 s a second for a draft, 21.6 s a second for the final, on
this machine's card); narration at about 11 characters a second; model output about twice this run's useful output
(a longer film file and more revisions), plus one cut request, and the cache re-written after each render longer
than 5 minutes.

| Part | Estimate | Provider cost (USD) |
|---|---|---|
| Voice | about 660 characters | 0.13 |
| Renderer | 2 drafts of about 500 s (9 blocks each) + a final of about 1,300 s (22 blocks) = 40 blocks | 0.72 |
| Model (sonnet) | about 35,000 useful output tokens (0.35), a cut request (0.16), cache writes and reads incl. 3 expiries at about 50,000 tokens (0.35) | 0.85 |
| Screening | 2 to 3 checks | 0.001 |
| **Total** | | **about 1.70 (range 1.30 to 2.30)** |

To the customer: about 3,400 credits (range 2,600 to 4,600), about USD 3.40 at the current sale price of USD 0.001 a
credit. Wall time about 45 minutes on this machine, most of it the final (about 22 minutes, inside the 30-minute
`RENDER_TIMEOUT_MS` but not by much). With Modal's real price the renderer line will change; with a slower card
the final could pass the time limit.

## Precautions followed

`AGENT_MAX_OUTPUT_TOKENS` set; `sandbox-gpu` for both drafts and the final with the current image; the studio's
start line checked (real mode, limit 3); host memory sampled every 20 s with an automatic `docker rm -f` below
8,000 MB (never triggered); stopped with SIGTERM, no job container left (`docker ps -a --filter name=vf-job-`
empty); the studio's log kept in a file; spending stayed far under the USD 2.50 stop. The run used a separate git
worktree, removed at the end. Keys: the studio's data folder, its log, the run's files, this note and the handover
file were searched for both key values without printing them: no match.
