// One turn's command container (REQ-PROD-72, REQ-TECH-79): the agent's run_command runs a shell command on the
// project's files in a container of lib/host's (no network, no key, limits, a user without rights, no graphics card).
// See ./README.md for the whole design; in short:
//
//   - Started at the turn's first command, kept for the turn, destroyed when the turn ends (close), when the turn's
//     signal aborts (stopped, or the worker lost its lease), after COMMAND_CONTAINER_IDLE_SECONDS without a command,
//     at lib/host's lifetime limit, or when a block of its time is refused for lack of credits. The next command after
//     an idle or lifetime stop starts a new container.
//   - COPY, not mount (lib/host has no mount): the project folder is copied in once when the container starts; before
//     each command, the files our own tools changed since (a render, a write_file) are copied in; after each command,
//     every process the command left is killed, links and special files are removed and hard links broken, and what
//     changed is streamed out through lib/host's strict tar reader into a scratch folder, then sorted:
//       * outside the layout's five folders (film/, voice/, renders/, references/, frames/): brought into the project
//         folder (working material; never kept by a save, which keeps only film/ and voice/ by its own rule);
//       * inside them: NOT brought back, and undone in the container (our copy put back, or the new file removed).
//     So a command can never change the film's code, the voice, a render, or the creator's pictures on our side, and
//     never makes a file our side stores or delivers as the video.
//   - Charged in blocks of COMMAND_BLOCK_SECONDS for its whole life (REQ-TECH-80), with lib/render's block clock
//     (runInBlocks), each block before it begins: the container is started first (the clock's `open`) and block 1 is
//     charged once it runs, so a container that cannot start (ViralFarm's machine) costs nothing; block 1 refused: it
//     is removed (`release`). A block whose charge goes unanswered is bounded: the balance is read after a grace
//     (`canCover`, when given), and the container is stopped at the latest after the one rule of lib/render/blocks.ts
//     maxUnconfirmedMs: the smaller of CONTAINER_MAX_UNCONFIRMED_SECONDS (15) and half a block.
//   - A copy-in that fails (a command made a layout folder read-only, say) or an undo that could not be done: the
//     container is replaced by a new one with the whole project folder, once per command.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { HostError, openSafeFile, type ContainerLedger, type ContainerStart, type CopyOutToResult, type FileSet, type JobContainer, type RunResult, type WorkerHost } from '../host';
import { maxUnconfirmedMs, runInBlocks, type BlockCharge, type BlockOutcome, type Clock } from '../render/blocks';
import { WORKSPACE, type CommandEnding, type CommandRun, type CommandTurn, type TurnCommandSession } from '../projects/types';
import { COMMAND_MAX_BYTES, COMMAND_RECORD_MAX_BYTES, type CommandConfig } from './config';

/** The layout's folders: written on our side only by our own tools; a command's changes there are undone. */
export const PROTECTED_FOLDERS: readonly string[] = Object.values(WORKSPACE);
const PROTECTED = new Set<string>(PROTECTED_FOLDERS);
const isProtected = (name: string) => PROTECTED.has(name.split('/')[0]);

const PROTECTED_WHY: Record<string, string> = {
  [WORKSPACE.code]: `${WORKSPACE.code}/ is written with write_file only; the command's change there was undone`,
  [WORKSPACE.voice]: `${WORKSPACE.voice}/ is written only by make_voice; the command's change there was undone`,
  [WORKSPACE.renders]: `${WORKSPACE.renders}/ is written only by render_draft and render_final; the command's change there was undone`,
  [WORKSPACE.references]: `${WORKSPACE.references}/ holds the creator's pictures; the command's change there was undone`,
  [WORKSPACE.frames]: `${WORKSPACE.frames}/ holds the creator's marked frames; the command's change there was undone`,
};

/** The most entries of each list a reply carries (the rest are counted). */
export const MAX_LISTED = 50;

const NOFOLLOW = fs.constants.O_NOFOLLOW ?? 0;
const sha256 = (b: Buffer) => crypto.createHash('sha256').update(b).digest('hex');
const msg = (e: unknown) => String((e as Error)?.message ?? e).slice(0, 400);

/** The first block was refused for lack of credits: the container was removed before any command ran. */
class CreditsRefused extends Error {}

/** How long a block's charge may go unanswered before the balance is read (lib/render/blocks.ts `graceMs`). */
const CHARGE_GRACE_MS = 100;
/** The longest a block's charge may go unanswered while the container runs, whatever the block's length. */

