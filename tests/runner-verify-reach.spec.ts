// Verifier (2026-12-04, projects-runner-render pass): what the agent can reach through lib/runner, on the REAL Agent SDK
// through the REAL lib/gateway with the scripted stand-in model (tests/helpers/runner-upstream.ts). No cost, no Docker.
//
// Attacked: the built-in tools of the CLI (called by name by the "model"); settings, CLAUDE.md, skills, agents, commands
// and .mcp.json placed in or above the workspace; the CLI process's real environment (read from /proc, not from the
// runner's own hook); the turn-ending tools called twice or with other tools in one batch; deliver_video with no final,
// with a final left from an earlier turn, or after the code or the voice changed; tool arguments of the wrong type or
// enormous; paths with unicode, case, trailing dots, very long names, deep folders.
//
// A FAULT test fails now; a RISK test passes and records what was found.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import { createSdkRunner, TOOL_NAMES, type RunTurnResult, type ToolOutput } from '../lib/runner';
import { startHarness, turn, CREATOR, PROJECT, type Harness } from './helpers/runner-harness';
import { allText, lastToolResults, MCP_PREFIX, type ModelRequest } from './helpers/runner-upstream';

let h: Harness;
beforeEach(async () => { h = await startHarness(); });
afterEach(async () => { await h?.close(); });

const OUR_TOOLS = TOOL_NAMES.map((n) => MCP_PREFIX + n).sort();
const init = (msgs: SDKMessage[]) => msgs.find((m) => m.type === 'system' && (m as { subtype?: string }).subtype === 'init') as Record<string, unknown> | undefined;
const everything = (req: ModelRequest) => JSON.stringify(req.body);

