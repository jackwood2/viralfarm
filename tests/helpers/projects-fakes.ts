// Test helper for lib/projects' tests (tests/req-prod-63 … 69, req-tech-74 … 76, projects-*.spec.ts).
//
// Stand-ins, each for a part this task does not build:
//   ScriptedRunner   for lib/runner (the real agent): each turn is a script that may write files into the
//                    workspace, call the save-point hook, append to the conversation record, charge model
//                    calls (as the gateway would, through lib/credits), and return an outcome.
//   StandInScreener  for the real screening call: refuses any text containing "HARMFUL", charges a set cost.
//   fakeMp4          bytes that start like an mp4 (the control plane only checks the header); a real,
//                    playable one is made with ffmpeg where frames are needed (colourMp4).
// The database is tests/helpers/ledger-db.ts's: a throwaway database per test file, every migration applied.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { createHash, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import type pg from 'pg';
import { charge, purchaseCredits } from '../../lib/credits';
import type {
  Runner,
  RunTurnInput,
  RunTurnResult,
  TurnHooks,
  Screener,
  ScreeningRequest,
  SessionRecordStore,
  ToolOutput,
  TurnOutcome,
} from '../../lib/projects';
import { ENV as CREDITS_ENV } from './credits-db';
import { makeCreator } from './ledger-db';

export { createLedgerTestDb, type LedgerTestDb } from './ledger-db';

/** Test values only; none is a product decision. A credit covers $0.0005 (credits-db.ts). */
export const PROJECT_ENV: Record<string, string> = {
  ...CREDITS_ENV,
  REFERENCE_MAX_PIXELS: '10000', // 100 × 100
  REFERENCE_MAX_COUNT: '3',
  CODE_MAX_FILES: '20',
  CODE_MAX_FILE_BYTES: '4096',
  CODE_MAX_TOTAL_BYTES: '20000',
  VOICE_MAX_FILES: '4',
  VOICE_MAX_FILE_BYTES: '65536',
  VIDEO_MAX_BYTES: '2000000',
  PROJECT_LEASE_MS: '60000',
};

export const projectEnv = (over: Record<string, string> = {}): Record<string, string> => ({ ...PROJECT_ENV, ...over });

export const CREDIT = 1_000_000;

/** A creator holding `credits` whole credits (bought, so the balance is a plain sum). */
export async function creatorWithCredits(pool: pg.Pool, credits: number): Promise<{ creatorId: string; userId: string }> {
  const { creatorId, userId } = await makeCreator(pool, {});
  if (credits > 0) await addCredits(pool, creatorId, credits);
  return { creatorId, userId };
}

export async function addCredits(pool: pg.Pool, creatorId: string, credits: number): Promise<void> {
  await purchaseCredits(pool, { creatorId, microCredits: credits * CREDIT, hasPaidPlan: true, verified: true, idempotencyKey: `buy-${randomUUID()}` });
}

export function tempDir(label: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), `vf-projects-${label}-`));
}

// ---------------------------------------------------------------------------------------------------
// The screener stand-in
// ---------------------------------------------------------------------------------------------------
export class StandInScreener implements Screener {
  calls: ScreeningRequest[] = [];
  /** `pool`: where its call is charged (kind screening, key screening:<inputId>), as the real screener's is. */
  constructor(readonly pool: pg.Pool | null = null, readonly costUsdMicros = 120, readonly env: Record<string, string> = PROJECT_ENV) {}
  async screen(req: ScreeningRequest) {
    this.calls.push(structuredClone(req));
    if (this.pool) await charge(this.pool, { creatorId: req.creatorId, projectId: req.projectId, kind: 'screening', providerCostUsdMicros: this.costUsdMicros, idempotencyKey: `screening:${req.inputId}` }, { env: this.env });
    const bad = req.texts.find((t) => t.includes('HARMFUL'));
    return bad ? { allowed: false as const, reason: 'This asks for content that could hurt someone.' } : { allowed: true as const };
  }
}

