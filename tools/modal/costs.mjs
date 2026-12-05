// Modal's own cost of our containers, for a period, set beside OUR record of each (REQ-TECH-80: "the cost the provider
// reports for each container can be set beside what was charged for it"; REQ-TECH-78). Reads only; starts nothing.
//
//   tools/modal-probe/with-modal-env.sh node tools/modal/costs.mjs --since 2026-12-05T04:00Z [--until <ISO>] \
//       [--records <file.json>] [--usage-log tmp/modal-adapter/usage.jsonl] [--json]
//
// Our record: the rows of `container_runs` (supabase/migrations/20261205080100_container_runs.sql) with host `modal`,
// one per container: its Sandbox id, kind, creator, project, start and end, what it asked for, the price per second
// used, its blocks and what was charged for it (micro-dollars and credits). Read from either
//   --records <file>   a JSON array of those rows (e.g. `select * from container_runs where host = 'modal'` exported), or
//   DATABASE_URL       the database itself (only if set: with-modal-env.sh passes nothing but Modal's token, so add it
//                      yourself for a database that holds no secret, or export the rows to a file first).
// Modal's figure, per Sandbox: the control plane's `SandboxGetStats` (an internal-looking call of Modal's npm package,
// `cpClient`; 0.x, may change): "estimated compute cost in USD at the workspace's current plan rates, without
// reservation discounts or network egress", by resource. And per tag group: `app.sandboxes.stats({ since, until,
// groupByTags })` (whole UTC hours, at most 7 days). Neither counts network egress or credits (the workspace's
// `modal billing summary` does). Modal says billing data may arrive minutes late: read again later for a complete figure.
// The usage log (MODAL_USAGE_LOG, lib/host/modal.ts) is still read for containers that have no row (older runs).
//
// Printed per Sandbox: our life (requested to ended), our charge (USD and credits, blocks x block), Modal's cost, and
// the difference (ours minus Modal's). What is NOT charged by us and so not in "ours": egress, storage (open decision).
import fs from 'node:fs';
import { ModalClient, NotFoundError } from 'modal';

const argv = process.argv.slice(2);
const opt = (k) => { const i = argv.indexOf(`--${k}`); return i >= 0 ? argv[i + 1] : undefined; };
const hour = (s) => { const d = new Date(s); if (Number.isNaN(+d)) { console.error(`not a time: ${s}`); process.exit(2); } d.setUTCMinutes(0, 0, 0); return d; };
if (!opt('since')) { console.error('usage: costs.mjs --since <ISO time> [--until <ISO time>] [--records <file.json>] [--usage-log <file>] [--json]'); process.exit(2); }
const sinceExact = new Date(opt('since'));
const since = hour(opt('since'));
const untilExact = opt('until') ? new Date(opt('until')) : null;
const until = opt('until') ? hour(opt('until')) : undefined;
const appName = process.env.MODAL_APP || 'viralfarm-jobs';

/** Our records of Modal containers in the period. */
async function ourRecords() {
  let rows = [];
  if (opt('records')) rows = JSON.parse(fs.readFileSync(opt('records'), 'utf8'));
  else if (process.env.DATABASE_URL) {
    const { default: pg } = await import('pg');
    const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
    c.on('error', () => {}); // a connection that fails mid-use fails its statement; it never ends the process
    await c.connect();
    try {
      rows = (await c.query(`select * from public.container_runs where host = 'modal' and started_at >= $1 and ($2::timestamptz is null or started_at < $2) order by started_at`, [sinceExact, untilExact])).rows;
    } finally { await c.end(); }
  }
  return rows.filter((r) => r.host === 'modal' && Date.parse(r.started_at) >= +sinceExact && (!untilExact || Date.parse(r.started_at) < +untilExact));
}

