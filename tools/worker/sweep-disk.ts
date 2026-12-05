// Chaos finding 4: a turn that crashed (its worker killed) left its workspace (WORKER_DATA_DIR/work/<project>/<turn>/)
// and the Agent SDK program's scratch folder (WORKER_DATA_DIR/scratch/viralfarm-turn-*, and the screening service's
// scratch/screen-*) on the worker's disk for ever: the restarted worker did not clean them. This sweep runs at the
// worker's start and every WORKER_DISK_SWEEP_SECONDS (default 60, a placeholder), and removes what no live turn holds:
//
//   work/<project>/<turn>/  removed when the turn has ended (project_turns.ended_at), or was this machine's worker
//                           whose process is gone (worker-<host>-<pid>, that pid not running), or its project's lease has
//                           run out or is held by another turn's claim; or when no turn of that id exists and the folder
//                           is older than minAgeMs. KEPT while the turn is open and its worker alive (this process
//                           included): never a live one, by the lease and the process.
//   scratch/<entry>          removed when no running process on this machine uses it as its HOME (the Agent SDK program
//                           of a turn runs with HOME = its scratch folder) and it is older than minAgeMs (a folder the
//                           runner has just made, before its program starts, is not touched). At the worker's start
//                           minAgeMs is 0: no turn of this process exists yet.
// One worker per WORKER_DATA_DIR (as tools/worker/README.md says): a second worker on the same folder could lose a
// scratch folder made less than minAgeMs before its program started.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type pg from 'pg';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface DiskSweepOptions {
  pool: pg.Pool;
  dataDir: string;
  /** Folders younger than this are kept unless known dead (default 60,000 ms; 0 at the worker's start). */
  minAgeMs?: number;
  log?: (e: Record<string, unknown>) => void;
}

/** The pid of a worker id `worker-<host>-<pid>` of THIS machine, or null (another machine, or another form). */
function localPid(workerId: string): number | null {
  const prefix = `worker-${os.hostname()}-`;
  if (!workerId.startsWith(prefix)) return null;
  const n = Number(workerId.slice(prefix.length));
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

function running(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === 'EPERM'; }
}

/** The HOME of every running process of this machine that we can read (Linux /proc), resolved. */
function homesInUse(): Set<string> {
  const out = new Set<string>();
  let pids: string[] = [];
  try { pids = fs.readdirSync('/proc').filter((d) => /^\d+$/.test(d)); } catch { return out; }
  for (const pid of pids) {
    try {
      const env = fs.readFileSync(`/proc/${pid}/environ`, 'utf8');
      const m = /(?:^|\0)HOME=([^\0]*)/.exec(env);
      if (m) out.add(path.resolve(m[1]));
    } catch { /* gone, or not ours to read */ }
  }
  return out;
}

const ageMs = (p: string) => { try { return Date.now() - fs.statSync(p).mtimeMs; } catch { return 0; } };

export async function sweepWorkerDisk(o: DiskSweepOptions): Promise<{ removed: string[]; kept: number }> {
  const minAge = o.minAgeMs ?? 60_000;
  const removed: string[] = [];
  let kept = 0;
  const rm = (p: string, why: string) => {
    try { fs.rmSync(p, { recursive: true, force: true, maxRetries: 2 }); removed.push(path.relative(o.dataDir, p)); o.log?.({ event: 'disk.removed', path: path.relative(o.dataDir, p), why }); } catch (e) {
      o.log?.({ event: 'disk.remove_failed', path: path.relative(o.dataDir, p), error: String((e as Error)?.message ?? e).slice(0, 200) });
    }
  };

  // Workspaces
  const work = path.join(o.dataDir, 'work');
  const turns: { dir: string; projectId: string; turnId: string }[] = [];
  for (const p of fs.existsSync(work) ? fs.readdirSync(work) : []) {
    const pdir = path.join(work, p);
    if (!UUID.test(p)) continue;
    for (const t of fs.existsSync(pdir) && fs.statSync(pdir).isDirectory() ? fs.readdirSync(pdir) : []) if (UUID.test(t)) turns.push({ dir: path.join(pdir, t), projectId: p, turnId: t });
  }
  if (turns.length) {
    const { rows } = await o.pool.query(
      `select t.id, t.ended_at is not null as ended, t.worker, p.lease_holder, p.lease_expires_at > now() as lease_live, p.fence = t.fence as same_claim
         from public.project_turns t join public.projects p on p.id = t.project_id
        where t.id = any($1::uuid[])`,
      [turns.map((x) => x.turnId)],
    );
    const byId = new Map(rows.map((r) => [r.id as string, r]));
    for (const x of turns) {
      const r = byId.get(x.turnId);
      if (!r) { if (ageMs(x.dir) >= minAge) rm(x.dir, 'no such turn'); else kept++; continue; }
      if (r.ended) { rm(x.dir, 'the turn has ended'); continue; }
      const pid = localPid(r.worker);
      if (pid !== null && pid !== process.pid && !running(pid)) { rm(x.dir, 'its worker process is gone'); continue; }
      if (!r.lease_live || r.lease_holder !== r.worker || !r.same_claim) { rm(x.dir, 'its lease ran out or is another claim\'s'); continue; }
      kept++;
    }
    for (const p of new Set(turns.map((x) => path.join(work, x.projectId)))) {
      try { if (fs.readdirSync(p).length === 0) fs.rmdirSync(p); } catch { /* in use again, or gone */ }
    }
  }

  // Scratch folders
  const scratch = path.join(o.dataDir, 'scratch');
  const entries = fs.existsSync(scratch) ? fs.readdirSync(scratch) : [];
  if (entries.length) {
    const homes = homesInUse();
    for (const e of entries) {
      const p = path.resolve(scratch, e);
      if (!/^(viralfarm-turn-|screen-)/.test(e)) continue;
      if ([...homes].some((h) => h === p || h.startsWith(p + path.sep))) { kept++; continue; }
      if (ageMs(p) < minAge) { kept++; continue; }
      rm(p, 'no running program uses it');
    }
  }
  return { removed, kept };
}

/** WORKER_DISK_SWEEP_SECONDS: how often the sweep runs. Default 60 (a placeholder). */
export function diskSweepEveryMs(env: Record<string, string | undefined>): number {
  const raw = env.WORKER_DISK_SWEEP_SECONDS?.trim();
  if (!raw) return 60_000;
  const n = Number(raw);
  if (!/^\d+$/.test(raw) || n < 5 || n > 86_400) throw new Error('WORKER_DISK_SWEEP_SECONDS must be a whole number from 5 to 86400');
  return n * 1000;
}
