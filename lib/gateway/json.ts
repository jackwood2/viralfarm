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
import { MAX_JSON_DEPTH as SHARED_DEPTH, MAX_JSON_VALUES as SHARED_VALUES, scanJson as scan } from './body-check.mjs';

/**
 * Deepest nesting accepted. The Agent SDK's own bodies (docs/research/agent-sdk-gateway-probe-2026-12-04.md, section 1:
 * messages, content blocks, tool inputs, tool schemas, context_management) nest about a dozen levels; 64 leaves room
 * for a deep tool input or schema, and keeps the scan's stack and JSON.parse's recursion small.
 */
export const MAX_JSON_DEPTH: number = SHARED_DEPTH;
/**
 * Most keys and values (each key, string, number, literal, object and array counts one) accepted in one body. A
 * conversation filling the 1M-token context window (docs/evidence/provider-prices.md 1.2) at a few hundred tokens per
 * content block is some thousands of blocks of a few dozen values each: well under 1,000,000. The bound keeps what
 * JSON.parse builds to some tens of MB however the bytes are spent (64 MiB of "[{},{},..." would otherwise be 21
 * million objects).
 */
export const MAX_JSON_VALUES: number = SHARED_VALUES;

export interface JsonLimits {
  maxDepth?: number;
  maxValues?: number;
}

export type JsonScan =
  /** Within the limits. `duplicate`: the first key given twice in one object, as a path ("tools[0].type"), or null. */
  | { ok: true; duplicate: string | null }
  /** Refused before parsing: too deep, too many values, or a key whose escapes cannot be read (not JSON). */
  | { ok: false; reason: 'depth' | 'values' | 'invalid'; detail: string };

/**
 * One pass over the text: refused past the limits, else the first duplicated key (see the top of this file). The
 * implementation is in ./body-check.mjs, plain JavaScript, so that the gateway's worker thread for large bodies runs
 * the very same code (G4-2 of docs/verification/credits-gateway-4-2026-12-04.md).
 */
export function scanJson(text: string, limits: JsonLimits = {}): JsonScan {
  return scan(text, limits);
}

/**
 * The first duplicated key, as a path ("tools[0].type"), or null. Within the default limits; a text past them is
 * refused by the gateway before this question arises (scanJson), and gives null here.
 */
export function duplicateKey(text: string): string | null {
  const r = scanJson(text);
  return r.ok ? r.duplicate : null;
}
