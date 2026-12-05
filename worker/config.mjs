// The render pipeline's config constants (REQUIREMENTS.md section 5.1), each read from the environment
// variable of the same name, with a default. Read on every call, so a test or a job can set them.

// Settings that are words, not numbers: each with its allowed values.
const CHOICES = {
  // REQ-TECH-35 / 31, decision 42 (for Yesh and Jack): how the voice's start meets AAC's 1,024 priming samples.
  //   trim-priming-silent-start  no edit list; the audio advanced by the priming: every sample from 21.3 ms on is
  //                              on time for ffmpeg-based decoders, the first 21.3 ms are not heard (as built)
  //   late-21ms                  no edit list; nothing advanced: nothing is lost, the whole voice is 21.3 ms late
  //   edit-list                  the audio's priming trimmed by an edit list (and the pictures' delay by one): on
  //                              time and nothing lost where edit lists are honoured; the file then has edit
  //                              lists, which Instagram's and YouTube's upload guidance asks not to have
  AUDIO_START: ['trim-priming-silent-start', 'late-21ms', 'edit-list'],
  // REQ-TECH-33: how a render proves its frames depend only on their time (worker/README.md, "What each check
  // proves"). The checks are there to catch an agent's accidental mistakes (state kept between frames, unseeded
  // random numbers, stepped physics), not a film written to cheat (Yesh, 2026-12-04: render time matters more):
  //   sampled  (default) every keyframe-grid frame drawn first by its own fresh page, as before; and one more fresh
  //            page draws the frame after the segment, the segment's last frame, TIME_CHECK_SAMPLES - 2 frames at
  //            random (from the render's recorded seed) and its first frame, latest first, each compared exactly
  //            with the run's own frame
  //   full     the stride redraw: every frame of the segment drawn again (TIME_CHECK_STRIDE pages, latest first),
  //            plus TIME_CHECK_FRAMES sampled and TIME_CHECK_RANDOM random frames each by its own fresh page
  TIME_CHECK_MODE: ['sampled', 'full'],
};

const DEFAULTS = {
  // REQ-TECH-39: a draft is drawn at this share of 1080 x 1920 and this frame rate. Proposed values.
  DRAFT_SCALE: 0.5,
  DRAFT_FPS: 15,
  // REQ-TECH-40: how far a beat's first frame may be from its narration's start. 100 until measured.
  SYNC_TOLERANCE_MS: 100,
  // REQ-TECH-37: how long the page may take to become ready (short: building a film takes seconds), and
  // how long one frame may take to draw and capture (generous: software drawing measured 6 to 16 s for a
  // heavy full-size frame on 2 to 4 cores, docs/research/render-benchmark-2026-12-04.md).
  PAGE_READY_TIMEOUT: 60_000,
  FRAME_TIMEOUT: 180_000,
  // REQ-TECH-31: the final video's length bounds, with the same names and defaults as lib/agent/timeline.ts
  // (15 and 90 s: proposed, not decided). docs/evidence/platform-upload-limits.md: YouTube Shorts "up to three
  // minutes in length"; Instagram Reels "15 mins maximum, 3 seconds minimum"; TikTok's API "10 minutes"
  // (the per-account maximum is known only at run time); Ayrshare's TikTok and Instagram minimum 3 seconds.
  // 15 to 90 s is inside all of them.
  MIN_VIDEO_SECONDS: 15,
  MAX_VIDEO_SECONDS: 90,
  // The final film's frame rate (REQ-TECH-31).
  FINAL_FPS: 30,
  // The encoder (not named in the requirements; see worker/README.md). A constant quantiser and a fixed
  // thread count make the encode of a chunk independent of the chunks around it and of the machine's
  // core count, so chunks joined decode exactly like the film encoded in one piece (REQ-TECH-34).
  ENCODE_QP: 23,
  ENCODE_THREADS: 4,
  // REQ-TECH-95, decision 119: the final's video bitrate is capped at this many kilobits per second (6000 for now; to
  // be raised to about 8000 on Supabase's paid plan), with a buffer of the same size (one second at the cap). After
  // the join, the final's pictures are encoded once more at constant quality (-crf ENCODE_QP) under the cap (-maxrate,
  // -bufsize: docs/evidence/production-choices.md 4.2); the segments and their join are as before (worker/README.md).
  // 0: no cap (the joined pictures are kept as they are). A draft is never capped.
  FINAL_MAX_VIDEO_KBPS: 6000,
  // REQ-TECH-33, TIME_CHECK_MODE full (worker/render.mjs, "What each check proves" in worker/README.md). Drawn
  // again, each by a page in a new browser context, and compared pixel for pixel with the run: every keyframe-grid
  // frame and the frame after the segment (always), TIME_CHECK_FRAMES sampled frames (the last, then evenly back), and
  // TIME_CHECK_RANDOM frames picked at random between grid points (the seed, drawn fresh for every render, is
  // recorded). And the order pass: every frame of the segment drawn again at the run's own size, in
  // TIME_CHECK_STRIDE fresh pages (page r draws the frames r, r + stride, ... of the segment, latest first), and
  // compared with the run's own frames. A two-sided history reaching fewer than TIME_CHECK_STRIDE frames is
  // caught every time, unless the film recognises the order pass itself (an attack, out of scope; README); one
  // reaching further is caught only by the fresh draws above. In sampled mode only the grid and tail frames of
  // this list are drawn, and TIME_CHECK_SAMPLES (below) takes the place of the rest.
  TIME_CHECK_FRAMES: 1,
  TIME_CHECK_RANDOM: 2,
  TIME_CHECK_STRIDE: 4,
  // The sampled mode's frames per segment, the first and last included (at least 2). Each costs one drawing at the
  // segment's own size; 6 is a tenth of a 60-frame final chunk, a fifth of a 30-frame draft chunk. An accident that
  // carries state shows on every frame after the first one drawn, so one frame catches it; 4 random frames also
  // catch one that shows on only a share of the segment, with a probability that grows with that share (a third of a
  // 60-frame chunk: 82 %; worker/README.md).
  TIME_CHECK_SAMPLES: 6,
  // REQ-TECH-39: a draft also draws DRAFT_MATCH_FRAMES of its frames (one at random in each of that many equal
  // parts of the segment) at full size in one fresh context, and compares each with the draft's at the scale of
  // 54 x 96 blocks: the mean block difference must not exceed DRAFT_MATCH_MAX, and the mean over any 3 x 3 blocks
  // (60 x 60 px at full size) DRAFT_MATCH_LOCAL_MAX (both 0 to 255, at a scale of 0.5; they grow as 0.5 / scale
  // below it). Calibrated on the sample: mean 0.47 to 1.4, local up to 9 (0.5); local up to 20 (0.25); a film that
  // changes its picture with the drawing size: mean 4+; a 0.35 m box moved: local 113.
  DRAFT_MATCH_MAX: 3,
  DRAFT_MATCH_LOCAL_MAX: 30,
  DRAFT_MATCH_FRAMES: 4,
  // REQ-TECH-32: the smallest frame a scale may give (its width, pixels); smaller is refused before a browser starts.
  MIN_FRAME_WIDTH: 64,
  // REQ-TECH-40, the cut guard (worker/cuts.mjs). The picture's change into a frame is the mean absolute
  // difference of 54 x 96 block brightnesses (0 to 255). At a declared cut it must be at least CUT_RATIO times the
  // change into the frames just before and after (no fixed size: the Verifier's calibration on eight films,
  // docs/verification/render-host-agent-phase2-2026-12-04.md, N10: honest cuts 2.1 to 126 times, no false cut
  // at 1.5), and above CUT_NOISE_FLOOR, which is the engine's grain between two identical pictures (0.2 to
  // 0.5), not a size of cut. A shot declared "continuous" must have no hidden cut within CONTINUOUS_WINDOW
  // seconds of its start: no frame whose change is CONTINUOUS_CUT_RATIO times its neighbours' (3, above the
  // sample's motion-blur switch at 1.8, below the hidden cuts measured, 60 and more).
  CUT_RATIO: 1.5,
  CUT_NOISE_FLOOR: 1,
  CONTINUOUS_CUT_RATIO: 3,
  CONTINUOUS_WINDOW: 1,
};

