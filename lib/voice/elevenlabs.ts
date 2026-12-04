// One request to ElevenLabs' timed text-to-speech, and what its answer means for the tool. Every fact about the
// API is from docs/evidence/elevenlabs-api.md:
// - POST {base}/v1/text-to-speech/{voice_id}/with-timestamps, key in the `xi-api-key` header, body { text, model_id },
//   output_format a query parameter;
// - the answer: { audio_base64, alignment, normalized_alignment }, the alignments nullable;
// - errors: { detail: { type, code, message, request_id } }; 402 payment_required / insufficient_credits (and the
//   older quota_exceeded) when the ACCOUNT is out of credit; 429 rate_limit_exceeded, concurrent_limit_exceeded,
//   system_busy, too_many_concurrent_requests; 500 internal_error; 503 service_unavailable; 403
//   insufficient_permissions; max_character_limit_exceeded for text too long.
// Retryable (the evidence says to back off and retry, or that a retry generally succeeds): 429, 500, 503. A request
// that never got an answer (the connection failed) is retried too: our decision, not a fact about ElevenLabs.
import { groupWords, AlignmentError, type Word } from './words';

export type Attempt =
  | { kind: 'ok'; audio: Buffer; words: Word[]; requestId: string | null; characterCost: string | null; alignmentsDiffer: boolean | null }
  /** Worth another try. */
  | { kind: 'retry'; why: string; status: number | null; code: string | null; requestId: string | null }
  /** ElevenLabs refused ViralFarm's own account for lack of credit: no retry; the team must act. */
  | { kind: 'account_out_of_credit'; why: string; status: number; code: string | null; requestId: string | null }
  /** Refused, and another try would be refused the same way (a key, a permission, the request itself). */
  | { kind: 'refused'; why: string; status: number; code: string | null; requestId: string | null };

export interface SpeakRequest {
  baseUrl: string; apiKey: string; voiceId: string; model: string; outputFormat: string;
  text: string; signal: AbortSignal;
}

const OUT_OF_CREDIT_CODES = new Set(['insufficient_credits', 'quota_exceeded', 'payment_required']);
const RETRY_STATUS = new Set([429, 500, 503]);

function errorDetail(body: unknown): { code: string | null; type: string | null; message: string | null; requestId: string | null } {
  const d = (body as { detail?: unknown } | null)?.detail;
  if (d && typeof d === 'object') {
    const x = d as Record<string, unknown>;
    const str = (v: unknown) => (typeof v === 'string' && v ? v : null);
    return { code: str(x.code) ?? str(x.status), type: str(x.type), message: str(x.message), requestId: str(x.request_id) };
  }
  return { code: null, type: null, message: typeof d === 'string' ? d : null, requestId: null };
}

/** One request. Never throws for an HTTP or network failure: it says what happened. Throws only on abort. */
export async function speakOnce(r: SpeakRequest, fetchImpl: typeof fetch = fetch): Promise<Attempt> {
  const url = `${r.baseUrl}/v1/text-to-speech/${encodeURIComponent(r.voiceId)}/with-timestamps?output_format=${encodeURIComponent(r.outputFormat)}`;
  let res: Response;
  try {
    res = await fetchImpl(url, {
      method: 'POST',
      headers: { 'xi-api-key': r.apiKey, 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ text: r.text, model_id: r.model }),
      signal: r.signal,
    });
  } catch (e) {
    if (r.signal.aborted) throw e;
    return { kind: 'retry', why: `no answer: ${(e as Error)?.message ?? String(e)}`.slice(0, 300), status: null, code: null, requestId: null };
  }
  const requestId = res.headers.get('request-id');
  const raw = await res.text().catch(() => '');
  let body: unknown = null;
  try { body = raw ? JSON.parse(raw) : null; } catch { body = null; }
  if (!res.ok) {
    const d = errorDetail(body);
    const why = `HTTP ${res.status}${d.code ? ` ${d.code}` : ''}${d.message ? `: ${d.message}` : ''}`.slice(0, 300);
    const rid = d.requestId ?? requestId;
    if (res.status === 402 || (d.code !== null && OUT_OF_CREDIT_CODES.has(d.code))) return { kind: 'account_out_of_credit', why, status: res.status, code: d.code, requestId: rid };
    if (RETRY_STATUS.has(res.status)) return { kind: 'retry', why, status: res.status, code: d.code, requestId: rid };
    return { kind: 'refused', why, status: res.status, code: d.code, requestId: rid };
  }
  const b = body as { audio_base64?: unknown; alignment?: unknown; normalized_alignment?: unknown } | null;
  if (!b || typeof b.audio_base64 !== 'string' || b.audio_base64 === '') return { kind: 'retry', why: 'the answer had no audio', status: res.status, code: null, requestId };
  const audio = Buffer.from(b.audio_base64, 'base64');
  if (!audio.length) return { kind: 'retry', why: 'the answer had no audio', status: res.status, code: null, requestId };
  let words: Word[];
  try { words = groupWords(b.alignment); } catch (e) {
    if (e instanceof AlignmentError) return { kind: 'retry', why: `malformed alignment: ${e.message}`, status: res.status, code: null, requestId };
    throw e;
  }
  const alignmentsDiffer = b.normalized_alignment == null ? null : JSON.stringify(b.normalized_alignment) !== JSON.stringify(b.alignment);
  return { kind: 'ok', audio, words, requestId, characterCost: res.headers.get('character-cost'), alignmentsDiffer };
}

/** Seconds of a WAV file from its header (fmt byte rate, data size); null if it is not a WAV we can read. */
export function wavSeconds(b: Buffer): number | null {
  if (b.length < 12 || b.toString('latin1', 0, 4) !== 'RIFF' || b.toString('latin1', 8, 12) !== 'WAVE') return null;
  let off = 12;
  let byteRate: number | null = null;
  while (off + 8 <= b.length) {
    const id = b.toString('latin1', off, off + 4);
    const size = b.readUInt32LE(off + 4);
    if (id === 'fmt ' && off + 16 <= b.length) byteRate = b.readUInt32LE(off + 8 + 8);
    if (id === 'data') {
      if (!byteRate) return null;
      // A streamed WAV may give 0 or 0xFFFFFFFF as the data size: take what is there.
      const data = size === 0 || size === 0xffffffff || off + 8 + size > b.length ? b.length - off - 8 : size;
      return data / byteRate;
    }
    off += 8 + size + (size % 2);
  }
  return null;
}