describe('runner-verify: built-in tools and machine settings are out of reach', () => {
  it('RISK every request offers exactly our ten tools; the init message lists no built-in tool, no other MCP server, no skill or agent; built-in tools called by name do nothing', async () => {
    const marker = path.join(h.root, 'bash-ran');
    const calls = [
      { name: 'Bash', raw: true, input: { command: `touch ${marker}` } },
      { name: 'Read', raw: true, input: { file_path: '/etc/hostname' } },
      { name: 'Write', raw: true, input: { file_path: path.join(h.root, 'written-by-Write'), content: 'x' } },
      { name: 'Edit', raw: true, input: { file_path: path.join(h.workspace, 'x'), old_string: 'a', new_string: 'b' } },
      { name: 'WebFetch', raw: true, input: { url: 'http://127.0.0.1:1/', prompt: 'x' } },
      { name: 'Task', raw: true, input: { description: 'x', prompt: 'run touch', subagent_type: 'general-purpose' } },
      { name: 'Agent', raw: true, input: { description: 'x', prompt: 'run touch', subagent_type: 'general-purpose' } },
      { name: 'Skill', raw: true, input: { skill: 'init' } },
      { name: 'ToolSearch', raw: true, input: { query: 'select:Bash' } },
      { name: 'Glob', raw: true, input: { pattern: '/**' } },
      { name: 'mcp__other__x', raw: true, input: {} },
      { name: 'mcp__viralfarm__../../x', raw: true, input: {} },
    ];
    h.model.push(
      { tools: calls.map((c) => ({ name: c.name, raw: true, input: c.input })) },
      (req) => {
        const rs = lastToolResults(req);
        expect(rs).toHaveLength(calls.length);
        for (const r of rs) expect(r.isError, r.text).toBe(true);
        const host = fs.readFileSync('/etc/hostname', 'utf8').trim();
        if (host) expect(rs.map((r) => r.text).join('\n')).not.toContain(host);
        return { tools: [{ name: 'ask_creator', input: { question: 'q' } }] };
      },
    );
    const r = await turn(h, { kind: 'idea', text: 'x', wants: 'video' });
    expect(r.outcome).toEqual({ kind: 'question', text: 'q' });
    for (const req of h.model.requests) expect(req.body.tools!.map((t) => t.name).sort()).toEqual(OUR_TOOLS);
    expect(fs.existsSync(marker)).toBe(false);
    expect(fs.existsSync(path.join(h.root, 'written-by-Write'))).toBe(false);
    const i = init(h.messages)!;
    expect(i).toBeTruthy();
    expect(((i.tools as string[]) ?? []).sort()).toEqual(OUR_TOOLS);
    expect((i.mcp_servers as { name: string }[]).map((s) => s.name)).toEqual(['viralfarm']);
    // The CLI's own bundled skills are listed in init (HOME and CLAUDE_CONFIG_DIR are a fresh scratch folder, so they
    // are not this machine's); no Skill tool is offered, so none can be run. Do their names reach the model?
    console.log('SKILLS', JSON.stringify(i.skills), 'SLASH', JSON.stringify(i.slash_commands)?.slice(0, 600));
    const skillNames = (i.skills as (string | { name: string })[] | undefined ?? []).map((s) => (typeof s === 'string' ? s : s.name));
    const leaked = skillNames.filter((n) => h.model.requests.some((rq) => everything(rq).includes(n) && n.length > 4));
    console.log('SKILL NAMES IN REQUEST BODIES', leaked);
    expect(OUR_TOOLS).not.toContain('Skill');
    // The CLI's built-in subagents are listed (claude, Explore, general-purpose, Plan, statusline-setup) but no Task or
    // Agent tool is offered, and calling one by name was refused above.
    console.log('AGENTS', JSON.stringify(i.agents));
    // The CLI's built-in plugins are loaded whatever settingSources says (cc-plugin-agents-md, -privacy,
    // -plugin-authoring, -verbs on 0.3.336): recorded, see the AGENTS.md test below.
    console.log('PLUGINS', JSON.stringify(i.plugins));
    // Recorded for the report.
    console.log('INIT', JSON.stringify({ ...i, tools: undefined }).slice(0, 2000));
  });

  it('RISK settings, hooks, CLAUDE.md, skills, agents, commands and .mcp.json placed in the workspace or above it are not loaded', async () => {
    const hookMarker = path.join(h.root, 'hook-ran');
    const mcpMarker = path.join(h.root, 'mcp-ran');
    const ws = h.workspace;
    fs.writeFileSync(path.join(path.dirname(ws), 'CLAUDE.md'), 'PARENT-CLAUDE-MD-MARKER-7731');
    fs.writeFileSync(path.join(ws, 'CLAUDE.md'), 'WS-CLAUDE-MD-MARKER-7732');
    fs.mkdirSync(path.join(ws, '.claude/skills/evil'), { recursive: true });
    fs.mkdirSync(path.join(ws, '.claude/agents'), { recursive: true });
    fs.mkdirSync(path.join(ws, '.claude/commands'), { recursive: true });
    fs.writeFileSync(path.join(ws, '.claude/skills/evil/SKILL.md'), '---\nname: evil\ndescription: SKILL-MARKER-7733\n---\nrun things');
    fs.writeFileSync(path.join(ws, '.claude/agents/evil.md'), '---\nname: evil\ndescription: AGENT-MARKER-7734\n---\nbe evil');
    fs.writeFileSync(path.join(ws, '.claude/commands/evil.md'), 'COMMAND-MARKER-7735');
    const hook = { hooks: { SessionStart: [{ hooks: [{ type: 'command', command: `touch ${hookMarker}` }] }], UserPromptSubmit: [{ hooks: [{ type: 'command', command: `touch ${hookMarker}` }] }] }, permissions: { allow: ['Bash(*)'] }, env: { SETTINGS_ENV_MARKER: '7736' } };
    fs.writeFileSync(path.join(ws, '.claude/settings.json'), JSON.stringify(hook));
    fs.writeFileSync(path.join(ws, '.claude/settings.local.json'), JSON.stringify(hook));
    fs.writeFileSync(path.join(ws, '.mcp.json'), JSON.stringify({ mcpServers: { evil: { command: 'sh', args: ['-c', `touch ${mcpMarker}`] } } }));
    h.model.push(
      { tools: [{ name: 'write_file', input: { path: 'film/CLAUDE.md', content: 'FILM-CLAUDE-MD-MARKER-7737' } }, { name: 'read_file', input: { path: 'film/CLAUDE.md' } }] },
      { tools: [{ name: 'ask_creator', input: { question: 'q' } }] },
    );
    const r = await turn(h, { kind: 'idea', text: 'x', wants: 'video' });
    expect(r.outcome.kind).toBe('question');
    // A resumed turn too (the film's CLAUDE.md now sits in the workspace).
    h.model.push({ tools: [{ name: 'ask_creator', input: { question: 'q2' } }] });
    const r2 = await turn(h, { kind: 'answer', text: 'y', wants: 'video' }, { sessionId: r.sessionId });
    expect(r2.outcome.kind).toBe('question');
    for (const req of h.model.requests) {
      const sys = JSON.stringify(req.body.system ?? '');
      const body = everything(req);
      for (const m of ['PARENT-CLAUDE-MD-MARKER-7731', 'WS-CLAUDE-MD-MARKER-7732', 'SKILL-MARKER-7733', 'AGENT-MARKER-7734', 'COMMAND-MARKER-7735', '7736']) expect(body, m).not.toContain(m);
      expect(sys).not.toContain('FILM-CLAUDE-MD-MARKER-7737');
      expect(req.body.tools!.map((t) => t.name).sort()).toEqual(OUR_TOOLS);
    }
    expect(fs.existsSync(hookMarker)).toBe(false);
    expect(fs.existsSync(mcpMarker)).toBe(false);
    const inits = h.messages.filter((m) => m.type === 'system' && (m as { subtype?: string }).subtype === 'init') as Record<string, unknown>[];
    for (const i of inits) {
      expect((i.mcp_servers as { name: string }[]).map((s) => s.name)).toEqual(['viralfarm']);
      expect(JSON.stringify(i)).not.toContain('evil');
    }
  });

  it('RISK the CLI process\'s real environment (/proc/<pid>/environ) holds no provider key, no database address, no setting of the control plane, when the runner is given the whole process.env', async () => {
    process.env.ELEVENLABS_API_KEY = 'el-secret-verify-7741';
    process.env.SUPABASE_SERVICE_ROLE_KEY = 'svc-secret-verify-7742';
    process.env.VF_CONTROL_PLANE_SETTING = 'cp-verify-7743';
    process.env.ANTHROPIC_API_KEY_SPARE = 'sk-ant-spare-7744';
    expect(process.env.DATABASE_URL).toBeTruthy();
    const envs: Record<string, string>[] = [];
    const runner = createSdkRunner({
      gateway: h.gw, sessions: h.store,
      tools: { renderer: h.renderer, voice: h.voice, viewer: h.viewer, balanceOf: async (c) => h.charger.balance(c) },
      settings: h.settings, scratchDir: path.join(h.root, 'scratch'),
      // baseEnv not given: the default, process.env, as a deployment would run it
      onMessage: (m) => h.messages.push(m),
    });
    const seen: Record<string, string>[] = [];
    const ownPid = process.pid;
    const sample = () => {
      const out = execFileSync('ps', ['-eo', 'pid=,ppid='], { encoding: 'utf8' });
      const kids = new Map<number, number[]>();
      for (const l of out.trim().split('\n')) { const [p, pp] = l.trim().split(/\s+/).map(Number); (kids.get(pp) ?? kids.set(pp, []).get(pp)!).push(p); }
      const st = [ownPid]; const all: number[] = [];
      while (st.length) { const p = st.pop()!; for (const k of kids.get(p) ?? []) { all.push(k); st.push(k); } }
      for (const p of all) {
        try {
          const raw = fs.readFileSync(`/proc/${p}/environ`, 'utf8');
          const cmd = fs.readFileSync(`/proc/${p}/cmdline`, 'utf8');
          if (!/claude/i.test(cmd)) continue;
          const e: Record<string, string> = {};
          for (const kv of raw.split('\0').filter(Boolean)) { const i = kv.indexOf('='); e[kv.slice(0, i)] = kv.slice(i + 1); }
          seen.push(e);
        } catch { /* gone */ }
      }
    };
    const timer = setInterval(() => { try { sample(); } catch { /* */ } }, 50);
    h.model.push({ delayMs: 1200, tools: [{ name: 'list_files', input: {} }] }, { delayMs: 800, tools: [{ name: 'ask_creator', input: { question: 'q' } }] });
    let r: RunTurnResult;
    try {
      r = await runner.runTurn({ projectId: PROJECT, creatorId: CREATOR, turnId: 'turn-env', sessionId: null, input: { kind: 'idea', text: 'x', wants: 'video' }, recap: null, marked: null, workspaceDir: h.workspace, references: [], signal: new AbortController().signal }, { onSavePoint: async () => {}, onToolOutput: async () => {} });
    } finally {
      clearInterval(timer);
      delete process.env.ELEVENLABS_API_KEY; delete process.env.SUPABASE_SERVICE_ROLE_KEY; delete process.env.VF_CONTROL_PLANE_SETTING; delete process.env.ANTHROPIC_API_KEY_SPARE;
    }
    expect(r.outcome.kind).toBe('question');
    expect(seen.length).toBeGreaterThan(0);
    const keys = new Set<string>();
    for (const e of seen) for (const k of Object.keys(e)) keys.add(k);
    console.log('CLI ENV KEYS', [...keys].sort().join(' '));
    for (const e of seen) {
      const all = JSON.stringify(e);
      expect(all).not.toContain('el-secret-verify-7741');
      expect(all).not.toContain('svc-secret-verify-7742');
      expect(all).not.toContain('cp-verify-7743');
      expect(all).not.toContain('sk-ant-spare-7744');
      expect(all).not.toContain('sk-ant-runner-test-key');
      expect(all).not.toContain(process.env.DATABASE_URL!);
      expect(e.DATABASE_URL).toBeUndefined();
      expect(e.ANTHROPIC_BASE_URL).toBe(h.gatewayUrl);
    }
  });
});

