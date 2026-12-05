// The request body check that runs before anything about a request is recorded or forwarded (REQ-TECH-70, 72), in
// plain JavaScript so that a worker thread can load it with no TypeScript loader (G4-2 of
// docs/verification/credits-gateway-4-2026-12-04.md: a large body is checked off the event loop, ./body-worker.mjs).
// The gateway runs the SAME function on its main thread for small bodies and in the worker for large ones, so there is
// one definition of what is accepted. Types: ./body-check.d.mts. The scan's design is described in ./json.ts.

/** Deepest nesting accepted (see ./json.ts). */
export const MAX_JSON_DEPTH = 64;
/** Most keys and values accepted in one body (see ./json.ts). */
export const MAX_JSON_VALUES = 1_000_000;

/** The path of `key` in the object at the top of the stack, built only when needed (a duplicate was found). */
function pathOf(stack, key) {
  let p = '';
  for (let d = 0; d < stack.length - 1; d++) {
    const f = stack[d];
    p = f.obj ? (p ? `${p}.${f.last}` : f.last) : `${p}[${f.index}]`;
    if (p.length > 400) break;
  }
  return (p ? `${p}.${key}` : key).slice(0, 200);
}

/** One pass over the text: refused past the limits, else the first duplicated key (see ./json.ts). */
export function scanJson(text, limits = {}) {
  const maxDepth = limits.maxDepth ?? MAX_JSON_DEPTH;
  const maxValues = limits.maxValues ?? MAX_JSON_VALUES;
  const stack = [];
  let values = 0;
  let duplicate = null;
  const n = text.length;
  let i = 0;
  while (i < n) {
    const ch = text.charCodeAt(i);
    if (ch === 0x22 /* " */) {
      // A string: find its closing quote, skipping escaped characters (each run of backslashes is read once).
      let j = i + 1;
      let escaped = false;
      for (;;) {
        const q = text.indexOf('"', j);
        if (q === -1) return { ok: false, reason: 'invalid', detail: 'a string is not closed' };
        let b = q - 1;
        let slashes = 0;
        while (b > i && text.charCodeAt(b) === 0x5c) { slashes++; b--; }
        if (slashes % 2 === 0) { j = q; break; }
        escaped = true;
        j = q + 1;
      }
      if (++values > maxValues) return { ok: false, reason: 'values', detail: `more than ${maxValues} keys and values` };
      const top = stack[stack.length - 1];
      if (top && top.obj && top.expectKey) {
        let raw = text.slice(i + 1, j);
        if (escaped || raw.includes('\\')) {
          try { raw = JSON.parse(text.slice(i, j + 1)); } catch { return { ok: false, reason: 'invalid', detail: 'a key\'s escapes cannot be read' }; }
        }
        if (duplicate === null && top.keys.has(raw)) duplicate = pathOf(stack, raw);
        top.keys.add(raw);
        top.last = raw;
        top.expectKey = false;
      }
      i = j + 1;
      continue;
    }
    if (ch === 0x7b /* { */ || ch === 0x5b /* [ */) {
      if (stack.length >= maxDepth) return { ok: false, reason: 'depth', detail: `nested deeper than ${maxDepth} levels` };
      if (++values > maxValues) return { ok: false, reason: 'values', detail: `more than ${maxValues} keys and values` };
      stack.push(ch === 0x7b ? { obj: true, keys: new Set(), expectKey: true, last: '' } : { obj: false, index: 0 });
      i++;
      continue;
    }
    if (ch === 0x7d /* } */ || ch === 0x5d /* ] */) { stack.pop(); i++; continue; }
    if (ch === 0x2c /* , */) {
      const top = stack[stack.length - 1];
      if (top) { if (top.obj) top.expectKey = true; else top.index++; }
      i++;
      continue;
    }
    // A number or a literal (true, false, null) starts here: counted once, then skipped to its end.
    if (ch === 0x2d /* - */ || (ch >= 0x30 && ch <= 0x39) || ch === 0x74 /* t */ || ch === 0x66 /* f */ || ch === 0x6e /* n */) {
      if (++values > maxValues) return { ok: false, reason: 'values', detail: `more than ${maxValues} keys and values` };
      i++;
      while (i < n) {
        const c = text.charCodeAt(i);
        if (c === 0x2c || c === 0x7d || c === 0x5d || c === 0x22 || c === 0x7b || c === 0x5b || c === 0x3a || c === 0x20 || c === 0x0a || c === 0x0d || c === 0x09) break;
        i++;
      }
      continue;
    }
    i++;
  }
  return { ok: true, duplicate };
}

