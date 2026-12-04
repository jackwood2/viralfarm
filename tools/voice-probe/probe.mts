// ONE real check of ElevenLabs' timed text-to-speech with the team's FREE-plan key (non-commercial: testing only).
//
//   npx tsx tools/voice-probe/probe.mts
//
// Hard limits, enforced below: at most 6 real requests and 600 characters of speech in total. The key is read from
// .env inside this script only; it is never printed or written (every line printed is scrubbed of it). Audio and the
// raw result go to tmp/voice-probe/ (ignored by git). What it found is written up by hand in docs/research/.
//
// 1. GET /v2/voices: does the key have the permission? Take a voice id from the answer. No default voice id is
//    documented (docs/evidence/elevenlabs-api.md), so if the list is refused the probe stops.
// 2. POST /v1/text-to-speech/{voice}/with-timestamps with output_format wav_48000, one short sentence with
//    punctuation and a double space. If that format is refused, pcm_48000, then mp3_44100_128.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { groupWords, wavSeconds } from '../../lib/voice';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const OUT = path.join(ROOT, 'tmp', 'voice-probe');
const MAX_REQUESTS = 6;
const MAX_CHARACTERS = 600;
const BASE = 'https://api.elevenlabs.io';
const MODEL = process.env.VOICE_PROBE_MODEL ?? 'eleven_multilingual_v2'; // the documented default model_id
const SENTENCE = "Hello, world!  This is a short test: one, two, three.";