// ---------------------------------------------------------------------------------------------------
// The runner stand-in
// ---------------------------------------------------------------------------------------------------
export interface TurnContext {
  input: RunTurnInput;
  /** The session this turn works in: the one given, or a new id. */
  sessionId: string;
  /** What the conversation's record held when the turn began (empty for a new conversation). */
  history: unknown[];
  save(label: string): Promise<void>;
  write(rel: string, content: string | Buffer): void;
  /** As the render tool would: writes a video and reports it (hash and length, and what it was rendered from) to the control plane. */
  render(rel: string, content: Buffer, asked?: ToolOutput['render']): Promise<void>;
  /** As the voice tool would: writes a voice file and reports it to the control plane. */
  voice(rel: string, content: string | Buffer, kind?: 'voice_audio' | 'voice_words'): Promise<void>;
  /** Appends to the conversation's record, as the SDK's session store mirror would. Failures are ignored, as the SDK does. */
  record(entry: Record<string, unknown>): Promise<void>;
  /** A model call through the gateway: deducted as the gateway's Charger would. */
  modelCall(costUsdMicros: number): Promise<void>;
  /** As write_file asks before writing (P2): the control plane's refusal for this film file, or null. */
  checkWrite(rel: string, bytes: number): string | null;
}

export interface SeenTurn {
  input: RunTurnInput;
  history: unknown[];
  /** The workspace's files when the turn began, by relative path. */
  files: Record<string, string>;
}

export type TurnScript = (ctx: TurnContext) => Promise<TurnOutcome> | TurnOutcome;

export class ScriptedRunner implements Runner {
  seen: SeenTurn[] = [];
  recordFailures = 0;
  private scripts: TurnScript[] = [];
  constructor(
    private readonly pool: pg.Pool,
    private readonly sessions: SessionRecordStore,
    private readonly env: Record<string, string> = PROJECT_ENV,
  ) {}

  /** Queues the scripts of the next turns, in order. */
  then(...s: TurnScript[]): this {
    this.scripts.push(...s);
    return this;
  }

  async runTurn(input: RunTurnInput, hooks: TurnHooks): Promise<RunTurnResult> {
    const script = this.scripts.shift();
    if (!script) throw new Error('ScriptedRunner: no script queued for this turn');
    const history = input.sessionId ? (await this.sessions.load(input.projectId, input.sessionId)) ?? [] : [];
    const sessionId = input.sessionId ?? randomUUID();
    this.seen.push({ input: snapshotInput(input), history, files: readTree(input.workspaceDir) });
    let saves = 0;
    const ctx: TurnContext = {
      input,
      sessionId,
      history,
      save: async (label) => {
        saves++;
        await hooks.onSavePoint(label);
      },
      write: (rel, content) => {
        const p = path.join(input.workspaceDir, rel);
        fs.mkdirSync(path.dirname(p), { recursive: true });
        fs.writeFileSync(p, content);
      },
      render: async (rel, content, asked) => {
        ctx.write(rel, content);
        await hooks.onToolOutput({ kind: 'video', path: rel, sha256: createHash('sha256').update(content).digest('hex'), bytes: content.length, ...(asked ? { render: asked } : {}) });
      },
      voice: async (rel, content, kind = 'voice_audio') => {
        const b = Buffer.isBuffer(content) ? content : Buffer.from(content);
        ctx.write(rel, b);
        await hooks.onToolOutput({ kind, path: rel, sha256: createHash('sha256').update(b).digest('hex'), bytes: b.length });
      },
      record: async (entry) => {
        try {
          await this.sessions.append(input.projectId, sessionId, [{ uuid: randomUUID(), ...entry }]);
        } catch {
          this.recordFailures++; // the SDK logs, emits mirror_error and carries on
        }
      },
      checkWrite: (rel, bytes) => (hooks.checkWrite ? hooks.checkWrite(rel, bytes) : null),
      modelCall: async (cost) => {
        await charge(this.pool, { creatorId: input.creatorId, projectId: input.projectId, kind: 'model', providerCostUsdMicros: cost, idempotencyKey: `model_call:${randomUUID()}` }, { env: this.env });
      },
    };
    await ctx.record({ type: 'user', input: input.input });
    const outcome = await script(ctx);
    await ctx.record({ type: 'assistant', outcome });
    return { sessionId, outcome, savePoints: saves };
  }
}