interface Live {
  /** Our id for this container (its jobId at lib/host; the idempotency keys of its blocks). */
  id: string;
  container: JobContainer | null;
  ready: Promise<JobContainer>;
  outcome: Promise<BlockOutcome<void>>;
  stop(): Promise<void>;
  ended: boolean;
  /** Set when a block was refused: the reason, in words. */
  refused: string | null;
  /** What the container's work folder holds as far as we know: copied in, or brought back from it (path -> sha256). */
  has: Map<string, string>;
  /** What was copied in (path -> sha256): lib/host's baseline for a copy-out's `changed` and `deleted`. */
  copiedIn: Map<string, string>;
  idle: NodeJS.Timeout | null;
  life: NodeJS.Timeout | null;
  /** Set when our copies could not be put back in it: replaced before the next command. */
  broken: string | null;
  /** A block's charge threw (a fault of ours, not a refusal). */
  chargeFault: string | null;
  /** The block clock stopped it for a charge it could not confirm (or a fault), not for a refusal or a stop of the turn. */
  clockStopped: boolean;
  /** Settles once its end is accounted for (its record's end, the team's alert). */
  settled: Promise<void>;
}

export interface CommandSessionOptions {
  host: WorkerHost;
  turn: CommandTurn;
  config: CommandConfig;
  /** Charges block n (1, 2, ...) of the container `containerId`, before it begins. A throw is a fault, not a refusal. */
  chargeBlock(containerId: string, n: number): Promise<BlockCharge>;
  /**
   * A plain read of the balance, asked when a block's charge has not answered within a grace (a lock held, a slow
   * database): can it pay the blocks still waiting (`pending`, at `blockMicroCredits` each, those already written
   * counted as paid)? false: the container is stopped at once and the command ends `credits`. Absent: no such read,
   * only `maxUnpaidMs` bounds the wait. The production factory (./index.ts) reads lib/credits' balance.
   */
  canCover?(containerId: string, pending: number[], blockMicroCredits: number): Promise<boolean>;
  /** The longest a block's charge may go unanswered while the container runs. Default: the one rule of lib/render/blocks.ts (R-2). */
  maxUnpaidMs?: number;
  /** Prefix of the containers' names (tests use their own). Default `vf-cmd-`. */
  namePrefix?: string;
  clock?: Clock;
  /**
   * Each container's record (REQ-TECH-80: opened when it has started, before block 1; its end written once) and the
   * team's alerts: a container the host stopped (charged; the cause and its cost told), one that never started (nothing
   * charged). lib/host/records.ts; the production factory (./index.ts) writes them to Postgres. Absent: neither.
   */
  ledger?: ContainerLedger;
}

interface Sorted { broughtBack: string[]; removed: string[]; notBroughtBack: { path: string; why: string }[] }

export class CommandSession implements TurnCommandSession {
  readonly maxSeconds: number;
  private live: Live | null = null;
  private readonly lives = new Set<Live>();
  private closed = false;
  private chain: Promise<unknown> = Promise.resolve();
  private seq = 0;
  /** Millionths of a credit charged on every container of the turn, and how much of it a reply has told. */
  private charged = 0;
  private told = 0;
  /** The project folder's files as last read (a hash is recomputed only when the size or the time changed). */
  private seen = new Map<string, { size: number; mtimeMs: number; sha: string }>();
  private readonly onTurnAbort = () => { void this.close('the turn was stopped'); };

  constructor(private readonly o: CommandSessionOptions) {
    this.maxSeconds = o.config.timeoutSeconds;
    if (o.turn.signal.aborted) this.closed = true;
    else o.turn.signal.addEventListener('abort', this.onTurnAbort, { once: true });
  }

  /** Millionths of a credit charged for this turn's command containers so far. */
  get chargedMicroCredits(): number { return this.charged; }
  /** A container is running (or starting) now. */
  get running(): boolean { return !!this.live && !this.live.ended; }

  private log(entry: Record<string, unknown>) {
    try { this.o.turn.log?.({ projectId: this.o.turn.projectId, turnId: this.o.turn.turnId, ...entry }); } catch { /* a logger's fault is not the turn's */ }
  }

