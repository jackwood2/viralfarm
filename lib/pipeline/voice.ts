// The voice interface (REQ-TECH-59) and its stand-in for tests.
//
// A voice provider turns the approved script (the timeline's narration) into one audio file and the start and
// end time of every word, in order. The real provider is not chosen (REQ-TECH-03); the stand-in here makes a
// deterministic audio file with ffmpeg (a short tone per word; no recorded voice is in the repository or may
// be added) and places the words inside each beat's length, so the audio's length is the timeline's.
//
// The worst case (REQ-PROD-44: "for TTS, script length at the per-character rate") is computed before the
// voice runs, through the ledger's TTS helper, from the script's characters and a price constant.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { worstCaseTtsCostMicros } from '../ledger';
import type { Timeline } from '../agent';

const run = promisify(execFile);

/** One word of the voice, as the engine and the worker read word timings (engine/src/words.js). */
export interface Word {
  /** The word as written, punctuation allowed. */
  w: string;
  /** Start and end, seconds from the start of the audio. */
  s: number;
  e: number;
}

export interface VoiceCost {
  provider: string;
  unit: string;
  unitsUsed: number;
  costMicros: number;
}

export interface VoiceResult {
  /** One audio file (WAV for the stand-in). */
  audio: Buffer;
  /** Its file name, e.g. voice.wav. */
  audioName: string;
  /** Every word of the script, in order, each inside the audio's length. */
  words: Word[];
  /** The audio's length in seconds. */
  seconds: number;
  /** What the provider charged for it. */
  cost: VoiceCost;
}

export interface VoiceInterface {
  /** Who is called, for the cost log. */
  readonly provider: string;
  /** The worst-case cost of voicing this script, in millionths of a dollar (REQ-PROD-44), computed before it runs. */
  worstCaseMicros(script: Timeline): number;
  /** Voices the script. Throws on failure (the stage's attempt fails). */
  synthesize(script: Timeline, opts?: { signal?: AbortSignal }): Promise<VoiceResult>;
}

/** The text a provider is sent: every beat's narration, in order, separated by a space. */
export function scriptText(script: Timeline): string {
  return script.map((b) => b.text.trim()).join(' ');
}

/** The script's words in order, split on white space: what a word timing is given for. */
export function scriptWords(script: Timeline): string[][] {
  return script.map((b) => b.text.trim().split(/\s+/).filter(Boolean));
}

/** Characters billed: the length of the text sent, in UTF-16 code units as JavaScript counts them. */
export const scriptCharacters = (script: Timeline): number => scriptText(script).length;

/**
 * TTS price constant (REQ-PROD-44, REQ-EVID-01). FROM EVIDENCE, NOT YET SPOT-CHECKED: docs/evidence/provider-prices.md,
 * section 2.1, ElevenLabs: "The Text to Speech API costs $0.08 per 1,000 characters on Eleven v4, v3, and
 * Multilingual v2" = 80,000,000 millionths of a dollar per million characters. The dearest per-character rate in
 * that file, used because the provider is not chosen; a cheaper provider only lowers the actual cost. That file
 * was retrieved through a summarising tool and asks for figures to be spot-checked first. Override with
 * TTS_MICROS_PER_MILLION_CHARACTERS.
 */
export const TTS_PRICE_FROM_EVIDENCE = {
  microsPerMillionCharacters: 80_000_000,
  evidenceRow: '2.1, ElevenLabs, Eleven v4 / v3 / Multilingual v2, $0.08 per 1,000 characters',
} as const;

export function ttsMicrosPerMillionCharacters(env: Record<string, string | undefined> = process.env): number {
  const raw = env.TTS_MICROS_PER_MILLION_CHARACTERS;
  if (raw === undefined || raw.trim() === '') return TTS_PRICE_FROM_EVIDENCE.microsPerMillionCharacters;
  if (!/^\d+$/.test(raw.trim())) throw new Error(`TTS_MICROS_PER_MILLION_CHARACTERS must be a whole number, got "${raw}"`);
  return Number(raw.trim());
}

