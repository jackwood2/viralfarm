// Logging for the pipeline (REQ-TECH-65). Every function in lib/pipeline takes a `log` function and hands it an
// event (below); what an event may carry is the shape here. The default, `jsonLog`, writes through lib/ops's
// logger (createLogger), which keeps out what must never be logged: it takes only a fixed set of fields, each of a
// fixed shape (ids, stage names, whole numbers, identifier-like codes), logs an error as its name and code only,
// never its message, and replaces anything that looks like a credential. So a failure's text (which can carry a
// provider's reply, a key, or the creator's idea) never reaches a log line; it stays where it already is, in the
// attempt's error column and the stage's outcome, server-side.
//
// Callers still pass only ids, stage names, counts, durations, codes, file names and sizes. `memoryLog` (tests)
// keeps the events as they were given, unredacted, in memory only.
import { createLogger, type LogFields, type Logger, type LogLevel as OpsLevel } from '../ops/log';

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

const whole = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.round(v) : undefined);
const ident = (v: unknown): string | undefined => (typeof v === 'string' && /^[A-Za-z][A-Za-z0-9_.:-]{0,63}$/.test(v) ? v : undefined);

/**
 * An event's fields as lib/ops's logger takes them. Only these reach a line: the job, stage and attempt; the
 * worker's id; a kind, an outcome and a code (identifiers: a render's kind, a run's outcome, the failed checks
 * joined by ':'); whole numbers (durations, costs, bytes, counts); and an error, as its name and its `[code]`
 * only. Everything else an event carries is left out.
 */
export function opsFields(event: LogEvent): LogFields {
  const f: LogFields = {};
  if (event.job !== undefined) f.jobId = event.job;
  if (event.stage !== undefined) f.stage = event.stage;
  if (event.attempt !== undefined) f.attempt = event.attempt;
  if (event.worker !== undefined) f.workerId = String(event.worker);
  const kind = ident(event.kind), outcome = ident(event.outcome);
  if (kind) f.kind = kind;
  if (outcome) f.outcome = outcome;
  const failed = typeof event.failed === 'string' ? ident(event.failed.replace(/,/g, ':')) : undefined;
  const code = ident(event.code) ?? failed;
  if (code) f.code = code;
  const ms = whole(event.ms);
  if (ms !== undefined) f.durationMs = ms;
  for (const k of ['costMicros', 'bytes', 'frame'] as const) { const n = whole(event[k]); if (n !== undefined) f[k] = n; }
  const count = whole(event.count ?? event.frames ?? event.words ?? event.round);
  if (count !== undefined) f.count = count;
  if (event.error !== undefined) {
    // only an error's name and code: the code from an Error's `code`, or the `[code]` a worker or host error starts with
    const e = event.error;
    const text = e instanceof Error ? e.message : typeof e === 'string' ? e : '';
    const m = /^\s*(?:[A-Za-z]+: )?\[([a-z][a-z0-9-]{0,40})\]/.exec(text);
    const err = Object.assign(new Error('-'), { name: e instanceof Error ? e.name : 'Error', ...(m ? { code: m[1] } : {}) });
    if (e instanceof Error && typeof (e as { code?: unknown }).code === 'string') (err as { code?: unknown }).code = (e as { code?: unknown }).code;
    f.error = err;
  }
  return f;
}

const loggers = new Map<string, Logger>();
function opsLogger(component: string): Logger {
  const name = ident(component) ?? 'pipeline';
  let l = loggers.get(name);
  if (!l) { l = createLogger({ component: name }); loggers.set(name, l); }
  return l;
}

/** The default: one JSON object per line on stdout, through lib/ops's redacting logger. */
export const jsonLog: Log = (event) => {
  const level: OpsLevel = (['debug', 'info', 'warn', 'error'] as const).includes(event.level) ? event.level : 'error';
  // the message is a constant phrase in the pipeline's source; lib/ops still cuts it and checks it for credentials
  (opsLogger(event.component).log as (l: OpsLevel, m: string, f?: LogFields) => void)(level, String(event.message), opsFields(event));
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
