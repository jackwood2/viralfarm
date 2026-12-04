// Verifier (2026-12-04, projects-runner-render pass): a worker process killed on its own (as the kernel's OOM killer
// kills one process, or a crash of Node), not with its process group. Does the Agent SDK's CLI, left behind, go on
// sending model requests through a gateway that lives elsewhere (a gateway run as its own service, REQ-TECH-69), with
// a run credential nobody will now end?
//
// The "worker" here is a bare Node process running the SDK's query() exactly as lib/runner does (streaming input, no
// built-in tool, our settings), pointed at a gateway in this test's process. No cost: the model is the scripted
// stand-in. A RISK test passes and records what was found.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { describe, it, expect } from 'vitest';
import { createGateway } from '../lib/gateway';
import { FakeCharger, startUpstream, sleep } from './helpers/gateway';
import { scriptModel } from './helpers/runner-upstream';

const MODEL = 'claude-haiku-5-5';
const CHILD = `
import { query } from '@anthropic-ai/claude-agent-sdk';
const { env, cwd, model } = JSON.parse(process.argv[1]);
async function* prompt() {
  yield { type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'go' }] }, parent_tool_use_id: null, client_composed: true };
  await new Promise(() => {});
}
for await (const m of query({ prompt: prompt(), options: { model, systemPrompt: 'x', tools: [], settingSources: [], strictMcpConfig: true, title: 't', env, cwd, maxTurns: 10 } })) {
  process.stdout.write('MSG ' + m.type + '\\n');
}
`;

describe('runner-verify: a worker killed alone', () => {
  // Today the gateway is an object in the worker's own process (lib/runner calls issueRunCredential on it), so it dies
  // with the worker and the orphan's requests go nowhere. This records what happens if the gateway is ever run apart
  // from the worker (a service of its own), which REQ-TECH-69's "a gateway that ViralFarm runs" allows.
  it('RISK a CLI whose worker was SIGKILLed alone keeps going: it finishes the round trip it was in and sends the rest of its agent loop (3 requests here), each charged, with a run credential nobody ends, when the gateway lives apart from the worker', async () => {
    const up = await startUpstream();
    const charger = new FakeCharger({ c: 100_000_000 });
    const gw = createGateway({ upstreamBaseUrl: up.url, providerApiKey: 'sk-ant-orphan-test', charger });
    const url = (await gw.listen(0, '127.0.0.1')).url;
    const model = scriptModel(up, MODEL, [
      { delayMs: 3_000, tools: [{ name: 'Bash', raw: true, input: { command: 'true' } }] },
      { delayMs: 200, tools: [{ name: 'Bash', raw: true, input: { command: 'true' } }] },
      { text: 'done' },
    ]);
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-orphan-'));
    const token = gw.issueRunCredential({ creatorId: 'c', projectId: 'p', runId: 'r' });
    const env = gw.agentEnvironment(token, { PATH: process.env.PATH, LANG: 'C.UTF-8' }, { HOME: scratch, CLAUDE_CONFIG_DIR: scratch });
    const child = spawn(process.execPath, ['--input-type=module', '-e', CHILD, JSON.stringify({ env, cwd: scratch, model: MODEL })], { cwd: path.join(__dirname, '..'), stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    try {
      // Wait for the first request to be in flight, then kill the worker alone.
      for (let i = 0; i < 100 && model.requests.length === 0; i++) await sleep(100);
      expect(model.requests.length).toBe(1);
      const kids = execFileSync('ps', ['-o', 'pid=', '--ppid', String(child.pid)], { encoding: 'utf8' }).trim().split('\n').filter(Boolean).map(Number);
      process.kill(child.pid!, 'SIGKILL');
      await sleep(6_000);
      const alive = kids.filter((p) => { try { process.kill(p, 0); return true; } catch { return false; } });
      console.log('ORPHAN', { cliPids: kids, aliveAfter6s: alive, requests: model.requests.length, calls: charger.list().map((c) => c.state) });
      // Recorded: how many requests reached the provider after the worker died, and whether they were charged.
      expect(model.requests.length).toBe(3);
      expect(charger.list().filter((c) => c.state === 'closed').length).toBe(3);
      for (const p of alive) { try { process.kill(p, 'SIGKILL'); } catch { /* gone */ } }
    } finally {
      try { process.kill(child.pid!, 'SIGKILL'); } catch { /* gone */ }
      gw.endRun(token);
      await gw.close();
      await up.close();
      fs.rmSync(scratch, { recursive: true, force: true });
    }
  });
});