const modal = new ModalClient();
const out = { app: appName, since: since.toISOString(), until: until?.toISOString() ?? null, byJob: [], bySandbox: [] };
const statsOf = async (sandboxId) => {
  try {
    const r = await modal.cpClient.sandboxGetStats({ sandboxId });
    return { cost: r.cost ?? null, byResource: { ...(r.costByResource ?? {}) }, billedCpuCoreSeconds: r.billedCpuCoreSeconds, billedMemoryGibSeconds: r.billedMemoryGibSeconds };
  } catch (e) { return { error: String(e?.message ?? e).slice(0, 120) }; }
};
try {
  let app = null;
  try { app = await modal.apps.fromName(appName); } catch (e) { if (!(e instanceof NotFoundError)) throw e; }
  if (app) {
    for await (const g of app.sandboxes.stats({ since, ...(until ? { until } : {}), groupByTags: ['vf_job', 'vf_stage'] })) out.byJob.push({ job: g.tags.vf_job, stage: g.tags.vf_stage, cost: g.cost, byResource: g.costByResource });
  }
  const seen = new Set();
  for (const r of await ourRecords()) {
    seen.add(r.host_id);
    const life = r.ended_at ? (Date.parse(r.ended_at) - Date.parse(r.requested_at)) / 1000 : null;
    const ours = r.charged_usd_micros === null || r.charged_usd_micros === undefined ? null : Number(r.charged_usd_micros) / 1e6;
    const m = await statsOf(r.host_id);
    out.bySandbox.push({
      sandbox: r.host_id, source: 'container_runs', kind: r.kind, container: r.id, creator: r.creator_id, project: r.project_id, gpu: r.gpu, cpu: Number(r.cpus), memoryMiB: r.memory_mib,
      seconds: life === null ? null : Math.round(life * 10) / 10, ended: r.ended, stoppedByHost: r.stopped_by_host, blocks: r.blocks, blockUsd: Number(r.block_usd_micros) / 1e6,
      oursUsd: ours, oursCredits: r.charged_micro_credits === null || r.charged_micro_credits === undefined ? null : Number(r.charged_micro_credits) / 1e6,
      modal: m, differenceUsd: ours !== null && m.cost !== undefined && m.cost !== null ? Math.round((ours - Number(m.cost)) * 1e6) / 1e6 : null,
    });
  }
  const log = opt('usage-log');
  if (log && fs.existsSync(log)) {
    for (const line of fs.readFileSync(log, 'utf8').split('\n').filter(Boolean)) {
      const u = JSON.parse(line);
      if (seen.has(u.sandboxId)) continue;
      const t0 = Date.parse(u.requestedAt), t1 = Date.parse(u.endedAt ?? u.startedAt);
      if (t1 < +since || (until && t0 >= +until)) continue;
      out.bySandbox.push({ sandbox: u.sandboxId, source: 'usage-log (no record: nothing charged was recorded)', kind: u.stage, gpu: u.gpu, cpu: u.cpu, memoryMiB: u.memoryMiB, seconds: Math.round(((t1 - t0) / 1000) * 10) / 10, ended: u.ended, oursUsd: null, modal: await statsOf(u.sandboxId), differenceUsd: null });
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
  console.log('\nBy Sandbox: our record (charged) beside Modal\'s SandboxGetStats:');
  let a = 0, b = 0;
  for (const s of out.bySandbox) {
    a += Number(s.modal?.cost ?? 0); b += s.oursUsd ?? 0;
    console.log(`  ${s.sandbox} ${String(s.kind).padEnd(8)} ${String(s.gpu ?? '-').padEnd(3)} ${String(s.cpu).padStart(5)} cpu ${String(s.memoryMiB).padStart(6)} MiB ${String(s.seconds ?? '?').padStart(7)} s  ours $${s.oursUsd === null ? '(none)' : s.oursUsd.toFixed(6)}${s.blocks !== undefined && s.blocks !== null ? ` (${s.blocks} x $${s.blockUsd})` : ''}  Modal $${s.modal?.cost ?? s.modal?.error ?? '?'}  ours - Modal ${s.differenceUsd === null ? '?' : `$${s.differenceUsd.toFixed(6)}`}`);
  }
  console.log(`  total ours $${b.toFixed(6)}, Modal $${a.toFixed(6)}`);
}