  /** Commands run one at a time, in the order asked. */
  run(r: { command: string; timeoutSeconds?: number; signal: AbortSignal }): Promise<CommandRun> {
    const p = this.chain.then(() => this.runOne(r));
    this.chain = p.catch(() => undefined);
    return p;
  }

  async close(reason: string): Promise<void> {
    this.closed = true;
    this.o.turn.signal.removeEventListener('abort', this.onTurnAbort);
    const lives = [...this.lives];
    await Promise.all(lives.map(async (l) => {
      try { await l.stop(); await l.outcome; await l.settled; } catch (e) { this.log({ event: 'command.close_failed', container: l.id, error: msg(e) }); }
    }));
    if (lives.length) this.log({ event: 'command.session_closed', reason, chargedMicroCredits: this.charged });
  }

  // ---------------------------------------------------------------------------------------------
  // One command
  // ---------------------------------------------------------------------------------------------

  private async runOne(r: { command: string; timeoutSeconds?: number; signal: AbortSignal }): Promise<CommandRun> {
    const t0 = Date.now();
    const startedAt = new Date();
    const cfg = this.o.config;
    const command = typeof r?.command === 'string' ? r.command : '';
    let live: Live | null = null;
    const done = async (ended: CommandEnding, x: Partial<CommandRun> = {}): Promise<CommandRun> => {
      const run: CommandRun = {
        ended, exitCode: null, stdout: '', stderr: '', outputTruncated: false, durationMs: Date.now() - t0,
        costMicroCredits: this.takeCost(), broughtBack: [], removed: [], notBroughtBack: [], ...x,
      };
      this.seq += 1;
      const outputBytes = Buffer.byteLength(run.stdout) + Buffer.byteLength(run.stderr);
      this.log({ event: 'command.run', container: live?.id ?? null, seq: this.seq, ended, exitCode: run.exitCode, durationMs: run.durationMs, outputBytes });
      try {
        await this.o.turn.record({
          container: live?.id ?? 'none', seq: this.seq, command: cutBytes(command, COMMAND_RECORD_MAX_BYTES), startedAt,
          durationMs: run.durationMs, ended, exitCode: run.exitCode, outputBytes, outputTruncated: run.outputTruncated,
        });
      } catch (e) { this.log({ event: 'command.record_failed', seq: this.seq, error: msg(e) }); }
      return run;
    };

    if (command.trim() === '') return done('error', { message: 'the command is empty' });
    if (Buffer.byteLength(command) > COMMAND_MAX_BYTES) return done('error', { message: `the command is ${Buffer.byteLength(command)} bytes; the most one command takes is ${COMMAND_MAX_BYTES}. Write a longer script to a file in pieces, then run it` });
    if (this.closed || r.signal?.aborted) return done('stopped', { message: 'the turn has ended' });
    const asked = Number.isFinite(r.timeoutSeconds) && (r.timeoutSeconds as number) >= 1 ? Math.floor(r.timeoutSeconds as number) : cfg.timeoutSeconds;
    const limitS = Math.min(asked, cfg.timeoutSeconds);

    const onAbort = () => { void live?.stop(); };
    r.signal.addEventListener('abort', onAbort, { once: true });
    try {
      // the container, with the project folder as our side has it. A copy-in that fails (a command made film/ or
      // renders/ read-only, say), or a container whose undo failed: replaced by a new one, once per command.
      let c: JobContainer;
      let l: Live;
      let replaced = false;
      for (;;) {
        try {
          live = this.liveOrStart();
          c = await live.ready;
        } catch (e) {
          if (e instanceof CreditsRefused) return done('credits', { message: e.message });
          if (this.closed || r.signal.aborted) return done('stopped', { message: 'the turn has ended' });
          return done('error', { message: `the command container could not be started (ViralFarm's fault): ${msg(e)}` });
        }
        l = live;
        this.disarmIdle(l);
        if (l.broken && !replaced) {
          this.log({ event: 'command.container_replaced', container: l.id, why: l.broken });
          await l.stop();
          replaced = true;
          continue;
        }
        try {
          await this.syncIn(l, c);
          break;
        } catch (e) {
          if (!(e instanceof HostError && e.code === 'copy-in-failed') || l.refused || this.closed || r.signal.aborted) return done(...this.failure(l, r.signal, e));
          await l.stop();
          if (replaced) return done('error', { message: `the project's files could not be copied into the command container, nor into a new one (${msg(e)}); it was removed, and the next command starts another` });
          this.log({ event: 'command.container_replaced', container: l.id, why: msg(e) });
          replaced = true;
        }
      }
      let res: RunResult;
      try {
        res = await c.run(['bash', '-c', command], { timeoutMs: limitS * 1000, maxOutputBytes: cfg.maxOutputBytes });
      } catch (e) {
        return done(...this.failure(l, r.signal, e));
      }
      let sorted: Sorted;
      try {
        sorted = await this.syncOut(l, c);
      } catch (e) {
        // credits or stopped: that is how it ended. A fault of ours: the command's own result stands, nothing came back.
        const [ended, x] = this.failure(l, r.signal, e);
        if (ended !== 'error') return done(ended, { ...x, exitCode: res.exitCode, ...bound(res.stdout, res.stderr, cfg.maxOutputBytes, res.outputTruncated) });
        sorted = { broughtBack: [], removed: [], notBroughtBack: [{ path: '.', why: `nothing the command wrote was brought back: ${x.message}` }] };
      }
      return done(res.timedOut ? 'timeout' : 'exit', { exitCode: res.exitCode, ...bound(res.stdout, res.stderr, cfg.maxOutputBytes, res.outputTruncated), ...sorted });
    } finally {
      r.signal.removeEventListener('abort', onAbort);
      if (live && !live.ended) this.armIdle(live);
    }
  }

