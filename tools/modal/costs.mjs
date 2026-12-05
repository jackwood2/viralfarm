// Modal's own cost of our containers, for a period, set beside what each container asked for (REQ-TECH-80: "the cost the
// provider reports for each container can be set beside what was charged for it"). Reads only; starts nothing.
//
//   tools/modal-probe/with-modal-env.sh node tools/modal/costs.mjs --since 2026-12-05T04:00Z [--until <ISO>] \
//       [--usage-log tmp/modal-adapter/usage.jsonl] [--json]
//
// What Modal offers on the Starter plan (measured 2026-12-05; the billing-report API is for Team and above,
// docs/evidence/provider-costs.md §3.3):
//   1. per tag group: `app.sandboxes.stats({ since, until, groupByTags })` (whole UTC hours, at most 7 days): the cost of
//      every Sandbox of the app grouped by our tags vf_job and vf_stage, by resource (CPU, Memory, the card);
//   2. per Sandbox: the control plane's `SandboxGetStats` (an internal-looking call of Modal's npm package, `cpClient`;
//      0.x, may change): "estimated compute cost in USD at the workspace's current plan rates, without reservation
//      discounts or network egress", and the billed core- and GiB-seconds.
//   Neither counts network egress (the workspace's `modal billing summary` does) or credits.
// The usage log (MODAL_USAGE_LOG, one JSON line per container written by lib/host/modal.ts) gives each container's job,
// stage, request and lifetime; with it, each Sandbox's own figure is printed beside its record and a figure computed
// here at Modal's published rates (GPU Sandbox: list CPU and memory rates, as billed on 2026-12-04 and 05; processor-
// only Sandbox: the 3x Sandbox rates).
import fs from 'node:fs';
import { ModalClient, NotFoundError } from 'modal';

const argv = process.argv.slice(2);
const opt = (k) => { const i = argv.indexOf(`--${k}`); return i >= 0 ? argv[i + 1] : undefined; };
const hour = (s) => { const d = new Date(s); if (Number.isNaN(+d)) { console.error(`not a time: ${s}`); process.exit(2); } d.setUTCMinutes(0, 0, 0); return d; };
if (!opt('since')) { console.error('usage: costs.mjs --since <ISO time> [--until <ISO time>] [--usage-log <file>] [--json]'); process.exit(2); }
const since = hour(opt('since'));
const until = opt('until') ? hour(opt('until')) : undefined;
const appName = process.env.MODAL_APP || 'viralfarm-jobs';
// Modal's published rates (docs/research/modal-probe-2026-12-04.md §1), USD per second
const RATE = { gpu: { T4: 0.000150, L4: 0.000206, A10: 0.000275 }, cpuList: 0.0000131, memList: 0.00000222, cpuSandbox: 0.00003942, memSandbox: 0.00000667 };

const modal = new ModalClient();
const out = { app: appName, since: since.toISOString(), until: until?.toISOString() ?? null, byJob: [], bySandbox: [] };
try {
  let app = null;
  try { app = await modal.apps.fromName(appName); } catch (e) { if (!(e instanceof NotFoundError)) throw e; }
  if (app) {
    for await (const g of app.sandboxes.stats({ since, ...(until ? { until } : {}), groupByTags: ['vf_job', 'vf_stage'] })) out.byJob.push({ job: g.tags.vf_job, stage: g.tags.vf_stage, cost: g.cost, byResource: g.costByResource });
  }
  const log = opt('usage-log');
  if (log && fs.existsSync(log)) {
    for (const line of fs.readFileSync(log, 'utf8').split('\n').filter(Boolean)) {
      const u = JSON.parse(line);
      const t0 = Date.parse(u.requestedAt), t1 = Date.parse(u.endedAt ?? u.startedAt);
      if (t1 < +since || (until && t0 >= +until)) continue;
      const seconds = (t1 - t0) / 1000;
      const gpu = u.gpu ? RATE.gpu[u.gpu] ?? null : 0;
      const perSecond = gpu === null ? null : gpu + u.cpu * (u.gpu ? RATE.cpuList : RATE.cpuSandbox) + (u.memoryMiB / 1024) * (u.gpu ? RATE.memList : RATE.memSandbox);
      let modalFigure = null;
      try {
        const r = await modal.cpClient.sandboxGetStats({ sandboxId: u.sandboxId });
        modalFigure = { cost: r.cost ?? null, byResource: { ...(r.costByResource ?? {}) }, billedCpuCoreSeconds: r.billedCpuCoreSeconds, billedMemoryGibSeconds: r.billedMemoryGibSeconds, durationHours: r.durationHours };
      } catch (e) { modalFigure = { error: String(e?.message ?? e).slice(0, 120) }; }
      out.bySandbox.push({ sandbox: u.sandboxId, job: u.jobId, stage: u.stage, gpu: u.gpu, cpu: u.cpu, memoryMiB: u.memoryMiB, seconds: Math.round(seconds * 10) / 10, ended: u.ended, computedUsd: perSecond === null ? null : Math.round(seconds * perSecond * 1e6) / 1e6, modal: modalFigure });
    }
  }
} finally { modal.close(); }

if (argv.includes('--json')) { console.log(JSON.stringify(out, null, 2)); process.exit(0); }
console.log(`Modal's figures for app ${appName}, ${out.since} to ${out.until ?? 'now'}`);
console.log('\nBy job and stage (app.sandboxes.stats, grouped by our tags):');
let sum = 0;
for (const g of out.byJob) { sum += Number(g.cost); console.log(`  ${String(g.job).padEnd(40)} ${String(g.stage).padEnd(10)} $${Number(g.cost).toFixed(5)}  ${JSON.stringify(g.byResource)}`); }
console.log(`  total $${sum.toFixed(5)}`);
if (out.bySandbox.length) {
  console.log('\nBy Sandbox (the usage log; Modal\'s SandboxGetStats beside our record and a figure at the published rates):');
  let a = 0, b = 0;
  for (const s of out.bySandbox) {
    a += Number(s.modal?.cost ?? 0); b += s.computedUsd ?? 0;
    console.log(`  ${s.sandbox} ${String(s.job).padEnd(34)} ${String(s.gpu ?? '-').padEnd(3)} ${String(s.cpu).padStart(5)} cpu ${String(s.memoryMiB).padStart(6)} MiB ${String(s.seconds).padStart(7)} s  computed $${(s.computedUsd ?? 0).toFixed(5)}  Modal $${s.modal?.cost ?? s.modal?.error ?? '?'}`);
  }
  console.log(`  total computed $${b.toFixed(5)}, Modal $${a.toFixed(5)}`);
}
