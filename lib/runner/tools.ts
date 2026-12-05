// The agent's tools (REQ-PROD-65, 70, 71; REQ-TECH-74). Only these reach the model: the SDK's built-in tools are off
// (`tools: []`). Each acts through an injected interface (`RunnerTools`), so the real renderer (worker/ in a job
// container), the real voice provider and the real frame viewer are wired in later; ./standin.ts is the stand-in.
//
// EVERY reply, success or refusal, ends with the creator's balance at that moment and what the step cost, and, below
// LOW_CREDITS_THRESHOLD, the notice to stop quickly (REQ-PROD-70). The step's cost is the tool's own (a render's blocks,
// the voice's price); a model call's cost is the gateway's and is not part of any step.
import fs from 'node:fs';
import { createSdkMcpServer, tool } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import { formatCredits } from '../credits/money';
import { filmFileRefusal, filmRulesText } from '../projects/film-rules';
import type { CommandRun, TurnCommands } from '../projects/types';
import { DEFAULT_REPORTS_PER_TURN } from './config';
import { WORKSPACE, type ToolOutput, type TurnOutcome } from './contract';
import { imageMime } from './message';
import { WorkspaceError, existingFile, listFiles, readText, relativeName, resolveInside, writeText } from './workspace';

// ---------------------------------------------------------------------------------------------
// The injected interfaces
// ---------------------------------------------------------------------------------------------

/** Something about a video the agent should judge against what the creator asked for (REQ-PROD-71). Never refuses. */
export interface CheckReport {
  /** e.g. 'bands', 'still', 'subject_out_of_frame', 'missing_hook_text', 'undeclared_cut' */
  check: string;
  /** What was measured, in words, with how much. */
  message: string;
  /** Where, in seconds of the video. */
  from?: number;
  to?: number;
}

/** A fault no creator wants (REQ-PROD-71): the video is refused and the agent cannot overrule it. */
export interface TechnicalFault {
  /** e.g. 'does_not_play', 'wrong_size', 'wrong_length', 'no_sound', 'frames_depend_on_order' */
  check: string;
  message: string;
}

export interface Beat { shot: string; word: number }

export interface RenderRequest {
  kind: 'draft' | 'final';
  projectId: string; creatorId: string; turnId: string;
  workspaceDir: string;
  /** Relative to the workspace: the film's entry file (under film/), the voice audio and its word timings (under voice/). */
  film: string; audio: string; words: string;
  beats: Beat[];
  signal: AbortSignal;
}

/**
 * `costMicroCredits`: what the step deducted from the creator's balance (renderer blocks), whatever the outcome.
 * A video is written under the workspace's `renders/` folder; `mp4Path` is relative to the workspace, and `sha256` and
 * `bytes` are the renderer's own account of the file it wrote (REQ-TECH-74: the control plane keeps only a file that
 * hashes to what a tool reported).
 */
export type RenderResult =
  | { ok: true; mp4Path: string; sha256: string; bytes: number; seconds: number; reports: CheckReport[]; costMicroCredits: number }
  | { ok: false; refused: 'technical'; faults: TechnicalFault[]; costMicroCredits: number }
  | { ok: false; refused: 'credits'; message: string; costMicroCredits: number }
  | { ok: false; refused: 'error'; message: string; costMicroCredits: number };

export interface Renderer { render(r: RenderRequest): Promise<RenderResult> }

export interface VoiceRequest {
  projectId: string; creatorId: string; turnId: string;
  workspaceDir: string;
  /** The narration to speak. */
  text: string;
  /** The voice's name: the tool writes voice/<name>.<audio extension> and voice/<name>.words.json. */
  name: string;
  signal: AbortSignal;
}

/** A file a tool wrote, relative to the workspace, with its hash and length as the tool computed them. */
export interface WrittenFile { path: string; sha256: string; bytes: number }

/**
 * The voice tool charges before the call and retries the provider itself (REQ-PROD-61):
 * - `refused: 'credits'`: the balance did not cover the price; nothing was charged and no request was sent;
 * - `refused: 'invalid'`: the text cannot be spoken as given (empty, or over the most one request takes); nothing charged;
 * - `refused: 'failed'`: no usable voice; `costMicroCredits` is what stays charged (a request the provider may have
 *   billed stays charged; one it is known not to have billed is returned);
 * - `refused: 'unavailable'`: the voice provider refused ViralFarm's own account (our fault); the charge was returned and
 *   the team alerted. Voice cannot be made until the team acts.
 * The word timings (`words`) are `[{ w, s, e }]` in seconds, the engine's words.json format. `wordsEstimated`: the
 * provider's timings were unusable, so the words were spread evenly over the audio's length (no second paid request).
 */
