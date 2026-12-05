// The Agent SDK's program (one per running turn) ends when the worker ends, however it ends (docs/verification/
// web-and-fixes-2026-12-05.md, W2 new fault 2: after a SIGKILL of the worker the program kept running, about 210 MB,
// for minutes). The same idea as lib/host's lease for its containers:
//
//   - The program is started by this process (lib/runner passes `spawnClaudeCodeProcess` to the SDK), exactly as the
//     SDK starts it (the same command, arguments, folder, environment and pipes), plus one name in its environment:
//     VIRALFARM_AGENT_OWNER=<host>/<worker pid>/<worker start time>.
//   - Beside it a small watcher runs (`node -e`, detached in its own process group, no environment but PATH): its
//     standard input is a pipe from the worker that is never written. When the worker ends, SIGKILL included, the pipe
//     closes, the watcher reads its end and kills the program (if it is still the same process: its start time is
//     checked), then ends. It also ends by itself once the program has ended.
//   - At start, the worker sweeps what an earlier worker on this machine left: every process of this user whose
//     environment names an owner that is no longer running is killed (sweepLeftovers). That covers a watcher killed
//     together with its worker (`kill -9` of the whole group, an out-of-memory kill of both).
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import type { SpawnOptions, SpawnedProcess } from '@anthropic-ai/claude-agent-sdk';

export const OWNER_ENV = 'VIRALFARM_AGENT_OWNER';

/** A process's start time in clock ticks since boot (/proc/<pid>/stat, field 22), or null when it is not running. */
export function processStart(pid: number): string | null {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    return stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19] ?? null;
  } catch {
    return null;
  }
}

/** This process as an owner: <host>/<pid>/<start time>. A pid reused by another process has another start time. */
export function ownerId(pid = process.pid): string {
  return `${os.hostname().replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 64)}/${pid}/${processStart(pid) ?? '0'}`;
}

/** True when the owner named is a process of this machine that is no longer running. */
export function ownerGone(owner: string): boolean {
  const m = /^([^/]+)\/(\d+)\/(\d+)$/.exec(owner);
  if (!m || m[1] !== ownerId().split('/')[0]) return false;
  return processStart(Number(m[2])) !== m[3];
}

// The watcher: argv[1] the program's pid, argv[2] its start time. Ends the program when its input ends (the worker
// is gone), and itself once the program is gone. No module of ours is loaded; nothing secret is in its environment.
const WATCHER = `
const fs = require('fs');
const pid = Number(process.argv[1]); const start = process.argv[2];
const same = () => { try { const s = fs.readFileSync('/proc/' + pid + '/stat', 'utf8'); return s.slice(s.lastIndexOf(')') + 2).split(' ')[19] === start; } catch { return false; } };
const end = () => { if (same()) { try { process.kill(pid, 'SIGKILL'); } catch {} } process.exit(0); };
process.stdin.on('end', end); process.stdin.on('close', end); process.stdin.on('error', end); process.stdin.resume();
setInterval(() => { if (!same()) process.exit(0); }, 1000);
`;

/**
 * Starts the Agent SDK's program as the SDK would (spawn with three pipes), tagged with this worker as its owner, and its
 * watcher. Given to lib/runner's createSdkRunner as `spawnClaudeCodeProcess`.
 */
export function spawnWithLifeline(options: SpawnOptions): SpawnedProcess {
  const child = spawn(options.command, options.args, {
    cwd: options.cwd,
    env: { ...options.env, [OWNER_ENV]: ownerId() },
    stdio: ['pipe', 'pipe', 'pipe'],
    signal: options.signal,
    windowsHide: true,
  });
  if (child.pid !== undefined) {
    const start = processStart(child.pid);
    if (start !== null) startWatcher(child, start);
  }
  return child;
}

function startWatcher(child: ChildProcess, start: string): void {
  const watcher = spawn(process.execPath, ['-e', WATCHER, String(child.pid), start], {
    detached: true,
    stdio: ['pipe', 'ignore', 'ignore'],
    env: { PATH: process.env.PATH ?? '' },
  });
  watcher.on('error', () => {});
  // Neither end keeps the worker alive; the pipe is never written.
  watcher.unref();
  (watcher.stdin as unknown as { unref?: () => void } | null)?.unref?.();
  watcher.stdin?.on('error', () => {});
  child.once('exit', () => { try { watcher.kill('SIGKILL'); } catch { /* gone */ } });
}

/**
 * Kills what an earlier worker on this machine left running: every process of this user whose environment names, in
 * OWNER_ENV, an owner that is no longer running. Returns their pids. Linux only (/proc); elsewhere nothing is done.
 */
export function sweepLeftovers(): number[] {
  let pids: string[];
  try {
    pids = fs.readdirSync('/proc').filter((d) => /^\d+$/.test(d));
  } catch {
    return [];
  }
  const killed: number[] = [];
  const uid = process.getuid?.();
  for (const d of pids) {
    const pid = Number(d);
    if (pid === process.pid) continue;
    try {
      if (uid !== undefined && fs.statSync(`/proc/${d}`).uid !== uid) continue;
      const env = fs.readFileSync(`/proc/${d}/environ`, 'utf8');
      const m = new RegExp(`(?:^|\\0)${OWNER_ENV}=([^\\0]+)`).exec(env);
      if (!m || !ownerGone(m[1])) continue;
      process.kill(pid, 'SIGKILL');
      killed.push(pid);
    } catch {
      /* gone, or not ours to read */
    }
  }
  return killed;
}