  /** How a command that threw ended, and what the agent is told. */
  private failure(l: Live, signal: AbortSignal, e: unknown): [CommandEnding, Partial<CommandRun>] {
    if (l.refused) return ['credits', { message: `${l.refused}; the command container was stopped` }];
    if (this.closed || signal.aborted) return ['stopped', { message: 'the turn ended while the command ran; it was stopped' }];
    if (e instanceof HostError && e.code === 'secret-refused') return ['error', { message: 'the command was refused: it holds something shaped like a credential, and the command container takes none' }];
    if (l.chargeFault) return ['error', { message: `the command container's next block could not be charged (ViralFarm's fault: ${l.chargeFault}); the container was stopped and the command did not finish` }];
    if (l.clockStopped) return ['error', { message: 'the charge for the command container\'s next block was not confirmed in time (ViralFarm\'s side is slow); the container was stopped so as not to run unpaid, and the command did not finish. Run it again' }];
    if (e instanceof HostError && e.code === 'gone') {
      void l.stop();
      return ['error', { message: 'the command container ended (its time limit, or a fault); the next command starts a new one with the project folder' }];
    }
    return ['error', { message: `the command could not be run (ViralFarm's fault): ${msg(e)}` }];
  }

  private takeCost(): number {
    const c = this.charged - this.told;
    this.told = this.charged;
    return c;
  }

  // ---------------------------------------------------------------------------------------------
  // The container's life and its blocks
  // ---------------------------------------------------------------------------------------------