function keyFromDotEnv(): string {
  const text = fs.readFileSync(path.join(ROOT, '.env'), 'utf8');
  for (const line of text.split('\n')) {
    const m = /^\s*(?:export\s+)?ELEVENLABS_API_KEY\s*=\s*(.*)\s*$/.exec(line);
    if (m) return m[1].replace(/^['"]|['"]$/g, '').trim();
  }
  throw new Error('ELEVENLABS_API_KEY is not in .env');
}
const KEY = keyFromDotEnv();
if (!KEY) throw new Error('ELEVENLABS_API_KEY is empty');
const scrub = (s: string) => s.split(KEY).join('[key]');
const say = (s: string) => console.log(scrub(s));

let requests = 0;
let characters = 0;
const result: Record<string, unknown> = { model: MODEL, sentence: SENTENCE, tries: [] as unknown[] };
const tries = result.tries as Record<string, unknown>[];

/** Header names and values; ids shortened; cookies dropped. */
function headersOf(h: Headers): Record<string, string> {
  const out: Record<string, string> = {};
  h.forEach((v, k) => {
    if (k === 'set-cookie') { out[k] = '(not recorded)'; return; }
    out[k] = /id$|-id-|trace|request/i.test(k) && v.length > 10 ? `${v.slice(0, 6)}…(${v.length} chars)` : v;
  });
  return out;
}

async function call(method: 'GET' | 'POST', urlPath: string, body?: unknown, speechChars = 0): Promise<{ status: number; headers: Record<string, string>; json: unknown; ms: number }> {
  if (requests + 1 > MAX_REQUESTS) throw new Error(`stopping: a ${requests + 1}th request would pass the limit of ${MAX_REQUESTS}`);
  if (characters + speechChars > MAX_CHARACTERS) throw new Error(`stopping: ${characters + speechChars} characters would pass the limit of ${MAX_CHARACTERS}`);
  requests += 1;
  characters += speechChars;
  const t0 = Date.now();
  const res = await fetch(`${BASE}${urlPath}`, {
    method,
    headers: { 'xi-api-key': KEY, accept: 'application/json', ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const raw = await res.text();
  const ms = Date.now() - t0;
  let json: unknown = null;
  try { json = JSON.parse(raw); } catch { json = { unparsed: scrub(raw.slice(0, 300)) }; }
  return { status: res.status, headers: headersOf(res.headers), json, ms };
}

fs.mkdirSync(OUT, { recursive: true });
const started = Date.now();

// 1. The voices.
const voices = await call('GET', '/v2/voices');
const list = ((voices.json as { voices?: { voice_id?: string; name?: string; category?: string }[] })?.voices ?? []).filter((v) => typeof v.voice_id === 'string');
tries.push({ request: 'GET /v2/voices', status: voices.status, ms: voices.ms, headers: voices.headers, error: voices.status >= 400 ? voices.json : undefined, voices: list.length, categories: [...new Set(list.map((v) => v.category))] });
say(`GET /v2/voices: HTTP ${voices.status} in ${voices.ms} ms; ${list.length} voices`);
if (voices.status >= 400) say(`  error: ${JSON.stringify(voices.json)}`);
const voice = list.find((v) => v.category === 'premade') ?? list[0];
if (!voice) {
  result.stopped = 'no voice id: the list was refused or empty, and no default voice id is documented';
  fs.writeFileSync(path.join(OUT, 'result.json'), scrub(JSON.stringify(result, null, 2)));
  say(`stopped: ${String(result.stopped)}. Requests ${requests}, characters ${characters}.`);
  process.exit(0);
}
result.voice = { id: `${voice.voice_id!.slice(0, 4)}…`, name: voice.name, category: voice.category };
say(`voice: ${voice.name} (${voice.category}), id ${voice.voice_id!.slice(0, 4)}…`);

// 2. One sentence with timings, trying the 48 kHz formats first.
const chars = [...SENTENCE].length;
for (const format of ['wav_48000', 'pcm_48000', 'mp3_44100_128']) {
  const r = await call('POST', `/v1/text-to-speech/${encodeURIComponent(voice.voice_id!)}/with-timestamps?output_format=${format}`, { text: SENTENCE, model_id: MODEL }, chars);
  const j = r.json as { audio_base64?: string; alignment?: { characters: string[]; character_start_times_seconds: number[]; character_end_times_seconds: number[] } | null; normalized_alignment?: unknown; detail?: unknown };
  const entry: Record<string, unknown> = { request: `POST with-timestamps ${format}`, status: r.status, ms: r.ms, headers: r.headers, characters: chars };
  tries.push(entry);
  say(`POST with-timestamps ${format}: HTTP ${r.status} in ${r.ms} ms`);
  if (r.status >= 400 || !j.audio_base64) { entry.error = j.detail ?? j; say(`  error: ${JSON.stringify(j.detail ?? j).slice(0, 400)}`); continue; }

  const audio = Buffer.from(j.audio_base64, 'base64');
  const ext = format.startsWith('mp3') ? 'mp3' : format.startsWith('wav') ? 'wav' : 'pcm';
  const file = path.join(OUT, `probe.${ext}`);
  fs.writeFileSync(file, audio);
  entry.bytes = audio.length;
  entry.firstBytes = audio.subarray(0, 4).toString('latin1');
  entry.wavHeaderSeconds = ext === 'wav' ? wavSeconds(audio) : null;
  if (ext === 'wav') { entry.wavRate = audio.readUInt32LE(24); entry.wavChannels = audio.readUInt16LE(22); entry.wavBits = audio.readUInt16LE(34); }
  let probe: string | null = null;
  try {
    probe = execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_name,sample_rate,channels:format=duration,format_name', '-of', 'json',
      ...(ext === 'pcm' ? ['-f', 's16le', '-ar', '48000', '-ac', '1'] : []), file], { encoding: 'utf8' });
  } catch (e) { probe = `ffprobe failed: ${(e as Error).message.slice(0, 200)}`; }
  entry.ffprobe = probe ? (() => { try { return JSON.parse(probe!); } catch { return probe; } })() : null;

  const a = j.alignment ?? null;
  entry.alignmentNull = a === null;
  entry.normalizedNull = j.normalized_alignment == null;
  if (a) {
    entry.characterList = a.characters.join('|');
    entry.charactersCount = a.characters.length;
    entry.textCodePoints = chars;
    entry.spacesInList = a.characters.filter((c) => c.trim() === '').length;
    entry.punctuationInList = a.characters.filter((c) => /[^\p{L}\p{N}\s]/u.test(c)).join('');
    entry.joinedEqualsText = a.characters.join('') === SENTENCE;
    entry.alignmentsDiffer = j.normalized_alignment == null ? null : JSON.stringify(j.normalized_alignment) !== JSON.stringify(a);
    if (entry.alignmentsDiffer) {
      const n = j.normalized_alignment as { characters: string[] };
      entry.normalizedCharacterList = n.characters.join('|');
    }
    try {
      const words = groupWords(a);
      entry.words = words;
      entry.startsMonotone = words.every((w, i) => i === 0 || w.s >= words[i - 1].s);
      entry.lastEnd = words.at(-1)!.e;
      entry.lastCharacterEnd = a.character_end_times_seconds.at(-1);
    } catch (e) { entry.wordsError = (e as Error).message; }
  }
  say(`  ${audio.length} bytes; first bytes "${String(entry.firstBytes)}"; alignment ${a ? `${a.characters.length} characters` : 'null'}`);
  break;
}

result.requests = requests;
result.characters = characters;
result.totalMs = Date.now() - started;
fs.writeFileSync(path.join(OUT, 'result.json'), scrub(JSON.stringify(result, null, 2)));
say(`done: ${requests} requests, ${characters} characters of speech, ${result.totalMs} ms. Result in tmp/voice-probe/result.json`);