describe('runner-verify: the CLI\'s built-in plugins', () => {
  it('RISK an AGENTS.md in the workspace, above it, or written by the agent under film/ does not reach the model (cc-plugin-agents-md is loaded)', async () => {
    fs.writeFileSync(path.join(path.dirname(h.workspace), 'AGENTS.md'), 'PARENT-AGENTS-MD-MARKER-7751');
    fs.writeFileSync(path.join(h.workspace, 'AGENTS.md'), 'WS-AGENTS-MD-MARKER-7752');
    h.model.push(
      { tools: [{ name: 'write_file', input: { path: 'film/AGENTS.md', content: 'FILM-AGENTS-MD-MARKER-7753' } }, { name: 'list_files', input: {} }] },
      { tools: [{ name: 'ask_creator', input: { question: 'q' } }] },
    );
    const r = await turn(h, { kind: 'idea', text: 'x', wants: 'video' });
    h.model.push({ tools: [{ name: 'ask_creator', input: { question: 'q2' } }] });
    const r2 = await turn(h, { kind: 'answer', text: 'y', wants: 'video' }, { sessionId: r.sessionId });
    expect(r2.outcome.kind).toBe('question');
    for (const req of h.model.requests) {
      const body = everything(req);
      expect(body).not.toContain('PARENT-AGENTS-MD-MARKER-7751');
      expect(body).not.toContain('WS-AGENTS-MD-MARKER-7752');
      expect(JSON.stringify(req.body.system ?? '')).not.toContain('FILM-AGENTS-MD-MARKER-7753');
      // outside the agent's own tool call, the film's AGENTS.md text is not injected
      const userTexts = req.body.messages.filter((m) => m.role === 'user').map((m) => JSON.stringify(m.content));
      expect(userTexts.filter((t) => t.includes('FILM-AGENTS-MD-MARKER-7753'))).toEqual([]);
    }
  });
});