function snapshotInput(i: RunTurnInput): RunTurnInput {
  const { signal, ...rest } = i;
  return { ...structuredClone(rest), signal };
}

/** Every file under dir, by relative path, as text (binary files as base64 with a prefix). */
export function readTree(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (!fs.existsSync(dir)) return out;
  const walk = (rel: string) => {
    for (const ent of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
      const name = rel ? `${rel}/${ent.name}` : ent.name;
      if (ent.isDirectory()) walk(name);
      else if (ent.isFile()) {
        const b = fs.readFileSync(path.join(dir, name));
        out[name] = /\.(js|json|md|txt)$/.test(name) ? b.toString('utf8') : `b64:${b.toString('base64')}`;
      }
    }
  };
  walk('');
  return out;
}

// ---------------------------------------------------------------------------------------------------
// Media
// ---------------------------------------------------------------------------------------------------

/** Bytes that start like an mp4 (an `ftyp` box), then `tag`. Enough for the control plane's check; not playable. */
export function fakeMp4(tag: string, size = 64): Buffer {
  const head = Buffer.from([0, 0, 0, 0x18, ...Buffer.from('ftypisom'), 0, 0, 2, 0, ...Buffer.from('isomiso2')]);
  const body = Buffer.alloc(Math.max(0, size - head.length - tag.length), 0x2e);
  return Buffer.concat([head, Buffer.from(tag), body]);
}