export type VoiceResult =
  | { ok: true; audio: WrittenFile; words: WrittenFile; seconds: number; costMicroCredits: number; wordsEstimated?: boolean }
  | { ok: false; refused: 'credits' | 'invalid' | 'failed' | 'unavailable'; message: string; costMicroCredits: number };

export interface VoiceTool { speak(r: VoiceRequest): Promise<VoiceResult> }

export interface Frame { seconds: number; mimeType: 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif'; data: Buffer }

export interface FrameViewer {
  /** The most frames one look returns (look_at_frames refuses more); MAX_FRAMES_PER_LOOK when not given. */
  readonly maxFrames?: number;
  /** Frames of a video file (absolute path) at the given times. */
  frames(r: { videoPath: string; seconds: number[]; signal: AbortSignal }): Promise<{ frames: Frame[]; costMicroCredits: number }>;
}

/**
 * REQ-PROD-81: one report from the agent to ViralFarm's team, in its own words. `text` is the model's, cleaned
 * (well-formed, no control characters but line breaks and tabs) and cut to MAX_REPORT_CHARACTERS: UNTRUSTED text,
 * stored as given and shown only as text. `number`: the report's place in its turn (1, 2, ...).
 */
export interface ProblemReport {
  projectId: string; creatorId: string; turnId: string;
  text: string;
  /** Characters (code points) of `text`. */
  characters: number;
  /** The agent wrote more than MAX_REPORT_CHARACTERS; `text` is the first of them. */
  truncated: boolean;
  number: number;
}

/** Where the agent's reports go (lib/ops alertingProblemReporter: an alert of its own kind). Throws if not recorded. */
export interface ProblemReporter { report(r: ProblemReport): Promise<void> }

export interface RunnerTools {
  renderer: Renderer;
  voice: VoiceTool;
  viewer: FrameViewer;
  /** REQ-PROD-81: when given, the agent has report_problem (and its instructions say so); when not, it has neither. */
  reporter?: ProblemReporter;
  /** The creator's balance now, in millionths of a credit (lib/credits' balance). */
  balanceOf(creatorId: string): Promise<number>;
}

// ---------------------------------------------------------------------------------------------
// One turn's tools
// ---------------------------------------------------------------------------------------------

export const SERVER_NAME = 'viralfarm';
export const TERMINAL_TOOLS = ['ask_creator', 'show_plan', 'deliver_video'] as const;
export const TOOL_NAMES = ['write_file', 'read_file', 'list_files', 'make_voice', 'render_draft', 'render_final', 'look_at_frames', ...TERMINAL_TOOLS] as const;
/** Where the render tool writes, relative to the workspace; used to find the latest video when none was rendered this turn. */
export const VIDEO_NAMES = { draft: `${WORKSPACE.renders}/draft.mp4`, final: `${WORKSPACE.renders}/final.mp4` } as const;
/** The film's entry file, relative to the workspace. */
export const FILM_ENTRY = `${WORKSPACE.code}/film.js`;
/** The voice's name when the agent gives none. */
export const DEFAULT_VOICE_NAME = 'narration';
const VOICE_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,39}$/;
const AUDIO_EXTENSIONS = ['.wav', '.mp3', '.ogg', '.opus', '.flac', '.m4a', '.aac'];
export const MAX_FRAMES_PER_LOOK = 6;
/** REQ-PROD-72: offered only when the turn has a command container (RunTurnInput.commands); not in TOOL_NAMES. */
export const COMMAND_TOOL = 'run_command';
/** REQ-PROD-81: offered only when RunnerTools.reporter is given; not in TOOL_NAMES. Does not end the turn. */
export const REPORT_TOOL = 'report_problem';
/** The most characters (code points) of one report that are kept; the rest is cut and the agent told. */
export const MAX_REPORT_CHARACTERS = 2000;
/** The most bytes of one picture run_command shows (the Messages API takes at most 5 MB of base64 per image). */
export const MAX_SHOWN_IMAGE_BYTES = 3_700_000;

/** What the turn's tools have done, read by the runner when the SDK run ends. */
export interface TurnState {
  outcome: TurnOutcome | null;
  /** A tool refused for lack of credits during this turn. */
  creditRefused: boolean;
  savePoints: number;
  lastVideo: { draft: string | null; final: string | null };
  /** The voice made this turn (paths relative to the workspace). */
  voice: { audio: string; words: string } | null;
  /** Increases with every write; a final rendered before the last write is stale. */
  writeSeq: number;
  finalWriteSeq: number;
  toolCalls: { name: string; ok: boolean }[];
  /** REQ-PROD-81: reports accepted this turn. */
  reports: number;
}