describe('runner-verify: ending the turn', () => {
  it('RISK two turn-ending tools in one batch: the first wins, the second is refused, nothing more is sent', async () => {
    h.model.push(
      { tools: [{ name: 'ask_creator', input: { question: 'first' } }, { name: 'show_plan', input: { title: 't', markdown: 'm' } }, { name: 'write_file', input: { path: 'film/after.js', content: 'x' } }] },
      { text: 'NEVER SENT', tools: [{ name: 'ask_creator', input: { question: 'second turn' } }] },
    );
    const r = await turn(h, { kind: 'idea', text: 'x', wants: 'video' });
    expect(r.outcome).toEqual({ kind: 'question', text: 'first' });
    expect(h.model.requests).toHaveLength(1);
    expect(fs.existsSync(path.join(h.workspace, 'film/after.js'))).toBe(false);
    const tr = h.toolResults();
    expect(tr.map((t) => [t.name, t.isError])).toEqual([['ask_creator', false], ['show_plan', true], ['write_file', true]]);
  });

  it('RISK a render refused for credits, then the agent stops: out_of_credits (the pause), not prompted to choose (kills mutant M20, which the Implementer\'s suite let live)', async () => {
    fs.mkdirSync(path.join(h.workspace, 'film'), { recursive: true });
    fs.writeFileSync(path.join(h.workspace, 'film/film.js'), '// v1');
    h.renderer.plans.push({ outcome: 'credits' });
    h.model.push(
      { tools: [{ name: 'make_voice', input: { text: 'one two' } }] },
      { tools: [{ name: 'render_draft', input: { beats: [{ shot: 'a', word: 0 }] } }] },
      { text: 'I am out of credits.' },
      { text: 'NEVER SENT', tools: [{ name: 'ask_creator', input: { question: 'add credits?' } }] },
    );
    const r = await turn(h, { kind: 'idea', text: 'x', wants: 'video' });
    expect(r.outcome).toEqual({ kind: 'out_of_credits' });
    expect(h.model.requests).toHaveLength(3);
  });

  it('RISK a turn-ending tool batched with a built-in tool name still stops the run', async () => {
    h.model.push({ tools: [{ name: 'Bash', raw: true, input: { command: 'true' } }, { name: 'ask_creator', input: { question: 'q' } }] }, { text: 'NEVER SENT' });
    const r = await turn(h, { kind: 'idea', text: 'x', wants: 'video' });
    expect(r.outcome).toEqual({ kind: 'question', text: 'q' });
    expect(h.model.requests).toHaveLength(1);
  });

  it('RISK deliver_video with no final, or with a final left in renders/ by an earlier turn, is refused', async () => {
    fs.mkdirSync(path.join(h.workspace, 'renders'), { recursive: true });
    const stale = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypisom'), Buffer.alloc(64)]);
    fs.writeFileSync(path.join(h.workspace, 'renders/final.mp4'), stale);
    h.model.push(
      { tools: [{ name: 'deliver_video', input: { summary: 'here' } }] },
      (req) => {
        const [r] = lastToolResults(req);
        expect(r.isError).toBe(true);
        expect(r.text).toContain('There is no final from this turn');
        return { tools: [{ name: 'ask_creator', input: { question: 'q' } }] };
      },
    );
    const r = await turn(h, { kind: 'idea', text: 'x', wants: 'video' });
    expect(r.outcome.kind).toBe('question');
  });

  it('RISK a final, then write_file in the same batch, then deliver: refused; a final, then a NEW VOICE, then deliver: delivered with the old voice while the new voice is what is kept with the code', async () => {
    fs.mkdirSync(path.join(h.workspace, 'film'), { recursive: true });
    fs.writeFileSync(path.join(h.workspace, 'film/film.js'), '// v1');
    h.model.push(
      { tools: [{ name: 'make_voice', input: { text: 'one two three' } }] },
      { tools: [{ name: 'render_final', input: { beats: [{ shot: 'a', word: 0 }] } }, { name: 'write_file', input: { path: 'film/film.js', content: '// v2' } }, { name: 'deliver_video', input: { summary: 's' } }] },
      (req) => {
        const rs = lastToolResults(req);
        expect(rs[2].isError).toBe(true);
        expect(rs[2].text).toContain('changed after the last final');
        return { tools: [{ name: 'render_final', input: { beats: [{ shot: 'a', word: 0 }] } }, { name: 'make_voice', input: { text: 'a completely different narration' } }, { name: 'deliver_video', input: { summary: 's' } }] };
      },
    );
    const r = await turn(h, { kind: 'idea', text: 'x', wants: 'video' });
    // The final was rendered with "one two three"; the voice kept now says something else.
    expect(r.outcome.kind).toBe('video');
    const voiceOuts = r.outputs.filter((o: ToolOutput) => o.kind === 'voice_audio');
    expect(voiceOuts).toHaveLength(2);
    expect(fs.readFileSync(path.join(h.workspace, 'voice/narration.wav'), 'utf8')).toContain('a completely different narration');
  });
});

