// Measuring a reply from a copy of its bytes, while the bytes themselves go on to the client untouched
// (REQ-TECH-70, 72).
//
// A streamed reply: input and cache counts from `message_start`, then each `message_delta`'s usage taken as
// cumulative (a field it carries replaces the one before; null leaves it), the final output count from the last.
// The stream counts as read to its end only with a `message_delta` carrying output_tokens, a `message_stop`, no
// `error` event, and the connection ended cleanly (the caller's part).
//
// The gateway asks the provider for an uncompressed reply (Accept-Encoding: identity, see ./server.ts). If one comes
// compressed anyway, a copy is decoded here for gzip, deflate and br; any other encoding leaves the call unconfirmed.
import zlib from 'node:zlib';
import { readUsage } from './usage';
import type { ReportedUsage } from './types';

export type Measured =
  /** Priced exactly (./usage.ts). */
  | { kind: 'usage'; usage: ReportedUsage }
  /** The body carries no usage (an error reply). */
  | { kind: 'absent' }
  /** The body could not be parsed. */
  | { kind: 'invalid'; reason: string }
  /** A stream without its final usage, or with an error event. */
  | { kind: 'incomplete'; reason: string }
  /**
   * Usage that the price table cannot price exactly. `floor`: what could be read, to be priced at the standard table
   * and deducted as a floor (./usage.ts); absent when not even the input and output counts could be read.
   */
  | { kind: 'rejected'; reason: string; floor?: { usage: ReportedUsage; unknownFields: string[] } }
  /** The copy could not be decoded. */
  | { kind: 'undecodable'; reason: string };

interface Reader {
  push(chunk: Buffer): void;
  result(): Measured;
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

class JsonReader implements Reader {
  private chunks: Buffer[] = [];
  private size = 0;
  private tooLarge = false;
  constructor(private max: number) {}
  push(chunk: Buffer) {
    if (this.tooLarge) return;
    this.size += chunk.length;
    if (this.size > this.max) { this.tooLarge = true; this.chunks = []; return; }
    this.chunks.push(chunk);
  }
  result(): Measured {
    if (this.tooLarge) return { kind: 'invalid', reason: `the reply is larger than ${this.max} bytes, too large to measure` };
    let body: unknown;
    try { body = JSON.parse(Buffer.concat(this.chunks).toString('utf8')); } catch { return { kind: 'invalid', reason: 'the reply body is not JSON' }; }
    if (!isObj(body)) return { kind: 'invalid', reason: 'the reply body is not a JSON object' };
    if (body.usage === undefined || body.usage === null) return { kind: 'absent' };
    return reading(body.usage, body.model);
  }
}

function reading(raw: unknown, model: unknown): Measured {
  const r = readUsage(raw, model);
  if (r.ok) return { kind: 'usage', usage: r.usage };
  return r.floor ? { kind: 'rejected', reason: r.reason, floor: r.floor } : { kind: 'rejected', reason: r.reason };
}

class SseReader implements Reader {
  private decoder = new TextDecoder('utf-8');
  private buf = '';
  private model: unknown = null;
  private usage: Record<string, unknown> | null = null;
  private sawAny = false;
  private sawFinalUsage = false;
  private sawStop = false;
  private problem: string | null = null;
  constructor(private max: number, private onSeen?: SeenListener) {}

  push(chunk: Buffer) {
    if (this.problem) return;
    this.buf += this.decoder.decode(chunk, { stream: true });
    this.drain(false);
  }

  private drain(atEnd: boolean) {
    // A lone \r at the end may be the first half of \r\n: wait for the next chunk.
    let upTo = this.buf.length;
    if (!atEnd && this.buf.endsWith('\r')) upTo -= 1;
    let text = this.buf.slice(0, upTo).replace(/\r\n|\r/g, '\n');
    const rest = this.buf.slice(upTo);
    let i: number;
    while ((i = text.indexOf('\n\n')) !== -1) {
      this.event(text.slice(0, i));
      text = text.slice(i + 2);
      if (this.problem) { this.buf = ''; return; }
    }
    // An event not yet ended by a blank line; at the end of the stream it is dropped, as the SSE format says.
    this.buf = atEnd ? '' : text + rest;
    if (this.buf.length > this.max) { this.problem = `a stream event is larger than ${this.max} characters`; this.buf = ''; }
  }

