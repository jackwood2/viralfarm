// A lock per graphics card that holds across every process on the machine (B2 fault 2 of
// docs/verification/web-and-fixes-2026-12-05.md: two worker processes on one machine each gave the same card to a
// render, and the watchdog then killed one job for the other's film). lib/render takes the lock of the card a render
// uses before the render's block clock starts, so a render in a second process WAITS (unpaid) for the first to end.
//
// How: one `flock -x -o <file> cat` child process per card held. The kernel's flock lock belongs to that child, so it
// is released when the child ends, however it ends: when the holder releases (closes the child's standard input, and
// kills it), and when the holder's process dies in any way, because the child's standard input is a pipe from the
// holder and `cat` then reads its end. Nothing can be left locked by a crashed holder, and no stale lock file needs
// clearing. Waiting is the kernel's (no polling); the order between processes is not guaranteed (within one process
// lib/render's slots keep the order).
//
// Needs util-linux's `flock` (every Linux distribution); without it the lock cannot be taken and the render is refused
// (it fails closed). Only for a host whose containers share the machine's cards (local Docker); a host that gives each
// container its own card (Modal) needs none.
//
// Settings: RENDER_CARD_LOCK_DIR, the folder of the lock files (default `<the system's temporary folder>/viralfarm-card-locks`;
// every worker process on the machine must use the same folder, so a service with a private temporary folder must set it).
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export class CardLockError extends Error {
  constructor(readonly reason: 'timeout' | 'aborted' | 'unavailable', message: string) { super(message); this.name = 'CardLockError'; }
}

/** The folder of the lock files: RENDER_CARD_LOCK_DIR, or one under the system's temporary folder. */
export function cardLockDir(env: Record<string, string | undefined> = process.env): string {
  const d = (env.RENDER_CARD_LOCK_DIR ?? '').trim();
  if (d && (!path.isAbsolute(d) || d.includes('\0'))) throw new CardLockError('unavailable', `RENDER_CARD_LOCK_DIR must be an absolute folder path, not ${JSON.stringify(d)}`);
  return d || path.join(os.tmpdir(), 'viralfarm-card-locks');
}

/** One card's lock, held by a `flock` child process until released or until this process ends. */
function lockOne(dir: string, device: string, deadline: number, signal?: AbortSignal): Promise<() => void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(new CardLockError('aborted', 'the turn was stopped before the graphics card was free')); return; }
    try { fs.mkdirSync(dir, { recursive: true, mode: 0o700 }); } catch (e) {
      reject(new CardLockError('unavailable', `the card lock folder ${dir} cannot be made: ${(e as Error).message}`)); return;
    }
    const file = path.join(dir, `card-${device}.lock`);
    // -o: the lock is held by flock itself, not passed to `cat`, so killing flock frees it at once
    const p = spawn('flock', ['-x', '-o', file, 'cat'], { stdio: ['pipe', 'pipe', 'pipe'] });
    let settled = false;
    let said = '';
    const end = () => { try { p.stdin?.end(); } catch { /* gone */ } try { p.kill('SIGKILL'); } catch { /* gone */ } };
    const finish = () => { settled = true; clearTimeout(timer); signal?.removeEventListener('abort', onAbort); };
    const fail = (e: CardLockError) => { if (settled) return; finish(); end(); reject(e); };
    const timer = setTimeout(() => fail(new CardLockError('timeout', `graphics card ${device} did not come free in time (another process on this machine renders on it)`)), Math.max(0, deadline - Date.now()));
    timer.unref?.();
    const onAbort = () => fail(new CardLockError('aborted', 'the turn was stopped while the render waited for a free graphics card'));
    signal?.addEventListener('abort', onAbort, { once: true });
    p.on('error', (e) => fail(new CardLockError('unavailable', `the card lock could not be taken (flock): ${e.message}`)));
    p.stderr!.on('data', (b: Buffer) => { said += b.toString(); });
    p.on('exit', (code) => fail(new CardLockError('unavailable', `the card lock ended before it was held (flock exit ${code}): ${said.trim().slice(0, 200)}`)));
    p.stdin!.on('error', () => undefined);
    // flock runs `cat` only once it holds the lock; `cat` echoes this line back: the lock is held
    p.stdout!.on('data', (b: Buffer) => {
      if (settled || !b.toString().includes('held')) return;
      finish();
      p.removeAllListeners('exit');
      let released = false;
      resolve(() => { if (released) return; released = true; end(); });
    });
    p.stdin!.write('held\n');
  });
}

/**
 * Takes the lock of each card in `devices` (indexes), in index order (the same order in every process, so two holders
 * never wait on each other), waiting at most `maxWaitMs` in all and until `signal` aborts. Resolves to the release (safe
 * twice). Rejects with CardLockError: `timeout`, `aborted`, or `unavailable` (no `flock`, the folder cannot be made).
 */
export async function lockCards(devices: readonly string[], o: { maxWaitMs: number; signal?: AbortSignal; env?: Record<string, string | undefined> }): Promise<() => void> {
  const dir = cardLockDir(o.env);
  const list = [...new Set(devices)].sort((a, b) => Number(a) - Number(b));
  for (const d of list) if (!/^\d{1,2}$/.test(d)) throw new CardLockError('unavailable', `a card is named by its index, not ${JSON.stringify(d)}`);
  const deadline = Date.now() + Math.max(0, o.maxWaitMs);
  const held: (() => void)[] = [];
  try {
    for (const d of list) held.push(await lockOne(dir, d, deadline, o.signal));
  } catch (e) {
    for (const r of held.reverse()) r();
    throw e;
  }
  let released = false;
  return () => { if (released) return; released = true; for (const r of [...held].reverse()) r(); };
}
