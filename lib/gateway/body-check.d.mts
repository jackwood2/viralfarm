// Types for ./body-check.mjs (plain JavaScript so a worker thread can load it; see that file).
import type { JsonLimits, JsonScan } from './json';

export declare const MAX_JSON_DEPTH: number;
export declare const MAX_JSON_VALUES: number;
export declare function scanJson(text: string, limits?: JsonLimits): JsonScan;
export declare function projectForCheck(body: Record<string, unknown>): Record<string, unknown>;

export type BodyVerdict =
  | { verdict: 'utf8' }
  | { verdict: 'scan'; detail: string }
  | { verdict: 'shape' }
  | { verdict: 'odd_key'; key: string }
  | { verdict: 'duplicate'; path: string; model: string }
  | { verdict: 'ok'; model: string; check: Record<string, unknown>; stream?: boolean };

export declare function checkBody(bytes: Uint8Array, limits?: JsonLimits): BodyVerdict;
