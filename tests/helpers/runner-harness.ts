// A harness for lib/runner tests: the REAL Agent SDK (it spawns the `claude` CLI, about 1 GiB) through the REAL
// lib/gateway, which forwards to the scripted stand-in Messages API (./runner-upstream.ts) instead of Anthropic. Costs
// nothing. The creator's balance is the FakeCharger's figure, read as millionths of a credit: the gateway deducts each
// model call from it, the stand-in renderer and voice deduct their steps from it.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import { createGateway, type Gateway } from '../../lib/gateway';
import {
  createSdkRunner, MemorySessionRecordStore, StandInRenderer, StandInViewer, StandInVoice,
  type CreatorInput, type MarkedVideo, type ToolOutput, type RunTurnResult, type Runner, type RunnerLogEntry, type ProblemReporter,
} from '../../lib/runner';
import { FakeCharger, startUpstream, type Upstream } from './gateway';
import { scriptModel, type ScriptedModel, type Step } from './runner-upstream';

export const MODEL = 'claude-haiku-5-5';
export const CREATOR = 'creator-1';
export const PROJECT = 'project-1';

export interface ToolResultSeen { name: string; text: string; isError: boolean; images: number }

export interface Harness {
  up: Upstream;
  gw: Gateway;
  gatewayUrl: string;
  charger: FakeCharger;
  model: ScriptedModel;
  store: MemorySessionRecordStore;
  renderer: StandInRenderer;
  voice: StandInVoice;
  viewer: StandInViewer;
  runner: Runner;
  settings: Record<string, string>;
  workspace: string;
  root: string;
  messages: SDKMessage[];
  logs: RunnerLogEntry[];
  envs: Record<string, string>[];
  /** Tool results as the SDK reported them (every tool, the turn-ending one included), in order. */
  toolResults(): ToolResultSeen[];
  setBalance(microCredits: number): void;
  newWorkspace(): string;
  close(): Promise<void>;
}

/** `reporter`: REQ-PROD-81's ProblemReporter (the agent then has report_problem); none by default, as before. */
export async function startHarness(o: { balance?: number; settings?: Record<string, string>; steps?: Step[]; reporter?: ProblemReporter } = {}): Promise<Harness> {
  const up = await startUpstream();
  const charger = new FakeCharger({ [CREATOR]: o.balance ?? 100_000_000 });
  const gw = createGateway({ upstreamBaseUrl: up.url, providerApiKey: 'sk-ant-runner-test-key', charger });
  const gatewayUrl = (await gw.listen(0, '127.0.0.1')).url;
  const model = scriptModel(up, MODEL, o.steps ?? []);
  const store = new MemorySessionRecordStore();
  const renderer = new StandInRenderer();
  const voice = new StandInVoice();
  const viewer = new StandInViewer();
  const deduct = (c: string, m: number) => charger.balances.set(c, charger.balance(c) - m);
  renderer.onCharge = deduct;
  voice.onCharge = deduct;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-runner-test-'));
  const scratch = path.join(root, 'scratch');
  fs.mkdirSync(scratch);
  let n = 0;
  const newWorkspace = () => { const d = path.join(root, `work-${++n}`); fs.mkdirSync(d); return d; };
  const settings = { AGENT_MODEL: MODEL, LOW_CREDITS_THRESHOLD: '10', AGENT_MAX_TURNS: '20', ...(o.settings ?? {}) };
  const messages: SDKMessage[] = [];
  const logs: RunnerLogEntry[] = [];
  const envs: Record<string, string>[] = [];
  const runner = createSdkRunner({
    gateway: gw, sessions: store,
    tools: { renderer, voice, viewer, balanceOf: async (c) => charger.balance(c), ...(o.reporter ? { reporter: o.reporter } : {}) },
    settings, scratchDir: scratch,
    baseEnv: { PATH: process.env.PATH, LANG: 'C.UTF-8' },
    log: (e) => logs.push(e),
    onAgentEnvironment: (e) => envs.push(e),
    onMessage: (m) => messages.push(m),
  });
  const toolResults = (): ToolResultSeen[] => {
    const names = new Map<string, string>();
    const out: ToolResultSeen[] = [];
    for (const m of messages) {
      const content = (m as { message?: { content?: unknown } }).message?.content;
      if (!Array.isArray(content)) continue;
      for (const b of content as Record<string, unknown>[]) {
        if (m.type === 'assistant' && b.type === 'tool_use') names.set(String(b.id), String(b.name).replace(/^mcp__viralfarm__/, ''));
        if (m.type === 'user' && b.type === 'tool_result') {
          const parts = Array.isArray(b.content) ? (b.content as Record<string, unknown>[]) : [{ type: 'text', text: String(b.content ?? '') }];
          out.push({
            name: names.get(String(b.tool_use_id)) ?? '?',
            text: parts.filter((p) => p.type === 'text').map((p) => String(p.text)).join('\n'),
            isError: b.is_error === true,
            images: parts.filter((p) => p.type === 'image').length,
          });
        }
      }
    }
    return out;
  };
  return {
    up, gw, gatewayUrl, charger, model, store, renderer, voice, viewer, runner, settings,
    workspace: newWorkspace(), root, messages, logs, envs, toolResults,
    setBalance: (m) => charger.balances.set(CREATOR, m),
    newWorkspace,
    async close() {
      await gw.close();
      await up.close();
      fs.rmSync(root, { recursive: true, force: true });
    },
  };
}

/** `ms`: how long runTurn took (before waiting for the gateway to settle its calls). */
export interface TurnRun extends RunTurnResult { saves: string[]; outputs: ToolOutput[]; ms: number }

export async function turn(h: Harness, input: CreatorInput, o: { sessionId?: string | null; workspace?: string; signal?: AbortSignal; references?: { id: string; path: string }[]; turnId?: string; recap?: string | null; marked?: MarkedVideo | null } = {}): Promise<TurnRun> {
  const saves: string[] = [];
  const outputs: ToolOutput[] = [];
  const t0 = Date.now();
  const r = await h.runner.runTurn({
    projectId: PROJECT, creatorId: CREATOR, turnId: o.turnId ?? `turn-${Date.now()}`,
    sessionId: o.sessionId ?? null, input, recap: o.recap ?? null, marked: o.marked ?? null, workspaceDir: o.workspace ?? h.workspace,
    references: o.references ?? [], signal: o.signal ?? new AbortController().signal,
  }, { onSavePoint: async (l) => { saves.push(l); }, onToolOutput: async (x) => { outputs.push(x); } });
  const ms = Date.now() - t0;
  await h.gw.settled();
  if (h.model.errors.length) { const e = h.model.errors[0]; h.model.errors.length = 0; throw e; }
  return { ...r, saves, outputs, ms };
}
