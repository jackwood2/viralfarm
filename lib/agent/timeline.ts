// The timeline (REQ-TECH-54): a list of beats. Model output that is not a valid timeline is
// rejected and never shown to the creator or passed on, so the only way out of here is a typed
// Timeline or a list of plain-English reasons.
import { z } from 'zod';

export const BEAT_TYPES = ['hook', 'body', 'cta'] as const;
export type BeatType = (typeof BEAT_TYPES)[number];
export interface Beat {
  type: BeatType;
  text: string;
  seconds: number;
}
export type Timeline = Beat[];

export interface TimelineBounds {
  minSeconds: number;
  maxSeconds: number;
}

/** PLACEHOLDERS, not decided: set MIN_VIDEO_SECONDS and MAX_VIDEO_SECONDS in the environment. */
const PLACEHOLDER_MIN_VIDEO_SECONDS = 15;
const PLACEHOLDER_MAX_VIDEO_SECONDS = 90;

export function loadTimelineBounds(env: Record<string, string | undefined> = process.env): TimelineBounds {
  const read = (name: string, fallback: number) => {
    const raw = env[name];
    if (raw === undefined || raw === '') return fallback;
    const n = Number(raw);
    if (!Number.isFinite(n) || n <= 0) throw new Error(`${name} must be a positive number of seconds, got "${raw}"`);
    return n;
  };
  const b = {
    minSeconds: read('MIN_VIDEO_SECONDS', PLACEHOLDER_MIN_VIDEO_SECONDS),
    maxSeconds: read('MAX_VIDEO_SECONDS', PLACEHOLDER_MAX_VIDEO_SECONDS),
  };
  if (b.minSeconds > b.maxSeconds) throw new Error('MIN_VIDEO_SECONDS is more than MAX_VIDEO_SECONDS');
  return b;
}

const beatSchema = z.object({
  type: z.enum(BEAT_TYPES),
  text: z.string().refine((s) => s.trim().length > 0),
  seconds: z.number().finite().positive(),
});

const MICRO = 1_000_000;
/** Seconds as whole microseconds (Infinity stays Infinity, so an absurd length is still out of bounds). */
const micros = (seconds: number) => Math.round(seconds * MICRO);

export type TimelineCheck = { valid: true; timeline: Timeline } | { valid: false; reasons: string[] };

export function validateTimeline(input: unknown, bounds: TimelineBounds = loadTimelineBounds()): TimelineCheck {
  if (!Array.isArray(input)) return { valid: false, reasons: ['The timeline is not a list of beats.'] };
  if (input.length === 0) return { valid: false, reasons: ['The timeline has no beats.'] };

  const reasons: string[] = [];
  const beats: Beat[] = [];
  input.forEach((raw, i) => {
    const n = i + 1;
    const r = beatSchema.safeParse(raw);
    if (r.success) {
      beats.push(r.data);
      return;
    }
    for (const issue of r.error.issues) {
      const field = issue.path[0];
      if (field === 'type') {
        const got = typeof raw === 'object' && raw !== null ? (raw as { type?: unknown }).type : undefined;
        reasons.push(`Beat ${n} has a type of ${JSON.stringify(got) ?? 'nothing'}; it must be one of hook, body or cta.`);
      } else if (field === 'text') reasons.push(`Beat ${n} has no narration text.`);
      else if (field === 'seconds') reasons.push(`Beat ${n} needs a length in seconds that is a number above zero.`);
      else reasons.push(`Beat ${n} is not a beat with a type, text and length in seconds.`);
    }
  });
  if (reasons.length) return { valid: false, reasons };

  const count = (t: BeatType) => beats.filter((b) => b.type === t).length;
  const hooks = count('hook'), bodies = count('body'), ctas = count('cta');
  if (hooks === 0) reasons.push('The timeline has no hook beat.');
  else if (hooks > 1) reasons.push(`The timeline has ${hooks} hook beats; it must have exactly one.`);
  else if (beats[0].type !== 'hook') reasons.push('The hook beat must come first.');
  if (ctas === 0) reasons.push('The timeline has no cta beat.');
  else if (ctas > 1) reasons.push(`The timeline has ${ctas} cta beats; it must have exactly one.`);
  else if (beats[beats.length - 1].type !== 'cta') reasons.push('The cta beat must come last.');
  if (bodies === 0) reasons.push('The timeline has no body beat.');

  // in whole microseconds (each length rounded to the nearest one), so lengths that add up to exactly a bound are
  // never refused by floating-point error: 0.1 + 59.7 + 0.2 is 60.00000000000001 as floats (phase-3 P6)
  const total = beats.reduce((s, b) => s + micros(b.seconds), 0);
  const shown = `${total / MICRO}`;
  if (total < micros(bounds.minSeconds)) reasons.push(`The timeline runs ${shown} seconds, shorter than the ${bounds.minSeconds} second minimum.`);
  if (total > micros(bounds.maxSeconds)) reasons.push(`The timeline runs ${shown} seconds, longer than the ${bounds.maxSeconds} second maximum.`);

  return reasons.length ? { valid: false, reasons } : { valid: true, timeline: beats };
}

/** For model output that arrives as text: parse it, then validate. */
export function validateTimelineText(text: string, bounds?: TimelineBounds): TimelineCheck {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { valid: false, reasons: ['The timeline is not valid JSON.'] };
  }
  return validateTimeline(parsed, bounds);
}