/** The worst case of voicing `script` at the per-character rate (the ledger's helper; rounding up). */
export function worstCaseVoiceMicros(script: Timeline, microsPerMillionCharacters = ttsMicrosPerMillionCharacters()): number {
  return worstCaseTtsCostMicros({ characters: scriptCharacters(script), microsPerMillionCharacters });
}

/** Seconds of silence before the first word: the AAC encoder's priming hides the first 21 ms (worker/README.md). */
export const LEAD_IN_SECONDS = 0.05;
/** Silence left at the end of each beat. */
const BEAT_TAIL_SECONDS = 0.08;
const SAMPLE_RATE = 48_000;

/**
 * Where the stand-in puts every word: beat k runs from the sum of the earlier beats' lengths for its own length;
 * its words share that span evenly (after a lead-in on the first beat, before a short tail), each sounding for
 * 85 % of its slot. Times are rounded to the millisecond. Deterministic: the same script, the same timings.
 */
export function standInWordTimings(script: Timeline): Word[] {
  const words: Word[] = [];
  let beatStart = 0;
  const r = (x: number) => Math.round(x * 1000) / 1000;
  scriptWords(script).forEach((list, k) => {
    const seconds = script[k].seconds;
    const from = beatStart + (k === 0 ? LEAD_IN_SECONDS : 0);
    const to = beatStart + seconds - Math.min(BEAT_TAIL_SECONDS, seconds / 4);
    const slot = (to - from) / Math.max(1, list.length);
    list.forEach((w, j) => {
      const s = r(from + j * slot);
      words.push({ w, s, e: r(s + 0.85 * slot) });
    });
    beatStart += seconds;
  });
  return words;
}

/** The ffmpeg audio expression for a tone per word (commas escaped for the filter graph). */
function toneExpression(words: Word[]): string {
  if (!words.length) return '0';
  const terms = words.map((w, i) => `between(t,${w.s},${w.e})*sin(2*PI*${220 + 40 * (i % 8)}*t)`);
  return `0.3*(${terms.join('+')})`.replace(/,/g, '\\,');
}

/**
 * The stand-in voice: no provider is called. Reports the cost a provider at `microsPerMillionCharacters` would
 * charge for the script (the same as the worst case), as provider `standin-voice`.
 */
export class StandInVoice implements VoiceInterface {
  readonly provider = 'standin-voice';
  /** Every script it was asked to voice (for tests). */
  readonly calls: { characters: number; beats: number }[] = [];
  constructor(private readonly microsPerMillionCharacters = ttsMicrosPerMillionCharacters()) {}

  worstCaseMicros(script: Timeline): number {
    return worstCaseVoiceMicros(script, this.microsPerMillionCharacters);
  }

  async synthesize(script: Timeline, opts: { signal?: AbortSignal } = {}): Promise<VoiceResult> {
    if (!Array.isArray(script) || script.length === 0) throw new Error('the voice needs a script of at least one beat');
    const words = standInWordTimings(script);
    const seconds = script.reduce((s, b) => s + b.seconds, 0);
    this.calls.push({ characters: scriptCharacters(script), beats: script.length });
    const args = ['-v', 'error', '-nostdin', '-f', 'lavfi', '-i',
      `aevalsrc=${toneExpression(words)}:s=${SAMPLE_RATE}:d=${seconds}`, '-ac', '1', '-c:a', 'pcm_s16le', '-f', 'wav', 'pipe:1'];
    const { stdout } = await run('ffmpeg', args, { encoding: 'buffer', maxBuffer: 512 << 20, signal: opts.signal });
    const characters = scriptCharacters(script);
    return {
      audio: stdout as Buffer,
      audioName: 'voice.wav',
      words,
      seconds,
      cost: { provider: this.provider, unit: 'characters', unitsUsed: characters, costMicros: this.worstCaseMicros(script) },
    };
  }
}
