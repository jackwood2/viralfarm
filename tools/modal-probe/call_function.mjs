// Calls the deployed Restricted Function `viralfarm-function-ts-probe` / `echo` (tools/modal-probe/function_ts_target.py)
// from Node with the npm package `modal` (the same client a TypeScript control plane would use): what can be passed and
// returned (CBOR: the Function has allow_pickle=False), errors, a 3 MiB input, spawn(), and the cold start of the first
// and second call. Measurement only. Results: docs/research/modal-function-probe-2026-12-05.md.
//
//   tools/modal-probe/with-modal-env.sh node tools/modal-probe/call_function.mjs --spend-limit 0.02
//
// --spend-limit (USD) is required: refuses if the calls' worst case (each: 30 s timeout + 60 s startup + 2 s
// scale-down at 0.25 core and 0.5 GiB, priced at the 3x Sandbox rates) is over it. It does NOT deploy or stop the
// app: deploy before, and stop after with `modal app stop -y viralfarm-function-ts-probe` (see the .py file).
// Needs the npm package `modal` (default tmp/modal-js/node_modules/modal, --sdk to change).

import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

const argv = process.argv.slice(2);
const opt = (n, d) => { const i = argv.indexOf(`--${n}`); return i >= 0 ? argv[i + 1] : d; };
const limit = Number(opt('spend-limit'));
const CALLS = 6;
const worst = CALLS * (30 + 60 + 2) * (0.25 * 0.00003942 + 0.5 * 0.00000667);
if (!Number.isFinite(limit)) { console.error('refused: --spend-limit <USD> is required'); process.exit(2); }
if (worst > limit) { console.error(`refused: up to $${worst.toFixed(4)} over --spend-limit $${limit}`); process.exit(2); }

const sdkDir = path.resolve(opt('sdk', 'tmp/modal-js/node_modules/modal'));
const sdkEntry = createRequire(path.join(sdkDir, 'package.json')).resolve(sdkDir);
const { ModalClient } = await import(pathToFileURL(sdkEntry).href);
const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const outDir = path.join('tmp', 'modal-function-probe', `${stamp}-ts`);
fs.mkdirSync(outDir, { recursive: true });
const lines = [];
const log = (...a) => { const l = `[${new Date().toISOString()}] ${a.join(' ')}`; console.log(l); lines.push(l); };
const summary = (r) => JSON.stringify(r, (k, v) => (k === 'big_text' ? `string[${v.length}]` : v instanceof Uint8Array ? `Uint8Array[${v.length}]` : v));

const modal = new ModalClient();
try {
  let t = Date.now();
  const echo = await modal.functions.fromName('viralfarm-function-ts-probe', 'echo');
  log(`functions.fromName: ${Date.now() - t} ms`);

  const mixed = { s: 'text', i: 42, f: 1.5, b: true, n: null, list: [1, 'a', [2]], nested: { x: [1, 2] }, bytes: Uint8Array.of(1, 2, 3), neg: -7, big: 2 ** 40 };
  for (const which of ['first', 'second']) {
    t = Date.now();
    const r = await echo.remote([mixed], { note: which });
    log(`${which} call: ${Date.now() - t} ms (cold: single-use containers); container ${r.container}; result ${summary(r)}`);
  }

  for (const [label, value] of [['Date', new Date(0)], ['undefined in an object', { u: undefined }], ['Map', new Map([['k', 1]])], ['BigInt', 2n ** 70n]]) {
    t = Date.now();
    try {
      const r = await echo.remote([value]);
      log(`${label}: arrived as ${JSON.stringify(r.types)}; came back as ${summary(r.value_back)} (${Date.now() - t} ms)`);
    } catch (e) { log(`${label}: ${e?.constructor?.name}: ${String(e?.message).slice(0, 300)} (${Date.now() - t} ms)`); }
  }

  t = Date.now();
  const big = new Uint8Array(3 * 1024 * 1024).fill(7);
  const rb = await echo.remote([big], { note: '3 MiB input' });
  log(`3 MiB Uint8Array input: arrived as ${JSON.stringify(rb.types)} in ${Date.now() - t} ms`);

  t = Date.now();
  try { await echo.remote([], { no_such_argument: 1 }); } catch (e) {
    log(`a call the Function rejects: ${e?.constructor?.name}: ${String(e?.message).slice(0, 300)} (${Date.now() - t} ms)`);
  }

  t = Date.now();
  const fc = await echo.spawn(['spawned']);
  const rs = await fc.get();
  log(`spawn() + get(): ${Date.now() - t} ms; ${summary(rs.types)}`);
} catch (e) {
  log('ERROR', e?.stack ?? e);
  process.exitCode = 1;
} finally {
  fs.writeFileSync(path.join(outDir, 'calls.log'), lines.join('\n') + '\n');
  try { modal.close?.(); } catch {}
}