export function newTurnState(): TurnState {
  return { outcome: null, creditRefused: false, savePoints: 0, lastVideo: { draft: null, final: null }, voice: null, writeSeq: 0, finalWriteSeq: -1, toolCalls: [], reports: 0 };
}

export interface TurnContext {
  projectId: string; creatorId: string; turnId: string;
  workspaceDir: string;
  signal: AbortSignal;
  tools: RunnerTools;
  lowCreditsThresholdMicroCredits: number;
  onSavePoint(label: string): Promise<void>;
  onToolOutput(output: ToolOutput): Promise<void>;
  /** P1: a final from an earlier turn, restored by the host (relative to the workspace): deliverable as made this turn. */
  restoredFinal?: string | null;
  /** P2: the host's rule for a film file (TurnHooks.checkWrite): why it would not be kept, or null. */
  checkWrite?(path: string, bytes: number): string | null;
  /** REQ-PROD-72: the turn's command container; when given, run_command is offered. */
  commands?: TurnCommands | null;
  /** REQ-PROD-81: AGENT_REPORTS_PER_TURN (./config.ts); report_problem accepts at most this many a turn. */
  reportsPerTurn?: number;
  log?: (e: { level: 'info' | 'warn' | 'error'; event: string; detail?: string }) => void;
}

type Block = { type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string };
type Reply = { content: Block[]; isError?: boolean };

/** The low-credits notice (REQ-PROD-70). Its words are what the instructions tell the agent to act on. */
export const LOW_CREDITS_NOTICE = 'LOW CREDITS: the creator is close to running out. Stop quickly: save your work, start nothing new, and end the turn now by showing what you have (show_plan, or deliver_video if a final is ready) or asking the creator.';

/** The balance line every reply ends with. */
export async function balanceFooter(ctx: TurnContext, stepCostMicroCredits: number): Promise<string> {
  const cost = `This step cost ${formatCredits(Math.max(0, Math.round(stepCostMicroCredits)), 2)} credits.`;
  let bal: number;
  try { bal = await ctx.tools.balanceOf(ctx.creatorId); } catch (e) {
    ctx.log?.({ level: 'error', event: 'balance.unreadable', detail: (e as Error)?.message?.slice(0, 200) });
    return `${cost} Balance: could not be read just now.`;
  }
  const line = `${cost} Balance: ${formatCredits(Math.round(bal), 0)} credits.`;
  return bal < ctx.lowCreditsThresholdMicroCredits ? `${line}\n${LOW_CREDITS_NOTICE}` : line;
}

function safeRealpath(p: string): string {
  try { return fs.realpathSync(p); } catch { return p; }
}

const fmtS = (s: number) => `${(Math.round(s * 100) / 100).toFixed(2)} s`;
const where = (r: CheckReport) => (r.from !== undefined ? ` (${fmtS(r.from)}${r.to !== undefined && r.to !== r.from ? ` to ${fmtS(r.to)}` : ''})` : '');
const HEX64 = /^[0-9a-f]{64}$/;

/** The voice files of a name already in the workspace (restored from the last saved version), or null. */
function existingVoice(ws: string, name: string): { audio: string; words: string } | null {
  const words = `${WORKSPACE.voice}/${name}.words.json`;
  if (!existingFile(ws, words)) return null;
  for (const ext of AUDIO_EXTENSIONS) if (existingFile(ws, `${WORKSPACE.voice}/${name}${ext}`)) return { audio: `${WORKSPACE.voice}/${name}${ext}`, words };
  return null;
}