const isObj = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);
/** Top-level fields the request check (lib/gateway/usage.ts unpriceableRequest) reads by value. */
const CHECKED_VALUE = new Set(['model', 'speed', 'service_tier', 'inference_geo']);
/** Keys of an object kept by name: `type`, and any key equal to it but for case (the check refuses those). */
const typeKeysOf = (o) => {
  const out = {};
  for (const k of Object.keys(o)) if (k.toLowerCase() === 'type') put(out, k, k === 'type' ? o[k] : null);
  return out;
};
/** An own property even for the key "__proto__" (JSON.parse makes it an own key; a plain assignment would not). */
const put = (o, k, v) => Object.defineProperty(o, k, { value: v, enumerable: true, writable: true, configurable: true });

/**
 * What lib/gateway/usage.ts unpriceableRequest reads of a parsed body, and nothing else: every top-level key (in
 * order, for the case check); `model`, `speed`, `service_tier`, `inference_geo` as they are; whether `container` and
 * `mcp_servers` are absent, null or (mcp_servers) an empty list; of `tools`, each tool's `type` and any key equal to
 * `type` but for case, the list's length kept; of `context_management`, its keys, and of each edit its `type` and keys
 * like it, the list's length kept. Every other value is null. unpriceableRequest gives the same answer on this as on
 * the whole body (the gateway calls it on this for every body, so every refusal test exercises it), while what is sent
 * back from a worker thread is small whatever the body (the conversation is never copied).
 */
export function projectForCheck(body) {
  const out = {};
  for (const k of Object.keys(body)) {
    const v = body[k];
    if (CHECKED_VALUE.has(k)) put(out, k, v);
    else if (k === 'container' || k === 'mcp_servers') {
      put(out, k, v === null ? null : k === 'mcp_servers' && Array.isArray(v) && v.length === 0 ? [] : 0);
    } else if (k === 'tools') {
      put(out, k, Array.isArray(v) ? v.map((t, i) => (i <= 10_000 && isObj(t) ? typeKeysOf(t) : null)) : null);
    } else if (k === 'context_management') {
      if (v === null) put(out, k, null);
      else if (!isObj(v)) put(out, k, 0);
      else {
        const cm = {};
        for (const ck of Object.keys(v)) {
          if (ck !== 'edits') { put(cm, ck, null); continue; }
          const e = v.edits;
          put(cm, 'edits', e === null ? null : !Array.isArray(e) ? 0 : e.map((x, i) => (i <= 1_000 && isObj(x) ? typeKeysOf(x) : null)));
        }
        put(out, k, cm);
      }
    } else put(out, k, null);
  }
  return out;
}

/** Strict: throws on any byte sequence that is not UTF-8 (an overlong form, a lone continuation byte, a surrogate). */
const UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

/**
 * The whole check of a /v1/messages body before JSON.parse's result is used, in order (the refusals are 400s):
 *   'utf8'      not valid UTF-8 (the third report's RISK: a lenient decoder could read another text)
 *   'scan'      nested too deep or too many keys and values (G3-1), `detail` says which
 *   'shape'     not a JSON object with a non-empty string `model`
 *   'odd_key'   a top-level key that is not printable ASCII (the third report's RISK: "ſpeed")
 *   'duplicate' a key given twice in one object, at `path` (risk a)
 *   'ok'        `model`, and `check`: projectForCheck(body), for unpriceableRequest
 * `bytes` is read, never changed.
 */
export function checkBody(bytes, limits = {}) {
  let text;
  try { text = UTF8.decode(bytes); } catch { return { verdict: 'utf8' }; }
  const scan = scanJson(text, limits);
  if (!scan.ok && scan.reason !== 'invalid') return { verdict: 'scan', detail: scan.detail };
  let parsed;
  if (scan.ok) { try { parsed = JSON.parse(text); } catch { parsed = undefined; } }
  text = undefined;
  const model = isObj(parsed) ? parsed.model : undefined;
  if (!isObj(parsed) || typeof model !== 'string' || model === '') return { verdict: 'shape' };
  const odd = Object.keys(parsed).find((k) => !/^[\x20-\x7e]+$/.test(k));
  if (odd !== undefined) return { verdict: 'odd_key', key: odd.slice(0, 40) };
  if (scan.duplicate !== null) return { verdict: 'duplicate', path: scan.duplicate, model: model.slice(0, 100) };
  // stream: whether the reply is asked for as a stream (the gateway's first-byte and silence limits; chaos finding 3)
  return { verdict: 'ok', model, check: projectForCheck(parsed), stream: parsed.stream === true };
}
