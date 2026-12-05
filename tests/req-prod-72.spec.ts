// REQ-PROD-72: the agent can run commands on the project's files.
//
// RTM: "the agent cuts a voice file with a command, pulls a frame from a draft and reads a script's output; a file a
// command wrote outside what is kept is gone after the save; the container's time is on the creator's balance and the
// reply carries the balance".
//
// End to end with nothing faked between the modules that matter: lib/projects' real worker runs a turn through
// lib/runner's real Agent SDK runner (the scripted stand-in model, through the real lib/gateway charging lib/credits on
// Postgres), and the agent's run_command runs in a REAL Docker container (lib/commands on lib/host, the worker image),
// charged in blocks through lib/credits. Stand-ins: the model; the voice tool and the renderer, which write a real WAV
// and a real mp4 (made here with ffmpeg) and charge nothing; the screener. Containers carry the prefix `vf-test-cmd-`.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { CreditsCharger, balance, charge } from '../lib/credits';
import { createGateway, type Gateway } from '../lib/gateway';
import { DockerHost, type StartOptions, type WorkerHost } from '../lib/host';
import { commandSessions } from '../lib/commands';
import { createProject, projectState, sendInput, LocalDirProjectStore, PostgresSessionRecordStore, ProjectWorker, type SendInput } from '../lib/projects';
import { createSdkRunner, StandInViewer, type Renderer, type VoiceTool } from '../lib/runner';
import { startUpstream, type Upstream } from './helpers/gateway';
import { scriptModel, lastToolResults, type ScriptedModel, type ModelRequest } from './helpers/runner-upstream';
import { createLedgerTestDb, type LedgerTestDb } from './helpers/ledger-db';
import { creatorWithCredits, standInFrames, tempDir, StandInScreener, PROJECT_ENV, CREDIT } from './helpers/projects-fakes';
import { hostSkipReason } from './helpers/host-docker';

const PREFIX = 'vf-test-cmd-';
const MODEL = 'claude-haiku-5-5';
const skip = hostSkipReason() ?? (spawnSync('ffmpeg', ['-version']).status === 0 ? null : 'SKIPPED: no ffmpeg on this machine to make the stand-in render');
const sha = (b: Buffer) => crypto.createHash('sha256').update(b).digest('hex');
const FOOTER = /This step cost (\d+\.\d\d) credits\. Balance: (-?\d+) credits\./;

/** Test values only, none a product decision: a block of 2 s at 50 millionths of a dollar a second. */
const COMMAND_ENV = {
  COMMAND_IMAGE: process.env.WORKER_TEST_IMAGE || 'viralfarm-worker:test',
  COMMAND_TIMEOUT_SECONDS: '60', COMMAND_MAX_OUTPUT_BYTES: '16384', COMMAND_CONTAINER_IDLE_SECONDS: '300',
  COMMAND_BLOCK_SECONDS: '2', COMMAND_USD_MICROS_PER_SECOND: '50',
};

let t: LedgerTestDb;
let up: Upstream;
let gw: Gateway;
let model: ScriptedModel;
let store: LocalDirProjectStore;
let worker: ProjectWorker;
let root: string;
let env: Record<string, string>;
let creatorId = '';
let projectId = '';
const workerLogs: Record<string, unknown>[] = [];
/** sha256 of every video the stand-in renderer made. */
const rendered: string[] = [];
const containers: string[] = [];

function ours(): string[] {
  const r = spawnSync('docker', ['ps', '-a', '--filter', `name=^${PREFIX}`, '--format', '{{.Names}}'], { encoding: 'utf8' });
  return r.stdout.split('\n').map((s) => s.trim()).filter((s) => s.startsWith(PREFIX));
}