/** Builds the in-process MCP server for one turn, closed over the turn's state. */
export function turnServer(ctx: TurnContext, state: TurnState) {
  // P1: a final the host restored (rendered and paid for before a pause or a crash, the film unchanged since) is this
  // turn's final until the film changes.
  if (ctx.restoredFinal && !state.lastVideo.final) {
    try {
      const abs = resolveInside(ctx.workspaceDir, ctx.restoredFinal);
      if (fs.existsSync(abs)) { state.lastVideo.final = abs; state.finalWriteSeq = state.writeSeq; }
    } catch { /* not inside the workspace: ignored */ }
  }
  /** R3: an error's text with the workspace's host path taken out (the model sees paths relative to the workspace). */
  const scrub = (m: string): string => {
    let out = m;
    for (const root of new Set([ctx.workspaceDir, safeRealpath(ctx.workspaceDir)])) {
      if (root) out = out.split(`${root}/`).join('').split(root).join('.');
    }
    return out;
  };
  const reply = async (text: string, cost: number, isError = false, images: Block[] = []): Promise<Reply> => {
    const footer = await balanceFooter(ctx, cost);
    return { content: [...images, { type: 'text', text: `${text}\n${footer}` }], ...(isError ? { isError: true } : {}) };
  };
  /** Runs a handler; any throw becomes a refusal the agent reads (with the balance), never a fault of the run. */
  const guarded = <A>(name: string, fn: (a: A) => Promise<Reply>) => async (a: A): Promise<Reply> => {
    try {
      if (ctx.signal.aborted) return await reply('The turn was stopped.', 0, true);
      if (state.outcome && name !== 'list_files') return await reply('The turn has already ended (you asked, showed or delivered); do nothing more.', 0, true);
      const r = await fn(a);
      state.toolCalls.push({ name, ok: !r.isError });
      return r;
    } catch (e) {
      state.toolCalls.push({ name, ok: false });
      const msg = scrub(e instanceof WorkspaceError ? e.message : `${name} failed: ${(e as Error)?.message?.slice(0, 300) ?? 'unknown error'}`);
      if (!(e instanceof WorkspaceError)) ctx.log?.({ level: 'error', event: 'tool.fault', detail: `${name}: ${(e as Error)?.message?.slice(0, 300)}` });
      return reply(msg, 0, true);
    }
  };
  const save = async (label: string): Promise<string> => {
    try { await ctx.onSavePoint(label); state.savePoints += 1; return ''; } catch (e) {
      ctx.log?.({ level: 'error', event: 'save.failed', detail: `${label}: ${(e as Error)?.message?.slice(0, 200)}` });
      return ' (The host could not save this point; your file is written. Carry on.)';
    }
  };
  /** Tells the host a tool made a file (REQ-TECH-74). False if the host could not be told (the file will not be kept). */
  const report = async (kind: ToolOutput['kind'], f: WrittenFile, render?: ToolOutput['render']): Promise<boolean> => {
    const p = relativeName(ctx.workspaceDir, resolveInside(ctx.workspaceDir, f.path));
    if (!HEX64.test(f.sha256) || !Number.isSafeInteger(f.bytes) || f.bytes < 0) throw new Error(`the ${kind} tool reported no valid hash or length for ${p}`);
    // REQ-PROD-69: a video carries what it was rendered from, so its version can be rendered again.
    try { await ctx.onToolOutput({ kind, path: p, sha256: f.sha256, bytes: f.bytes, ...(render ? { render } : {}) }); return true; } catch (e) {
      ctx.log?.({ level: 'error', event: 'tool_output.unreported', detail: `${kind} ${p}: ${(e as Error)?.message?.slice(0, 200)}` });
      return false;
    }
  };
  const videoOf = (which: 'draft' | 'final'): string | null => state.lastVideo[which] ?? existingFile(ctx.workspaceDir, VIDEO_NAMES[which]);

  const lookMax = Number.isSafeInteger(ctx.tools.viewer.maxFrames) && ctx.tools.viewer.maxFrames! >= 1 ? ctx.tools.viewer.maxFrames! : MAX_FRAMES_PER_LOOK;
  const beatsSchema = z.array(z.object({ shot: z.string().min(1), word: z.number().int().min(0) })).min(1);
  const render = (kind: 'draft' | 'final') => guarded<{ beats: { shot: string; word: number }[]; film?: string; voice?: string }>(`render_${kind}`, async (a) => {
    const film = a.film ?? FILM_ENTRY;
    resolveInside(ctx.workspaceDir, film);
    if (a.voice !== undefined && !VOICE_NAME.test(a.voice)) return reply(`"${a.voice}" is not a voice name (letters, digits, - and _).`, 0, true);
    const voice = a.voice !== undefined ? existingVoice(ctx.workspaceDir, a.voice) : state.voice ?? existingVoice(ctx.workspaceDir, DEFAULT_VOICE_NAME);
    if (!voice) return reply(`There is no voice${a.voice ? ` named ${a.voice}` : ''} yet: make_voice first.`, 0, true);
    const seqAtStart = state.writeSeq;
    const r = await ctx.tools.renderer.render({ kind, projectId: ctx.projectId, creatorId: ctx.creatorId, turnId: ctx.turnId, workspaceDir: ctx.workspaceDir, film, audio: voice.audio, words: voice.words, beats: a.beats, signal: ctx.signal });
    if (!r.ok) {
      if (r.refused === 'credits') { state.creditRefused = true; return reply(`Not rendered: ${r.message}`, r.costMicroCredits, true); }
      if (r.refused === 'technical') {
        const saved = await save(`render_${kind}:refused`);
        return reply(`The ${kind} was REFUSED; no video was kept. Technical faults (these must be fixed; they cannot be accepted):\n${r.faults.map((f) => `- ${f.check}: ${f.message}`).join('\n')}${saved}`, r.costMicroCredits, true);
      }
      return reply(`The ${kind} failed: ${r.message}`, r.costMicroCredits, true);
    }
    const abs = resolveInside(ctx.workspaceDir, r.mp4Path);
    const told = await report('video', { path: r.mp4Path, sha256: r.sha256, bytes: r.bytes }, { film, audio: voice.audio, words: voice.words, beats: a.beats });
    state.lastVideo[kind] = abs;
    if (kind === 'final') state.finalWriteSeq = told ? seqAtStart : -1;
    const saved = await save(`render_${kind}`);
    const reports = r.reports.length
      ? `Reports (not faults: judge each against what the creator asked for, then fix it or leave it):\n${r.reports.map((x) => `- ${x.check}${where(x)}: ${x.message}`).join('\n')}`
      : 'Reports: none.';
    const lost = told ? '' : ' (The host could not record this render, so it cannot be delivered: render again.)';
    return reply(`${kind === 'draft' ? 'Draft' : 'Final'} rendered: ${relativeName(ctx.workspaceDir, abs)}, ${fmtS(r.seconds)}.\n${reports}${saved}${lost}`, r.costMicroCredits);
  });

  const tools = [
    tool('write_file', `Write a text file of the film, under ${WORKSPACE.code}/ (path relative to the project folder, e.g. ${FILM_ENTRY}). Replaces the whole file. Only files that are kept are written: ${filmRulesText()}.`, { path: z.string(), content: z.string() },
      guarded<{ path: string; content: string }>('write_file', async (a) => {
        resolveInside(ctx.workspaceDir, a.path);
        const top = String(a.path).split('/').filter((x) => x !== '' && x !== '.')[0];
        if (top !== WORKSPACE.code) throw new WorkspaceError(`"${a.path}" is not under ${WORKSPACE.code}/: the film's files are written there (e.g. ${FILM_ENTRY}); nothing else is kept`);
        // P2: refused NOW if the host would not keep it (one rule: lib/projects/film-rules.ts), never "Wrote" then lost.
        const rel = relativeName(ctx.workspaceDir, resolveInside(ctx.workspaceDir, a.path));
        const bytes = Buffer.byteLength(a.content, 'utf8');
        const why = a.content.includes('\u0000')
          ? `it holds a NUL character (film files are text); allowed: ${filmRulesText()}`
          : ctx.checkWrite
            ? ctx.checkWrite(rel, bytes)
            : ((r) => (r ? `${r}; allowed: ${filmRulesText()}` : null))(filmFileRefusal(rel.slice(WORKSPACE.code.length + 1), bytes));
        if (why) return reply(`Not written: ${rel} would not be kept: ${why}.`, 0, true);
        const w = writeText(ctx.workspaceDir, a.path, a.content);
        state.writeSeq += 1;
        const saved = await save(`write_file:${w.path}`);
        return reply(`Wrote ${w.path} (${w.bytes} bytes).${saved}`, 0);
      })),
    tool('read_file', 'Read a text file of the project folder.', { path: z.string() },
      guarded<{ path: string }>('read_file', async (a) => {
        const r = readText(ctx.workspaceDir, a.path);
        return reply(`${r.path}:\n${r.text}`, 0);
      })),
    tool('list_files', 'List the files of the project folder with their sizes.', {},
      guarded<Record<string, never>>('list_files', async () => {
        const l = listFiles(ctx.workspaceDir);
        const lines = l.entries.map((e) => (e.link ? `${e.path} (link, not followed)` : `${e.path} ${e.bytes} B`));
        return reply(`${lines.length ? lines.join('\n') : '(no files)'}${l.truncated ? '\n(more files not listed)' : ''}`, 0);
      })),
    tool('make_voice', `Make the voiceover from the narration text. Writes ${WORKSPACE.voice}/<name>.wav and ${WORKSPACE.voice}/<name>.words.json (the real word timings, [{w, s, e}], replacing your estimate). name defaults to "${DEFAULT_VOICE_NAME}". Costs credits.`, { text: z.string().min(1), name: z.string().optional() },
      guarded<{ text: string; name?: string }>('make_voice', async (a) => {
        const name = a.name ?? DEFAULT_VOICE_NAME;
        if (!VOICE_NAME.test(name)) return reply(`"${name}" is not a voice name (letters, digits, - and _, at most 40).`, 0, true);
        const r = await ctx.tools.voice.speak({ projectId: ctx.projectId, creatorId: ctx.creatorId, turnId: ctx.turnId, workspaceDir: ctx.workspaceDir, text: a.text, name, signal: ctx.signal });
        if (!r.ok) {
          if (r.refused === 'credits') state.creditRefused = true;
          return reply(`No voice made: ${r.message}`, r.costMicroCredits, true);
        }
        const toldA = await report('voice_audio', r.audio);
        const toldW = await report('voice_words', r.words);
        state.voice = { audio: relativeName(ctx.workspaceDir, resolveInside(ctx.workspaceDir, r.audio.path)), words: relativeName(ctx.workspaceDir, resolveInside(ctx.workspaceDir, r.words.path)) };
        const saved = await save(`make_voice:${name}`);
        const lost = toldA && toldW ? '' : ' (The host could not record this voice, so it will not be kept after this turn.)';
        const est = r.wordsEstimated ? ' The word timings are ESTIMATED (the voice service gave none usable; words spread evenly over the audio): cues may be off, so check them in the draft.' : '';
        return reply(`Voice made: ${state.voice.audio}, ${fmtS(r.seconds)}; word timings in ${state.voice.words}.${est}${saved}${lost}`, r.costMicroCredits);
      })),
    tool('render_draft', `Render a small, cheap draft of the film with the voice, and get check reports. beats: [{shot, word}] = each shot name and the index in the voice's words.json of its first word. film defaults to ${FILM_ENTRY}; voice (a name) to the one made last.`, { beats: beatsSchema, film: z.string().optional(), voice: z.string().optional() }, render('draft')),
    tool('render_final', 'Render the full-size final video. Costs more than a draft: only when the draft is right.', { beats: beatsSchema, film: z.string().optional(), voice: z.string().optional() }, render('final')),
    tool('look_at_frames', `See frames of the latest draft or final at the given seconds (at most ${lookMax}).`, { seconds: z.array(z.number().min(0)).min(1).max(lookMax), video: z.enum(['draft', 'final']).optional() },
      guarded<{ seconds: number[]; video?: 'draft' | 'final' }>('look_at_frames', async (a) => {
        const which = a.video ?? (videoOf('final') ? 'final' : 'draft');
        const v = videoOf(which);
        if (!v) return reply(`There is no ${which} yet: render one first.`, 0, true);
        const r = await ctx.tools.viewer.frames({ videoPath: v, seconds: a.seconds, signal: ctx.signal });
        const images: Block[] = [];
        for (const f of r.frames) {
          images.push({ type: 'text', text: `Frame of the ${which} at ${fmtS(f.seconds)}:` });
          images.push({ type: 'image', data: f.data.toString('base64'), mimeType: f.mimeType });
        }
        return reply(`${r.frames.length} frame(s) of the ${which}.`, r.costMicroCredits, false, images);
      })),
    ...(ctx.commands ? [commandTool(ctx, state, guarded, reply, lookMax)] : []),
    ...(ctx.tools.reporter ? [reportTool(ctx, state, guarded, reply)] : []),
    tool('ask_creator', 'Ask the creator a question. ENDS the turn; their answer starts the next one.', { question: z.string().min(1) },
      guarded<{ question: string }>('ask_creator', async (a) => {
        state.outcome = { kind: 'question', text: a.question };
        return reply('Your question goes to the creator. The turn ends here.', 0);
      })),
    tool('show_plan', 'Show the creator an intermediate result (a plan, a script, a storyboard) as Markdown. ENDS the turn.', { title: z.string().min(1), markdown: z.string().min(1) },
      guarded<{ title: string; markdown: string }>('show_plan', async (a) => {
        state.outcome = { kind: 'intermediate', title: a.title, markdown: a.markdown };
        return reply('Shown to the creator. The turn ends here.', 0);
      })),
    tool('deliver_video', 'Deliver the latest final render to the creator, with a short summary. ENDS the turn.', { summary: z.string().min(1) },
      guarded<{ summary: string }>('deliver_video', async (a) => {
        const v = state.lastVideo.final;
        if (!v || !fs.existsSync(v)) return reply('There is no final from this turn: render_final first.', 0, true);
        if (state.finalWriteSeq < state.writeSeq || state.finalWriteSeq < 0) return reply('The film\'s files changed after the last final (or the final was not recorded): render_final again before delivering.', 0, true);
        state.outcome = { kind: 'video', mp4Path: v, summary: a.summary };
        return reply('Delivered to the creator. The turn ends here.', 0);
      })),
  ];
  return createSdkMcpServer({ name: SERVER_NAME, version: '1.0.0', alwaysLoad: true, tools });
}

