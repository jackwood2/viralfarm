// Loaded into every Node program the chaos suite starts (`node --import <this file> ...`). It changes nothing a
// program does unless one of the settings below is given, except the network guard, which only refuses.
//
// 1. THE NETWORK GUARD (always on): a socket to anything but this machine (127.0.0.1, ::1, localhost, a Unix socket)
//    is refused before it connects: the socket is destroyed with an error and one line `CHAOS NETWORK GUARD BLOCKED
//    <host>:<port>` goes to standard error, which the harness treats as a failure of the run. So no request can reach
//    a real provider, whatever a program is configured to do.
// 2. THE MODEL'S ADDRESS (CHAOS_MODEL_URL, http://127.0.0.1:<port>): tools/worker/run-worker.ts has no setting for
//    the model provider's address outside --dry mode (it names https://api.anthropic.com in its code; a product gap the
//    suite reports). A request made with node:https to api.anthropic.com is sent instead, over plain HTTP, to the
//    suite's stand-in for Anthropic's API. Nothing else is redirected.
// 3. THE CLOCK (CHAOS_CLOCK_FILE): the file holds a whole number of milliseconds, read every 100 ms; `Date.now()` and
//    `new Date()` (no arguments) in this process are moved by it, as a jump of the machine's wall clock would move
//    them. Timers and `performance.now()` (monotonic) are not moved, as a real wall-clock jump does not move them.
//    Child processes (the Agent SDK's program, ffmpeg, docker) are not moved; nor is the database's clock.
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { syncBuiltinESMExports } from 'node:module';

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1', '::ffff:127.0.0.1', '[::1]']);

// ---------------------------------------------------------------------------------------------------
// 1. The network guard
// ---------------------------------------------------------------------------------------------------
const realConnect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function chaosGuardedConnect(...args) {
  let opts = null;
  let port;
  let host;
  const a0 = args[0];
  if (Array.isArray(a0)) opts = a0[0];
  else if (a0 !== null && typeof a0 === 'object') opts = a0;
  else if (typeof a0 === 'number' || (typeof a0 === 'string' && /^\d+$/.test(a0))) { port = a0; host = typeof args[1] === 'string' ? args[1] : 'localhost'; }
  else if (typeof a0 === 'string') opts = { path: a0 };
  if (opts) {
    if (opts.path) return realConnect.apply(this, args);
    port = opts.port;
    host = opts.host ?? 'localhost';
  }
  if (!LOOPBACK.has(String(host))) {
    try { process.stderr.write(`CHAOS NETWORK GUARD BLOCKED ${host}:${port}\n`); } catch { /* closed */ }
    const err = Object.assign(new Error(`chaos network guard: ${host}:${port} is not this machine`), { code: 'ECONNREFUSED' });
    process.nextTick(() => this.destroy(err));
    return this;
  }
  return realConnect.apply(this, args);
};

// ---------------------------------------------------------------------------------------------------
// 2. The model's address
// ---------------------------------------------------------------------------------------------------
const modelUrl = process.env.CHAOS_MODEL_URL?.trim();
if (modelUrl) {
  const target = new URL(modelUrl);
  if (target.protocol !== 'http:' || !LOOPBACK.has(target.hostname)) throw new Error('CHAOS_MODEL_URL must be http://127.0.0.1:<port>');
  const agent = new http.Agent({ keepAlive: true });
  const realRequest = https.request;
  const realGet = https.get;
  const redirect = (args, fn) => {
    let url = null;
    let opts = {};
    let cb;
    for (const a of args) {
      if (typeof a === 'string' || a instanceof URL) url = new URL(String(a));
      else if (typeof a === 'function') cb = a;
      else if (a && typeof a === 'object') opts = a;
    }
    const hostname = url ? url.hostname : (opts.hostname ?? opts.host ?? '');
    if (String(hostname).replace(/:\d+$/, '') !== 'api.anthropic.com') return null;
    const path = url ? `${url.pathname}${url.search}` : (opts.path ?? '/');
    const headers = { ...(opts.headers ?? {}) };
    for (const k of Object.keys(headers)) if (k.toLowerCase() === 'host') delete headers[k];
    const o = { method: opts.method ?? 'GET', headers, protocol: 'http:', hostname: target.hostname, port: Number(target.port), path, agent, signal: opts.signal, timeout: opts.timeout };
    return cb ? fn(o, cb) : fn(o);
  };
  https.request = function chaosRequest(...args) { return redirect(args, http.request) ?? realRequest.apply(this, args); };
  https.get = function chaosGet(...args) { return redirect(args, http.get) ?? realGet.apply(this, args); };
}

// ---------------------------------------------------------------------------------------------------
// 3. The clock
// ---------------------------------------------------------------------------------------------------
const clockFile = process.env.CHAOS_CLOCK_FILE?.trim();
if (clockFile) {
  const RealDate = Date;
  let offset = 0;
  const read = () => {
    try { const v = Number(fs.readFileSync(clockFile, 'utf8').trim()); offset = Number.isFinite(v) ? v : 0; } catch { offset = 0; }
  };
  read();
  setInterval(read, 100).unref();
  class ChaosDate extends RealDate {
    constructor(...a) {
      if (a.length === 0) super(RealDate.now() + offset);
      else super(...a);
    }
    static now() { return RealDate.now() + offset; }
  }
  globalThis.Date = ChaosDate;
}

syncBuiltinESMExports();