  private liveOrStart(): Live {
    if (this.live && !this.live.ended) return this.live;
    const cfg = this.o.config;
    const id = crypto.randomUUID();
    let resolveReady!: (c: JobContainer) => void;
    let rejectReady!: (e: unknown) => void;
    let resolveDone!: () => void;
    const ready = new Promise<JobContainer>((a, b) => { resolveReady = a; rejectReady = b; });
    ready.catch(() => undefined);
    const done = new Promise<void>((a) => { resolveDone = a; });
    let started = false;
    let stopping: Promise<void> | null = null;
    let blockPrice: number | null = null;
    let record: ContainerStart | null = null;
    let openError: unknown = null;
    const live: Live = {
      id, container: null, ready, outcome: null as never, stop: null as never, ended: false, refused: null, has: new Map(), copiedIn: new Map(),
      idle: null, life: null, broken: null, chargeFault: null, clockStopped: false, settled: Promise.resolve(),
    };
    live.stop = () => (stopping ??= (async () => {
      live.ended = true;
      if (this.live === live) this.live = null;
      this.clearTimers(live);
      // a container still starting is removed by `open` itself once it is up (it sees `ended`)
      if (live.container) await live.container.destroy();
      resolveDone();
    })());
    this.live = live;
    this.lives.add(live);
    live.outcome = runInBlocks<void>({
      blockMs: cfg.blockSeconds * 1000,
      clock: this.o.clock,
      signal: this.o.turn.signal,
      // the container is started BEFORE block 1 is charged: one that cannot start (no image, Docker down: ViralFarm's
      // machine) costs nothing, however often the agent tries
      open: async () => {
        if (live.ended) throw new Error('the turn has ended');
        const requestedAt = new Date();
        let c: JobContainer;
        try { c = await this.o.host.start({ jobId: id, namePrefix: this.o.namePrefix ?? 'vf-cmd-', image: cfg.image, stage: 'command' }); } catch (e) { openError = e; throw e; }
        live.container = c;
        this.log({ event: 'command.container_started', container: id, name: c.name });
        if (this.o.ledger) {
          const start: ContainerStart = {
            id, creatorId: this.o.turn.creatorId, projectId: this.o.turn.projectId, turnId: this.o.turn.turnId, kind: 'command', host: this.o.host.kind,
            hostId: c.hostId || c.name, chargeKeyPrefix: `command:${id}:`, requestedAt, startedAt: new Date(), cpus: c.limits.cpus, memoryMb: c.limits.memoryMb,
            gpu: null, lifetimeSeconds: c.limits.maxSeconds, usdPicosPerSecond: cfg.usdPicosPerSecond ?? null, blockSeconds: cfg.blockSeconds, blockUsdMicros: cfg.blockUsdMicros,
          };
          // no container runs unrecorded: a record that cannot be written stops it before anything is charged
          await this.o.ledger.opened(start);
          record = start;
        }
        if (live.ended) throw new Error('the turn has ended'); // stopped while it started: `release` removes it
      },
      // block 1 refused or not charged, or the turn stopped meanwhile: the container goes, no command having run
      release: async () => {
        live.ended = true;
        if (this.live === live) this.live = null;
        await live.container?.destroy();
      },
      charge: async (n) => {
        if (n === 1 && live.ended) throw new Error('the turn has ended');
        let ch: BlockCharge;
        try { ch = await this.o.chargeBlock(id, n); } catch (e) { live.chargeFault ??= msg(e); throw e; }
        if (ch.ok) { this.charged += ch.microCredits; blockPrice ??= ch.microCredits; } else live.refused ??= ch.message;
        this.log({ event: ch.ok ? 'command.block_charged' : 'command.block_refused', container: id, block: n, microCredits: ch.ok ? ch.microCredits : 0 });
        return ch;
      },
      start: () => {
        started = true;
        // stopped (the turn closed) while block 1 was being charged: the container is already going
        if (live.ended || !live.container) { rejectReady(new Error('the turn has ended')); void live.stop(); return { done, stop: () => live.stop() }; }
        const c = live.container;
        live.life = setTimeout(() => { this.log({ event: 'command.container_lifetime', container: id }); void live.stop(); }, c.limits.maxSeconds * 1000);
        live.life.unref?.();
        resolveReady(c);
        return {
          done,
          // the clock stops it for a refusal (`refused` is set first), the turn's signal, a charge it could not confirm,
          // or a charge that threw: the last two are told to the agent as ours
          stop: () => { if (!live.refused && !this.o.turn.signal.aborted) live.clockStopped = true; return live.stop(); },
        };
      },
      ...(this.o.canCover ? {
        canCover: async (pending: number[]) => {
          const ok = await this.o.canCover!(id, pending, blockPrice ?? Number.POSITIVE_INFINITY);
          if (!ok) live.refused ??= `the balance does not cover the command container's next ${cfg.blockSeconds} s`;
          return ok;
        },
      } : {}),
      graceMs: CHARGE_GRACE_MS,
      maxUnpaidMs: this.o.maxUnpaidMs ?? maxUnconfirmedMs(cfg.blockSeconds, cfg.maxUnconfirmedSeconds),
    });
    live.settled = live.outcome.then(async (o) => {
      live.ended = true;
      if (this.live === live) this.live = null;
      this.clearTimers(live);
      if (!started) {
        rejectReady(o.kind === 'credits'
          ? new CreditsRefused(`${o.message}; the command container was removed before the command ran`)
          : new Error(o.kind === 'failed' ? (o.aborted ? 'the turn was stopped' : live.chargeFault ? `its first block could not be charged: ${live.chargeFault}` : msg(o.error)) : 'not started'));
      }
      this.log({ event: 'command.container_ended', container: id, how: o.kind, blocks: o.blocks, microCredits: o.costMicroCredits, runningMs: Math.round(o.runningMs) });
      await this.account(live, o, record, openError);
    });
    return live;
  }

