// A worker thread that checks large request bodies off the gateway's event loop (G4-2 of
// docs/verification/credits-gateway-4-2026-12-04.md: decoding, scanning and parsing a 63 MiB body took up to 0.9 s of
// the main thread, and eight at once held another creator's stream for seconds). Plain JavaScript, so it loads with
// no TypeScript loader. It runs ./body-check.mjs's checkBody, the very function the main thread runs on small bodies.
//
// Message in:  { id, buffer: ArrayBuffer (transferred), length, limits }
// Message out: { id, buffer: the same ArrayBuffer (transferred back), result: checkBody's verdict } or { id, buffer, error }
import { parentPort } from 'node:worker_threads';
import { checkBody } from './body-check.mjs';

parentPort.on('message', (m) => {
  const bytes = new Uint8Array(m.buffer, 0, m.length);
  let out;
  try { out = { id: m.id, buffer: m.buffer, result: checkBody(bytes, m.limits) }; } catch (e) {
    out = { id: m.id, buffer: m.buffer, error: e instanceof Error ? e.message.slice(0, 200) : 'unknown' };
  }
  parentPort.postMessage(out, [m.buffer]);
});