/**
 * REQ-PROD-81: a report's text made safe to store and to show as text: well-formed Unicode (a lone surrogate becomes
 * U+FFFD), no control characters but line breaks and tabs (a NUL cannot be stored in Postgres' jsonb at all), trimmed,
 * and cut to `max` code points. It is still the model's words: untrusted wherever it is kept or shown.
 */
export function cleanReportText(raw: string, max = MAX_REPORT_CHARACTERS): { text: string; characters: number; truncated: boolean } {
  const wellFormed = (s: string): string => s.replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '\uFFFD');
  // eslint-disable-next-line no-control-regex
  const cleaned = wellFormed(String(raw)).replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000B-\u001F\u007F]/g, '').trim();
  const points = [...cleaned];
  const truncated = points.length > max;
  const text = truncated ? points.slice(0, max).join('') : cleaned;
  return { text, characters: truncated ? max : points.length, truncated };
}

function reportTool(
  ctx: TurnContext,
  state: TurnState,
  guarded: <A>(name: string, fn: (a: A) => Promise<Reply>) => (a: A) => Promise<Reply>,
  reply: (text: string, cost: number, isError?: boolean, images?: Block[]) => Promise<Reply>,
) {
  const reporter = ctx.tools.reporter!;
  const limit = Number.isSafeInteger(ctx.reportsPerTurn) && ctx.reportsPerTurn! >= 1 ? ctx.reportsPerTurn! : DEFAULT_REPORTS_PER_TURN;
  return tool(
    REPORT_TOOL,
    `Tell ViralFarm's team, in your own words, about something wrong that you cannot put right yourself: one of these tools keeps failing, a result makes no sense, instructions you cannot follow, or something in the creator's material you should not act on. The creator does not see it. It does not end the turn and costs the creator nothing. At most ${limit} a turn; at most ${MAX_REPORT_CHARACTERS} characters each (longer is cut).`,
    { problem: z.string().min(1) },
    guarded<{ problem: string }>(REPORT_TOOL, async (a) => {
      if (state.reports >= limit) return reply(`Not sent: at most ${limit} reports are accepted in one turn, and ${state.reports} were sent this turn. Tell the creator what they need to know, and carry on.`, 0, true);
      const c = cleanReportText(a.problem);
      if (!c.text) return reply('Not sent: the report is empty.', 0, true);
      await reporter.report({ projectId: ctx.projectId, creatorId: ctx.creatorId, turnId: ctx.turnId, text: c.text, characters: c.characters, truncated: c.truncated, number: state.reports + 1 });
      state.reports += 1;
      ctx.log?.({ level: 'warn', event: 'agent.report', detail: `report ${state.reports} of the turn, ${c.characters} characters${c.truncated ? ' (cut)' : ''}` });
      const cut = c.truncated ? ` It was cut to its first ${MAX_REPORT_CHARACTERS} characters.` : '';
      return reply(`Sent to ViralFarm's team (report ${state.reports} of at most ${limit} this turn).${cut} The creator does not see it: tell them yourself what they need to know. Carry on with the turn.`, 0);
    }),
  );
}

