// What the suite itself may have left on the machine, across every run: processes carrying a chaos run's name in their
// environment (CHAOS_RUN=vfchaos-...) and containers named with the suite's prefix. Used by the last test of
// tests/req-tech-93.spec.ts.
import fs from 'node:fs';
import { execFile } from 'node:child_process';
import { PREFIX, startedRuns } from './stack';

/** Processes of the runs this process started (CHAOS_RUN=<run id>). */
export function suiteProcessesAll(runs: string[] = startedRuns): string[] {
  const out: string[] = [];
  const uid = process.getuid?.();
  for (const d of fs.readdirSync('/proc')) {
    if (!/^\d+$/.test(d) || Number(d) === process.pid) continue;
    try {
      if (uid !== undefined && fs.statSync(`/proc/${d}`).uid !== uid) continue;
      const env = fs.readFileSync(`/proc/${d}/environ`, 'utf8');
      const m = /(?:^|\0)CHAOS_RUN=([^\0]+)/.exec(env);
      if (m && m[1].startsWith(`${PREFIX}-`) && runs.includes(m[1])) out.push(`${d} ${fs.readFileSync(`/proc/${d}/cmdline`, 'utf8').split('\0').join(' ').slice(0, 100)}`);
    } catch { /* gone */ }
  }
  return out;
}

/** Containers of the runs this process started (named `vfchaos-<last 6 of the run id>-...`). */
export function runContainersAll(runs: string[] = startedRuns): Promise<string[]> {
  return new Promise((resolve) => execFile('docker', ['ps', '-a', '--format', '{{.Names}}', '--filter', `name=${PREFIX}-`], { timeout: 30_000 }, (_e, out) => resolve(String(out ?? '').split('\n').map((s) => s.trim()).filter((n) => n && runs.some((r) => n.startsWith(`${PREFIX}-${r.slice(-6)}-`))))));
}