/** The config constants, from the environment where set. Throws on a value that is not a number. */
export function config() {
  // settings that no longer exist: set, they would be a check someone believes is running
  for (const gone of ['TIME_CHECK_ORDER_SCALE', 'TIME_CHECK_FULL']) {
    if ((process.env[gone] || '').trim()) throw new Error(`config: ${gone} is no longer a setting: the order pass is always at the segment's own size (TIME_CHECK_STRIDE), and it runs when TIME_CHECK_MODE is full (worker/README.md)`);
  }
  const out = {};
  for (const [name, allowed] of Object.entries(CHOICES)) {
    const raw = (process.env[name] || '').trim();
    if (raw && !allowed.includes(raw)) throw new Error(`config: ${name} must be one of ${allowed.join(', ')}, not "${raw}"`);
    out[name] = raw || allowed[0];
  }
  for (const [name, dflt] of Object.entries(DEFAULTS)) {
    const raw = process.env[name];
    if (raw === undefined || raw.trim() === '') { out[name] = dflt; continue; }
    const n = Number(raw);
    if (!Number.isFinite(n) || n < 0) throw new Error(`config: ${name} must be a non-negative number, not "${raw}"`);
    out[name] = n;
  }
  if (!(out.DRAFT_SCALE > 0 && out.DRAFT_SCALE <= 1)) throw new Error(`config: DRAFT_SCALE must be in (0, 1], not ${out.DRAFT_SCALE}`);
  if (!(out.CUT_RATIO >= 1) || !(out.CONTINUOUS_CUT_RATIO >= 1)) throw new Error('config: CUT_RATIO and CONTINUOUS_CUT_RATIO must be at least 1');
  if (!Number.isInteger(out.FINAL_MAX_VIDEO_KBPS) || (out.FINAL_MAX_VIDEO_KBPS !== 0 && out.FINAL_MAX_VIDEO_KBPS < 100)) throw new Error(`config: FINAL_MAX_VIDEO_KBPS must be 0 (no cap) or a whole number of kilobits per second of at least 100, not ${out.FINAL_MAX_VIDEO_KBPS}`);
  for (const k of ['DRAFT_FPS', 'FINAL_FPS', 'ENCODE_THREADS', 'TIME_CHECK_FRAMES', 'TIME_CHECK_STRIDE', 'DRAFT_MATCH_FRAMES']) {
    if (!Number.isInteger(out[k]) || out[k] < 1) throw new Error(`config: ${k} must be a whole number of at least 1, not ${out[k]}`);
  }
  if (!Number.isInteger(out.TIME_CHECK_SAMPLES) || out.TIME_CHECK_SAMPLES < 2) throw new Error(`config: TIME_CHECK_SAMPLES must be a whole number of at least 2 (the first and the last frame), not ${out.TIME_CHECK_SAMPLES}`);
  if (out.MIN_VIDEO_SECONDS > out.MAX_VIDEO_SECONDS) throw new Error('config: MIN_VIDEO_SECONDS is above MAX_VIDEO_SECONDS');
  return out;
}

export const CONFIG_NAMES = [...Object.keys(CHOICES), ...Object.keys(DEFAULTS)];
