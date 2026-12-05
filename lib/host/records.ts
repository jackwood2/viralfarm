// Each job container's record beside the charges (REQ-TECH-80), and what the team is told when the host stopped a
// container or could not start one (DECISIONS-PENDING 72; REQ-PROD-58, REQ-PROD-64). Used by lib/render (render
// containers) and lib/commands (command containers); the table is supabase/migrations/20261205080100_container_runs.sql.
//
// The record is written in two steps so a crash loses at most the end: the row is inserted when the container has
// started (who, which project, which kind, which host and the host's own id for it, when creation was asked and when it
// answered, what it asked for, the price per second used and the block), BEFORE its first block is charged; its
// blocks are charged under keys that begin with the row's `charge_key_prefix` (`renderer:<render id>:` or
// `command:<container id>:`), so what was charged for it can always be summed from credit_entries; when it ends, the
// end time, how it ended (and whether the host stopped it, with the cause) and what was charged are written once.
//
// Alerts (rows of the existing `alerts` table, delivered to the team by lib/ops), every one naming the creator, the
// project, the cause and the credits the container cost:
//   render_stopped_by_host              a render container the host stopped (the card's watchdog, the host's memory,
//                                       Modal ending the Sandbox): what ran was CHARGED; a person may give credits back
//                                       by hand (lib/credits' refund, REQ-PROD-64). `atFault` says whether the cause is
//                                       provable against the film (its own processes held the card or the memory).
//   command_container_stopped_by_host   the same for a command container.
//   container_not_started               a container that could not be started (no image, no card, the host down):
//                                       nothing ran and NOTHING was charged; told so the team sees our machine's fault.
// Nothing here gives credits back.

export interface Queryable { query(sql: string, params?: unknown[]): Promise<{ rows: Record<string, unknown>[] }> }

export type ContainerKind = 'render' | 'command';

export interface ContainerStart {
  /** Our id for the container: the render's id, or the command container's id. */
  id: string;
  creatorId: string;
  projectId: string;
  turnId?: string | null;
  kind: ContainerKind;
  /** The host's kind (`docker-local`, `modal`). */
  host: string;
  /** The host's own id for it (Docker's container id, Modal's Sandbox id). */
  hostId: string;
  /** Every block of this container is charged under a key that begins with this. */
  chargeKeyPrefix: string;
  requestedAt: Date;
  startedAt: Date;
  cpus: number;
  memoryMb: number;
  /** Modal's card name, `local` for this machine's card through Docker, or null. */
  gpu: string | null;
  lifetimeSeconds: number;
  /** The price per second from the provider's rates (pico-dollars, rounded up); null when a flat setting priced it. */
  usdPicosPerSecond: bigint | null;
  blockSeconds: number;
  blockUsdMicros: number;
}

export interface ContainerEnd {
  endedAt: Date;
  /** `destroyed` (by us, its work done or stopped), or the host's word for why it ended. */
  ended: string;
  /** The host stopped its work on its own (the watchdog acted, Modal ended it). */
  stoppedByHost: boolean;
  /** Whether that cause is provable against the job; null when the host did not stop it. */
  atFault: boolean | null;
  /** What the host said it did, in words. */
  notes: readonly string[];
  blocks: number;
  chargedMicroCredits: number;
  chargedUsdMicros: number;
}

export interface NotStarted {
  creatorId: string;
  projectId: string;
  turnId?: string | null;
  kind: ContainerKind;
  host: string;
  error: string;
}

export interface ContainerLedger {
  /** The row, when the container has started and before its first block is charged. A throw: the caller stops it. */
  opened(s: ContainerStart): Promise<void>;
  /** The end, once; and the team's alert when the host stopped it. */
  closed(s: ContainerStart, e: ContainerEnd): Promise<void>;
  /** The team's alert for a container that never started (nothing charged). */
  notStarted(n: NotStarted): Promise<void>;
}

/** The alert kinds this module raises (each listed above). */
export const CONTAINER_ALERTS = {
  render: 'render_stopped_by_host',
  command: 'command_container_stopped_by_host',
  notStarted: 'container_not_started',
} as const;

const cut = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/** The ledger on Postgres: container_runs and alerts. */
export function postgresContainerLedger(db: Queryable): ContainerLedger {
  return {
    async opened(s) {
      await db.query(
        `insert into public.container_runs (id, creator_id, project_id, turn_id, kind, host, host_id, charge_key_prefix, requested_at, started_at,
           cpus, memory_mib, gpu, lifetime_seconds, usd_picos_per_second, block_seconds, block_usd_micros)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17)`,
        [s.id, s.creatorId, s.projectId, s.turnId ?? null, s.kind, s.host, s.hostId, s.chargeKeyPrefix, s.requestedAt, s.startedAt,
          s.cpus, s.memoryMb, s.gpu, s.lifetimeSeconds, s.usdPicosPerSecond === null ? null : s.usdPicosPerSecond.toString(), s.blockSeconds, s.blockUsdMicros],
      );
    },
    async closed(s, e) {
      let failure: unknown = null;
      try {
        await db.query(
          `update public.container_runs set ended_at = $2, ended = $3, stopped_by_host = $4, at_fault = $5, notes = $6, blocks = $7,
             charged_micro_credits = $8, charged_usd_micros = $9
           where id = $1 and ended_at is null`,
          [s.id, e.endedAt, cut(e.ended, 200), e.stoppedByHost, e.atFault, e.notes.length ? cut(e.notes.join('; '), 4000) : null, e.blocks, e.chargedMicroCredits, e.chargedUsdMicros],
        );
      } catch (err) { failure = err; }
      if (e.stoppedByHost) {
        await db.query(`insert into public.alerts (kind, detail) values ($1, $2::jsonb)`, [
          s.kind === 'render' ? CONTAINER_ALERTS.render : CONTAINER_ALERTS.command,
          JSON.stringify({
            creatorId: s.creatorId, projectId: s.projectId, turnId: s.turnId ?? null, containerId: s.id, host: s.host, hostId: s.hostId,
            cause: cut(e.notes.join('; ') || e.ended, 2000), atFault: e.atFault, ended: e.ended,
            blocks: e.blocks, microCredits: e.chargedMicroCredits, credits: e.chargedMicroCredits / 1_000_000, providerCostUsdMicros: e.chargedUsdMicros,
            what: 'charged as running time (DECISIONS-PENDING 72); nothing was given back. A person may give credits back by hand (REQ-PROD-64).',
          }),
        ]);
      }
      if (failure) throw failure;
    },
    async notStarted(n) {
      await db.query(`insert into public.alerts (kind, detail) values ($1, $2::jsonb)`, [
        CONTAINER_ALERTS.notStarted,
        JSON.stringify({ creatorId: n.creatorId, projectId: n.projectId, turnId: n.turnId ?? null, kind: n.kind, host: n.host, cause: cut(n.error, 2000), microCredits: 0, credits: 0, what: 'nothing ran and nothing was charged' }),
      ]);
    },
  };
}
