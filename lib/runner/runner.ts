// The real agent for one turn of a video project, on Anthropic's Agent SDK (REQ-PROD-65, 66, 70; REQ-TECH-69, 71, 75,
// 76). See ./README.md for what it guarantees.
//
// One SDK conversation per project: a turn starts it (sessionId null) or resumes it by id. The conversation's record is
// mirrored to the host's SessionRecordStore through the SDK's `sessionStore` option, so a turn can resume on a machine
// with an empty disk; the SDK's own local copy lives in a scratch folder made for the turn and deleted after it.
//
// The SDK is pointed at lib/gateway with a run credential issued for (creator, project, turn) and ended when the turn
// ends; its whole environment comes from the gateway's agentEnvironment. No built-in tool, no setting from the machine,
// no MCP server but ours, a title set (so no title request).
//
// How a turn ends: the agent calls ask_creator, show_plan or deliver_video; the tool records the outcome and a
// PostToolBatch hook stops the loop before the next model call (measured: terminal_reason "hook_stopped", no further
// request). If the agent stops without one, it is prompted once, in the same run, to choose; then the turn is failed
// (ours). A 402 from the gateway, or a tool refused for lack of credits followed by the agent stopping, is
// out_of_credits with the session intact; a later { kind: 'resume' } input goes on from it.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { query, type SDKMessage, type SDKUserMessage, type SessionStore, type SessionStoreEntry, type SpawnOptions, type SpawnedProcess } from '@anthropic-ai/claude-agent-sdk';
import type { Gateway } from '../gateway';
import { isCreditRefusal } from '../gateway/refusal';
import type { CreatorInput, RunTurnInput, RunTurnResult, Runner, SessionRecordStore, TurnHooks, TurnOutcome } from './contract';
import { readRunnerConfig, type RunnerConfig } from './config';
import { CHOOSE_PROMPT, userContent, type ContentBlock } from './message';
import { SERVER_NAME, newTurnState, turnServer, type RunnerTools, type TurnState } from './tools';

export interface RunnerLogEntry {
  level: 'info' | 'warn' | 'error';
  event: string;
  projectId?: string;
  turnId?: string;
  detail?: string;
}

export interface SdkRunnerOptions {
  /** The model gateway (lib/gateway): issues the turn's run credential and builds the agent's environment. */
  gateway: Pick<Gateway, 'issueRunCredential' | 'endRun' | 'agentEnvironment'>;
  /** Where the conversation's record is kept (REQ-TECH-76). */
  sessions: SessionRecordStore;
  tools: RunnerTools;
  /** Where the settings are read (./config.ts). Default: process.env. */
  settings?: Record<string, string | undefined>;
  /** The base environment handed to agentEnvironment (only its allow-listed names are kept). Default: process.env. */
  baseEnv?: Record<string, string | undefined>;
  /** Where each turn's scratch folder (the SDK's config folder and home) is made. Default: the system's temp folder. */
  scratchDir?: string;
  /** The system prompt. Default: ./instructions.md followed by engine/GUIDE.md (defaultSystemPrompt()). */
  systemPrompt?: string;
  log?: (e: RunnerLogEntry) => void;
  /** Sees the agent's environment before the SDK starts (audits and tests). It holds the run credential: never log it. */
  onAgentEnvironment?: (env: Record<string, string>) => void;
  /** Sees every SDK message (tests and the smoke run). */
  onMessage?: (m: SDKMessage) => void;
  pathToClaudeCodeExecutable?: string;
  /** Starts the Agent SDK's program instead of the SDK's own spawn (tools/worker: so it ends when the worker dies). */
  spawnClaudeCodeProcess?: (options: SpawnOptions) => SpawnedProcess;
}

const here = (): string => (typeof __dirname === 'string' ? __dirname : path.dirname(fileURLToPath(import.meta.url)));

/**
 * ./instructions.md, then the engine's guide (the whole engine API the agent may use). instructions.md holds two
 * alternative passages, `<!-- commands -->...<!-- /commands -->` and `<!-- no commands -->...<!-- /no commands -->`:
 * the first is kept when the turn offers run_command (REQ-PROD-72), the second otherwise; and one passage
 * `<!-- report -->...<!-- /report -->`, kept only when the agent has report_problem (REQ-PROD-81). The markers never
 * reach the model.
 */
