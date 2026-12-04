// Test helper for tests/studio.spec.ts: starts tools/studio/server.ts in its own process (--dry, a random port, its own
// database and data folder), and a raw HTTP client that sets any Host or Origin and keeps every reply (for the key check).
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { PROJECT_ENV } from './projects-fakes';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const ADMIN_URL = process.env.DATABASE_URL as string;

/** Fake keys: never real, only looked for in what the server prints and sends. */
export const FAKE_ANTHROPIC_KEY = 'sk-ant-studio-FAKE-KEY-0123456789abcdefABCDEF';
export const FAKE_ELEVENLABS_KEY = 'el-studio-FAKE-KEY-fedcba9876543210FEDCBA';

/** A database name of its own, on the test server. */
export function studioDbUrl(label: string): string {
  const u = new URL(ADMIN_URL);
  u.pathname = `/vf_studio_${label}_${process.pid}_${Date.now() % 1_000_000}`;
  return u.toString();
}

export async function dropDb(url: string): Promise<void> {
  const name = new URL(url).pathname.slice(1);
  const a = new pg.Client({ connectionString: ADMIN_URL });
  await a.connect();
  try { await a.query(`drop database if exists ${name} with (force)`); } finally { await a.end(); }
}

export function studioDataDir(label: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), `vf-studio-${label}-`));
}

/** Test values only (none is a product decision). A credit covers $0.0005 (credits-db.ts). */
export function studioEnv(o: { dbUrl: string; dataDir: string; over?: Record<string, string | undefined> }): Record<string, string> {
  const env: Record<string, string | undefined> = {
    PATH: process.env.PATH, HOME: process.env.HOME, LANG: 'C.UTF-8',
    ...PROJECT_ENV,
    VIDEO_MAX_BYTES: '5000000', VOICE_MAX_FILE_BYTES: '200000',
    STUDIO_SPEND_LIMIT_USD: '1', STUDIO_DATABASE_URL: o.dbUrl, STUDIO_DATA_DIR: o.dataDir,
    STUDIO_UNMEASURED_CALL_USD: '0.01', STUDIO_UPLOAD_MAX_BYTES: '20000', STUDIO_START_CREDITS: '40',
    AGENT_MODEL: 'claude-haiku-5-5', SCREEN_MODEL: 'claude-haiku-5-5', LOW_CREDITS_THRESHOLD: '0', AGENT_MAX_TURNS: '20', AGENT_MAX_OUTPUT_TOKENS: '4096',
    ANTHROPIC_API_KEY: FAKE_ANTHROPIC_KEY, ELEVENLABS_API_KEY: FAKE_ELEVENLABS_KEY,
    ...(o.over ?? {}),
  };
  return Object.fromEntries(Object.entries(env).filter((e): e is [string, string] => e[1] !== undefined));
}

export interface Reply { status: number; headers: http.IncomingHttpHeaders; body: Buffer; json: any }

export interface Studio {
  url: string;
  port: number;
  /** Everything the process printed, stdout and stderr. */
  output(): string;
  /** Every reply received, headers and body, as text. */
  replies: string[];
  req(method: string, p: string, o?: { json?: unknown; raw?: Buffer; headers?: Record<string, string>; host?: string }): Promise<Reply>;
  stop(): Promise<void>;
  child: ChildProcess;
}

/** Runs the server to its end (for a start that must fail): exit code and output. */
export function runToExit(args: string[], env: Record<string, string>, timeoutMs = 60_000): Promise<{ code: number | null; output: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--import', 'tsx', path.join(ROOT, 'tools', 'studio', 'server.ts'), ...args], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (out += d));
    const t = setTimeout(() => { child.kill('SIGKILL'); reject(new Error(`did not exit: ${out.slice(-2000)}`)); }, timeoutMs);
    child.on('exit', (code) => { clearTimeout(t); resolve({ code, output: out }); });
  });
}

export async function startStudio(env: Record<string, string>, args: string[] = ['--dry', '--port', '0']): Promise<Studio> {
  // node itself with tsx as a loader, in its own process group (with the Agent SDK's processes) so stop() can end all.
  const child = spawn(process.execPath, ['--import', 'tsx', path.join(ROOT, 'tools', 'studio', 'server.ts'), ...args], {
    cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'], detached: true,
  });
  let out = '';
  child.stdout!.on('data', (d) => (out += d));
  child.stderr!.on('data', (d) => (out += d));
  const url = await new Promise<string>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`the studio did not start: ${out.slice(-3000)}`)), 90_000);
    const check = () => {
      const m = /STUDIO READY (http:\/\/127\.0\.0\.1:\d+)/.exec(out);
      if (m) { clearTimeout(t); resolve(m[1]); }
    };
    child.stdout!.on('data', check);
    child.on('exit', (code) => { clearTimeout(t); reject(new Error(`the studio exited (${code}) before it was ready: ${out.slice(-3000)}`)); });
  });
  const port = Number(new URL(url).port);
  const replies: string[] = [];
  const studio: Studio = {
    url, port, replies, child,
    output: () => out,
    req(method, p, o = {}) {
      const body = o.raw ?? (o.json !== undefined ? Buffer.from(JSON.stringify(o.json)) : undefined);
      const headers: Record<string, string> = {
        host: o.host ?? `127.0.0.1:${port}`,
        ...(method === 'POST' ? { 'x-studio': '1' } : {}),
        ...(o.json !== undefined ? { 'content-type': 'application/json' } : {}),
        ...(o.raw ? { 'content-type': 'image/png' } : {}),
        ...(body ? { 'content-length': String(body.length) } : {}),
        ...(o.headers ?? {}),
      };
      return new Promise<Reply>((resolve, reject) => {
        const r = http.request({ host: '127.0.0.1', port, method, path: p, headers, agent: false }, (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (c: Buffer) => chunks.push(c));
          res.on('end', () => {
            const b = Buffer.concat(chunks);
            replies.push(`${JSON.stringify(res.headers)}\n${b.toString('latin1')}`);
            let json: unknown;
            try { json = JSON.parse(b.toString('utf8')); } catch { json = undefined; }
            resolve({ status: res.statusCode ?? 0, headers: res.headers, body: b, json });
          });
        });
        r.on('error', reject);
        if (body) r.write(body);
        r.end();
      });
    },
    async stop() {
      if (child.exitCode !== null) return;
      const exited = new Promise<void>((r) => child.on('exit', () => r()));
      child.kill('SIGTERM');
      const t = setTimeout(() => { try { process.kill(-child.pid!, 'SIGKILL'); } catch { /* gone */ } }, 15_000);
      await exited;
      clearTimeout(t);
      try { process.kill(-child.pid!, 'SIGKILL'); } catch { /* the group is gone */ }
    },
  };
  return studio;
}

/** Polls the project until it is no longer queued or running. */
export async function settle(s: Studio, projectId: string, timeoutMs = 180_000): Promise<any> {
  const until = Date.now() + timeoutMs;
  for (;;) {
    const r = await s.req('GET', `/api/projects/${projectId}`);
    if (r.status !== 200) throw new Error(`project read failed: ${r.status} ${r.body.toString()}`);
    if (!['queued', 'running'].includes(r.json.state.status)) return r.json;
    if (Date.now() > until) throw new Error(`the project did not settle: ${JSON.stringify(r.json.state)}\n${s.output().slice(-3000)}`);
    await new Promise((res) => setTimeout(res, 300));
  }
}