  /**
   * A container's end: its record's end (REQ-TECH-80), and the team's alert when the host stopped it (what ran is
   * charged; DECISIONS-PENDING 72) or when it never started (nothing charged). A failure is logged: the row and the
   * charges stand, only the end is lost.
   */
  private async account(l: Live, o: BlockOutcome<void>, record: ContainerStart | null, openError: unknown): Promise<void> {
    const ledger = this.o.ledger;
    if (!ledger) return;
    try {
      if (record) {
        const notes = l.container?.notes ?? [];
        const stoppedByHost = notes.length > 0;
        await ledger.closed(record, {
          endedAt: new Date(), ended: stoppedByHost ? 'stopped by the host' : o.kind === 'credits' ? 'stopped: credits' : 'destroyed',
          stoppedByHost, atFault: stoppedByHost ? !l.container?.hostCaused : null, notes,
          blocks: o.blocks, chargedMicroCredits: o.costMicroCredits, chargedUsdMicros: o.blocks * record.blockUsdMicros,
        });
      } else if (openError !== null && !this.o.turn.signal.aborted) {
        await ledger.notStarted({ creatorId: this.o.turn.creatorId, projectId: this.o.turn.projectId, turnId: this.o.turn.turnId, kind: 'command', host: this.o.host.kind, error: msg(openError) });
      }
    } catch (e) { this.log({ event: 'command.record_failed', container: l.id, error: msg(e) }); }
  }

  private armIdle(l: Live) {
    this.disarmIdle(l);
    l.idle = setTimeout(() => { this.log({ event: 'command.container_idle', container: l.id }); void l.stop(); }, this.o.config.idleSeconds * 1000);
    l.idle.unref?.();
  }

  private disarmIdle(l: Live) {
    if (l.idle) clearTimeout(l.idle);
    l.idle = null;
  }

  private clearTimers(l: Live) {
    this.disarmIdle(l);
    if (l.life) clearTimeout(l.life);
    l.life = null;
  }

  // ---------------------------------------------------------------------------------------------
  // Files in: the project folder as our side has it
  // ---------------------------------------------------------------------------------------------

  /** Copies in every file of the project folder the container does not hold as it is; removes what our side no longer has. */
  private async syncIn(l: Live, c: JobContainer): Promise<void> {
    const ws = fs.realpathSync(this.o.turn.workspaceDir);
    const now = this.hostFiles(ws);
    const put: FileSet = new Map();
    for (const [p, sha] of now) if (l.has.get(p) !== sha) put.set(p, readNoFollow(path.join(ws, ...p.split('/'))));
    const gone = [...l.has.keys()].filter((p) => !now.has(p));
    if (put.size) await this.copyIn(l, c, put);
    if (gone.length) {
      await removeIn(c, gone);
      for (const p of gone) { l.has.delete(p); l.copiedIn.delete(p); }
    }
  }

  /** lib/host's copyIn; a file its credential guard refuses is left out (named in the log), the others still go in. */
  private async copyIn(l: Live, c: JobContainer, files: FileSet): Promise<void> {
    const note = (set: FileSet) => { for (const [p, b] of set) { const h = sha256(b); l.has.set(p, h); l.copiedIn.set(p, h); } };
    try {
      await c.copyIn(files);
      note(files);
    } catch (e) {
      if (!(e instanceof HostError && e.code === 'secret-refused')) throw e;
      for (const [p, b] of files) {
        const one: FileSet = new Map([[p, b]]);
        try { await c.copyIn(one); note(one); } catch (e2) {
          if (!(e2 instanceof HostError && e2.code === 'secret-refused')) throw e2;
          this.log({ event: 'command.copy_in_refused', path: p, why: msg(e2) });
        }
      }
    }
  }

  /** Every regular file of the project folder (links and special files are not followed or listed), hashed. */
  private hostFiles(ws: string): Map<string, string> {
    const out = new Map<string, string>();
    const walk = (rel: string) => {
      for (const ent of fs.readdirSync(rel ? path.join(ws, ...rel.split('/')) : ws, { withFileTypes: true })) {
        const name = rel ? `${rel}/${ent.name}` : ent.name;
        const abs = path.join(ws, ...name.split('/'));
        const st = fs.lstatSync(abs);
        if (st.isDirectory()) { walk(name); continue; }
        if (!st.isFile()) continue;
        const cached = this.seen.get(name);
        let sha: string;
        if (cached && cached.size === st.size && cached.mtimeMs === st.mtimeMs) sha = cached.sha;
        else {
          sha = sha256(readNoFollow(abs));
          this.seen.set(name, { size: st.size, mtimeMs: st.mtimeMs, sha });
        }
        out.set(name, sha);
      }
    };
    walk('');
    for (const p of [...this.seen.keys()]) if (!out.has(p)) this.seen.delete(p);
    return out;
  }

