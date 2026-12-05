// One request to ElevenLabs' timed text-to-speech, and what its answer means for the tool. Every fact about the
// API is from docs/evidence/elevenlabs-api.md:
// - POST {base}/v1/text-to-speech/{voice_id}/with-timestamps, key in the `xi-api-key` header, body { text, model_id },
//   output_format a query parameter;
// - the answer: { audio_base64, alignment, normalized_alignment }, the alignments nullable;
// - errors: { detail: { type, code, message, request_id } }; 402 payment_required / insufficient_credits (and the
//   older quota_exceeded) when the ACCOUNT is out of credit; 429 rate_limit_exceeded, concurrent_limit_exceeded,
//   system_busy, too_many_concurrent_requests; 500 internal_error; 503 service_unavailable; 403
//   insufficient_permissions; max_character_limit_exceeded for text too long.
// What the answer means for billing (our rules, lib/voice/README.md; the evidence does not say whether a failed or an
// undelivered generation is billed, and offers no idempotency key a retry could carry):
// - an HTTP error status (no audio): known NOT billed. 429, 500 and 503 are worth another try (the evidence says to back
//   off and retry, or that a retry generally succeeds); 402 / insufficient_credits / quota_exceeded is ViralFarm's own
//   account out of credit; anything else is refused and would be refused again;
// - a connection that failed before the request was sent (refused, no such host, no route): known NOT billed, retried;
// - a 200 carrying audio: billed (whatever its timings);
// - anything else (the connection cut or reset after the request may have been sent, our own time limit passed, a body
//   that could not be read, a 200 with no audio): UNKNOWN: it may have been billed. Never retried by the tool
//   (REQ-PROD-80): the charge stands, the team is alerted, the agent may ask again at a new charge.
export type Attempt =
  /** A 200 with audio: billed. The alignments are as sent (unchecked); the tool groups them into words. */
  | { kind: 'ok'; audio: Buffer; alignment: unknown; normalizedAlignment: unknown; requestId: string | null; characterCost: string | null }
  /** Refused with a status worth another try (429, 500, 503): known not billed. */
  | { kind: 'retry'; why: string; status: number; code: string | null; requestId: string | null }
  /** The connection failed before the request was sent: known not billed. Worth another try. */
  | { kind: 'unsent'; why: string; status: null; code: string | null; requestId: null }
  /** The request may have reached ElevenLabs and been billed, but no usable answer came back. */
  | { kind: 'unknown'; why: string; status: number | null; code: string | null; requestId: string | null }
  /** ElevenLabs refused ViralFarm's own account for lack of credit: known not billed; no retry; the team must act. */
  | { kind: 'account_out_of_credit'; why: string; status: number; code: string | null; requestId: string | null }
  /** Refused, and another try would be refused the same way (a key, a permission, the request itself): not billed. */
  | { kind: 'refused'; why: string; status: number; code: string | null; requestId: string | null };

export interface SpeakRequest {
  baseUrl: string; apiKey: string; voiceId: string; model: string; outputFormat: string;
  text: string; signal: AbortSignal;
  /** Our own time limit on the whole request (headers and body), in ms; none if not given. */
  timeoutMs?: number;
}

const OUT_OF_CREDIT_CODES = new Set(['insufficient_credits', 'quota_exceeded', 'payment_required']);
const RETRY_STATUS = new Set([429, 500, 503]);
/** Error codes that mean no connection was made, so the request was never sent. */
export const NOT_SENT_CODES = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'ENETUNREACH', 'EHOSTUNREACH']);

function errorDetail(body: unknown): { code: string | null; type: string | null; message: string | null; requestId: string | null } {
  const d = (body as { detail?: unknown } | null)?.detail;
  if (d && typeof d === 'object') {
    const x = d as Record<string, unknown>;
    const str = (v: unknown) => (typeof v === 'string' && v ? v : null);
    return { code: str(x.code) ?? str(x.status), type: str(x.type), message: str(x.message), requestId: str(x.request_id) };
  }
  return { code: null, type: null, message: typeof d === 'string' ? d : null, requestId: null };
}