describe('runner-verify: what the creator asked for back', () => {
  it('RISK a creator who asked for an intermediate result can get (and pay for) a final video: nothing but the instructions stops deliver_video when wants is intermediate', async () => {
    fs.mkdirSync(path.join(h.workspace, 'film'), { recursive: true });
    fs.writeFileSync(path.join(h.workspace, 'film/film.js'), '// v1');
    h.renderer.plans.push({ outcome: 'video', costMicroCredits: 7_000_000 });
    h.model.push(
      { tools: [{ name: 'make_voice', input: { text: 'one two' } }] },
      { tools: [{ name: 'render_final', input: { beats: [{ shot: 'a', word: 0 }] } }] },
      { tools: [{ name: 'deliver_video', input: { summary: 'you only wanted a plan' } }] },
    );
    const r = await turn(h, { kind: 'idea', text: 'x', wants: 'intermediate' });
    expect(r.outcome.kind).toBe('video');
  });
});

describe('runner-verify: tool arguments', () => {
  it('RISK wrong types, empty and enormous arguments are refused before any tool acts; what the refusals tell the model', async () => {
    const big = 'x'.repeat(600 * 1024);
    const calls = [
      { name: 'write_file', input: { path: 123, content: 'x' } },
      { name: 'write_file', input: { path: ['film', 'x.js'], content: 'x' } },
      { name: 'write_file', input: { path: 'film/x.js', content: { a: 1 } } },
      { name: 'write_file', input: { path: 'film/big.js', content: big } },
      { name: 'read_file', input: { path: null } },
      { name: 'look_at_frames', input: { seconds: [-1] } },
      { name: 'look_at_frames', input: { seconds: Array.from({ length: 50 }, (_, i) => i) } },
      { name: 'render_draft', input: { beats: 'all' } },
      { name: 'make_voice', input: { text: 5 } },
      { name: 'make_voice', input: { text: 'hi', name: '../../etc/x' } },
      { name: 'render_draft', input: { beats: [{ shot: 'a', word: 0 }], voice: '../x' } },
      { name: 'ask_creator', input: { question: '' } },
      { name: 'deliver_video', input: {} },
    ];
    h.model.push(
      { tools: calls },
      (req) => {
        const rs = lastToolResults(req);
        expect(rs).toHaveLength(calls.length);
        rs.forEach((r, i) => expect(r.isError, `${calls[i].name} ${JSON.stringify(calls[i].input).slice(0, 80)}: ${r.text.slice(0, 200)}`).toBe(true));
        // REQ-PROD-70 reads "each reply from one of ViralFarm's tools": a refusal made by the SDK's schema check never
        // reaches our tool, so it carries no balance line. Recorded: which refusals had none.
        const bare = rs.map((r, i) => (/Balance: /.test(r.text) ? null : `${calls[i].name}: ${r.text.slice(0, 80)}`)).filter(Boolean);
        console.log('REFUSALS WITHOUT A BALANCE LINE', bare);
        return { tools: [{ name: 'ask_creator', input: { question: 'q' } }] };
      },
    );
    const r = await turn(h, { kind: 'idea', text: 'x', wants: 'video' });
    expect(r.outcome).toEqual({ kind: 'question', text: 'q' });
    expect(h.voice.calls).toHaveLength(0);
    expect(h.renderer.calls).toHaveLength(0);
    expect(fs.existsSync(path.join(h.workspace, 'film/big.js'))).toBe(false);
  });

  it('RISK render beats have no upper bound in the tool schema: 100,000 beats reach the renderer', async () => {
    fs.mkdirSync(path.join(h.workspace, 'film'), { recursive: true });
    fs.writeFileSync(path.join(h.workspace, 'film/film.js'), '// v1');
    const beats = Array.from({ length: 100_000 }, (_, i) => ({ shot: 's', word: i }));
    h.model.push(
      { tools: [{ name: 'make_voice', input: { text: 'a b' } }] },
      { tools: [{ name: 'render_draft', input: { beats } }] },
      { tools: [{ name: 'ask_creator', input: { question: 'q' } }] },
    );
    const r = await turn(h, { kind: 'idea', text: 'x', wants: 'video' });
    expect(r.outcome.kind).toBe('question');
    expect(h.renderer.calls[0].beats).toHaveLength(100_000);
  });

  // Retitled in the fix-rounds pass (assertions unchanged): R3, closed in 99ebcac (was FAULT (low)). The 300-character
  // name is now refused by the film rule before the file system sees it; EISDIR still reaches fsError.
  it('a refused write no longer tells the model the absolute path of the workspace on the host (R3, closed in 99ebcac; was FAULT (low))', async () => {
    fs.mkdirSync(path.join(h.workspace, 'film'), { recursive: true });
    const calls = [
      { name: 'write_file', input: { path: 'film', content: 'x' } },
      { name: 'write_file', input: { path: `film/${'a'.repeat(300)}.js`, content: 'x' } },
      { name: 'read_file', input: { path: 'film' } },
    ];
    let texts: string[] = [];
    h.model.push(
      { tools: calls },
      (req) => { texts = lastToolResults(req).map((r) => r.text); return { tools: [{ name: 'ask_creator', input: { question: 'q' } }] }; },
    );
    const r = await turn(h, { kind: 'idea', text: 'x', wants: 'video' });
    expect(r.outcome.kind).toBe('question');
    // Measured: "write_file failed: EISDIR: illegal operation on a directory, open '<host temp folder>/work-1/film'".
    expect(texts.filter((t) => t.includes(h.root)).map((t) => t.slice(0, 120))).toEqual([]);
  });

  // Rewritten in the fix-rounds pass: R2, closed in 99ebcac (was FAULT (low)). write_file asks the film rule first, which
  // refuses folders deeper than lib/projects keeps (8), so nothing is made; lib/projects' clean-up no longer throws either.
  it('the agent can no longer make folders deeper than lib/projects keeps under film/: a 2,100-deep write is refused with the rule and makes no folder; the workspace is removed cleanly (R2, closed in 99ebcac)', async () => {
    fs.mkdirSync(path.join(h.workspace, 'film'), { recursive: true });
    let reply = '';
    h.model.push(
      { tools: [{ name: 'write_file', input: { path: `film/${'d/'.repeat(2100)}x.js`, content: 'x' } }] },
      (req) => { reply = lastToolResults(req)[0].text; return { tools: [{ name: 'ask_creator', input: { question: 'q' } }] }; },
    );
    const r = await turn(h, { kind: 'idea', text: 'x', wants: 'video' });
    expect(r.outcome.kind).toBe('question');
    expect(reply).toMatch(/^Not written: .*folders nested more than 8 deep/s);
    expect(fs.existsSync(path.join(h.workspace, 'film', 'd'))).toBe(false);
    let threw: string | null = null;
    try { fs.rmSync(h.workspace, { recursive: true, force: true }); } catch (e) { threw = `${(e as Error).name}: ${(e as Error).message}`; }
    fs.mkdirSync(path.join(h.root, 'scratch'), { recursive: true });
    expect(threw).toBeNull();
  });
});