/** What a reply says about a list of paths: at most MAX_LISTED_PATHS of them, the rest counted. */
const MAX_LISTED_PATHS = 50;
const listed = (xs: string[]) => (xs.length > MAX_LISTED_PATHS ? `${xs.slice(0, MAX_LISTED_PATHS).join(', ')} and ${xs.length - MAX_LISTED_PATHS} more` : xs.join(', '));

/** The text of run_command's reply (REQ-PROD-72): how it ended, its output, and what of its files is in the project folder. */
export function commandReplyText(r: CommandRun, maxSeconds: number): string {
  const secs = `${(r.durationMs / 1000).toFixed(1)} s`;
  const head =
    r.ended === 'exit' ? `Exit code ${r.exitCode}, ${secs}.`
    : r.ended === 'timeout' ? `TIMED OUT after ${secs} (the limit is ${maxSeconds} s): every process it started was killed.`
    : r.ended === 'credits' ? `Not finished: ${r.message ?? 'the creator\'s credits ran out'}.`
    : r.ended === 'stopped' ? `Stopped: ${r.message ?? 'the turn ended'}.`
    : `Not run: ${r.message ?? 'a fault on ViralFarm\'s side'}.`;
  const parts = [head];
  if (r.stdout !== '' || r.ended === 'exit' || r.ended === 'timeout') parts.push(`stdout:\n${r.stdout === '' ? '(empty)' : r.stdout}`);
  if (r.stderr !== '') parts.push(`stderr:\n${r.stderr}`);
  if (r.outputTruncated) parts.push('(The output was cut at the limit: print less, or write it to a file and read parts of it.)');
  if (r.broughtBack.length) parts.push(`In the project folder now: ${listed(r.broughtBack)}.`);
  if (r.removed.length) parts.push(`Removed from the project folder: ${listed(r.removed)}.`);
  if (r.notBroughtBack.length) {
    const shown = r.notBroughtBack.slice(0, MAX_LISTED_PATHS).map((x) => `- ${x.path}: ${x.why}`);
    parts.push(`Not in the project folder:\n${shown.join('\n')}${r.notBroughtBack.length > MAX_LISTED_PATHS ? `\n(and ${r.notBroughtBack.length - MAX_LISTED_PATHS} more)` : ''}`);
  }
  return parts.join('\n');
}

