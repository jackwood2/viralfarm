// REQ-TECH-54: valid timelines pass; a timeline with no hook, two hooks, no cta, no body, a wrong
// beat type or a total length out of bounds is rejected.
import { describe, it, expect } from 'vitest';
import { loadTimelineBounds, validateTimeline, validateTimelineText, type TimelineBounds } from '../lib/agent';

const bounds: TimelineBounds = { minSeconds: 20, maxSeconds: 60 };
const hook = { type: 'hook', text: 'What if the sun went out?', seconds: 5 };
const body = (s = 15) => ({ type: 'body', text: 'Eight minutes later, it gets dark.', seconds: s });
const cta = { type: 'cta', text: 'Follow for more.', seconds: 5 };

const reasonsOf = (input: unknown, b = bounds) => {
  const r = validateTimeline(input, b);
  if (r.valid) throw new Error('expected an invalid timeline');
  return r.reasons;
};

describe('REQ-TECH-54 the timeline schema and its validator', () => {
  it('passes valid timelines and returns them typed', () => {
    const r = validateTimeline([hook, body(), body(10), cta], bounds);
    expect(r).toEqual({ valid: true, timeline: [hook, body(), body(10), cta] });
    expect(validateTimeline([hook, body(10), cta], bounds).valid).toBe(true); // 20 s: exactly the minimum
    expect(validateTimeline([hook, body(50), cta], bounds).valid).toBe(true); // 60 s: exactly the maximum
  });

  it('rejects no hook', () => expect(reasonsOf([body(), body(), cta])).toContain('The timeline has no hook beat.'));
  it('rejects two hooks', () => expect(reasonsOf([hook, hook, body(), cta])).toContain('The timeline has 2 hook beats; it must have exactly one.'));
  it('rejects no cta', () => expect(reasonsOf([hook, body(), body()])).toContain('The timeline has no cta beat.'));
  it('rejects two ctas', () => expect(reasonsOf([hook, body(), cta, cta])).toContain('The timeline has 2 cta beats; it must have exactly one.'));
  it('rejects no body', () => expect(reasonsOf([hook, { ...cta, seconds: 30 }])).toContain('The timeline has no body beat.'));
  it('rejects a hook that is not first and a cta that is not last', () => {
    expect(reasonsOf([body(), hook, cta])).toContain('The hook beat must come first.');
    expect(reasonsOf([hook, cta, body()])).toContain('The cta beat must come last.');
  });
  it('rejects a wrong beat type', () => {
    expect(reasonsOf([hook, { type: 'outro', text: 'x', seconds: 20 }, cta])[0]).toMatch(/Beat 2 has a type of "outro"; it must be one of hook, body or cta\./);
    expect(reasonsOf([hook, { text: 'x', seconds: 20 }, cta])[0]).toMatch(/Beat 2 has a type of nothing/);
  });
  it('rejects a total length out of bounds, saying which bound', () => {
    expect(reasonsOf([hook, body(5), cta]).join(' ')).toMatch(/runs 15 seconds, shorter than the 20 second minimum/);
    expect(reasonsOf([hook, body(60), cta]).join(' ')).toMatch(/runs 70 seconds, longer than the 60 second maximum/);
  });
  it('takes its bounds from the caller or configuration, with none hard-coded in the check', () => {
    expect(validateTimeline([hook, body(5), cta], { minSeconds: 10, maxSeconds: 20 }).valid).toBe(true);
    expect(validateTimeline([hook, body(5), cta], { minSeconds: 16, maxSeconds: 20 }).valid).toBe(false);
    expect(loadTimelineBounds({ MIN_VIDEO_SECONDS: '30', MAX_VIDEO_SECONDS: '45' })).toEqual({ minSeconds: 30, maxSeconds: 45 });
    expect(() => loadTimelineBounds({ MIN_VIDEO_SECONDS: '50', MAX_VIDEO_SECONDS: '45' })).toThrow();
    expect(() => loadTimelineBounds({ MIN_VIDEO_SECONDS: 'soon' })).toThrow(/MIN_VIDEO_SECONDS/);
  });
  it('rejects things that are not a list of beats, empty text and bad lengths', () => {
    expect(reasonsOf('nope')).toEqual(['The timeline is not a list of beats.']);
    expect(reasonsOf({ beats: [] })).toEqual(['The timeline is not a list of beats.']);
    expect(reasonsOf([])).toEqual(['The timeline has no beats.']);
    expect(reasonsOf([hook, { ...body(), text: '  ' }, cta])).toContain('Beat 2 has no narration text.');
    for (const seconds of [0, -3, NaN, Infinity, '10'])
      expect(reasonsOf([hook, { ...body(), seconds }, cta])[0]).toMatch(/Beat 2 needs a length in seconds/);
    expect(reasonsOf([hook, null, cta])[0]).toMatch(/Beat 2/);
  });
  it('model output as text: parsed, then held to the same rules', () => {
    expect(validateTimelineText(JSON.stringify([hook, body(), cta]), bounds).valid).toBe(true);
    expect(validateTimelineText('Sure! Here is your timeline', bounds)).toEqual({ valid: false, reasons: ['The timeline is not valid JSON.'] });
  });
  it('P6 (phase 3): the total is added in whole microseconds, so lengths that add up to exactly a bound are not refused by floating-point error, and the message prints the exact total', () => {
    const b = { minSeconds: 15, maxSeconds: 60 };
    const beats = (a: number, m: number, z: number) => [{ ...hook, seconds: a }, body(m), { ...cta, seconds: z }];
    expect(0.1 + 59.7 + 0.2).toBeGreaterThan(60); // what a float sum gives
    expect(validateTimeline(beats(0.1, 59.7, 0.2), b).valid).toBe(true);
    expect(validateTimeline(beats(0.1, 13.2, 1.7), b).valid).toBe(true);
    expect(validateTimeline(beats(0.1, 59.7, 0.200001), b).valid).toBe(false); // a microsecond over is over
    expect(reasonsOf(beats(0.1, 59.7, 0.3), b).join(' ')).toMatch(/runs 60\.1 seconds, longer than the 60 second maximum/);
    expect(validateTimeline(beats(0.1, 13.2, 1.699999), b).valid).toBe(false); // a microsecond under is under
    // fractional bounds from configuration are compared in microseconds too
    expect(validateTimeline(beats(0.1, 0.2, 0.3), { minSeconds: 0.6, maxSeconds: 0.6 }).valid).toBe(true);
  });
});