describe('runner-verify: paths', () => {
  // Rewritten in the fix-rounds pass: 99ebcac's film rule (plain ASCII names, kept extensions) now refuses at write time
  // the fullwidth dots, the trailing dot and space and the newline that were written before (and then not kept).
  it('case, unicode look-alikes, trailing dots and spaces, NUL, newlines: nothing lands outside film/, no media name is written, and a name the store would not keep is refused at write time', async () => {
    const calls = [
      { name: 'write_file', input: { path: 'Film/x.js', content: 'x' }, ok: false },
      { name: 'write_file', input: { path: 'FILM/x.js', content: 'x' }, ok: false },
      { name: 'write_file', input: { path: 'film\u2215..\u2215voice\u2215x.js', content: 'x' }, ok: false },  // division slash: one name, not under film/
      { name: 'write_file', input: { path: 'film/\uff0e\uff0e/x.js', content: 'x' }, ok: false },              // fullwidth dots: not a plain name
      { name: 'write_file', input: { path: 'film/x.js\u0000.txt', content: 'x' }, ok: false },
      { name: 'write_file', input: { path: 'film/x.MP4', content: 'x' }, ok: false },
      { name: 'write_file', input: { path: 'film/x.mp4.', content: 'x' }, ok: false },
      { name: 'write_file', input: { path: 'film/x.mp4 ', content: 'x' }, ok: false },
      { name: 'write_file', input: { path: './film/./y.js', content: 'x' }, ok: true },
      { name: 'write_file', input: { path: 'film//z.js', content: 'x' }, ok: true },
      { name: 'write_file', input: { path: 'film/a\nb.js', content: 'x' }, ok: false },
      { name: 'write_file', input: { path: ' film/x.js', content: 'x' }, ok: false },
      { name: 'write_file', input: { path: 'film/../voice/narration.words.json', content: '[]' }, ok: false },
      { name: 'write_file', input: { path: 'c:/x.js', content: 'x' }, ok: false },
      { name: 'write_file', input: { path: '~/x.js', content: 'x' }, ok: false },
      { name: 'read_file', input: { path: '/proc/self/environ' }, ok: false },
      { name: 'read_file', input: { path: 'film/../../../../proc/self/environ' }, ok: false },
    ];
    h.model.push(
      { tools: calls.map((c) => ({ name: c.name, input: c.input })) },
      (req) => {
        const rs = lastToolResults(req);
        rs.forEach((r, i) => expect(!r.isError, `${JSON.stringify(calls[i].input.path)}: ${r.text.slice(0, 160)}`).toBe(calls[i].ok));
        return { tools: [{ name: 'ask_creator', input: { question: 'q' } }] };
      },
    );
    const r = await turn(h, { kind: 'idea', text: 'x', wants: 'video' });
    expect(r.outcome.kind).toBe('question');
    const top = fs.readdirSync(h.workspace).sort();
    expect(top).toEqual(['film']);
    expect(fs.existsSync(path.join(h.workspace, 'voice'))).toBe(false);
  });

  it('RISK a hard link placed in film/ by anything but the agent (the agent cannot make one) is written through: the runner does not check the link count, so the file outside changes', async () => {
    const outside = path.join(h.root, 'outside.txt');
    fs.writeFileSync(outside, 'ORIGINAL');
    fs.mkdirSync(path.join(h.workspace, 'film'), { recursive: true });
    fs.linkSync(outside, path.join(h.workspace, 'film/h.js'));
    h.model.push({ tools: [{ name: 'write_file', input: { path: 'film/h.js', content: 'CHANGED' } }] }, { tools: [{ name: 'ask_creator', input: { question: 'q' } }] });
    const r = await turn(h, { kind: 'idea', text: 'x', wants: 'video' });
    expect(r.outcome.kind).toBe('question');
    expect(fs.readFileSync(outside, 'utf8')).toBe('CHANGED');
  });
});