export function defaultSystemPrompt(o: { commands?: boolean; report?: boolean } = {}): string {
  const dir = here();
  const raw = fs.readFileSync(path.join(dir, 'instructions.md'), 'utf8').trimEnd();
  const keep = [o.commands ? 'commands' : 'no commands', ...(o.report ? ['report'] : [])];
  const drop = [o.commands ? 'no commands' : 'commands', ...(o.report ? [] : ['report'])];
  let instructions = raw;
  for (const d of drop) instructions = instructions.replace(new RegExp(`<!-- ${d} -->[\\s\\S]*?<!-- /${d} -->\\n?`, 'g'), '');
  for (const k of keep) instructions = instructions.replace(new RegExp(`<!-- /?${k} -->\\n?`, 'g'), '');
  instructions = instructions.replace(/\n{3,}/g, '\n\n');
  const guide = fs.readFileSync(path.resolve(dir, '../../engine/GUIDE.md'), 'utf8').trim();
  return `${instructions}\n\n${guide}\n`;
}

/** Messages for the SDK's streaming input: pushed one at a time, ended by close(). */
class Inbox implements AsyncIterable<SDKUserMessage> {
  #queue: SDKUserMessage[] = [];
  #wake: (() => void) | null = null;
  #closed = false;
  push(content: ContentBlock[] | string) {
    if (this.#closed) return;
    const blocks = typeof content === 'string' ? [{ type: 'text' as const, text: content }] : content;
    this.#queue.push({ type: 'user', message: { role: 'user', content: blocks as never }, parent_tool_use_id: null, client_composed: true } as SDKUserMessage);
    this.#wake?.();
  }
  close() { this.#closed = true; this.#wake?.(); }
  async *[Symbol.asyncIterator]() {
    for (;;) {
      if (this.#queue.length) { yield this.#queue.shift()!; continue; }
      if (this.#closed) return;
      await new Promise<void>((r) => { this.#wake = r; });
      this.#wake = null;
    }
  }
}

type Result = Extract<SDKMessage, { type: 'result' }> & { api_error_status?: number | null; result?: string };
/** The SDK's result message as the runner reads it (with the CLI's api_error_status). */
export type TurnResultMessage = Result;

/** The CLI's working folder (R3): the file system's root, which says nothing about the host's layout. */
const AGENT_CWD = path.parse(os.tmpdir()).root;

/** A result's error text: `result` when it is text, else its `errors`. */
const resultText = (r: Result): string => (typeof r.result === 'string' ? r.result : ((r as { errors?: string[] }).errors ?? []).join('; '));

const isCreditResult = (r: Result | null): boolean =>
  !!r && r.is_error === true && (r.api_error_status === 402 || (typeof r.result === 'string' && isCreditRefusal(r.result)));

function checkInput(i: RunTurnInput): string | null {
  const nonEmpty = (v: unknown) => typeof v === 'string' && v.trim() !== '';
  if (!nonEmpty(i?.projectId) || !nonEmpty(i?.creatorId) || !nonEmpty(i?.turnId)) return 'projectId, creatorId and turnId are required';
  if (i.sessionId !== null && !nonEmpty(i.sessionId)) return 'sessionId must be null or an id';
  if (!nonEmpty(i.workspaceDir) || !path.isAbsolute(i.workspaceDir) || !fs.existsSync(i.workspaceDir) || !fs.statSync(i.workspaceDir).isDirectory()) return 'workspaceDir must be an existing folder, given as an absolute path';
  const inp = i.input as CreatorInput;
  if (!inp || !['idea', 'answer', 'notes', 'resume'].includes(inp.kind)) return 'input.kind must be idea, answer, notes or resume';
  if (inp.kind !== 'resume' && typeof inp.text !== 'string') return 'input.text must be text';
  if ((inp.kind === 'idea' || inp.kind === 'answer') && inp.text.trim() === '') return `an ${inp.kind} needs text`;
  if (inp.kind !== 'resume' && inp.wants !== 'video' && inp.wants !== 'intermediate') return 'input.wants must be video or intermediate';
  if (i.recap !== null && i.recap !== undefined && !nonEmpty(i.recap)) return 'recap must be null or text';
  if (nonEmpty(i.recap) && i.sessionId !== null) return 'a recap is for a new conversation: sessionId must be null';
  if (inp.kind === 'resume' && i.sessionId === null && !nonEmpty(i.recap)) return 'a resume needs the session to resume (or a recap for a new conversation)';
  if (i.marked !== null && i.marked !== undefined && (typeof i.marked !== 'object' || !Array.isArray(i.marked.frames))) return 'marked must be null or a marked video with its frames';
  if (!(i.signal instanceof AbortSignal)) return 'signal must be an AbortSignal';
  return null;
}

export function createSdkRunner(o: SdkRunnerOptions): Runner {
  const prompts = new Map<string, string>();
  const log = (e: RunnerLogEntry) => { try { o.log?.(e); } catch { /* a logger's fault is not the turn's */ } };
  return {
    async runTurn(input: RunTurnInput, hooks: TurnHooks): Promise<RunTurnResult> {
      const fail = (reason: string, sessionId = input?.sessionId ?? ''): RunTurnResult => ({ sessionId: sessionId ?? '', outcome: { kind: 'failed', reason, ours: true }, savePoints: 0 });
      const bad = checkInput(input);
      if (bad) return fail(`invalid turn: ${bad}`);
      let cfg: RunnerConfig;
      try { cfg = readRunnerConfig(o.settings ?? process.env); } catch (e) { return fail(`configuration: ${(e as Error).message}`); }
      if (input.signal.aborted) return fail('aborted');
      const withCommands = !!input.commands;
      const withReport = !!o.tools.reporter;
      const promptKey = `${withCommands}:${withReport}`;
      let prompt = o.systemPrompt ?? prompts.get(promptKey);
      if (prompt === undefined) { prompt = defaultSystemPrompt({ commands: withCommands, report: withReport }); prompts.set(promptKey, prompt); }
      return runOne(input, hooks, cfg, prompt);
    },
  };

  async function runOne(input: RunTurnInput, hooks: TurnHooks, cfg: RunnerConfig, systemPrompt: string): Promise<RunTurnResult> {
    const state: TurnState = newTurnState();
    const tag = { projectId: input.projectId, turnId: input.turnId };
    const scratch = fs.mkdtempSync(path.join(o.scratchDir ?? os.tmpdir(), 'viralfarm-turn-'));
    const configDir = path.join(scratch, 'config');
    fs.mkdirSync(configDir);
    const token = o.gateway.issueRunCredential({ creatorId: input.creatorId, projectId: input.projectId, runId: input.turnId });
    const ac = new AbortController();
    // The worker aborts when it loses its lease (or the turn is stopped): the run credential is ended AT ONCE, so the
    // gateway refuses every further request of this agent immediately, not only when the SDK run has wound down.
    const onAbort = () => { o.gateway.endRun(token); ac.abort(); };
    input.signal.addEventListener('abort', onAbort, { once: true });
    const inbox = new Inbox();
    let sessionId = input.sessionId ?? '';
    let lastResult: Result | null = null;
    let threw: string | null = null;
    let recordMissing = false;
    let prompted = false;
    /** The SDK reported an assistant message: the conversation (resumed or new) reached the model. */
    let sawAssistant = false;
    const stderrTail: string[] = [];
    try {
      const env = o.gateway.agentEnvironment(token, o.baseEnv ?? process.env, {
        HOME: scratch,
        CLAUDE_CONFIG_DIR: configDir,
        ENABLE_TOOL_SEARCH: 'false',
        ...(cfg.maxOutputTokens ? { CLAUDE_CODE_MAX_OUTPUT_TOKENS: String(cfg.maxOutputTokens) } : {}),
        ...(cfg.promptCache1h ? { ENABLE_PROMPT_CACHING_1H: '1' } : {}),
        // AGENT_THINKING=disabled: the CLI's own switch (measured: the SDK's thinking option alone did not stop it)
        ...(cfg.thinking?.type === 'disabled' ? { CLAUDE_CODE_DISABLE_THINKING: '1' } : {}),
      });
      o.onAgentEnvironment?.({ ...env });

      const ctx = {
        projectId: input.projectId, creatorId: input.creatorId, turnId: input.turnId, workspaceDir: input.workspaceDir,
        restoredFinal: input.restoredFinal ?? null,
        checkWrite: hooks.checkWrite ? (p: string, b: number) => hooks.checkWrite!(p, b) : undefined,
        commands: input.commands ?? null,
        reportsPerTurn: cfg.reportsPerTurn,
        signal: ac.signal, tools: o.tools, lowCreditsThresholdMicroCredits: cfg.lowCreditsThresholdMicroCredits,
        onSavePoint: (label: string) => hooks.onSavePoint(label),
        onToolOutput: (out: Parameters<TurnHooks['onToolOutput']>[0]) => (hooks.onToolOutput ? hooks.onToolOutput(out) : Promise.reject(new Error('the host takes no tool outputs'))),
        log: (e: { level: 'info' | 'warn' | 'error'; event: string; detail?: string }) => log({ ...e, ...tag }),
      };
      let balance: number | null = null;
      try { balance = await o.tools.balanceOf(input.creatorId); } catch { balance = null; }
      inbox.push(await userContent({ input: input.input, recap: input.recap ?? null, marked: input.marked ?? null, references: input.references ?? [], restoredFinal: !!input.restoredFinal, balanceMicroCredits: balance, lowCreditsThresholdMicroCredits: cfg.lowCreditsThresholdMicroCredits }));

      const sessionStore: SessionStore = {
        async append(key, entries) {
          if (key.subpath) { log({ level: 'warn', event: 'session.subpath_dropped', detail: key.subpath, ...tag }); return; }
          await o.sessions.append(input.projectId, key.sessionId, entries);
        },
        async load(key) {
          if (key.subpath) return null;
          let r: unknown[] | null;
          try { r = await o.sessions.load(input.projectId, key.sessionId); } catch (e) { recordMissing = true; throw e; }
          if (r === null || r.length === 0) recordMissing = true;
          return r as SessionStoreEntry[] | null;
        },
      };

      const q = query({
        prompt: inbox,
        options: {
          model: cfg.model,
          systemPrompt,
          tools: [],
          settingSources: [],
          strictMcpConfig: true,
          mcpServers: { [SERVER_NAME]: turnServer(ctx, state) },
          allowedTools: [`mcp__${SERVER_NAME}__*`],
          title: `project ${input.projectId}`,
          env,
          // R3: the CLI tells the model its working folder ("Primary working directory: ..."). The workspace's host path
          // is not the model's to know (our tools take paths relative to it), so the CLI runs in the file system's root:
          // the same for every turn, owned by root (nothing there for the CLI to pick up), and resume does not depend on
          // it (the record store is keyed by project and session). README.md: "What the model is told".
          cwd: AGENT_CWD,
          abortController: ac,
          sessionStore,
          sessionStoreFlush: 'eager',
          maxTurns: cfg.maxTurns,
          ...(cfg.effort ? { effort: cfg.effort } : {}),
          // AGENT_THINKING (./config.ts): unset passes nothing, so the SDK's own default holds, as before
          ...(cfg.thinking ? { thinking: cfg.thinking } : {}),
          ...(input.sessionId ? { resume: input.sessionId } : {}),
          ...(o.pathToClaudeCodeExecutable ? { pathToClaudeCodeExecutable: o.pathToClaudeCodeExecutable } : {}),
          ...(o.spawnClaudeCodeProcess ? { spawnClaudeCodeProcess: o.spawnClaudeCodeProcess } : {}),
          hooks: {
            PostToolBatch: [{ hooks: [async () => (state.outcome ? { continue: false, stopReason: 'The turn ended: the creator has your question, plan or video.' } : {})] }],
          },
          stderr: (d: string) => { stderrTail.push(d.slice(0, 400)); if (stderrTail.length > 20) stderrTail.shift(); },
        },
      });

      try {
        for await (const m of q) {
          o.onMessage?.(m);
          const sid = (m as { session_id?: string }).session_id;
          if (sid) sessionId = sid;
          if (m.type === 'assistant') sawAssistant = true;
          if (m.type === 'system' && (m as { subtype?: string }).subtype === 'mirror_error') {
            log({ level: 'error', event: 'session.mirror_error', detail: JSON.stringify(m).slice(0, 300), ...tag });
          }
          if (m.type !== 'result') continue;
          lastResult = m as Result;
          if (state.outcome || ac.signal.aborted || lastResult.is_error || lastResult.subtype !== 'success' || state.creditRefused || prompted) { inbox.close(); continue; }
          prompted = true;
          log({ level: 'warn', event: 'turn.no_ending', detail: 'prompting the agent once to choose', ...tag });
          inbox.push(CHOOSE_PROMPT);
        }
      } catch (e) {
        threw = String((e as Error)?.message ?? e).slice(0, 500);
      } finally {
        inbox.close();
      }
      const outcome = decideTurnOutcome({
        aborted: ac.signal.aborted, outcome: state.outcome, creditRefused: state.creditRefused, lastResult, threw, recordMissing,
        resuming: !!input.sessionId, sawAssistant, maxTurns: cfg.maxTurns, stderrTail,
      });
      log({ level: outcome.kind === 'failed' ? 'warn' : 'info', event: `turn.${outcome.kind}`, detail: outcome.kind === 'failed' ? outcome.reason : undefined, ...tag });
      return { sessionId, outcome, savePoints: state.savePoints };
    } catch (e) {
      log({ level: 'error', event: 'turn.fault', detail: (e as Error)?.message?.slice(0, 300), ...tag });
      return { sessionId, outcome: { kind: 'failed', reason: ac.signal.aborted ? 'aborted' : `runner: ${(e as Error)?.message?.slice(0, 300)}`, ours: true }, savePoints: state.savePoints };
    } finally {
      inbox.close();
      input.signal.removeEventListener('abort', onAbort);
      o.gateway.endRun(token);
      fs.rmSync(scratch, { recursive: true, force: true });
    }
  }
}

/** How a run ended, as decideTurnOutcome reads it. */
export interface TurnEnd {
  /** The turn's signal aborted (the lease lost, or the turn stopped). */
  aborted: boolean;
  /** What a turn-ending tool recorded, if one was called. */
  outcome: TurnOutcome | null;
  /** A tool was refused for lack of credits during the turn. */
  creditRefused: boolean;
  /** The SDK's last result message, if any. */
  lastResult: TurnResultMessage | null;
  /** What the SDK's iterator threw, if it did. */
  threw: string | null;
  /** The record store had no record for the session being resumed (load returned nothing, or threw). */
  recordMissing: boolean;
  /** The turn resumed a stored conversation (it was given a sessionId). */
  resuming: boolean;
  /** The SDK reported an assistant message: the conversation reached the model. */
  sawAssistant: boolean;
  maxTurns: number;
  stderrTail: string[];
}

/**
 * The turn's outcome once the SDK run has ended (README "Outcomes"). A pure function of how the run ended, so each rule
 * (R1's two detection rules and its status guard among them) is tested on its own (tests/runner-fix5.spec.ts).
 */
export function decideTurnOutcome(end: TurnEnd): TurnOutcome {
  const { lastResult, threw, stderrTail } = end;
  if (end.aborted) return { kind: 'failed', reason: 'aborted', ours: true };
  if (end.outcome) return end.outcome;
  if (isCreditResult(lastResult) || (threw !== null && isCreditRefusal(threw) && !lastResult)) return { kind: 'out_of_credits' };
  if (end.creditRefused && !(lastResult?.is_error)) return { kind: 'out_of_credits' };
  if (end.recordMissing && end.resuming) return { kind: 'resume_failed', reason: 'session_not_found: the conversation\'s record could not be loaded' };
  // R1 (REQ-TECH-75): the record loaded but the CLI could not use it (entries not in its format, after a CLI upgrade
  // say): it ends the run with an execution error ("No conversation found with session ID") before any model
  // request. Not a failure of the work: the host starts a new conversation with a recap. Only when resuming, only
  // when nothing reached the model, and never for an API error (those carry a status).
  if (end.resuming && !end.sawAssistant) {
    const errText = lastResult ? resultText(lastResult) : threw ?? '';
    const unreadable = /no conversation found/i.test(errText)
      || (lastResult?.is_error === true && lastResult.subtype === 'error_during_execution' && !lastResult.api_error_status);
    if (unreadable) return { kind: 'resume_failed', reason: `session_unreadable: ${errText || 'the CLI could not resume the stored record'}`.slice(0, 500) };
  }
  if (lastResult?.subtype === 'error_max_turns') return { kind: 'failed', reason: `max_turns: the agent took ${end.maxTurns} model round trips without ending the turn`, ours: true };
  if (lastResult?.is_error) {
    const status = lastResult.api_error_status;
    const text = resultText(lastResult);
    return { kind: 'failed', reason: `${status ? `api_error ${status}` : lastResult.subtype}: ${text}`.slice(0, 500), ours: true };
  }
  if (!lastResult) return { kind: 'failed', reason: `sdk: ${threw ?? 'the run ended with no result'}${stderrTail.length ? ` (${stderrTail.join(' ').slice(-300)})` : ''}`, ours: true };
  return { kind: 'failed', reason: 'no_ending: the agent stopped without asking, showing or delivering, after being prompted once', ours: true };
}