/** The connection-error code of a failed fetch, looked for in its causes (and an AggregateError's errors). */
export function notSentCode(e: unknown): string | null {
  const seen = new Set<unknown>();
  const stack: unknown[] = [e];
  while (stack.length) {
    const x = stack.pop();
    if (!x || typeof x !== 'object' || seen.has(x)) continue;
    seen.add(x);
    const code = (x as { code?: unknown }).code;
    if (typeof code === 'string' && NOT_SENT_CODES.has(code)) return code;
    stack.push((x as { cause?: unknown }).cause);
    const errs = (x as { errors?: unknown }).errors;
    if (Array.isArray(errs)) stack.push(...errs);
  }
  return null;
}

/** The first error code found in a failed fetch's causes (e.g. ECONNRESET), for the team's alert; null if none. */
function anyCode(e: unknown): string | null {
  let x: unknown = e;
  for (let i = 0; i < 8 && x && typeof x === 'object'; i++) {
    const code = (x as { code?: unknown }).code;
    if (typeof code === 'string' && code) return code;
    x = (x as { cause?: unknown }).cause;
  }
  return null;
}

/**
 * One request. Never throws for an HTTP or network failure: it says what happened. Throws only when the signal was
 * aborted while the request was in flight (the caller treats that as an unknown outcome: it may have been billed).
 */
export async function speakOnce(r: SpeakRequest, fetchImpl: typeof fetch = fetch): Promise<Attempt> {
  const url = `${r.baseUrl}/v1/text-to-speech/${encodeURIComponent(r.voiceId)}/with-timestamps?output_format=${encodeURIComponent(r.outputFormat)}`;
  // Our own time limit (REQ-PROD-80, "a time limit passed"): it aborts the request and the reading of its body alike.
  const limit = r.timeoutMs !== undefined ? AbortSignal.timeout(r.timeoutMs) : null;
  const signal = limit ? AbortSignal.any([r.signal, limit]) : r.signal;
  const timedOut = () => limit !== null && limit.aborted && !r.signal.aborted;
  const tooLong = (status: number | null, requestId: string | null): Attempt =>
    ({ kind: 'unknown', why: `no answer within the time limit (${r.timeoutMs} ms)`, status, code: 'TIMEOUT', requestId });
  let res: Response;
  try {
    res = await fetchImpl(url, {
      method: 'POST',
      headers: { 'xi-api-key': r.apiKey, 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ text: r.text, model_id: r.model }),
      signal,
    });
  } catch (e) {
    if (r.signal.aborted) throw e;
    if (timedOut()) return tooLong(null, null);
    const code = notSentCode(e);
    const shown = code ?? anyCode(e);
    const why = `no answer: ${(e as Error)?.message ?? String(e)}${shown ? ` (${shown})` : ''}`.slice(0, 300);
    if (code) return { kind: 'unsent', why, status: null, code, requestId: null };
    return { kind: 'unknown', why, status: null, code: null, requestId: null };
  }
  const requestId = res.headers.get('request-id');
  let raw: string | null;
  try { raw = await res.text(); } catch (e) {
    if (r.signal.aborted && res.ok) throw e;
    if (timedOut() && res.ok) return tooLong(res.status, requestId);
    raw = null;
  }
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
  if (raw === null) return { kind: 'unknown', why: 'the answer (HTTP 200) could not be read', status: res.status, code: null, requestId };
  const b = body as { audio_base64?: unknown; alignment?: unknown; normalized_alignment?: unknown } | null;
  const audio = b && typeof b.audio_base64 === 'string' ? Buffer.from(b.audio_base64, 'base64') : null;
  if (!audio || !audio.length) return { kind: 'unknown', why: 'the answer (HTTP 200) had no audio', status: res.status, code: null, requestId };
  return { kind: 'ok', audio, alignment: b!.alignment, normalizedAlignment: b!.normalized_alignment, requestId, characterCost: res.headers.get('character-cost') };
}

/** Seconds of an MP3 of a constant-bitrate format (`mp3_<rate>_<kbps>`) from its length; null for any other format. */
export function mp3Seconds(bytes: number, outputFormat: string): number | null {
  const m = /^mp3_\d+_(\d+)$/.exec(outputFormat);
  if (!m || bytes <= 0) return null;
  return (bytes * 8) / (Number(m[1]) * 1000);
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