  // ---------------------------------------------------------------------------------------------
  // Files out: what the command changed, sorted
  // ---------------------------------------------------------------------------------------------

  private async syncOut(l: Live, c: JobContainer): Promise<Sorted> {
    const notBack: { path: string; why: string }[] = [];
    const specials = await cleanUp(c);
    const dest = fs.mkdtempSync(path.join(this.o.turn.scratchDir, 'cmd-out-'));
    try {
      let out: CopyOutToResult;
      try {
        out = await c.copyOutTo(dest, { stopProcesses: true });
      } catch (e) {
        // the clean-up could not run (every process slot held, say); the copy-out has now killed every process: again
        if (!(e instanceof HostError && e.code === 'copy-out-refused')) throw e;
        specials.push(...(await cleanUp(c)));
        out = await c.copyOutTo(dest, { stopProcesses: true });
      }
      for (const s of specials) notBack.push({ path: s, why: 'a link or special file: removed (links are not followed or kept)' });
      for (const s of out.skipped) notBack.push({ path: s, why: 'a socket: not copied' });
      const ws = fs.realpathSync(this.o.turn.workspaceDir);
      const deleted = new Set(out.deleted);
      const broughtBack: string[] = [];
      const removed: string[] = [];
      const restore: string[] = [];
      const drop: string[] = [];

      // 1. Files of ours outside the layout the container no longer holds: removed here too (first, so a file that
      //    became a folder can be written below).
      for (const p of [...l.has.keys()]) {
        if (isProtected(p)) continue;
        const present = out.changed.has(p) || (l.copiedIn.has(p) && !deleted.has(p));
        if (present) continue;
        l.has.delete(p);
        l.copiedIn.delete(p);
        this.seen.delete(p);
        if (removeHostFile(ws, p)) removed.push(p);
      }
      // 2. Files the command removed inside the layout: put back.
      for (const p of out.deleted) {
        if (!isProtected(p)) continue;
        notBack.push({ path: p, why: `${PROTECTED_WHY[p.split('/')[0]]} (it was removed; it is put back)` });
        if (hostFile(ws, p)) restore.push(p);
        else { l.has.delete(p); l.copiedIn.delete(p); }
      }
      // 3. New and changed files.
      for (const name of [...out.changed.keys()].sort()) {
        const f = out.changed.get(name)!;
        if (isProtected(name)) {
          notBack.push({ path: name, why: PROTECTED_WHY[name.split('/')[0]] });
          (hostFile(ws, name) ? restore : drop).push(name);
          continue;
        }
        if (l.has.get(name) === f.sha256) continue; // brought back before, unchanged since
        try {
          copyInto(ws, name, f.path);
          const st = fs.lstatSync(path.join(ws, ...name.split('/')));
          this.seen.set(name, { size: st.size, mtimeMs: st.mtimeMs, sha: f.sha256 });
          l.has.set(name, f.sha256);
          broughtBack.push(name);
        } catch (e) {
          notBack.push({ path: name, why: `could not be put in the project folder: ${msg(e)}` });
        }
      }
      // 4. Undo inside the layout: our files put back, the command's new ones removed. If that cannot be done (the
      //    command made the folder read-only, say), the container is replaced before the next command.
      try {
        if (restore.length) {
          const files: FileSet = new Map(restore.map((p) => [p, readNoFollow(path.join(ws, ...p.split('/')))]));
          await this.copyIn(l, c, files);
        }
        if (drop.length) {
          await removeIn(c, drop);
          for (const p of drop) { l.has.delete(p); l.copiedIn.delete(p); }
        }
      } catch (e) {
        if (e instanceof HostError && e.code === 'gone') throw e;
        l.broken = `our copies could not be put back in it: ${msg(e)}`;
        this.log({ event: 'command.undo_failed', container: l.id, error: msg(e) });
      }
      return { broughtBack, removed, notBroughtBack: notBack };
    } finally {
      fs.rmSync(dest, { recursive: true, force: true });
    }
  }
}

