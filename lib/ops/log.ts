// The structured logger (REQ-TECH-65): one JSON object per line, with the time, the level, the
// component, a message, and the job, stage and attempt where given.
//
// How it keeps out what must never be logged (a credential, a creator's idea text, a provider's
// full reply):
// - The message must be a string literal in the source (the type `Literal<M>` refuses a `string`
//   variable or a template with a variable in it at compile time), so text that arrives at run time
//   cannot become a message. At run time it is also cut to MESSAGE_MAX characters and checked for
//   credentials.
// - Fields are a fixed set of names, each with a fixed shape: ids, stage names, small whole numbers
//   and identifier-like codes (no spaces). A field not in the set, or a value not of its shape, is
//   dropped and counted (`dropped` in the line, and the logger's own counter). An idea, a script or a
//   reply is free text with spaces and fails every shape.
// - Every string that is kept is checked against lib/host/secrets.ts's findSecret (the control
//   plane's own credential values, and the shapes credentials have); a hit is replaced by
//   "[redacted]" and counted.
// - An error is logged as its name and code only, never its message: an error's message is where a
//   provider's reply or a connection string usually ends up. The full error stays where it already
//   is, server-side (job_attempts.error, alerts.detail).
import { findSecret } from '../host/secrets';
import { STAGES } from '../jobs/stages';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';
const LEVELS: readonly LogLevel[] = ['debug', 'info', 'warn', 'error'];

/**
 * A string literal type. `string` (a variable) and a pattern such as `idea: ${string}` (a template with
 * a variable in it) become never: a record keyed by either is an index signature, which `{}` satisfies;
 * a record keyed by a literal has a required key, which `{}` does not.
 */
// eslint-disable-next-line @typescript-eslint/no-empty-object-type
export type Literal<M extends string> = {} extends Record<M, 1> ? never : M;

/** The fields a log line may carry. Anything else is dropped and counted. */
export interface LogFields {
  jobId?: string;
  stage?: string;
  attempt?: number;
  /** A scheduled task's name, an alert kind, an outcome, a code: identifiers, no spaces. */
  task?: string;
  kind?: string;
  outcome?: string;
  code?: string;
  /** Opaque ids without spaces (a worker's or a scheduler's id). */
  workerId?: string;
  schedulerId?: string;
  /** Whole, non-negative numbers. */
  alertId?: number;
  count?: number;
  durationMs?: number;
  httpStatus?: number;
  credits?: number;
  costMicros?: number;
  frame?: number;
  bytes?: number;
  /** A claim's fence (lib/jobs). */
  fence?: number;
  /** An error: only its name and code are logged. */
  error?: unknown;
}

export type Log = <M extends string>(level: LogLevel, message: Literal<M>, fields?: LogFields) => void;

export interface Logger {
  log: Log;
  /** Fields dropped or values redacted since the logger was made. */
  readonly dropped: number;
  readonly redacted: number;
}

export const MESSAGE_MAX = 200;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const IDENT = /^[A-Za-z][A-Za-z0-9_.:-]{0,63}$/;
const OPAQUE = /^[A-Za-z0-9_.:-]{1,64}$/;
const WHOLE = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
const STAGE_NAMES: readonly string[] = STAGES;

type Shape = (v: unknown) => boolean;
const str = (re: RegExp): Shape => (v) => typeof v === 'string' && re.test(v);
const FIELD_SHAPES: Record<Exclude<keyof LogFields, 'error'>, Shape> = {
  jobId: str(UUID),
  stage: (v) => typeof v === 'string' && STAGE_NAMES.includes(v),
  attempt: (v) => WHOLE(v) && v >= 1 && v <= 3,
  task: str(IDENT),
  kind: str(IDENT),
  outcome: str(IDENT),
  code: str(IDENT),
  workerId: str(OPAQUE),
  schedulerId: str(OPAQUE),
  alertId: WHOLE,
  count: WHOLE,
  durationMs: WHOLE,
  httpStatus: (v) => WHOLE(v) && v >= 100 && v <= 599,
  credits: WHOLE,
  costMicros: WHOLE,
  frame: WHOLE,
  bytes: WHOLE,
  fence: WHOLE,
};

export interface LoggerOptions {
  /** Which part of the system writes: 'worker', 'scheduler', 'control_plane', ... (an identifier). */
  component: string;
  /** Where a line goes. Default: standard output, one line each. */
  write?: (line: string) => void;
  /** The clock, for tests. */
  now?: () => Date;
  /** The environment whose credential values are refused. Default: process.env. */
  env?: Record<string, string | undefined>;
}

