// Verifier's attacks on lib/gateway's measuring of a reply (REQ-TECH-70): SSE parsing under hostile chunking, odd
// usage values, compression. Mostly on ReplyMeter directly (lib/gateway/meter.ts), a few end to end.
//
// FAULT tests fail now; RISK tests pass and record behaviour. See docs/verification/credits-gateway-2026-12-04.md.
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import zlib from 'node:zlib';
import { ReplyMeter, type Measured } from '../lib/gateway/meter';
import { createGateway, type Gateway } from '../lib/gateway';
import { seeded } from './helpers/ledger-db';
import {
  startUpstream, FakeCharger, send, sseReply, wireUsage, sseEvents, chop, ANTHROPIC_HEADERS, requestBody, type Upstream,
} from './helpers/gateway';

const ev = (name: string | null, data: unknown, eol = '\n') =>
  `${name === null ? '' : `event: ${name}${eol}`}data: ${typeof data === 'string' ? data : JSON.stringify(data)}${eol}${eol}`;
const start = (model: string, usage: Record<string, unknown>) => ({ type: 'message_start', message: { id: 'msg_x', type: 'message', role: 'assistant', model, content: [], usage } });
const delta = (usage: Record<string, unknown>) => ({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage });
const STOP = { type: 'message_stop' };

async function measure(chunks: (string | Buffer)[], opts: { encoding?: string } = {}): Promise<Measured> {
  const m = new ReplyMeter({ sse: true, contentEncoding: opts.encoding, maxCopyBytes: 64 * 1024 * 1024 });
  for (const c of chunks) m.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
  return m.finish();
}
const usageOf = (r: Measured) => (r.kind === 'usage' ? r.usage : r);

