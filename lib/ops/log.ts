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

export function createLogger(options: LoggerOptions): Logger {
  if (!IDENT.test(options.component)) throw new Error('a logger component is an identifier (letters, digits, _ . : -)');
  const write = options.write ?? ((line: string) => void process.stdout.write(line + '\n'));
  const now = options.now ?? (() => new Date());
  const env = options.env ?? process.env;
  let dropped = 0;
  let redacted = 0;

  const clean = (s: string): string => {
    if (findSecret(s, env) === null) return s;
    redacted++;
    return '[redacted]';
  };

  const log = ((level: LogLevel, message: string, fields: LogFields = {}) => {
    const line: Record<string, unknown> = {
      time: now().toISOString(),
      level: LEVELS.includes(level) ? level : 'error',
      component: options.component,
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
      dropped += droppedHere;
      line.dropped = droppedHere;
    }
    write(JSON.stringify(line));
  }) as Log;

  return {
    log,
    get dropped() {
      return dropped;
    },
    get redacted() {
      return redacted;
    },
  };
}
