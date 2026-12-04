// A local stand-in for ElevenLabs' timed text-to-speech, speaking the shapes docs/evidence/elevenlabs-api.md
// documents: POST /v1/text-to-speech/{voice_id}/with-timestamps?output_format=..., key in `xi-api-key`, body
// { text, model_id }; the answer { audio_base64, alignment, normalized_alignment } with per-character times in
// seconds; errors { detail: { type, code, message, request_id } }. Each request takes the next planned answer.
import http from 'node:http';
import type { AddressInfo } from 'node:net';

export interface SeenRequest { method: string; path: string; query: Record<string, string>; key: string | null; body: { text?: string; model_id?: string } }

export type Plan =
  | { kind: 'speak'; secondsPerCharacter?: number; alignment?: unknown; normalized?: unknown; headers?: Record<string, string> }
  | { kind: 'error'; status: number; code: string; type?: string; message?: string }
  | { kind: 'raw'; status: number; body: string }
  | { kind: 'drop' }; // the connection is closed with no answer

/** A 16-bit mono PCM WAV of `seconds` of silence at `rate` Hz. */
export function silentWav(seconds: number, rate = 48_000): Buffer {
  const data = Math.round(seconds * rate) * 2;
  const b = Buffer.alloc(44 + data);
  b.write('RIFF', 0, 'latin1'); b.writeUInt32LE(36 + data, 4); b.write('WAVE', 8, 'latin1');
  b.write('fmt ', 12, 'latin1'); b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22);
  b.writeUInt32LE(rate, 24); b.writeUInt32LE(rate * 2, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34);
  b.write('data', 36, 'latin1'); b.writeUInt32LE(data, 40);
  return b;
}

/** Every character of the text, spaces and punctuation included, each `per` seconds long, back to back. */
export function evenAlignment(text: string, per = 0.05) {
  const characters = [...text];
  return {
    characters,
    character_start_times_seconds: characters.map((_, i) => +(i * per).toFixed(3)),
    character_end_times_seconds: characters.map((_, i) => +((i + 1) * per).toFixed(3)),
  };
}

export interface ElevenLabsStandIn {
  url: string;
  requests: SeenRequest[];
  plans: Plan[];
  close(): Promise<void>;
}

export async function startElevenLabs(): Promise<ElevenLabsStandIn> {
  const requests: SeenRequest[] = [];
  const plans: Plan[] = [];
  let n = 0;
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const u = new URL(req.url ?? '/', 'http://x');
      let body: SeenRequest['body'] = {};
      try { body = JSON.parse(raw); } catch { /* recorded as empty */ }
      requests.push({ method: req.method ?? '', path: u.pathname, query: Object.fromEntries(u.searchParams), key: (req.headers['xi-api-key'] as string) ?? null, body });
      const requestId = `req-${++n}`;
      const p = plans.shift() ?? { kind: 'speak' };
      if (p.kind === 'drop') { req.socket.destroy(); return; }
      if (p.kind === 'raw') { res.writeHead(p.status, { 'content-type': 'application/json', 'request-id': requestId }); res.end(p.body); return; }
      if (p.kind === 'error') {
        res.writeHead(p.status, { 'content-type': 'application/json', 'request-id': requestId });
        res.end(JSON.stringify({ detail: { type: p.type ?? 'error', code: p.code, message: p.message ?? p.code, request_id: requestId } }));
        return;
      }
      if (!/^\/v1\/text-to-speech\/[^/]+\/with-timestamps$/.test(u.pathname) || req.method !== 'POST') { res.writeHead(404); res.end('{}'); return; }
      const text = String(body.text ?? '');
      const alignment = p.alignment !== undefined ? p.alignment : evenAlignment(text, p.secondsPerCharacter ?? 0.05);
      const seconds = [...text].length * (p.secondsPerCharacter ?? 0.05);
      const rate = Number(/^wav_(\d+)$/.exec(u.searchParams.get('output_format') ?? '')?.[1] ?? 48_000);
      res.writeHead(200, { 'content-type': 'application/json', 'request-id': requestId, 'character-cost': String([...text].length), ...(p.headers ?? {}) });
      res.end(JSON.stringify({ audio_base64: silentWav(seconds, rate).toString('base64'), alignment, normalized_alignment: p.normalized !== undefined ? p.normalized : alignment }));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    plans,
    close: () => new Promise<void>((r) => { server.closeAllConnections(); server.close(() => r()); }),
  };
}
