// Logging for the pipeline (REQ-TECH-65's shape). Every function in lib/pipeline takes a `log` function; the
// default writes one JSON object per line to stdout. The shared logger is being built in lib/ops/; this file
// only fixes the event's shape so it can be passed straight to that logger later.
//
// What may go in an event: ids, stage names, counts, durations, error codes, file names and sizes. What must
// not: a credential, the creator's idea text, the narration, or a provider's full reply. `redact` below trims
// any free-text field to a short, single-line form as a backstop; callers still must not pass those things.

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

export interface LogEvent {
  level: LogLevel;
  component: string;
  message: string;
  job?: string;
  stage?: string;
  attempt?: number;
  /** Anything else: numbers, short codes. Never idea text, narration or a provider's reply. */
  [extra: string]: unknown;
}

export type Log = (event: LogEvent) => void;

const MAX_TEXT = 300;

/** Shortens long strings and drops line breaks (an error message can carry a page's text). */
function redact(v: unknown): unknown {
  if (typeof v === 'string') {
    const one = v.replace(/\s+/g, ' ').trim();
    return one.length > MAX_TEXT ? `${one.slice(0, MAX_TEXT)}…` : one;
  }
  return v;
}

/** The default: one JSON object per line on stdout, with the time first. */
export const jsonLog: Log = (event) => {
  const out: Record<string, unknown> = { time: new Date().toISOString() };
  for (const [k, v] of Object.entries(event)) if (v !== undefined) out[k] = redact(v);
  process.stdout.write(`${JSON.stringify(out)}\n`);
};

/** A log that drops everything (for callers that collect events themselves). */
export const silentLog: Log = () => {};

/** Collects events in memory, for tests. */
export function memoryLog(echo?: Log): Log & { events: LogEvent[] } {
  const events: LogEvent[] = [];
  const f = ((e: LogEvent) => {
    events.push(e);
    echo?.(e);
  }) as Log & { events: LogEvent[] };
  f.events = events;
  return f;
}

/** Short text of an error for a log line or an attempt's error column (never shown to a creator). */
export function errorText(e: unknown): string {
  const s = e instanceof Error ? `${e.name === 'Error' ? '' : `${e.name}: `}${e.message}` : String(e);
  return String(redact(s));
}