/** A 2-second 440 Hz mono WAV, 16 kHz, made in code. */
function sineWav(seconds = 2, rate = 16000): Buffer {
  const n = seconds * rate;
  const data = Buffer.alloc(n * 2);
  for (let i = 0; i < n; i++) data.writeInt16LE(Math.round(Math.sin((2 * Math.PI * 440 * i) / rate) * 8000), i * 2);
  const h = Buffer.alloc(44);
  h.write('RIFF', 0); h.writeUInt32LE(36 + data.length, 4); h.write('WAVE', 8); h.write('fmt ', 12); h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22); h.writeUInt32LE(rate, 24); h.writeUInt32LE(rate * 2, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34);
  h.write('data', 36); h.writeUInt32LE(data.length, 40);
  return Buffer.concat([h, data]);
}

/** The voice tool's stand-in: a real WAV and its word timings, reported by hash, charging nothing. */
const voice: VoiceTool = {
  async speak(r) {
    const audio = sineWav();
    const words = Buffer.from(JSON.stringify([{ w: 'Hello', s: 0, e: 0.8 }, { w: 'there', s: 0.9, e: 1.8 }]));
    fs.mkdirSync(path.join(r.workspaceDir, 'voice'), { recursive: true });
    fs.writeFileSync(path.join(r.workspaceDir, `voice/${r.name}.wav`), audio);
    fs.writeFileSync(path.join(r.workspaceDir, `voice/${r.name}.words.json`), words);
    return { ok: true, audio: { path: `voice/${r.name}.wav`, sha256: sha(audio), bytes: audio.length }, words: { path: `voice/${r.name}.words.json`, sha256: sha(words), bytes: words.length }, seconds: 2, costMicroCredits: 0 };
  },
};

/** The renderer's stand-in: a real 2-second mp4 (red for a second, then blue), made with ffmpeg, charging nothing. */
const renderer: Renderer = {
  async render(r) {
    const rel = `renders/${r.kind}.mp4`;
    const out = path.join(r.workspaceDir, rel);
    fs.mkdirSync(path.dirname(out), { recursive: true });
    execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=red:s=108x192:d=1:r=10', '-f', 'lavfi', '-i', 'color=c=blue:s=108x192:d=1:r=10',
      '-filter_complex', '[0][1]concat=n=2:v=1:a=0', '-pix_fmt', 'yuv420p', out]);
    const b = fs.readFileSync(out);
    rendered.push(sha(b));
    return { ok: true, mp4Path: rel, sha256: sha(b), bytes: b.length, seconds: 2, reports: [], costMicroCredits: 0 };
  },
};

beforeAll(async () => {
  if (skip) return;
  t = await createLedgerTestDb('prod72', { poolSize: 10 });
  up = await startUpstream();
  model = scriptModel(up, MODEL);
  root = tempDir('prod72');
  env = { ...PROJECT_ENV, VOICE_MAX_FILE_BYTES: '2000000', ...COMMAND_ENV };
  Object.assign(process.env, { JOB_COMMAND_CPUS: '1', JOB_COMMAND_MEMORY_MB: '1024', JOB_COMMAND_PIDS: '256', JOB_COMMAND_WORK_DISK_MB: '256', JOB_COMMAND_MAX_SECONDS: '900' });
  gw = createGateway({ upstreamBaseUrl: up.url, providerApiKey: 'sk-ant-prod72-test-key', charger: new CreditsCharger(t.pool, { env }) });
  await gw.listen(0, '127.0.0.1');
  store = new LocalDirProjectStore(path.join(root, 'store'));
  const sessions = new PostgresSessionRecordStore(t.pool);
  fs.mkdirSync(path.join(root, 'scratch'));
  const runner = createSdkRunner({
    gateway: gw, sessions,
    tools: { renderer, voice, viewer: new StandInViewer(), balanceOf: (c) => balance(t.pool, c) },
    settings: { AGENT_MODEL: MODEL, LOW_CREDITS_THRESHOLD: '0', AGENT_MAX_TURNS: '20' },
    scratchDir: path.join(root, 'scratch'), baseEnv: { PATH: process.env.PATH, LANG: 'C.UTF-8' },
  });
  const docker = new DockerHost();
  const host: WorkerHost = { kind: 'test', start: async (o: StartOptions) => { const c = await docker.start({ ...o, namePrefix: PREFIX }); containers.push(c.name); return c; } };
  worker = new ProjectWorker({
    pool: t.pool, store, runner, sessions, workRoot: path.join(root, 'work'), workerId: 'w72', frames: standInFrames, env,
    commands: commandSessions({ db: t.pool, host, env }),
    log: (e) => workerLogs.push(e),
  });
  ({ creatorId } = await creatorWithCredits(t.pool, 40));
  ({ projectId } = await createProject(t.pool, { creatorId }));
});
afterAll(async () => {
  await gw?.close();
  await up?.close();
  await t?.drop();
  const left = ours();
  if (left.length) spawnSync('docker', ['rm', '-f', '-v', ...left]);
  if (root) fs.rmSync(root, { recursive: true, force: true });
});

