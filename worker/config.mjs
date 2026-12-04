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
  // REQ-TECH-31: the final video's length bounds. NOT DECIDED: placeholders for tests only. The platforms'
  // upload limits must be checked against an evidence file before these are relied on.
  MIN_VIDEO_SECONDS: 1,
  MAX_VIDEO_SECONDS: 180,
  // The final film's frame rate (REQ-TECH-31).
  FINAL_FPS: 30,
  // The encoder (not named in the requirements; see worker/README.md). A constant quantiser and a fixed
  // thread count make the encode of a chunk independent of the chunks around it and of the machine's
  // core count, so chunks joined decode exactly like the film encoded in one piece (REQ-TECH-34).
  ENCODE_QP: 23,
  ENCODE_THREADS: 4,
  // REQ-TECH-33: how many frames of each segment are drawn again by a fresh browser and compared.
  TIME_CHECK_FRAMES: 2,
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
  for (const k of ['DRAFT_FPS', 'FINAL_FPS', 'ENCODE_THREADS', 'TIME_CHECK_FRAMES']) {
    if (!Number.isInteger(out[k]) || out[k] < 1) throw new Error(`config: ${k} must be a whole number of at least 1, not ${out[k]}`);
  }
  if (out.MIN_VIDEO_SECONDS > out.MAX_VIDEO_SECONDS) throw new Error('config: MIN_VIDEO_SECONDS is above MAX_VIDEO_SECONDS');
  return out;
}

export const CONFIG_NAMES = Object.keys(DEFAULTS);
