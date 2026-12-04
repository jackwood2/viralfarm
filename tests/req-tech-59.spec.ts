// REQ-TECH-59: the voiceover is made through one voice interface: given the approved script it returns one audio
// file and the start and end of every word; the stand-in is one implementation; the worst case is computed from
// the script's length before it runs (REQ-PROD-44).
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { worstCaseTtsCostMicros } from '../lib/ledger';
import { validateWords } from '../worker/index.mjs';
import {
  StandInVoice, scriptCharacters, scriptText, standInWordTimings, worstCaseVoiceMicros, TTS_PRICE_FROM_EVIDENCE, ttsMicrosPerMillionCharacters,
  type VoiceInterface,
} from '../lib/pipeline';
import type { Timeline } from '../lib/agent';
import { TIMELINE } from './helpers/pipeline';

const LONGER: Timeline = [
  { type: 'hook', text: 'You jump, and you clear the whole building.', seconds: 2.45 },
  { type: 'body', text: 'Up past the roofs, faster every second.', seconds: 2.5 },
  { type: 'body', text: 'Then', seconds: 0.4 },
  { type: 'cta', text: 'Follow to see where you land.', seconds: 1.65 },
];

function probe(wav: Buffer) {
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'vf-voice-')), 'v.wav');
  fs.writeFileSync(f, wav);
  const j = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', f]).toString());
  const raw = execFileSync('ffmpeg', ['-v', 'error', '-i', f, '-ac', '1', '-ar', '48000', '-f', 'f32le', '-'], { maxBuffer: 64 << 20 });
  fs.rmSync(path.dirname(f), { recursive: true, force: true });
  return { j, samples: new Float32Array(raw.buffer, raw.byteOffset, raw.byteLength / 4) };
}

describe('REQ-TECH-59: the voice interface and its stand-in', () => {
  it('returns one audio file and a start and end for every word of the script, in order, inside the audio, as long as the timeline', async () => {
    for (const script of [TIMELINE, LONGER]) {
      const voice: VoiceInterface = new StandInVoice();
      const r = await voice.synthesize(script);
      const words = scriptText(script).split(/\s+/);
      expect(r.words.map((w) => w.w)).toEqual(words);                         // every word, in order, as written
      validateWords(r.words, r.seconds);                                       // the worker's own check: in order, no overlap, inside
      for (const w of r.words) expect(w.e).toBeGreaterThan(w.s);
      const total = script.reduce((s, b) => s + b.seconds, 0);
      expect(r.seconds).toBeCloseTo(total, 6);
      const { j, samples } = probe(r.audio);
      expect(j.streams).toHaveLength(1);                                       // one audio track, one file
      expect(j.streams[0].codec_type).toBe('audio');
      expect(Number(j.format.duration)).toBeCloseTo(total, 2);
      // the sound is where the words are: loud inside a word, silent in the gaps
      const at = (t: number) => Math.max(...Array.from(samples.subarray(Math.floor(t * 48000), Math.floor(t * 48000) + 480), Math.abs));
      for (const w of r.words) expect(at((w.s + w.e) / 2)).toBeGreaterThan(0.1);
      expect(at(0.0)).toBeLessThan(0.001);                                     // a lead-in before the first word (AAC priming)
      console.log(`REQ-TECH-59: ${r.words.length} words over ${r.seconds} s; first ${JSON.stringify(r.words[0])}, last ${JSON.stringify(r.words.at(-1))}`);
    }
  });

  it('each beat\'s words lie inside that beat\'s length, so the voice keeps the timeline\'s beat lengths', () => {
    const words = standInWordTimings(LONGER);
    let i = 0, start = 0;
    for (const b of LONGER) {
      const n = b.text.split(/\s+/).length;
      for (const w of words.slice(i, i + n)) {
        expect(w.s).toBeGreaterThanOrEqual(start - 1e-9);
        expect(w.e).toBeLessThanOrEqual(start + b.seconds + 1e-9);
      }
      i += n;
      start += b.seconds;
    }
  });

  it('is deterministic: the same script gives the same audio and timings', async () => {
    const a = await new StandInVoice().synthesize(TIMELINE), b = await new StandInVoice().synthesize(TIMELINE);
    expect(a.words).toEqual(b.words);
    expect(a.audio.equals(b.audio)).toBe(true);
  });

  it('computes the worst case from the script\'s length before running, with the ledger\'s TTS helper and the evidence price', () => {
    const v = new StandInVoice();
    const chars = scriptCharacters(LONGER);
    expect(chars).toBe(scriptText(LONGER).length);
    expect(v.calls).toHaveLength(0);
    const wc = v.worstCaseMicros(LONGER);
    expect(v.calls).toHaveLength(0);                                           // nothing was voiced to compute it
    expect(wc).toBe(worstCaseTtsCostMicros({ characters: chars, microsPerMillionCharacters: 80_000_000 }));
    expect(wc).toBe(Math.ceil((chars * 80_000_000) / 1_000_000));              // $0.08 per 1,000 characters
    expect(TTS_PRICE_FROM_EVIDENCE.evidenceRow).toMatch(/^2\.1, ElevenLabs/);
    const longer = [...LONGER, { type: 'cta' as const, text: 'x'.repeat(1000), seconds: 1 }];
    expect(worstCaseVoiceMicros(longer)).toBeGreaterThan(wc);                 // grows with the script
  });

  it('the price can be overridden by configuration, and a bad value is refused', () => {
    expect(ttsMicrosPerMillionCharacters({})).toBe(80_000_000);
    expect(ttsMicrosPerMillionCharacters({ TTS_MICROS_PER_MILLION_CHARACTERS: '15000000' })).toBe(15_000_000);
    expect(() => ttsMicrosPerMillionCharacters({ TTS_MICROS_PER_MILLION_CHARACTERS: '0.5' })).toThrow(/whole number/);
    expect(new StandInVoice(15_000_000).worstCaseMicros(TIMELINE)).toBe(Math.ceil((scriptCharacters(TIMELINE) * 15) ));
  });

  it('reports the cost a provider would charge, never more than the worst case reserved', async () => {
    const v = new StandInVoice();
    const r = await v.synthesize(LONGER);
    expect(r.cost).toEqual({ provider: 'standin-voice', unit: 'characters', unitsUsed: scriptCharacters(LONGER), costMicros: v.worstCaseMicros(LONGER) });
  });

  it('refuses an empty script', async () => {
    await expect(new StandInVoice().synthesize([])).rejects.toThrow(/at least one beat/);
  });
});
