// lib/commands' settings (REQ-PROD-72, REQ-TECH-79), read from the environment (or the `env` a caller passes) when a
// factory is made and again for each turn. Product values have no default: a missing or malformed one throws, naming
// it, before anything is started or charged. Tests state their own values; none of them is a product decision.
//
//   AGENT_COMMANDS                  `1` switches the command tool on (commandSessionsFromEnv). Anything else, or unset:
//                                   off, and the agent is not offered run_command.
//   COMMAND_IMAGE                   the image the command container runs. Default `viralfarm-worker:test`, the worker
//                                   image as worker/README.md builds it locally (it has bash, ffmpeg, ffprobe, node,
//                                   python3). Never pulled: it must exist on the machine (lib/host: --pull never).
//   COMMAND_TIMEOUT_SECONDS         whole seconds >= 1: the most one command may run. At the limit every process the
//                                   command started is killed (lib/host's time limit).
//   COMMAND_MAX_OUTPUT_BYTES        whole bytes >= 256: the most of a command's output (stdout and stderr together) the
//                                   agent is given; past it the output is cut and the reply says so.
//   COMMAND_CONTAINER_IDLE_SECONDS  whole seconds >= 1: a container with no command for this long is destroyed (and a
//                                   new one started at the next command, with the project folder copied in again).
//   COMMAND_BLOCK_SECONDS           whole seconds >= 1: the container's running time is charged in blocks of this
//                                   length, each before it begins (REQ-PROD-61's rule for the renderer, applied here).
//   COMMAND_USD_MICROS_PER_SECOND   whole millionths of a dollar >= 0: what one second of the command container costs
//                                   ViralFarm. No product value yet (REQ-PROD-72's Source). A block's price is this
//                                   times COMMAND_BLOCK_SECONDS.
//
// The container's limits are lib/host's, read for the stage `command`: JOB_COMMAND_CPUS, JOB_COMMAND_MEMORY_MB,
// JOB_COMMAND_PIDS, JOB_COMMAND_WORK_DISK_MB, JOB_COMMAND_WORK_FILES, JOB_COMMAND_TMP_DISK_MB, JOB_COMMAND_SHM_MB,
// JOB_COMMAND_MAX_SECONDS (each falling back to the JOB_<NAME> value, then lib/host's placeholder). lib/host reads them
// from the process's own environment when it starts a container.

export type Env = Record<string, string | undefined>;

export class CommandConfigError extends Error {
  constructor(message: string) { super(message); this.name = 'CommandConfigError'; }
}

export interface CommandConfig {
  image: string;
  timeoutSeconds: number;
  maxOutputBytes: number;
  idleSeconds: number;
  blockSeconds: number;
  usdMicrosPerSecond: number;
  /** usdMicrosPerSecond x blockSeconds: one block's provider cost, millionths of a dollar. */
  blockUsdMicros: number;
}

export const DEFAULT_COMMAND_IMAGE = 'viralfarm-worker:test';
/** The most bytes of a command kept in its record (REQ-TECH-79: "what was run", bounded). */
export const COMMAND_RECORD_MAX_BYTES = 4096;
/** The most bytes one command may be (a longer one belongs in a script file the command writes first). */
export const COMMAND_MAX_BYTES = 32 * 1024;

function whole(env: Env, name: string, min: number, why: string): number {
  const raw = env[name];
  if (raw === undefined || raw.trim() === '') throw new CommandConfigError(`${name} is not set: ${why}; it has no default`);
  const s = raw.trim();
  const n = Number(s);
  if (!/^\d+$/.test(s) || !Number.isSafeInteger(n) || n < min) throw new CommandConfigError(`${name} must be a whole number of at least ${min}, not "${raw}"`);
  return n;
}

export function readCommandConfig(env: Env = process.env): CommandConfig {
  const image = env.COMMAND_IMAGE?.trim() || DEFAULT_COMMAND_IMAGE;
  if (!/^[a-z0-9][a-z0-9._/:@-]{0,254}$/.test(image)) throw new CommandConfigError(`COMMAND_IMAGE is not an image reference: "${image}"`);
  const blockSeconds = whole(env, 'COMMAND_BLOCK_SECONDS', 1, 'the length of a block of the command container\'s time, charged before it begins');
  const usdMicrosPerSecond = whole(env, 'COMMAND_USD_MICROS_PER_SECOND', 0, 'what one second of the command container costs, in millionths of a dollar');
  return {
    image,
    timeoutSeconds: whole(env, 'COMMAND_TIMEOUT_SECONDS', 1, 'the most seconds one command may run'),
    maxOutputBytes: whole(env, 'COMMAND_MAX_OUTPUT_BYTES', 256, 'the most bytes of a command\'s output the agent is given'),
    idleSeconds: whole(env, 'COMMAND_CONTAINER_IDLE_SECONDS', 1, 'how long a command container is kept without a command'),
    blockSeconds,
    usdMicrosPerSecond,
    blockUsdMicros: blockSeconds * usdMicrosPerSecond,
  };
}

/** The tool is switched on only by AGENT_COMMANDS=1 (off by default). */
export function commandsEnabled(env: Env = process.env): boolean {
  return env.AGENT_COMMANDS?.trim() === '1';
}
