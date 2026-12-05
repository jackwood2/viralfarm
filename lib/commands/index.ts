// lib/commands: the agent's command tool's container, one per project turn (REQ-PROD-72, REQ-TECH-79). See ./README.md.
import { balance, chargeUpfront, formatCredits } from '../credits';
import { hostFromEnv, postgresContainerLedger, type ContainerLedger, type WorkerHost } from '../host';
import type { BlockCharge, Clock } from '../render/blocks';
import type { CommandSessionFactory, CommandTurn } from '../projects/types';
import { commandsEnabled, modalCommandPrice, readCommandConfig, CommandConfigError, type CommandConfig, type Env } from './config';
import { CommandSession } from './session';

export { CommandSession, PROTECTED_FOLDERS, MAX_LISTED, bound, cutBytes, type CommandSessionOptions } from './session';
export {
  readCommandConfig, commandsEnabled, modalCommandPrice, CommandConfigError, DEFAULT_COMMAND_IMAGE, COMMAND_RECORD_MAX_BYTES, COMMAND_MAX_BYTES,
  type CommandConfig, type Env,
} from './config';

type Db = Parameters<typeof chargeUpfront>[0];

/**
 * Charges block n of a command container through lib/credits (REQ-PROD-61's upfront rule): kind `renderer`, the only
 * kind of machine time lib/credits and its migration take, under the key `command:<container>:<n>`, so a block is
 * charged once however often it is asked. The price is COMMAND_USD_MICROS_PER_SECOND x COMMAND_BLOCK_SECONDS.
 */
export function creditsBlockCharger(o: { db: Db; creatorId: string; projectId: string; config: CommandConfig; env?: Env }): (containerId: string, n: number) => Promise<BlockCharge> {
  return async (containerId, n) => {
    const c = await chargeUpfront(o.db, {
      creatorId: o.creatorId, projectId: o.projectId, kind: 'renderer', providerCostUsdMicros: o.config.blockUsdMicros, idempotencyKey: `command:${containerId}:${n}`,
    }, { env: o.env ?? process.env });
    if (c.ok) return { ok: true, microCredits: Math.abs(c.entry.microCredits) };
    return { ok: false, message: `the balance (${formatCredits(c.balanceMicroCredits, 2)} credits) does not cover the command container's next ${o.config.blockSeconds} s (${formatCredits(c.priceMicroCredits, 2)} credits)` };
  };
}

/**
 * The balance read a command container's block clock makes when a block's charge waits (a lock, a slow database): can
 * the balance pay the blocks still waiting? The balance is read first, then which of those charges are already written
 * (`command:<container>:<n>`), so a charge written between the two reads counts as paid and the balance read before it
 * covers the rest: never a false "does not cover". The same read as lib/render's renderer makes for its blocks.
 */
export function creditsBalanceCheck(o: { db: Db; creatorId: string; env?: Env }): (containerId: string, pending: number[], blockMicroCredits: number) => Promise<boolean> {
  return async (containerId, pending, blockMicroCredits) => {
    const bal = await balance(o.db, o.creatorId, { env: o.env ?? process.env });
    const keys = pending.map((n) => `command:${containerId}:${n}`);
    const written = Number((await o.db.query(`select count(*)::int as n from credit_entries where idempotency_key = any($1::text[])`, [keys])).rows[0].n);
    return bal >= (pending.length - written) * blockMicroCredits;
  };
}

export interface CommandSessionsOptions {
  /** Where blocks are charged (lib/credits on Postgres). */
  db: Db;
  /** Default: lib/host's local Docker host. */
  host?: WorkerHost;
  /** Where the settings are read (./config.ts). Default: process.env. Read when the factory is made and for each turn. */
  env?: Env;
  /** Prefix of the containers' names. Default `vf-cmd-`. */
  namePrefix?: string;
  clock?: Clock;
  /** Where each container's record and the team's alerts are written. Default: Postgres, the same `db`. */
  ledger?: ContainerLedger;
}

/** The settings, priced for `host`: Modal's rates when the host is Modal (whatever JOB_HOST says), else the setting. */
function configFor(host: WorkerHost, env: Env): CommandConfig {
  const config = readCommandConfig(env);
  if (host.kind === 'modal' && !config.usdPicosPerSecond) return { ...config, ...modalCommandPrice(env, config.blockSeconds) };
  if (host.kind !== 'modal' && config.usdPicosPerSecond) {
    if (config.usdMicrosPerSecond === null) throw new CommandConfigError('COMMAND_USD_MICROS_PER_SECOND is not set and the host is not Modal');
    const { usdPicosPerSecond: _modal, ...flat } = config;
    return { ...flat, blockUsdMicros: config.blockSeconds * config.usdMicrosPerSecond };
  }
  return config;
}

/** The factory lib/projects' worker takes (ProjectWorkerOptions.commands): one CommandSession per turn. */
export function commandSessions(o: CommandSessionsOptions): CommandSessionFactory {
  const env = o.env ?? process.env;
  const host = o.host ?? hostFromEnv(env);
  configFor(host, env); // every setting checked before any turn
  const ledger = o.ledger ?? postgresContainerLedger(o.db as unknown as Parameters<typeof postgresContainerLedger>[0]);
  return (turn: CommandTurn) => {
    const config = configFor(host, env);
    return new CommandSession({
      host, turn, config, namePrefix: o.namePrefix, clock: o.clock, ledger,
      chargeBlock: creditsBlockCharger({ db: o.db, creatorId: turn.creatorId, projectId: turn.projectId, config, env }),
      canCover: creditsBalanceCheck({ db: o.db, creatorId: turn.creatorId, env }),
    });
  };
}

/** commandSessions when AGENT_COMMANDS=1, else null (the tool is off by default). */
export function commandSessionsFromEnv(o: CommandSessionsOptions): CommandSessionFactory | null {
  return commandsEnabled(o.env ?? process.env) ? commandSessions(o) : null;
}
