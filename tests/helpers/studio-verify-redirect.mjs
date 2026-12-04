// TEST-ONLY preload for tests/studio-verify-real.spec.ts (a Verifier's): loaded into tools/studio/server.ts with
// NODE_OPTIONS=--import=<this file>, so the studio's REAL mode (no --dry) can be driven with fake keys and no provider
// is ever reached. Every request the studio's own process would make to api.anthropic.com (the gateway's https.request)
// or api.elevenlabs.io (lib/voice's fetch) goes to the local stand-in named in VF_VERIFY_ANTHROPIC_URL /
// VF_VERIFY_ELEVENLABS_URL instead. Without both, the process refuses to load: nothing can reach a real provider.
// Any other request to a host with "anthropic" or "elevenlabs" in its name throws.
import http from 'node:http';
import https from 'node:https';

const A = process.env.VF_VERIFY_ANTHROPIC_URL;
const E = process.env.VF_VERIFY_ELEVENLABS_URL;
if (!A || !E) throw new Error('studio-verify-redirect: VF_VERIFY_ANTHROPIC_URL and VF_VERIFY_ELEVENLABS_URL must both be set');
const TO = { 'api.anthropic.com': new URL(A), 'api.elevenlabs.io': new URL(E) };
const PROVIDER = /anthropic|elevenlabs/i;

const origRequest = https.request;
https.request = function patchedRequest(opts, ...rest) {
  if (typeof opts === 'string' || opts instanceof URL) {
    const u = new URL(String(opts));
    if (PROVIDER.test(u.hostname)) throw new Error(`studio-verify-redirect: blocked ${u.hostname}`);
    return origRequest.call(this, opts, ...rest);
  }
  const host = String(opts.hostname ?? opts.host ?? '');
  const to = TO[host];
  if (!to) {
    if (PROVIDER.test(host)) throw new Error(`studio-verify-redirect: blocked ${host}`);
    return origRequest.call(this, opts, ...rest);
  }
  return http.request({ ...opts, protocol: 'http:', hostname: to.hostname, host: to.hostname, port: Number(to.port), agent: false }, ...rest);
};
https.get = function patchedGet(...args) { const r = https.request(...args); r.end(); return r; };

const origFetch = globalThis.fetch;
globalThis.fetch = function patchedFetch(input, init) {
  const u = new URL(typeof input === 'string' || input instanceof URL ? String(input) : input.url);
  const to = TO[u.hostname];
  if (to) {
    u.protocol = 'http:';
    u.hostname = to.hostname;
    u.port = to.port;
    return origFetch(u.toString(), init);
  }
  if (PROVIDER.test(u.hostname)) return Promise.reject(new Error(`studio-verify-redirect: blocked ${u.hostname}`));
  return origFetch(input, init);
};
process.stdout.write('STUDIO-VERIFY-REDIRECT loaded (no real provider can be reached)\n');