  private event(block: string) {
    let name = 'message';
    const data: string[] = [];
    for (const line of block.split('\n')) {
      if (line === '' || line.startsWith(':')) continue;
      const c = line.indexOf(':');
      const field = c === -1 ? line : line.slice(0, c);
      let value = c === -1 ? '' : line.slice(c + 1);
      if (value.startsWith(' ')) value = value.slice(1);
      if (field === 'event') name = value;
      else if (field === 'data') data.push(value);
    }
    if (!data.length) return;
    this.sawAny = true;
    let payload: unknown;
    try { payload = JSON.parse(data.join('\n')); } catch {
      if (name.startsWith('message_') || name === 'error') this.problem = `the ${name} event's data is not JSON`;
      return;
    }
    const type = isObj(payload) && typeof payload.type === 'string' ? payload.type : name;
    if (!isObj(payload)) return;
    if (type === 'message_start') {
      const m = payload.message;
      if (!isObj(m) || !isObj(m.usage)) { this.problem = 'message_start carries no usage'; return; }
      this.model = m.model;
      this.usage = { ...m.usage };
      this.seen();
    } else if (type === 'message_delta') {
      if (!isObj(payload.usage)) return;
      if (!this.usage) { this.problem = 'message_delta before message_start'; return; }
      for (const [k, v] of Object.entries(payload.usage)) if (v !== null && v !== undefined) this.usage[k] = v;
      if (typeof payload.usage.output_tokens === 'number') this.sawFinalUsage = true;
      this.seen();
    } else if (type === 'message_stop') {
      this.sawStop = true;
    } else if (type === 'error') {
      const e = payload.error;
      this.problem = `the stream carried an error event (${isObj(e) && typeof e.type === 'string' ? e.type.slice(0, 80) : 'unknown'})`;
    }
  }

  /** Tells the listener the usage reported so far (a copy). A listener that throws changes nothing here. */
  private seen() {
    if (!this.onSeen || !this.usage) return;
    try { this.onSeen({ ...this.usage }, this.model); } catch { /* recording what was seen never fails the measure */ }
  }

  result(): Measured {
    if (!this.problem) {
      this.buf += this.decoder.decode();
      this.drain(true);
    }
    if (this.problem) return { kind: 'incomplete', reason: this.problem };
    if (!this.usage) return this.sawAny ? { kind: 'incomplete', reason: 'the stream has no message_start' } : { kind: 'absent' };
    if (!this.sawFinalUsage) return { kind: 'incomplete', reason: 'the stream ended without its final usage (message_delta)' };
    if (!this.sawStop) return { kind: 'incomplete', reason: 'the stream ended without message_stop' };
    return reading(this.usage, this.model);
  }
}

/**
 * Told, as a streamed reply passes, the usage it has reported so far: the raw `usage` object of `message_start` with
 * each later `message_delta`'s fields laid over it (cumulative, as the provider's streaming reference says), and the
 * model `message_start` named.
 */
export type SeenListener = (usage: Record<string, unknown>, model: unknown) => void;

/** Measures one reply from copies of its chunks. push() each chunk as it is passed on; finish() at a clean end. */
export class ReplyMeter {
  private reader: Reader;
  private decoder: zlib.Gunzip | zlib.Inflate | zlib.BrotliDecompress | null = null;
  private decodeDone: Promise<void> = Promise.resolve();
  private failure: string | null = null;

  constructor(opts: { sse: boolean; contentEncoding: string | undefined; maxCopyBytes: number; onSeen?: SeenListener }) {
    this.reader = opts.sse ? new SseReader(opts.maxCopyBytes, opts.onSeen) : new JsonReader(opts.maxCopyBytes);
    const enc = (opts.contentEncoding ?? '').trim().toLowerCase();
    if (enc === '' || enc === 'identity') return;
    const make = enc === 'gzip' || enc === 'x-gzip' ? () => zlib.createGunzip()
      : enc === 'deflate' ? () => zlib.createInflate()
      : enc === 'br' ? () => zlib.createBrotliDecompress()
      : null;
    if (!make) { this.failure = `the reply's content-encoding ${JSON.stringify(enc.slice(0, 40))} cannot be read`; return; }
    const d = make();
    this.decoder = d;
    d.on('data', (c: Buffer) => {
      try { this.reader.push(c); } catch (e) { this.failure = this.failure ?? `the reply could not be measured (${e instanceof Error ? e.message.slice(0, 80) : 'unknown error'})`; }
    });
    this.decodeDone = new Promise<void>((resolve) => {
      d.on('end', () => resolve());
      d.on('error', (e) => { this.failure = `the reply could not be decoded (${e.message.slice(0, 80)})`; resolve(); });
    });
  }

  /** Never throws: a copy that cannot be read for any reason leaves the call unmeasured (W3). */
  push(chunk: Buffer) {
    if (this.failure) return;
    try {
      if (this.decoder) this.decoder.write(chunk);
      else this.reader.push(chunk);
    } catch (e) {
      this.failure = `the reply could not be measured (${e instanceof Error ? e.message.slice(0, 80) : 'unknown error'})`;
    }
  }

  /** Never rejects: a reply that cannot be measured for any reason is 'invalid' (W3). */
  async finish(): Promise<Measured> {
    try {
      if (this.decoder && !this.failure) {
        this.decoder.end();
        await this.decodeDone;
      }
      if (this.failure) return { kind: 'undecodable', reason: this.failure };
      return this.reader.result();
    } catch (e) {
      return { kind: 'invalid', reason: `the reply could not be measured (${e instanceof Error ? e.message.slice(0, 80) : 'unknown error'})` };
    }
  }

  /** The reply was cut: drop the copy. */
  discard() {
    this.failure = this.failure ?? 'discarded';
    this.decoder?.destroy();
  }
}
