// Reading a request body before JSON.parse ever sees it (REQ-TECH-70, 72).
//
// Two jobs, in one pass over the text, iterative, in memory bounded by the limits whatever the body:
//
// 1. Bound what JSON.parse is asked to build (G3-1 of docs/verification/credits-gateway-3-2026-12-04.md). A 57 MiB body
//    of arrays nested 30 million deep took JSON.parse 1.7 GB and the old duplicate-key scan 4.4 GB more (a frame and a
//    path string per level), and the gateway died with every other creator's call in flight. So the text is scanned
//    FIRST, with a depth counter and a count of keys and values, and refused (400) past MAX_JSON_DEPTH levels or
//    MAX_JSON_VALUES keys and values: JSON.parse then only ever builds a bounded object. What is kept while scanning is
//    one small frame per open level (at most MAX_JSON_DEPTH) and the keys of the objects still open (at most
//    MAX_JSON_VALUES); a key's path is built only when a duplicate is found.
//
// 2. Risk (a) of docs/verification/credits-gateway-2-2026-12-04.md: the gateway checks the PARSED body, the provider
//    reads the raw bytes. The only way the two can disagree about a key's value, for a text JSON.parse accepts, is a key
//    given twice in one object (JSON.parse keeps the last; another parser may keep the first; RFC 8259 leaves it open).
//    So a body with a duplicate key in ANY object, at any depth, is refused; keys are compared after their escapes are
//    decoded ("speed" and "speed" are the same key). With no duplicate, every conforming parser builds the same
//    object, so the raw bytes are forwarded unchanged (REQ-TECH-72) and the check judges what the provider will see.
//    Numbers are not compared: no field the check reads is a number it accepts.
//
// The scan does not validate the text: JSON.parse does, afterwards, on a text the scan has bounded. On text that is
// not JSON the scan still ends, in time linear in the text.

/**
 * Deepest nesting accepted. The Agent SDK's own bodies (docs/research/agent-sdk-gateway-probe-2026-12-04.md, section 1:
 * messages, content blocks, tool inputs, tool schemas, context_management) nest about a dozen levels; 64 leaves room
 * for a deep tool input or schema, and keeps the scan's stack and JSON.parse's recursion small.
 */
export const MAX_JSON_DEPTH = 64;
/**
 * Most keys and values (each key, string, number, literal, object and array counts one) accepted in one body. A
 * conversation filling the 1M-token context window (docs/evidence/provider-prices.md 1.2) at a few hundred tokens per
 * content block is some thousands of blocks of a few dozen values each: well under 1,000,000. The bound keeps what
 * JSON.parse builds to some tens of MB however the bytes are spent (64 MiB of "[{},{},..." would otherwise be 21
 * million objects).
 */
export const MAX_JSON_VALUES = 1_000_000;

export interface JsonLimits {
  maxDepth?: number;
  maxValues?: number;
}

export type JsonScan =
  /** Within the limits. `duplicate`: the first key given twice in one object, as a path ("tools[0].type"), or null. */
  | { ok: true; duplicate: string | null }
  /** Refused before parsing: too deep, too many values, or a key whose escapes cannot be read (not JSON). */
  | { ok: false; reason: 'depth' | 'values' | 'invalid'; detail: string };

type Frame = { obj: true; keys: Set<string>; expectKey: boolean; last: string } | { obj: false; index: number };

/** The path of `key` in the object at the top of the stack, built only when needed (a duplicate was found). */
function pathOf(stack: Frame[], key: string): string {
  let p = '';
  for (let d = 0; d < stack.length - 1; d++) {
    const f = stack[d];
    p = f.obj ? (p ? `${p}.${f.last}` : f.last) : `${p}[${f.index}]`;
    if (p.length > 400) break;
  }
  return (p ? `${p}.${key}` : key).slice(0, 200);
}

/** One pass over the text: refused past the limits, else the first duplicated key (see the top of this file). */
export function scanJson(text: string, limits: JsonLimits = {}): JsonScan {
  const maxDepth = limits.maxDepth ?? MAX_JSON_DEPTH;
  const maxValues = limits.maxValues ?? MAX_JSON_VALUES;
  const stack: Frame[] = [];
  let values = 0;
  let duplicate: string | null = null;
  const n = text.length;
  let i = 0;
  /** Counts a key or value; false once past the bound. */
  const count = () => ++values <= maxValues;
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
      if (!count()) return { ok: false, reason: 'values', detail: `more than ${maxValues} keys and values` };
      const top = stack[stack.length - 1];
      if (top && top.obj && top.expectKey) {
        let raw = text.slice(i + 1, j);
        if (escaped || raw.includes('\\')) {
          try { raw = JSON.parse(text.slice(i, j + 1)) as string; } catch { return { ok: false, reason: 'invalid', detail: 'a key\'s escapes cannot be read' }; }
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
      if (!count()) return { ok: false, reason: 'values', detail: `more than ${maxValues} keys and values` };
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
      if (!count()) return { ok: false, reason: 'values', detail: `more than ${maxValues} keys and values` };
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

/**
 * The first duplicated key, as a path ("tools[0].type"), or null. Within the default limits; a text past them is
 * refused by the gateway before this question arises (scanJson), and gives null here.
 */
export function duplicateKey(text: string): string | null {
  const r = scanJson(text);
  return r.ok ? r.duplicate : null;
}