const STREAM = (eol: string) =>
  ev('message_start', start('claude-sonnet-5-5', { ...wireUsage({ input: 1000, output: 1, cacheRead: 200, cache5m: 30, cache1h: 4 }) }), eol) +
  ev('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }, eol) +
  ev('ping', { type: 'ping' }, eol) +
  `: a comment line${eol}${eol}` +
  ev('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'café — 🐈 日本語 ' } }, eol) +
  ev('content_block_stop', { type: 'content_block_stop', index: 0 }, eol) +
  ev('message_delta', delta({ output_tokens: 321 }), eol) +
  ev('message_stop', STOP, eol);
const EXPECTED = { model: 'claude-sonnet-5-5', inputTokens: 1000, outputTokens: 321, cacheReadInputTokens: 200, cacheWrite5mInputTokens: 30, cacheWrite1hInputTokens: 4 };

describe('SSE measuring under hostile chunking (Verifier)', () => {
  for (const [label, eol] of [['LF', '\n'], ['CRLF', '\r\n'], ['CR', '\r']] as const) {
    it(`${label} line ends: split at every byte position into two chunks, the usage is the same`, async () => {
      const whole = Buffer.from(STREAM(eol));
      for (let i = 0; i <= whole.length; i++) {
        const r = await measure([whole.subarray(0, i), whole.subarray(i)]);
        expect(usageOf(r), `split at ${i}`).toEqual(EXPECTED);
      }
    });
  }

  it('seeded random splits into 1 to 40 pieces, mixed line ends, 300 runs: always the same usage', async () => {
    const rnd = seeded(7070);
    for (let run = 0; run < 300; run++) {
      const eol = ['\n', '\r\n', '\r'][Math.floor(rnd() * 3)];
      const whole = Buffer.from(STREAM(eol));
      const cuts = Array.from({ length: Math.floor(rnd() * 40) }, () => Math.floor(rnd() * whole.length)).sort((a, b) => a - b);
      const pieces: Buffer[] = [];
      let at = 0;
      for (const c of cuts) { pieces.push(whole.subarray(at, c)); at = c; }
      pieces.push(whole.subarray(at));
      expect(usageOf(await measure(pieces)), `run ${run}`).toEqual(EXPECTED);
    }
  });

  it('one byte at a time, with a 4-byte emoji and CRLF: the same usage', async () => {
    const whole = Buffer.from(STREAM('\r\n'));
    expect(usageOf(await measure(chop(whole, 1)))).toEqual(EXPECTED);
  });

  it('a very large event (8 MiB of text in one delta) is passed over and the usage still read', async () => {
    const big = 'é'.repeat(4 * 1024 * 1024);
    const s = ev('message_start', start('claude-sonnet-5-5', { input_tokens: 10, output_tokens: 1 })) +
      ev('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: big } }) +
      ev('message_delta', delta({ output_tokens: 5 })) + ev('message_stop', STOP);
    const t = Date.now();
    const r = await measure(chop(Buffer.from(s), 16 * 1024));
    expect(Date.now() - t).toBeLessThan(10_000);
    expect(r).toMatchObject({ kind: 'usage', usage: { inputTokens: 10, outputTokens: 5 } });
  });

  it('an event larger than maxCopyBytes leaves the call unconfirmed', async () => {
    const m = new ReplyMeter({ sse: true, contentEncoding: '', maxCopyBytes: 1000 });
    m.push(Buffer.from(ev('message_start', start('claude-sonnet-5-5', { input_tokens: 10, output_tokens: 1 }))));
    m.push(Buffer.from('event: content_block_delta\ndata: ' + 'x'.repeat(5000)));
    m.push(Buffer.from('\n\n' + ev('message_delta', delta({ output_tokens: 5 })) + ev('message_stop', STOP)));
    expect((await m.finish()).kind).toBe('incomplete');
  });

  it('data lines without an event name, with the type in the data, are read; an event name that disagrees with the data\'s type follows the data', async () => {
    const s = ev(null, start('claude-sonnet-5-5', { input_tokens: 10, output_tokens: 1 })) + ev('ping', delta({ output_tokens: 7 })) + ev(null, STOP);
    expect(usageOf(await measure([s]))).toMatchObject({ inputTokens: 10, outputTokens: 7 });
  });

  it('missing final usage, usage only in message_start, message_delta before message_start, no message_stop: all incomplete', async () => {
    const s0 = ev('message_start', start('claude-sonnet-5-5', { input_tokens: 10, output_tokens: 1 }));
    for (const s of [
      s0 + ev('message_stop', STOP),
      s0 + ev('message_delta', { type: 'message_delta', delta: {} }) + ev('message_stop', STOP),
      s0 + ev('message_delta', delta({ input_tokens: 10 })) + ev('message_stop', STOP), // usage without output_tokens: the start's placeholder must not be priced
      s0 + ev('message_delta', delta({ output_tokens: null })) + ev('message_stop', STOP),
      ev('message_delta', delta({ output_tokens: 7 })) + s0 + ev('message_stop', STOP),
      s0 + ev('message_delta', delta({ output_tokens: 7 })),
      s0 + ev('message_delta', delta({ output_tokens: 7 })) + 'event: message_stop\ndata: {"type":"message_stop"}', // last event not ended by a blank line
    ]) {
      expect((await measure([s])).kind, s.slice(-80)).toBe('incomplete');
    }
  });

  it('usage values that are strings, negative, fractional, huge or null are never priced as numbers', async () => {
    const s0 = (u: Record<string, unknown>) => ev('message_start', start('claude-sonnet-5-5', u));
    const cases: [string, string][] = [
      ['string output', s0({ input_tokens: 10, output_tokens: 1 }) + ev('message_delta', delta({ output_tokens: '400' })) + ev('message_stop', STOP)],
      ['string input', s0({ input_tokens: '10', output_tokens: 1 }) + ev('message_delta', delta({ output_tokens: 400 })) + ev('message_stop', STOP)],
      ['negative', s0({ input_tokens: -10, output_tokens: 1 }) + ev('message_delta', delta({ output_tokens: 400 })) + ev('message_stop', STOP)],
      ['fraction', s0({ input_tokens: 10, output_tokens: 1 }) + ev('message_delta', delta({ output_tokens: 1.5 })) + ev('message_stop', STOP)],
      ['huge', s0({ input_tokens: 1e300, output_tokens: 1 }) + ev('message_delta', delta({ output_tokens: 4 })) + ev('message_stop', STOP)],
      ['input absent', s0({ output_tokens: 1 }) + ev('message_delta', delta({ output_tokens: 4 })) + ev('message_stop', STOP)],
      ['later string after a number', s0({ input_tokens: 10, output_tokens: 1 }) + ev('message_delta', delta({ output_tokens: 4 })) + ev('message_delta', delta({ output_tokens: '9' })) + ev('message_stop', STOP)],
      ['cache read string', s0({ input_tokens: 10, output_tokens: 1, cache_read_input_tokens: '5' }) + ev('message_delta', delta({ output_tokens: 4 })) + ev('message_stop', STOP)],
    ];
    for (const [label, s] of cases) expect((await measure([s])).kind, label).not.toBe('usage');
    // null in a delta leaves the earlier figure
    const ok = s0({ input_tokens: 10, output_tokens: 1, cache_read_input_tokens: 5 }) + ev('message_delta', delta({ output_tokens: 4, cache_read_input_tokens: null, input_tokens: null })) + ev('message_stop', STOP);
    expect(usageOf(await measure([ok]))).toMatchObject({ inputTokens: 10, outputTokens: 4, cacheReadInputTokens: 5 });
  });

  it('a message_start or error event whose data is not JSON leaves the call unconfirmed; garbage in a ping does not', async () => {
    const s0 = ev('message_start', start('claude-sonnet-5-5', { input_tokens: 10, output_tokens: 1 }));
    const tail = ev('message_delta', delta({ output_tokens: 4 })) + ev('message_stop', STOP);
    expect((await measure(['event: message_start\ndata: {not json\n\n' + tail])).kind).toBe('incomplete');
    expect((await measure([s0 + 'event: error\ndata: <html>\n\n' + tail])).kind).toBe('incomplete');
    expect((await measure([s0 + 'event: ping\ndata: <html>\n\n' + tail])).kind).toBe('usage');
  });

  it('RISK: a second message_start replaces the first one\'s usage (and model): a provider stream carrying two would be priced on the second only', async () => {
    const s = ev('message_start', start('claude-opus-5-5', { input_tokens: 100_000, output_tokens: 1 })) + ev('message_delta', delta({ output_tokens: 5000 })) +
      ev('message_start', start('claude-haiku-5-5', { input_tokens: 1, output_tokens: 1 })) + ev('message_stop', STOP);
    expect(usageOf(await measure([s]))).toEqual({ model: 'claude-haiku-5-5', inputTokens: 1, outputTokens: 1, cacheReadInputTokens: 0, cacheWrite5mInputTokens: 0, cacheWrite1hInputTokens: 0 });
  });

  it('RISK: a later message_delta with a smaller output count replaces the larger one (cumulative is taken on trust)', async () => {
    const s = ev('message_start', start('claude-sonnet-5-5', { input_tokens: 10, output_tokens: 1 })) + ev('message_delta', delta({ output_tokens: 5000 })) + ev('message_delta', delta({ output_tokens: 3 })) + ev('message_stop', STOP);
    expect(usageOf(await measure([s]))).toMatchObject({ outputTokens: 3 });
  });

  it('compressed copies: gzip, deflate and br split at odd places are decoded; "gzip, gzip", an unknown coding and a corrupt or truncated gzip are unconfirmed', async () => {
    const whole = Buffer.from(STREAM('\n'));
    for (const [enc, z] of [['gzip', zlib.gzipSync(whole)], ['x-gzip', zlib.gzipSync(whole)], ['deflate', zlib.deflateSync(whole)], ['br', zlib.brotliCompressSync(whole)], ['GZIP', zlib.gzipSync(whole)]] as const) {
      expect(usageOf(await measure(chop(z, 3), { encoding: enc })), enc).toEqual(EXPECTED);
    }
    const twice = zlib.gzipSync(zlib.gzipSync(whole));
    expect((await measure([twice], { encoding: 'gzip, gzip' })).kind).toBe('undecodable');
    expect((await measure([whole], { encoding: 'zstd' })).kind).toBe('undecodable');
    const gz = zlib.gzipSync(whole);
    const corrupt = Buffer.from(gz); corrupt[20] ^= 0xff; corrupt[40] ^= 0xff;
    expect((await measure([corrupt], { encoding: 'gzip' })).kind).not.toBe('usage');
    expect((await measure([gz.subarray(0, gz.length - 30)], { encoding: 'gzip' })).kind).not.toBe('usage');
  });

  it('an error event leaves the call unconfirmed even when the final usage and message_stop also came', async () => {
    const s = ev('message_start', start('claude-sonnet-5-5', { input_tokens: 10, output_tokens: 1 })) + ev('message_delta', delta({ output_tokens: 4 })) +
      ev('error', { type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } }) + ev('message_stop', STOP);
    expect((await measure([s])).kind).toBe('incomplete');
  });

  it('a JSON reply larger than maxReplyCopyBytes is not measured (unconfirmed), however valid', async () => {
    const body = JSON.stringify({ model: 'claude-sonnet-5-5', content: [{ type: 'text', text: 'x'.repeat(2000) }], usage: { input_tokens: 10, output_tokens: 2 } });
    const m = new ReplyMeter({ sse: false, contentEncoding: '', maxCopyBytes: 1000 });
    for (const c of chop(Buffer.from(body), 300)) m.push(c);
    expect((await m.finish()).kind).toBe('invalid');
  });

  it('a cache-write kind the table does not price (a 24-hour write, say) leaves the call unconfirmed; one at zero does not', async () => {
    const body = (n: number) => JSON.stringify({ model: 'claude-sonnet-5-5', usage: { input_tokens: 10, output_tokens: 2, cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 0, ephemeral_24h_input_tokens: n } } });
    for (const [n, kind] of [[500, 'rejected'], [0, 'usage']] as const) {
      const m = new ReplyMeter({ sse: false, contentEncoding: '', maxCopyBytes: 1e6 });
      m.push(Buffer.from(body(n)));
      expect((await m.finish()).kind, String(n)).toBe(kind);
    }
  });

  it('a JSON reply: usage as a string, an array, the body an array or a number, an empty body: never priced', async () => {
    for (const body of ['{"model":"claude-sonnet-5-5","usage":"x"}', '{"model":"claude-sonnet-5-5","usage":[1,2]}', '[1]', '7', '', '{"model":"claude-sonnet-5-5","usage":{"input_tokens":1,"output_tokens":"2"}}', '{"usage":{"input_tokens":1,"output_tokens":2}}']) {
      const m = new ReplyMeter({ sse: false, contentEncoding: '', maxCopyBytes: 1e6 });
      m.push(Buffer.from(body));
      expect((await m.finish()).kind, body).not.toBe('usage');
    }
  });
});

// ---------------------------------------------------------------------------------------------
// End to end: what the client receives under the same chunking is byte for byte what the provider sent.
// ---------------------------------------------------------------------------------------------
let up: Upstream;
let gw: Gateway;
let url: string;
let charger: FakeCharger;
beforeAll(async () => { up = await startUpstream(); });
afterAll(async () => { await gw?.close(); await up?.close(); });
beforeEach(async () => {
  await gw?.close();
  charger = new FakeCharger({ alice: 1e12 });
  gw = createGateway({ upstreamBaseUrl: up.url, providerApiKey: 'sk-ant-verify-sse', charger });
  url = (await gw.listen(0, '127.0.0.1')).url;
});

describe('SSE end to end (Verifier)', () => {
  it('CRLF and CR streams in 1- to 5-byte chunks: passed byte for byte and charged once each', async () => {
    const token = gw.issueRunCredential({ creatorId: 'alice', projectId: 'p' });
    for (const eol of ['\r\n', '\r']) {
      const whole = Buffer.from(STREAM(eol));
      for (const size of [1, 2, 5]) {
        up.handle(sseReply(chop(whole, size), { gapMs: 0 }));
        const r = await send(url, { headers: ANTHROPIC_HEADERS(token), body: requestBody('claude-sonnet-5-5', true) });
        expect(r.body.equals(whole)).toBe(true);
      }
    }
    await gw.settled();
    // Sonnet: 1000 x 2 + 200 x 0.1 + 30 x 2.5 + 4 x 4 + 321 x 10 = 2000 + 20 + 75 + 16 + 3210 = 5321
    expect(charger.list().map((c) => `${c.state}/${c.costUsdMicros}`)).toEqual(Array(6).fill('closed/5321'));
  });

  it('a stream whose final usage never comes, ended cleanly by the provider: the client gets every byte, the call is unconfirmed', async () => {
    const events = sseEvents('claude-sonnet-5-5', wireUsage({ input: 10, output: 1 }), 20).filter((e) => !e.includes('message_stop'));
    up.handle(sseReply(events.map((e) => Buffer.from(e))));
    const token = gw.issueRunCredential({ creatorId: 'alice', projectId: 'p' });
    const r = await send(url, { headers: ANTHROPIC_HEADERS(token), body: requestBody('claude-sonnet-5-5', true) });
    await gw.settled();
    expect(r.body.toString()).toBe(events.join(''));
    expect(charger.list().map((c) => c.state)).toEqual(['abandoned']);
  });
});
