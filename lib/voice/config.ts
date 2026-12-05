// The voice tool's settings. None that is a product value has a default: each is read from the environment (or
// the `env` a caller passes) and a missing or malformed one fails loudly, naming it. Tests state their own values.
export type Env = Record<string, string | undefined>;

export class VoiceConfigError extends Error {
  constructor(message: string) { super(message); this.name = 'VoiceConfigError'; }
}

/** The output formats this tool takes: WAV (the 48 kHz wanted for the film) or MP3. See README.md. */
const FORMAT = /^(wav_(8000|16000|22050|24000|32000|44100|48000)|mp3_(22050|24000|44100)_(32|48|64|96|128|192))$/;
/** ElevenLabs' API host (docs/evidence/elevenlabs-api.md: every endpoint quoted is on it). */
export const ELEVENLABS_API = 'https://api.elevenlabs.io';

export interface VoiceConfig {
  /** VOICE_MODEL: the ElevenLabs model id sent as model_id. */
  model: string;
  /** VOICE_ID: the ElevenLabs voice id. */
  voiceId: string;
  /** VOICE_USD_MICROS_PER_CHARACTER: what one character of speech costs ViralFarm, in millionths of a dollar. */
  usdMicrosPerCharacter: number;
  /** VOICE_RETRIES: further tries after a first one fails with a retryable error (0: no retry). */
  retries: number;
  /** VOICE_MAX_CHARACTERS: the most characters one request may carry; longer text is refused, nothing charged. */
  maxCharacters: number;
  /** VOICE_OUTPUT_FORMAT: output_format; default wav_48000 (the 48 kHz the film wants). */
  outputFormat: string;
  /** ELEVENLABS_BASE_URL: default the API host; tests point it at a stand-in. */
  baseUrl: string;
  /** ELEVENLABS_API_KEY. */
  apiKey: string;
  /**
   * VOICE_REQUEST_TIMEOUT_MS: how long one request may go unanswered (headers and body) before it is given up. Default
   * 60,000 (the 60 s docs/DECISIONS-REVIEW.md R-5 suggests; a placeholder, not measured). A request given up this way
   * may have been billed: its outcome is unknown, so its charge stands and it is not retried (REQ-PROD-80).
   */
  requestTimeoutMs: number;
}

function text(env: Env, name: string): string {
  const v = env[name];
  if (v === undefined || v.trim() === '') throw new VoiceConfigError(`${name} is not set: it has no default`);
  return v.trim();
}

function whole(env: Env, name: string, min: number): number {
  const raw = text(env, name);
  const n = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(n) || n < min) throw new VoiceConfigError(`${name} must be a whole number of at least ${min}, got "${raw}"`);
  return n;
}

export function readVoiceConfig(env: Env = process.env): VoiceConfig {
  const outputFormat = env.VOICE_OUTPUT_FORMAT?.trim() || 'wav_48000';
  if (!FORMAT.test(outputFormat)) throw new VoiceConfigError(`VOICE_OUTPUT_FORMAT must be a wav_<rate> or mp3_<rate>_<bitrate> format, got "${outputFormat}"`);
  const baseUrl = (env.ELEVENLABS_BASE_URL?.trim() || ELEVENLABS_API).replace(/\/+$/, '');
  if (!/^https?:\/\//.test(baseUrl)) throw new VoiceConfigError('ELEVENLABS_BASE_URL must be an http(s) URL');
  return {
    model: text(env, 'VOICE_MODEL'),
    voiceId: text(env, 'VOICE_ID'),
    usdMicrosPerCharacter: whole(env, 'VOICE_USD_MICROS_PER_CHARACTER', 0),
    retries: whole(env, 'VOICE_RETRIES', 0),
    maxCharacters: whole(env, 'VOICE_MAX_CHARACTERS', 1),
    outputFormat,
    baseUrl,
    apiKey: text(env, 'ELEVENLABS_API_KEY'),
    requestTimeoutMs: env.VOICE_REQUEST_TIMEOUT_MS === undefined || env.VOICE_REQUEST_TIMEOUT_MS.trim() === '' ? 60_000 : whole(env, 'VOICE_REQUEST_TIMEOUT_MS', 1),
  };
}