export const hasFfmpeg = (() => {
  try {
    execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();

/** A playable mp4, 64×64 at 10 fps: one second of each colour, in order. */
export function colourMp4(file: string, colours: string[]): void {
  const args = ['-v', 'error', '-nostdin', '-y'];
  for (const c of colours) args.push('-f', 'lavfi', '-i', `color=c=${c}:s=64x64:r=10:d=1`);
  const inputs = colours.map((_, i) => `[${i}]`).join('');
  args.push('-filter_complex', `${inputs}concat=n=${colours.length}:v=1:a=0`, '-pix_fmt', 'yuv420p', '-c:v', 'libx264', file);
  execFileSync('ffmpeg', args, { stdio: 'ignore' });
}

/** The colour of the middle pixel of a picture, as [r, g, b], read through ffmpeg. */
export function middlePixel(file: string): [number, number, number] {
  const raw = execFileSync('ffmpeg', ['-v', 'error', '-nostdin', '-i', file, '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-']);
  const info = execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height', '-of', 'csv=p=0', file]).toString().trim();
  const [w, h] = info.split(',').map(Number);
  const i = (Math.floor(h / 2) * w + Math.floor(w / 2)) * 3;
  return [raw[i], raw[i + 1], raw[i + 2]];
}

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function crc32(b: Buffer): number {
  let c = 0xffffffff;
  for (const x of b) c = CRC_TABLE[(c ^ x) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}

/** A plain RGB PNG of one colour, built here (no tool), so its size is known exactly. */
export function solidPng(width: number, height: number, rgb: [number, number, number] = [200, 30, 30]): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  const row = Buffer.alloc(1 + width * 3);
  for (let x = 0; x < width; x++) row.set(rgb, 1 + x * 3);
  const raw = Buffer.concat(Array.from({ length: height }, () => row));
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

/** A stand-in reducer for tests that do not exercise ffmpeg: writes a solid PNG of the asked size. */
export const standInShrinker = {
  calls: 0,
  async shrink(_input: string, output: string, size: { width: number; height: number }) {
    standInShrinker.calls++;
    fs.writeFileSync(output, solidPng(size.width, size.height));
  },
};

/** A frame extractor stand-in: writes a PNG whose colour encodes the time asked. */
export const standInFrames = {
  async frameAt(_video: string, seconds: number, output: string) {
    fs.writeFileSync(output, solidPng(4, 4, [Math.round(seconds * 10) % 256, 0, 0]));
  },
};

// ---------------------------------------------------------------------------------------------------
// Everything wired together, for one test file
// ---------------------------------------------------------------------------------------------------
import { LocalDirProjectStore, PostgresSessionRecordStore, ProjectWorker, sendInput, type FrameExtractor, type SendInput } from '../../lib/projects';
import { createLedgerTestDb as createDb, type LedgerTestDb as Db } from './ledger-db';

export interface ProjectWorld {
  t: Db;
  root: string;
  store: LocalDirProjectStore;
  sessions: PostgresSessionRecordStore;
  screener: StandInScreener;
  runner: ScriptedRunner;
  worker(o?: { runner?: Runner; sessions?: SessionRecordStore; workerId?: string; workRoot?: string; frames?: FrameExtractor; env?: Record<string, string> }): ProjectWorker;
  send(projectId: string, creatorId: string, input: SendInput): ReturnType<typeof sendInput>;
  drop(): Promise<void>;
}

export async function projectWorld(label: string): Promise<ProjectWorld> {
  const t = await createDb(label);
  const root = tempDir(label);
  const store = new LocalDirProjectStore(path.join(root, 'store'));
  const sessions = new PostgresSessionRecordStore(t.pool);
  const screener = new StandInScreener(t.pool);
  const runner = new ScriptedRunner(t.pool, sessions);
  return {
    t, root, store, sessions, screener, runner,
    worker: (o = {}) => {
      const workerId = o.workerId ?? `w-${randomUUID().slice(0, 8)}`;
      return new ProjectWorker({
        pool: t.pool, store, runner: o.runner ?? runner, sessions: o.sessions ?? sessions,
        workRoot: o.workRoot ?? path.join(root, `work-${workerId}`), workerId, frames: o.frames ?? standInFrames, env: o.env ?? PROJECT_ENV,
      });
    },
    send: (projectId, creatorId, input) => sendInput({ db: t.pool, store, screener, env: PROJECT_ENV }, { projectId, creatorId, input }),
    async drop() {
      await t.drop();
      fs.rmSync(root, { recursive: true, force: true });
    },
  };
}

// ---------------------------------------------------------------------------------------------------
// A worker killed mid-turn: tests/helpers/projects-child-worker.ts in its own process, SIGKILLed once it has
// saved and charged (it prints READY). Nothing in that process gets to write after the kill.
// ---------------------------------------------------------------------------------------------------
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));

export async function runAndKillWorker(
  w: ProjectWorld,
  o: { workerId: string; env: Record<string, string>; costBeforeSave: number; costAfterSave: number; voiceReturnedAfterSave?: number },
): Promise<void> {
  const cfg = {
    dbUrl: w.t.url, storeRoot: w.store.root, workRoot: path.join(w.root, `work-${o.workerId}`), workerId: o.workerId,
    env: o.env, costBeforeSave: o.costBeforeSave, costAfterSave: o.costAfterSave, voiceReturnedAfterSave: o.voiceReturnedAfterSave,
  };
  // node itself with tsx as a loader, so the process killed is the one running the worker (the tsx command
  // would run it in a child of its own, which a kill of tsx leaves running).
  const child = spawn(process.execPath, ['--import', 'tsx', path.join(ROOT, 'tests', 'helpers', 'projects-child-worker.ts'), JSON.stringify(cfg)], {
    cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  let err = '';
  child.stderr.on('data', (d) => (err += d));
  const exited = new Promise<void>((resolve) => child.on('exit', () => resolve()));
  await new Promise<void>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`the child worker did not get ready: ${err.slice(0, 2000)}`)), 60_000);
    child.stdout.on('data', (d) => {
      out += d;
      if (out.includes('READY')) {
        clearTimeout(t);
        resolve();
      }
    });
    child.on('exit', (code) => {
      clearTimeout(t);
      reject(new Error(`the child worker exited (${code}) before READY: ${err.slice(0, 2000)}`));
    });
  });
  child.kill('SIGKILL');
  await exited;
}

/** Waits until the project's lease has run out (the dead worker can no longer renew it). */
export async function waitForLeaseToLapse(pool: pg.Pool, projectId: string): Promise<void> {
  for (let i = 0; i < 400; i++) {
    const { rows } = await pool.query(`select lease_expires_at < now() as lapsed from projects where id = $1`, [projectId]);
    if (rows[0]?.lapsed) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error('the lease did not lapse');
}
