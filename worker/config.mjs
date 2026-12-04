// The render pipeline's config constants (REQUIREMENTS.md section 5.1), each read from the environment
// variable of the same name, with a default. Read on every call, so a test or a job can set them.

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
  // REQ-TECH-33: how many sampled frames of each segment (the last, then evenly back) are drawn again by a
  // fresh page and compared, on top of every keyframe-grid frame and the frame after the segment, which are
  // always checked (worker/render.mjs, checkedFrames).
  TIME_CHECK_FRAMES: 1,
  // REQ-TECH-40, the guard on declared cuts (worker/cuts.mjs): at a shot the film declares a cut, the
  // picture's change (mean absolute difference of 54 x 96 block brightnesses, 0 to 255) must be at least
  // CUT_MIN_CHANGE and at least CUT_RATIO times the change into the frames just before and after. Calibrated
  // on three films only (the sample's cut: 74 against at most 25 around it, 35 at the draft rate; a static
  // shot: 0.5; the sample's motion-blur switch, which is not a cut: 36 against 20).
  CUT_MIN_CHANGE: 8,
  CUT_RATIO: 1.5,
};

/** The config constants, from the environment where set. Throws on a value that is not a number. */
export function config() {
  const out = {};
  for (const [name, dflt] of Object.entries(DEFAULTS)) {
    const raw = process.env[name];
    if (raw === undefined || raw.trim() === '') { out[name] = dflt; continue; }
    const n = Number(raw);
    if (!Number.isFinite(n) || n < 0) throw new Error(`config: ${name} must be a non-negative number, not "${raw}"`);
    out[name] = n;
  }
  if (!(out.DRAFT_SCALE > 0 && out.DRAFT_SCALE <= 1)) throw new Error(`config: DRAFT_SCALE must be in (0, 1], not ${out.DRAFT_SCALE}`);
  if (!(out.CUT_RATIO >= 1)) throw new Error(`config: CUT_RATIO must be at least 1, not ${out.CUT_RATIO}`);
  for (const k of ['DRAFT_FPS', 'FINAL_FPS', 'ENCODE_THREADS', 'TIME_CHECK_FRAMES']) {
    if (!Number.isInteger(out[k]) || out[k] < 1) throw new Error(`config: ${k} must be a whole number of at least 1, not ${out[k]}`);
  }
  if (out.MIN_VIDEO_SECONDS > out.MAX_VIDEO_SECONDS) throw new Error('config: MIN_VIDEO_SECONDS is above MAX_VIDEO_SECONDS');
  return out;
}

export const CONFIG_NAMES = Object.keys(DEFAULTS);
