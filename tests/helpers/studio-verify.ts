// Verifier's helper for tests/studio-verify-*.spec.ts: starts tools/studio/server.ts from a chosen file (the repository's,
// or a copy under tmp/ for mutation testing and for the real-mode attacks while the real mode cannot start), with the
// same raw client as tests/helpers/studio-server.ts.
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import type { Reply, Studio } from './studio-server';

export const ROOT = fileURLToPath(new URL('../..', import.meta.url));

/** The server under test: STUDIO_VERIFY_SERVER (a mutant's copy), else the repository's. */
export const SERVER = process.env.STUDIO_VERIFY_SERVER || path.join(ROOT, 'tools', 'studio', 'server.ts');

const START_FAULT = '  for (const n of SECRET_NAMES) delete process.env[n];\n\n  const required = dry ? [...ALWAYS] : [...ALWAYS, ...REAL_ONLY];\n  const missing = required.filter((n) => !source[n]?.trim());\n  if (missing.length) {\n    throw new StudioConfigError(`refusing to start: these settings are not set (see tools/studio/README.md): ${missing.join(\', \')}`);\n  }\n';

/**
 * The studio as it would be with its real-mode start fault (FAULT in tests/studio-verify-real.spec.ts) mended, and
 * nothing else changed: tools/studio copied under tmp/vprr-studio/, the keys deleted from process.env AFTER the check for
 * missing settings instead of before it. If the fault is no longer in the server under test, that server is used as is.
 */
export function realModeServer(): { server: string; patched: boolean } {
  const studioDir = path.dirname(SERVER);
  const cfg = fs.readFileSync(path.join(studioDir, 'config.ts'), 'utf8');
  if (!cfg.includes(START_FAULT)) return { server: SERVER, patched: false };
  const base = path.join(ROOT, 'tmp', 'vprr-studio', `realstart-${process.pid}`);
  fs.rmSync(base, { recursive: true, force: true });
  fs.mkdirSync(path.join(base, 'tools'), { recursive: true });
  fs.cpSync(studioDir, path.join(base, 'tools', 'studio'), { recursive: true });
  for (const d of ['lib', 'tests', 'node_modules', 'supabase', 'engine', 'worker', 'package.json', 'tsconfig.json']) {
    fs.symlinkSync(path.join(ROOT, d), path.join(base, d));
  }
  const mended = cfg.replace(START_FAULT, START_FAULT.replace('  for (const n of SECRET_NAMES) delete process.env[n];\n\n', '') + '  for (const n of SECRET_NAMES) delete process.env[n];\n');
  fs.writeFileSync(path.join(base, 'tools', 'studio', 'config.ts'), mended);
  return { server: path.join(base, 'tools', 'studio', 'server.ts'), patched: true };
}

export function runToExitAt(server: string, args: string[], env: Record<string, string>, timeoutMs = 60_000): Promise<{ code: number | null; output: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--import', 'tsx', server, ...args], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (out += d));
    const t = setTimeout(() => { child.kill('SIGKILL'); reject(new Error(`did not exit: ${out.slice(-2000)}`)); }, timeoutMs);
    child.on('exit', (code) => { clearTimeout(t); resolve({ code, output: out }); });
  });
}

export async function startStudioAt(server: string, env: Record<string, string>, args: string[] = ['--dry', '--port', '0']): Promise<Studio> {
  const child = spawn(process.execPath, ['--import', 'tsx', server, ...args], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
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
      if (child.exitCode !== null || child.signalCode !== null) return;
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