/** Writes lines by the rules above; createLogger and createEventLog are two ways in. */
function makeWriter(options: LoggerOptions) {
  if (!IDENT.test(options.component)) throw new Error('a logger component is an identifier (letters, digits, _ . : -)');
  const write = options.write ?? ((line: string) => void process.stdout.write(line + '\n'));
  const now = options.now ?? (() => new Date());
  const env = options.env ?? process.env;
  const counts = { dropped: 0, redacted: 0 };

  const clean = (s: string): string => {
    if (findSecret(s, env) === null) return s;
    counts.redacted++;
    return '[redacted]';
  };

  const emit = (level: LogLevel, component: string, message: string, fields: LogFields = {}) => {
    const line: Record<string, unknown> = {
      time: now().toISOString(),
      level: LEVELS.includes(level) ? level : 'error',
      component,
      message: clean(typeof message === 'string' ? message.slice(0, MESSAGE_MAX) : String(message).slice(0, MESSAGE_MAX)),
    };
    let droppedHere = 0;
    const source = fields !== null && typeof fields === 'object' ? (fields as Record<string, unknown>) : {};
    for (const [name, value] of Object.entries(source)) {
      if (value === undefined) continue;
      if (name === 'error') {
        const e = value as { name?: unknown; code?: unknown };
        const errName = e instanceof Error && typeof e.name === 'string' && IDENT.test(e.name) ? e.name : 'Error';
        line.errorName = clean(errName);
        if ((typeof e?.code === 'string' && IDENT.test(e.code)) || WHOLE(e?.code)) line.errorCode = typeof e.code === 'string' ? clean(e.code) : e.code;
        continue;
      }
      const shape = (FIELD_SHAPES as Record<string, Shape | undefined>)[name];
      if (!shape || !shape(value)) {
        droppedHere++;
        continue;
      }
      line[name] = typeof value === 'string' ? clean(value) : value;
    }
    if (droppedHere > 0) {
      counts.dropped += droppedHere;
      line.dropped = droppedHere;
    }
    write(JSON.stringify(line));
  };
  return { emit, counts };
}

export function createLogger(options: LoggerOptions): Logger {
  const { emit, counts } = makeWriter(options);
  const log = ((level: LogLevel, message: string, fields: LogFields = {}) => emit(level, options.component, message, fields)) as Log;
  return {
    log,
    get dropped() {
      return counts.dropped;
    },
    get redacted() {
      return counts.redacted;
    },
  };
}

/**
 * One log call as an event object: lib/pipeline's shape ({ level, component, message, job, stage,
 * attempt, ...extra }). Any other property is a field, by the same rules as createLogger's.
 */
export interface LogEvent {
  level: LogLevel;
  component?: string;
  message: string;
  /** The job's id (lib/pipeline's name for it); written as jobId. */
  job?: string;
  stage?: string;
  attempt?: number;
  [field: string]: unknown;
}

export type EventLog = (event: LogEvent) => void;

/** lib/pipeline's names for fields this logger knows by another name. */
const EVENT_ALIASES: Record<string, keyof LogFields> = { job: 'jobId', worker: 'workerId', ms: 'durationMs' };
/** Text a fixed message never holds: a JSON body or a quoted reply. */
const NOT_A_SENTENCE = /[{}"\n\r]/;

/**
 * REQ-TECH-65 for code that logs event objects (lib/pipeline's `Log`): a function of that shape that
 * writes through the same rules as createLogger. The event's component is used if it is an identifier
 * (else `options.component`); `job`, `worker` and `ms` are written as jobId, workerId and durationMs;
 * every other property must be one of LogFields' names in its shape or it is dropped and counted. A
 * string `error` (an error's text, as lib/pipeline's errorText makes it) is dropped: only an Error's
 * name and code are ever written. A message cannot be checked for being a literal here, so at run time
 * it is cut to MESSAGE_MAX, refused if it holds a credential, and replaced if it looks like a reply
 * (braces, quotes or a line break): callers must still pass fixed sentences.
 *
 * Adopting it in lib/pipeline: `const log = deps.log ?? createEventLog({ component: 'worker' })` in
 * place of jsonLog (its Log type is this function's shape).
 */
export function createEventLog(options: LoggerOptions): EventLog & { readonly dropped: number; readonly redacted: number } {
  const { emit, counts } = makeWriter(options);
  const ev = ((event: LogEvent) => {
    const e = event !== null && typeof event === 'object' ? event : ({ level: 'error', message: 'log event was not an object' } as LogEvent);
    const { level, component, message, ...rest } = e;
    const fields: Record<string, unknown> = {};
    for (const [name, value] of Object.entries(rest)) {
      if (value === undefined) continue;
      if (name === 'error' && !(value instanceof Error)) {
        fields.errorText = value; // not a LogFields name: dropped and counted
        continue;
      }
      fields[EVENT_ALIASES[name] ?? name] = value;
    }
    const text = typeof message === 'string' ? message : String(message);
    const safeMessage = NOT_A_SENTENCE.test(text) ? '[message dropped: not a fixed sentence]' : text;
    emit(level, typeof component === 'string' && IDENT.test(component) ? component : options.component, safeMessage, fields as LogFields);
  }) as EventLog & { readonly dropped: number; readonly redacted: number };
  Object.defineProperties(ev, {
    dropped: { get: () => counts.dropped },
    redacted: { get: () => counts.redacted },
  });
  return ev;
}
