// A stand-in for ElevenLabs' timed text-to-speech (the shapes of tests/helpers/voice-elevenlabs.ts) that can be told to
// be slow, fail, hang, drop the connection after reading the request, or answer nonsense, and keeps the record a bill
// would be checked against: a 200 with audio is BILLED (its `character-cost`); a request read whose answer never left
// (dropped, hung until the client went) is MAYBE billed (REQ-PROD-80's "unknown outcome"); an error answer is not.
// Each request is tagged with its project from the words the chaos model puts in the voice ("Chaos voice for <c> <p>").
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { evenAlignment } from '../../helpers/voice-elevenlabs';
import { toneWav } from '../../helpers/render-fixtures';

export type VoiceFault =
  | { kind: 'slow'; ms: number }
  | { kind: 'error'; status: number; code: string }
  | { kind: 'hang' }
  | { kind: 'drop' }
  | { kind: 'nonsense'; variant: 'not_json' | 'no_audio' | 'bad_alignment' };

export interface VoiceFaultRule { id: string; match: (r: { tag: string | null; n: number }) => boolean; fault: VoiceFault; times?: number }

export interface VoiceRecord { n: number; requestId: string; tag: string | null; characters: number; billed: 'yes' | 'maybe' | 'no'; fault: string | null; at: number }

export interface VoiceStandIn {
  url: string;
  records: VoiceRecord[];
  rules: VoiceFaultRule[];
  onRequest: ((r: { n: number; tag: string | null }) => Promise<void> | void) | null;
  inFlight(): number;
  close(): Promise<void>;
}

const TAG = /Chaos voice for ([a-z0-9]+) ([a-z0-9]+) here/;

export async function startVoiceStandIn(): Promise<VoiceStandIn> {
  const records: VoiceRecord[] = [];
  const rules: VoiceFaultRule[] = [];
  const used = new Map<string, number>();
  let n = 0;
  let inFlight = 0;
  const sockets = new Set<import('node:net').Socket>();
  const self: VoiceStandIn = { url: '', records, rules, onRequest: null, inFlight: () => inFlight, close: async () => {} };
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => { void handle(req, res, raw).catch(() => { try { res.destroy(); } catch { /* gone */ } }); });
  });
  server.on('connection', (s) => { sockets.add(s); s.on('close', () => sockets.delete(s)); });

  async function handle(req: http.IncomingMessage, res: http.ServerResponse, raw: string): Promise<void> {
    const u = new URL(req.url ?? '/', 'http://x');
    if (!/^\/v1\/text-to-speech\/[^/]+\/with-timestamps$/.test(u.pathname) || req.method !== 'POST') { res.writeHead(404); res.end('{}'); return; }
    let body: { text?: string } = {};
    try { body = JSON.parse(raw); } catch { /* empty */ }
    const text = String(body.text ?? '');
    const m = TAG.exec(text);
    const tag = m ? `${m[1]}/${m[2]}` : null;
    const me = ++n;
    const requestId = `vreq_chaos_${me}_${Math.random().toString(36).slice(2, 8)}`;
    const rec: VoiceRecord = { n: me, requestId, tag, characters: [...text].length, billed: 'no', fault: null, at: Date.now() };
    records.push(rec);
    inFlight += 1;
    try {
      if (self.onRequest) await self.onRequest({ n: me, tag });
      const rule = rules.find((r) => r.match({ tag, n: me }) && (r.times === undefined || (used.get(r.id) ?? 0) < r.times));
      let fault: VoiceFault | null = null;
      if (rule) { used.set(rule.id, (used.get(rule.id) ?? 0) + 1); fault = rule.fault; rec.fault = `${rule.id}:${fault.kind}`; }
      if (fault?.kind === 'slow') await new Promise((r) => setTimeout(r, fault.ms));
      if (fault?.kind === 'error') {
        res.writeHead(fault.status, { 'content-type': 'application/json', 'request-id': requestId });
        res.end(JSON.stringify({ detail: { type: 'error', code: fault.code, message: fault.code, request_id: requestId } }));
        return;
      }
      if (fault?.kind === 'drop') { rec.billed = 'maybe'; req.socket.destroy(); return; }
      if (fault?.kind === 'hang') { rec.billed = 'maybe'; await new Promise<void>((r) => { res.once('close', () => r()); }); return; }
      if (fault?.kind === 'nonsense' && fault.variant === 'not_json') { rec.billed = 'yes'; res.writeHead(200, { 'content-type': 'application/json', 'request-id': requestId, 'character-cost': String(rec.characters) }); res.end('<<not json>>'); return; }
      if (fault?.kind === 'nonsense' && fault.variant === 'no_audio') { rec.billed = 'yes'; res.writeHead(200, { 'content-type': 'application/json', 'request-id': requestId, 'character-cost': String(rec.characters) }); res.end('{"alignment":null}'); return; }
      const rate = Number(/^wav_(\d+)$/.exec(u.searchParams.get('output_format') ?? '')?.[1] ?? 48_000);
      const seconds = Math.max(1, rec.characters * 0.05);
      const alignment = fault?.kind === 'nonsense' && fault.variant === 'bad_alignment' ? { characters: 'x', character_start_times_seconds: [] } : evenAlignment(text, 0.05);
      const payload = JSON.stringify({ audio_base64: toneWav(seconds, { rate }).toString('base64'), alignment, normalized_alignment: alignment });
      res.writeHead(200, { 'content-type': 'application/json', 'request-id': requestId, 'character-cost': String(rec.characters) });
      rec.billed = 'maybe';
      await new Promise<void>((resolve) => {
        res.end(payload, () => { rec.billed = 'yes'; resolve(); });
        res.once('close', () => resolve());
      });
    } finally {
      inFlight -= 1;
    }
  }

  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  self.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  self.close = () => new Promise<void>((r) => { for (const s of sockets) s.destroy(); server.close(() => r()); });
  return self;
}