function commandTool(
  ctx: TurnContext,
  state: TurnState,
  guarded: <A>(name: string, fn: (a: A) => Promise<Reply>) => (a: A) => Promise<Reply>,
  reply: (text: string, cost: number, isError?: boolean, images?: Block[]) => Promise<Reply>,
  lookMax: number,
) {
  const commands = ctx.commands!;
  return tool(
    COMMAND_TOOL,
    `Run a shell command (bash) in the project folder, inside a container of its own with no network: e.g. ffmpeg or ffprobe on ${WORKSPACE.voice}/ or ${WORKSPACE.renders}/, or a script you wrote. Returns the exit code, stdout and stderr. Files it writes outside ${Object.values(WORKSPACE).join('/, ')}/ (e.g. under work/) come back to the project folder for the next command and read_file; its changes inside those folders are undone. Nothing it makes is kept after the turn. show_images: up to ${lookMax} PNG, JPEG, WebP or GIF files of the project folder (e.g. frames the command pulled) to see. At most ${commands.maxSeconds} s (timeout_seconds may ask for less). Its container's time costs credits.`,
    { command: z.string().min(1), timeout_seconds: z.number().int().min(1).optional(), show_images: z.array(z.string()).max(lookMax).optional() },
    guarded<{ command: string; timeout_seconds?: number; show_images?: string[] }>(COMMAND_TOOL, async (a) => {
      const r = await commands.run({ command: a.command, timeoutSeconds: a.timeout_seconds, signal: ctx.signal });
      if (r.ended === 'credits') state.creditRefused = true;
      const images: Block[] = [];
      const notes: string[] = [];
      if (r.ended === 'exit' || r.ended === 'timeout') {
        for (const p of a.show_images ?? []) {
          try {
            const abs = resolveInside(ctx.workspaceDir, p);
            const st = fs.lstatSync(abs, { throwIfNoEntry: false });
            if (!st || !st.isFile()) { notes.push(`${p}: no such file`); continue; }
            if (st.size > MAX_SHOWN_IMAGE_BYTES) { notes.push(`${p}: ${st.size} bytes, more than the ${MAX_SHOWN_IMAGE_BYTES} one picture may be: make it smaller`); continue; }
            const fd = fs.openSync(abs, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
            let data: Buffer;
            try { data = fs.readFileSync(fd); } finally { fs.closeSync(fd); }
            const mime = imageMime(data);
            if (!mime) { notes.push(`${p}: not a PNG, JPEG, WebP or GIF picture`); continue; }
            images.push({ type: 'text', text: `${relativeName(ctx.workspaceDir, abs)}:` }, { type: 'image', data: data.toString('base64'), mimeType: mime });
          } catch (e) {
            notes.push(`${p}: ${e instanceof WorkspaceError ? e.message : 'cannot be read'}`);
          }
        }
      }
      const text = `${commandReplyText(r, commands.maxSeconds)}${notes.length ? `\nNot shown:\n${notes.map((n) => `- ${n}`).join('\n')}` : ''}`;
      return reply(text, r.costMicroCredits, r.ended === 'credits' || r.ended === 'stopped' || r.ended === 'error', images);
    }),
  );
}