// ---------------------------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------------------------

/**
 * Our own clean-up after a command, as the job's user: every process it left is killed (kill(-1) reaches every process
 * of that user but this shell), links and special files are removed (find does not follow links), and a file with more
 * than one name is made a file of its own (lib/host's tar reader refuses hard links). Returns the names removed.
 */
async function cleanUp(c: JobContainer): Promise<string[]> {
  const script = [
    'kill -9 -1 2>/dev/null',
    'find . -mindepth 1 ! -type f ! -type d -print0 -delete 2>/dev/null',
    'find . -type f -links +1 -exec sh -c \'for f do cp -p -- "$f" "$f.vf-own" && mv -f -- "$f.vf-own" "$f"; done\' sh {} + 2>/dev/null',
    'exit 0',
  ].join('; ');
  try {
    const r = await c.run(['sh', '-c', script], { timeoutMs: 120_000, maxOutputBytes: 256 * 1024 });
    if (r.exitCode !== 0) return [];
    return r.stdout.split('\0').filter(Boolean).map((s) => s.replace(/^\.\//, '')).slice(0, 1000);
  } catch (e) {
    if (e instanceof HostError && e.code === 'gone') throw e;
    return [];
  }
}

/** Removes files from the container's work folder (names relative to it), as the job's user. */
async function removeIn(c: JobContainer, names: string[]): Promise<void> {
  for (let i = 0; i < names.length; i += 200) {
    await c.run(['rm', '-f', '--', ...names.slice(i, i + 200)], { timeoutMs: 60_000 });
  }
}

function readNoFollow(abs: string): Buffer {
  const fd = fs.openSync(abs, fs.constants.O_RDONLY | NOFOLLOW);
  try { return fs.readFileSync(fd); } finally { fs.closeSync(fd); }
}

/** The regular file `rel` of the project folder, reached without passing through a link, or null. */
function hostFile(ws: string, rel: string): string | null {
  let cur = ws;
  const parts = rel.split('/');
  for (let i = 0; i < parts.length; i++) {
    cur = path.join(cur, parts[i]);
    const st = fs.lstatSync(cur, { throwIfNoEntry: false });
    if (!st || st.isSymbolicLink()) return null;
    if (i < parts.length - 1 ? !st.isDirectory() : !st.isFile()) return null;
  }
  return cur;
}

function removeHostFile(ws: string, rel: string): boolean {
  const abs = hostFile(ws, rel);
  if (!abs) return false;
  fs.rmSync(abs, { force: true });
  return true;
}

/** Copies a file that came out of the container into the project folder, never through a link (lib/host's openSafeFile). */
function copyInto(ws: string, rel: string, src: string): void {
  const out = openSafeFile(ws, rel);
  try {
    const inFd = fs.openSync(src, fs.constants.O_RDONLY | NOFOLLOW);
    try {
      const buf = Buffer.alloc(1 << 20);
      for (;;) {
        const n = fs.readSync(inFd, buf, 0, buf.length, null);
        if (n === 0) break;
        let off = 0;
        while (off < n) off += fs.writeSync(out, buf, off, n - off);
      }
    } finally { fs.closeSync(inFd); }
  } finally { fs.closeSync(out); }
}

/** stdout and stderr cut to `max` bytes together (stderr keeps up to half when both are long). */
export function bound(stdout: string, stderr: string, max: number, already = false): { stdout: string; stderr: string; outputTruncated: boolean } {
  const ob = Buffer.from(stdout);
  const eb = Buffer.from(stderr);
  if (ob.length + eb.length <= max) return { stdout, stderr, outputTruncated: already };
  let errKeep = Math.min(eb.length, Math.floor(max / 2));
  const outKeep = Math.min(ob.length, max - errKeep);
  errKeep = Math.min(eb.length, max - outKeep);
  return { stdout: ob.subarray(0, outKeep).toString(), stderr: eb.subarray(0, errKeep).toString(), outputTruncated: true };
}

/** `s` cut to at most `max` bytes of UTF-8, at a character's boundary (never inside one). */
export function cutBytes(s: string, max: number): string {
  const b = Buffer.from(s);
  if (b.length <= max) return s;
  let end = max;
  while (end > 0 && (b[end] & 0xc0) === 0x80) end -= 1; // b[end] continues a character begun before it
  return b.subarray(0, end).toString();
}