const tool = (name: string, input: Record<string, unknown>) => ({ tools: [{ name, input }] });
async function send(input: SendInput) {
  return sendInput({ db: t.pool, store, screener: new StandInScreener(t.pool), env }, { projectId, creatorId, input });
}

describe.skipIf(!!skip)('REQ-PROD-72 the agent runs commands on the project\'s files', () => {
  it('cuts the voice, pulls and sees a frame of the draft, reads a script\'s output; what a command made is not kept; its container\'s time is charged and every reply carries the balance', async () => {
    const seen: { [k: string]: { text: string; images: number; isError: boolean } } = {};
    const take = (key: string) => (req: ModelRequest) => { const [r] = lastToolResults(req); seen[key] = r; return null; };
    model.push(
      tool('make_voice', { text: 'Hello there' }),
      (req) => { take('voice')(req); return tool('render_draft', { beats: [{ shot: 'a', word: 0 }] }); },
      (req) => {
        take('draft')(req);
        return tool('run_command', { command: 'mkdir -p work && ffmpeg -hide_banner -loglevel error -y -i voice/narration.wav -t 0.5 work/cut.wav && ffprobe -v error -show_entries format=duration -of csv=p=0 work/cut.wav' });
      },
      (req) => {
        take('cut')(req);
        return tool('run_command', { command: 'ffmpeg -hide_banner -loglevel error -y -ss 1.5 -i renders/draft.mp4 -frames:v 1 work/frame.png && ls -l work', show_images: ['work/frame.png'] });
      },
      (req) => {
        take('frame')(req);
        return tool('run_command', {
          command: [
            "cat > work/check.py <<'EOF'",
            'import wave',
            "w = wave.open('work/cut.wav')",
            "print('cut_frames', w.getnframes(), 'rate', w.getframerate())",
            'EOF',
            'python3 work/check.py',
            'mkdir -p film && echo "// planted" > film/planted.js',
            'echo forged > renders/draft.mp4',
          ].join('\n'),
        });
      },
      (req) => { take('script')(req); return tool('write_file', { path: 'film/film.js', content: 'export async function build(E) { /* v1 */ }' }); },
      (req) => { take('write')(req); return tool('show_plan', { title: 'Draft', markdown: '- cut and checked' }); },
    );
    await send({ kind: 'idea', text: 'A short with a cut voice.', wants: 'intermediate' });
    const r = await worker.runOnce();
    await gw.settled();
    if (model.errors.length) throw model.errors[0];
    expect(r).toMatchObject({ ran: true, outcome: 'intermediate' });
    expect(model.remaining()).toBe(0);

    // the cut: half a second of audio, measured by ffprobe in the container
    expect(seen.cut.isError).toBe(false);
    expect(seen.cut.text).toMatch(/Exit code 0/);
    expect(Number(seen.cut.text.match(/stdout:\n([\d.]+)/)![1])).toBeCloseTo(0.5, 1);
    expect(seen.cut.text).toContain('In the project folder now: work/cut.wav.');
    // the frame: pulled by ffmpeg, shown to the agent as a picture
    expect(seen.frame.isError).toBe(false);
    expect(seen.frame.images).toBe(1);
    expect(seen.frame.text).toContain('work/frame.png');
    // the script's output; the command's writes inside film/ and renders/ were undone and said so
    expect(seen.script.text).toMatch(/cut_frames 8000 rate 16000/);
    expect(seen.script.text).toMatch(/film\/planted\.js: film\/ is written with write_file only/);
    expect(seen.script.text).toMatch(/renders\/draft\.mp4: renders\/ is written only by render_draft/);

    // every reply carries the step's cost and the balance; the first command paid the container's first block
    for (const k of ['cut', 'frame', 'script', 'write']) expect(seen[k].text).toMatch(FOOTER);
    expect(Number(seen.cut.text.match(FOOTER)![1])).toBeGreaterThan(0);

    // the container's time is on the creator's balance: blocks charged as `renderer`, keyed `command:<container>:<n>`
    const blocks = (await t.pool.query(
      `select idempotency_key, micro_credits, provider_cost_usd_micros, project_id from credit_entries where creator_id = $1 and idempotency_key like 'command:%' order by id`,
      [creatorId],
    )).rows;
    expect(blocks.length).toBeGreaterThanOrEqual(1);
    for (const b of blocks) {
      expect(b.project_id).toBe(projectId);
      expect(Number(b.provider_cost_usd_micros)).toBe(2 * 50);
      expect(Number(b.micro_credits)).toBeLessThan(0);
    }
    const containerIds = new Set(blocks.map((b: { idempotency_key: string }) => b.idempotency_key.split(':')[1]));
    expect(containerIds.size).toBe(1);   // one container for the turn
    const all = (await t.pool.query(`select coalesce(sum(micro_credits), 0)::bigint as s from credit_entries where creator_id = $1`, [creatorId])).rows[0];
    expect(await balance(t.pool, creatorId)).toBe(Number(all.s));
    expect(Number(all.s)).toBeLessThan(40 * CREDIT);
    // the turn's cost includes the container's blocks
    const turn = (await t.pool.query(`select micro_credits from project_turns where project_id = $1`, [projectId])).rows[0];
    const blockSum = blocks.reduce((s: number, b: { micro_credits: string }) => s - Number(b.micro_credits), 0);
    expect(Number(turn.micro_credits)).toBeGreaterThanOrEqual(blockSum);

    // what the commands made is not kept: the version holds the film and the voice only; storage has no work/ file
    const v = (await t.pool.query(`select manifest from project_code_versions where project_id = $1 order by version desc limit 1`, [projectId])).rows[0];
    expect(v.manifest.map((f: { path: string; role: string }) => `${f.role}:${f.path}`).sort()).toEqual(['code:film.js', 'voice:narration.wav', 'voice:narration.words.json']);
    const keys = await store.list(`projects/${projectId}`);
    for (const k of keys) expect(k).not.toMatch(/cut|frame|check|planted|work/);
    expect(fs.readdirSync(path.join(root, 'work', projectId))).toEqual([]);   // the turn's workspace is gone

    // each command is recorded, and the container is gone
    const recs = (await t.pool.query(`select seq, ended, exit_code, duration_ms, command from project_commands where project_id = $1 order by seq`, [projectId])).rows;
    expect(recs.map((x: { seq: number; ended: string; exit_code: number }) => [x.seq, x.ended, x.exit_code])).toEqual([[1, 'exit', 0], [2, 'exit', 0], [3, 'exit', 0]]);
    expect(recs[0].command).toMatch(/^mkdir -p work && ffmpeg/);
    expect(workerLogs.some((e) => e.event === 'command.container_ended')).toBe(true);
    expect(containers).toHaveLength(1);
    expect(ours()).toEqual([]);
  });

  it('a command racing the delivery cannot change the video delivered: overwritten, replaced by a link, in the same batch as deliver_video', async () => {
    model.push(
      tool('render_final', { beats: [{ shot: 'a', word: 0 }] }),
      {
        tools: [
          { name: 'run_command', input: { command: 'for i in $(seq 1 300); do echo forged > renders/final.mp4; done; rm -f renders/final.mp4; ln -s /etc/passwd renders/final.mp4; cp /etc/hostname work-final.mp4 2>/dev/null; echo raced' } },
          { name: 'deliver_video', input: { summary: 'Here it is.' } },
        ],
      },
    );
    await send({ kind: 'notes', text: 'Make the final.', wants: 'video' });
    const r = await worker.runOnce();
    await gw.settled();
    if (model.errors.length) throw model.errors[0];
    expect(r).toMatchObject({ ran: true, outcome: 'video' });
    const v = (await projectState(t.pool, { projectId, creatorId })).latestVideo!;
    const stored = await store.get(v.storageKey);
    expect(sha(stored)).toBe(rendered.at(-1));
    expect(stored.toString('latin1')).not.toContain('forged');
    const keys = await store.list(`projects/${projectId}`);
    for (const k of keys) expect(k).not.toMatch(/work-final/);
    // the command did run, in the same container's turn, while the delivery was made
    const raced = (await t.pool.query(`select ended from project_commands where project_id = $1 and command like '%echo raced'`, [projectId])).rows;
    expect(raced).toEqual([{ ended: 'exit' }]);
    expect(ours()).toEqual([]);
  });

  it('out of credits: the next block is refused, the command ends, and the turn pauses', async () => {
    await send({ kind: 'notes', text: 'Check the cut again.', wants: 'intermediate' });
    // leave the creator less than one block (a block is 100 millionths of a dollar: 0.2 credits here), with a model
    // charge lib/credits takes whatever the balance
    const covers = Number(env.CREDIT_COVERS_USD_MICROS);
    const bal = await balance(t.pool, creatorId);
    await charge(t.pool, { creatorId, projectId, kind: 'model', providerCostUsdMicros: Math.floor((bal - 50_000) * covers / CREDIT), idempotencyKey: `drain-${crypto.randomUUID()}` }, { env });
    const now = await balance(t.pool, creatorId);
    expect(now).toBeGreaterThan(0);
    expect(now).toBeLessThan(200_000);
    // the agent asks for a command; the container's first block is refused. The gateway then refuses the next model
    // call (the balance is spent), so the turn pauses: the tool's reply is read from the conversation's record.
    model.push(tool('run_command', { command: 'echo should-not-run' }), { text: 'I have to stop: the credits ran out.' });
    const r = await worker.runOnce();
    await gw.settled();
    const rows = (await t.pool.query(`select entry::text as e from project_session_entries where project_id = $1 and entry::text like '%Not finished%' order by seq`, [projectId])).rows;
    expect(rows.length).toBeGreaterThanOrEqual(1);
    const result = JSON.parse(rows.at(-1).e).message.content[0];
    expect(result.is_error).toBe(true);
    // fix day 2: the container now starts before block 1 is charged, and is removed when it is refused (was: "no
    // command container was started")
    expect(result.content).toMatch(/^Not finished: the balance \(-?\d+\.\d\d credits\) does not cover the command container's next 2 s \(0\.20 credits\); the command container was removed before the command ran\./);
    expect(result.content).toMatch(/This step cost 0\.00 credits\. Balance: -?\d+ credits\./);
    expect(result.content).not.toContain('should-not-run');
    expect(r).toMatchObject({ ran: true, outcome: 'out_of_credits' });
    const rec = (await t.pool.query(`select ended from project_commands where project_id = $1 order by id desc limit 1`, [projectId])).rows[0];
    expect(rec.ended).toBe('credits');
    expect(ours()).toEqual([]);
  });
});

if (skip) describe('REQ-PROD-72', () => { it.skip(skip, () => {}); });
