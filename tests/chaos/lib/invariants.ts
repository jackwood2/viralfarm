// The checks that run after EVERY scenario, written once (REQ-TECH-93's "After each"). Each returns violations (plain
// sentences); an empty list is a pass. What each check cannot see is listed in tests/chaos/README.md.
//
// Stated times (the "within a stated time" of the requirement), all from the stack's test settings:
//   STUCK_MS        a project in `queued` or `running` with no progress (no turn started or ended, no credit entry, no
//                   session entry, no change of its row) for this long is STUCK.
//   TOLD_MS         the team must have an alert, or a health flag, for the failure within this long of its start
//                   (lease 8 s + a claim + OPEN_MODEL_CALL_ALERT_MINUTES = 1 + the 5 s sweep, with slack): 100 s.
import fs from 'node:fs';
import path from 'node:path';
import { balance } from '../../../lib/credits';
import { health, loadOpsConfig } from '../../../lib/ops';
import { ledgerTestConfig } from '../../helpers/ledger-db';
import { BUCKET, runContainers, runProcesses, VOICE_PER_CHAR, type Alert, type Stack } from './stack';
import type { Creator, ProjectRun } from './workload';

export const STUCK_MS = 90_000;
export const TOLD_MS = 100_000;

export interface CheckContext {
  stack: Stack;
  creators: Creator[];
  runs: ProjectRun[];
  faultStart: number;
  faultEnd: number;
  /** Normal time from send to video for an untouched project (from the calm calibration run). */
  normalMs: number;
  /** Alert kinds (or a predicate) that count as telling the team about this failure. Empty: any alert or health flag. */
  toldBy?: (a: Alert) => boolean;
  /** Why the team need not be told (a normal stop). */
  quiet?: string;
  /** The scenario touched every creator (a global failure): isolation does not apply. */
  everyoneTouched?: boolean;
  /** The new project started after recovery (check 6). */
  afterwards: ProjectRun | null;
  /** Health flags read during the failure that were not there before it (sampled every 10 s from its start). */
  healthNew?: { at: number; flags: string[] }[];
  /** Files in each program's TMPDIR when the stack was calm, before the scenario. */
  tmpBaseline: Map<string, Set<string>>;
}

export interface CheckResult { name: string; violations: string[]; notes: string[] }

const CHARGED = new Set(['charged', 'charged_floor', 'charged_late', 'charged_by_hand']);
const names = (a: Alert) => JSON.stringify(a.detail ?? {});

// ---------------------------------------------------------------------------------------------------
// (1) Money
// ---------------------------------------------------------------------------------------------------
export async function checkMoney(c: CheckContext): Promise<CheckResult> {
  const v: string[] = [];
  const notes: string[] = [];
  const db = c.stack.db.pool;
  const alerts = await c.stack.alerts(0);
  const creatorOfTag = new Map<string, string>();
  for (const r of c.runs.concat(c.afterwards ? [c.afterwards] : [])) creatorOfTag.set(r.tag, r.creator.creatorId);
  const projectOfTag = new Map<string, string>();
  for (const r of c.runs.concat(c.afterwards ? [c.afterwards] : [])) projectOfTag.set(r.tag, r.projectId);

  // (a) balance = grants - charges, and the creator's own view agrees.
  for (const cr of c.creators) {
    const { rows } = await db.query(`select coalesce(sum(micro_credits), 0)::text as s, count(*) filter (where kind in ('model','screening','voice','renderer') and provider_cost_usd_micros is null)::int as nocost from public.credit_entries where creator_id = $1`, [cr.creatorId]);
    const b = await balance(db, cr.creatorId, { env: c.stack.shared() });
    if (BigInt(rows[0].s) !== BigInt(b)) v.push(`${cr.tag}: balance ${b} is not the sum of the entries ${rows[0].s}`);
    if (rows[0].nocost) v.push(`${cr.tag}: ${rows[0].nocost} charges without a provider cost`);
    const view = await db.query(`select micro_credits::text as b from public.credit_balances where creator_id = $1`, [cr.creatorId]).catch(() => ({ rows: [] as { b: string }[] }));
    if (view.rows[0] && BigInt(view.rows[0].b) !== BigInt(b)) v.push(`${cr.tag}: the creator's view says ${view.rows[0].b}, the balance is ${b}`);
  }

  // (b) the model: every reply the stand-in finished is charged once; nothing charged it did not bill.
  const calls = (await db.query(`select call_id, creator_id, project_id, kind, outcome, cost_usd_micros::text as cost, entry_id, provider_request_id, opened_at, reason from public.credit_model_calls`)).rows as {
    call_id: string; creator_id: string; project_id: string; kind: string; outcome: string; cost: string | null; entry_id: string | null; provider_request_id: string | null; opened_at: Date; reason: string | null;
  }[];
  const byReq = new Map<string, typeof calls>();
  for (const k of calls) if (k.provider_request_id) byReq.set(k.provider_request_id, [...(byReq.get(k.provider_request_id) ?? []), k]);
  const billed = c.stack.model.records.filter((r) => r.billed === 'yes');
  const maybe = new Set(c.stack.model.records.filter((r) => r.billed === 'maybe').map((r) => r.requestId));
  const all = new Set(c.stack.model.records.filter((r) => r.billed !== 'no').map((r) => r.requestId));
  const unmatchedOpen = calls.filter((k) => !k.provider_request_id && !CHARGED.has(k.outcome));
  for (const r of billed) {
    const rows = byReq.get(r.requestId) ?? [];
    if (rows.length > 1) { v.push(`model reply ${r.requestId} (${r.tag}) is on ${rows.length} call records: charged more than once`); continue; }
    const k = rows[0];
    if (k && CHARGED.has(k.outcome)) { if (BigInt(k.cost ?? '0') > 0n && !k.entry_id) v.push(`model reply ${r.requestId}: settled ${k.outcome} with a cost and no entry`); continue; }
    // Billed, not charged: is it a call the team was told about (left open, or abandoned)?
    const cand = k ? [k] : unmatchedOpen.filter((x) => x.creator_id === creatorOfTag.get(r.tag ?? '') && Math.abs(x.opened_at.getTime() - r.startedAt) < 15_000);
    const told = cand.some((x) => alerts.some((a) => names(a).includes(x.call_id)));
    const what = k ? `settled ${k.outcome}` : cand.length ? `its call left ${cand.map((x) => x.outcome).join('/')}` : 'no call record found';
    if (told) v.push(`model reply ${r.requestId} (${r.tag}, ${r.step}) billed by the provider and NOT charged (${what}); an alert names its call, so it is left for the team to settle by hand`);
    else v.push(`model reply ${r.requestId} (${r.tag}, ${r.step}) billed by the provider and NOT charged (${what}); no alert names it`);
  }
  for (const k of calls) {
    if (!CHARGED.has(k.outcome) || BigInt(k.cost ?? '0') === 0n) continue;
    if (!k.provider_request_id) { v.push(`call ${k.call_id} charged ${k.cost} with no provider request id`); continue; }
    if (!all.has(k.provider_request_id)) v.push(`call ${k.call_id} charged for ${k.provider_request_id}, which the provider never sent`);
    else if (maybe.has(k.provider_request_id)) notes.push(`call ${k.call_id} charged for a reply cut after it began (maybe billed)`);
  }
  const stillOpen = calls.filter((k) => k.outcome === 'open');
  for (const k of stillOpen) if (!alerts.some((a) => names(a).includes(k.call_id))) v.push(`model call ${k.call_id} is still open (never settled) and no alert names it`);

  // (c) the voice, per project: what stays charged equals what the provider billed (maybe-billed only with an alert).
  const voiceBilled = new Map<string, { yes: number; maybe: number }>();
  for (const r of c.stack.voice.records) {
    if (!r.tag) continue;
    const e = voiceBilled.get(r.tag) ?? { yes: 0, maybe: 0 };
    if (r.billed === 'yes') e.yes += r.characters * VOICE_PER_CHAR;
    if (r.billed === 'maybe') e.maybe += r.characters * VOICE_PER_CHAR;
    voiceBilled.set(r.tag, e);
  }
  for (const [tag, pid] of projectOfTag) {
    const { rows } = await db.query(`select coalesce(sum(provider_cost_usd_micros), 0)::text as cost, count(*) filter (where kind = 'voice')::int as charges from public.credit_entries where project_id = $1 and kind in ('voice', 'voice_return')`, [pid]);
    const charged = Number(rows[0].cost);
    const b = voiceBilled.get(tag) ?? { yes: 0, maybe: 0 };
    const unconfirmed = alerts.filter((a) => a.kind === 'voice_unconfirmed' && names(a).includes(pid)).length;
    if (charged < b.yes) v.push(`${tag}: voice billed ${b.yes} µ$ but only ${charged} µ$ stays charged`);
    else if (charged > b.yes + b.maybe) {
      const extra = charged - b.yes - b.maybe;
      if (unconfirmed) notes.push(`${tag}: ${extra} µ$ of voice charged with nothing billed; ${unconfirmed} voice_unconfirmed alert(s) name the project`);
      else v.push(`${tag}: voice charged ${charged} µ$, the provider billed ${b.yes} µ$ (+${b.maybe} maybe): ${extra} µ$ charged for nothing billed, and no alert names it`);
    } else if (charged > b.yes) {
      if (!unconfirmed) v.push(`${tag}: a voice request of unknown outcome is charged (${charged - b.yes} µ$) and no voice_unconfirmed alert names the project (REQ-PROD-80)`);
      else notes.push(`${tag}: a voice request of unknown outcome charged and alerted (REQ-PROD-80)`);
    }
  }

  // (d) the machines: every container's record is closed and its charges are its blocks.
  const runs = (await db.query(`select id, charge_key_prefix, kind, ended_at, blocks, block_usd_micros::text as block, block_seconds, started_at, charged_usd_micros::text as charged from public.container_runs`)).rows;
  for (const r of runs) {
    const { rows } = await db.query(`select coalesce(sum(provider_cost_usd_micros), 0)::text as cost, count(*)::int as n from public.credit_entries where idempotency_key like $1 || '%' and kind = 'renderer'`, [r.charge_key_prefix]);
    if (!r.ended_at) { v.push(`container ${r.id} (${r.kind}): its record was never closed (no end, blocks unknown); ${rows[0].n} blocks charged`); continue; }
    const expect = BigInt(r.blocks) * BigInt(r.block);
    if (BigInt(rows[0].cost) !== expect) v.push(`container ${r.id}: ${r.blocks} blocks recorded (${expect} µ$) but ${rows[0].cost} µ$ charged`);
    const ran = (r.ended_at.getTime() - r.started_at.getTime()) / 1000;
    if (ran > r.blocks * r.block_seconds + 2) v.push(`container ${r.id} ran ${ran.toFixed(1)} s on ${r.blocks} paid blocks of ${r.block_seconds} s`);
  }
  return { name: 'money', violations: v, notes };
}

// ---------------------------------------------------------------------------------------------------
// (2) Work
// ---------------------------------------------------------------------------------------------------
export interface WorkState { status: string; outcome: string | null; lastProgress: number; alerted: boolean }

export async function workStates(c: CheckContext): Promise<Map<string, WorkState>> {
  const db = c.stack.db.pool;
  const alerts = await c.stack.alerts(0);
  const out = new Map<string, WorkState>();
  for (const r of c.runs.concat(c.afterwards ? [c.afterwards] : [])) {
    const { rows } = await db.query(
      `select p.status,
              (select outcome from public.project_turns t where t.project_id = p.id order by started_at desc limit 1) as outcome,
              greatest(p.updated_at,
                       (select max(greatest(t.started_at, coalesce(t.ended_at, t.started_at), coalesce(t.last_save_at, t.started_at))) from public.project_turns t where t.project_id = p.id),
                       (select max(created_at) from public.credit_entries e where e.project_id = p.id),
                       (select max(created_at) from public.project_session_entries s where s.project_id = p.id)) as progress
         from public.projects p where p.id = $1`, [r.projectId]);
    out.set(r.projectId, { status: rows[0].status, outcome: rows[0].outcome, lastProgress: new Date(rows[0].progress).getTime(), alerted: alerts.some((a) => names(a).includes(r.projectId)) });
  }
  return out;
}

export async function checkWork(c: CheckContext): Promise<CheckResult> {
  const v: string[] = [];
  const notes: string[] = [];
  const db = c.stack.db.pool;
  const objects = c.stack.supabase.storage.objects(BUCKET);
  // Nothing saved is lost: every file a row says is kept is in the store, whole.
  const files = (await db.query(`select f.project_id, f.kind, f.storage_key, f.bytes::text as bytes, f.created_at from public.project_files f where f.deleted_at is null`)).rows;
  for (const f of files) {
    const got = objects.get(f.storage_key);
    if (got === undefined) v.push(`project ${f.project_id}: its ${f.kind} ${f.storage_key} (saved ${f.created_at.toISOString()}) is not in the store`);
    else if (String(got) !== f.bytes) v.push(`project ${f.project_id}: its ${f.kind} ${f.storage_key} is ${got} bytes in the store, ${f.bytes} recorded`);
  }
  // Every code version's files are kept.
  const versions = (await db.query(`select project_id, version, manifest from public.project_code_versions`)).rows as { project_id: string; version: number; manifest: { sha256: string; path: string }[] }[];
  for (const ver of versions) for (const m of ver.manifest) {
    const key = [...objects.keys()].find((k) => k.startsWith(`projects/${ver.project_id}/`) && k.endsWith(m.sha256));
    if (!key) v.push(`project ${ver.project_id} version ${ver.version}: ${m.path} (${m.sha256.slice(0, 12)}) is not in the store`);
  }
  // A project that had a video before the fault still has one.
  for (const r of c.runs) {
    const before = await db.query(`select count(*)::int as n from public.project_files where project_id = $1 and kind = 'video' and created_at < to_timestamp($2 / 1000.0)`, [r.projectId, c.faultStart]);
    if (before.rows[0].n) {
      const now = await db.query(`select count(*)::int as n from public.project_files where project_id = $1 and kind = 'video' and deleted_at is null`, [r.projectId]);
      if (!now.rows[0].n) v.push(`${r.tag}: had a video before the fault and has none now`);
    }
  }
  // The agent still knows what the creator asked for: no model request of a project's work came with a conversation
  // that no longer holds the creator's idea (its marker), e.g. resumed from a record with entries missing.
  const lost = new Map<string, number>();
  for (const r of c.stack.model.records) if (r.markerMissing && r.tag) lost.set(r.tag, (lost.get(r.tag) ?? 0) + 1);
  for (const [tag, n] of lost) v.push(`${tag}: ${n} model request(s) of its work came with a conversation that no longer holds the creator's idea (the agent worked without it)`);
  // Every project ended normally, or stopped as a fault with an alert naming it; none is stuck.
  const states = await workStates(c);
  for (const r of c.runs.concat(c.afterwards ? [c.afterwards] : [])) {
    const s = states.get(r.projectId)!;
    const done = s.status === 'awaiting_input' && c.stack.normalOutcomes.includes(s.outcome ?? '');
    if (done) continue;
    if (s.status === 'queued' || s.status === 'running') {
      const idle = Date.now() - s.lastProgress;
      v.push(`${r.tag}: STUCK in ${s.status} (no progress for ${(idle / 1000).toFixed(0)} s${s.alerted ? '; an alert names it, but it has not stopped' : ', and no alert names it'})`);
    } else if (s.status === 'paused_no_credits') {
      const b = await balance(db, r.creator.creatorId, { env: c.stack.shared() });
      if (b > 0) v.push(`${r.tag}: paused for credits with a balance of ${b} µcredits (the sweep should carry it on)`);
      else notes.push(`${r.tag}: paused for credits (balance ${b})`);
    } else if (s.alerted) notes.push(`${r.tag}: stopped as a fault (${s.status}, last turn ${s.outcome}) with an alert naming it`);
    else v.push(`${r.tag}: stopped (${s.status}, last turn ${s.outcome}) and no alert names it: the creator must act and the team was not told`);
  }
  return { name: 'work', violations: v, notes };
}

// ---------------------------------------------------------------------------------------------------
// (3) Leftovers
// ---------------------------------------------------------------------------------------------------
function ppid(pid: number): number | null {
  try { const s = fs.readFileSync(`/proc/${pid}/stat`, 'utf8'); return Number(s.slice(s.lastIndexOf(')') + 2).split(' ')[1]); } catch { return null; }
}

export async function checkLeftovers(c: CheckContext): Promise<CheckResult> {
  const v: string[] = [];
  const notes: string[] = [];
  const s = c.stack;
  const db = s.db.pool;
  const live = new Set(s.allPids().filter((p) => { try { process.kill(p, 0); return true; } catch { return false; } }).filter((p) => [...s.procs.values()].some((x) => x.pid === p)));
  const descends = (pid: number) => { let p: number | null = pid; for (let i = 0; i < 30 && p && p > 1; i++) { if (live.has(p)) return true; p = ppid(p); } return false; };
  for (const p of runProcesses(s.runId, s.allPids())) {
    if (live.has(p.pid) || descends(p.pid)) continue;
    if (/node -e/.test(p.cmd) && p.why === 'env') continue;
    v.push(`process ${p.pid} (${p.why}) outlived its program: ${p.cmd.slice(0, 120)}`);
  }
  const ctrs = await runContainers(s.runId);
  if (ctrs.length) v.push(`containers left: ${ctrs.join(', ')}`);
  const leases = (await db.query(`select id, status, lease_holder, lease_expires_at from public.projects where lease_token is not null and lease_expires_at < now() - interval '2 seconds'`)).rows;
  for (const l of leases) v.push(`project ${l.id}: a lease of ${l.lease_holder} expired at ${l.lease_expires_at.toISOString()} and is still held (${l.status})`);
  const slots = (await db.query(`select id, holder, granted_at, expires_at from public.render_slot_claims where expires_at < now()`)).rows;
  for (const r of slots) v.push(`render slot claim ${r.id} of ${r.holder} expired at ${r.expires_at.toISOString()} and is still there`);
  const live2 = (await db.query(`select count(*)::int as n from public.render_slot_claims`)).rows[0].n;
  if (live2) notes.push(`${live2} render slot claims exist at the end`);
  const claims = (await db.query(`select creator_id, held_until from public.payments_creator_claims where holder is not null and held_until < now()`)).rows;
  for (const r of claims) v.push(`checkout claim of creator ${r.creator_id} held until ${r.held_until.toISOString()} is still held`);
  const openTurns = (await db.query(`select t.id, t.project_id, p.status from public.project_turns t join public.projects p on p.id = t.project_id where t.ended_at is null and p.status <> 'running'`)).rows;
  for (const t of openTurns) v.push(`turn ${t.id} of project ${t.project_id} never closed (project ${t.status})`);
  // Temporary files: turn workspaces and scratch of each worker, and each program's TMPDIR, beyond the calm baseline.
  for (const w of s.workerNames) {
    for (const sub of ['work', 'scratch']) {
      const dir = path.join(s.runDir, w, sub);
      const left: string[] = [];
      const walk = (d: string, depth: number) => { for (const e of fs.existsSync(d) ? fs.readdirSync(d, { withFileTypes: true }) : []) { const p = path.join(d, e.name); if (e.isDirectory() && depth < 2) walk(p, depth + 1); else left.push(path.relative(s.runDir, p)); } };
      walk(dir, 0);
      if (left.length) v.push(`${w}/${sub}: ${left.length} temporary entries left (${left.slice(0, 4).join(', ')}${left.length > 4 ? ', ...' : ''})`);
    }
  }
  for (const name of s.procs.keys()) {
    const dir = path.join(s.runDir, 'tmp', name);
    const base = c.tmpBaseline.get(name) ?? new Set<string>();
    // tools/studio's stand-in renderer (test code, not the product) makes vf-studio-render-* folders: not counted.
    const left = (fs.existsSync(dir) ? fs.readdirSync(dir) : []).filter((f) => !base.has(f) && !f.startsWith('vf-studio-render-'));
    if (left.length) v.push(`${name}'s TMPDIR: ${left.length} temporary entries left (${left.slice(0, 4).join(', ')})`);
  }
  return { name: 'leftovers', violations: v, notes };
}

// ---------------------------------------------------------------------------------------------------
// (4) Isolation
// ---------------------------------------------------------------------------------------------------
export async function checkIsolation(c: CheckContext): Promise<CheckResult> {
  const v: string[] = [];
  const notes: string[] = [];
  if (c.everyoneTouched) return { name: 'isolation', violations: [], notes: ['every creator was touched by this failure: not applicable'] };
  const limit = c.normalMs;
  for (const r of c.runs) {
    if (r.touched) continue;
    if (r.doneAt === null) v.push(`${r.tag} (untouched) did not finish`);
    else if (r.doneAt - r.sentAt > limit) v.push(`${r.tag} (untouched) took ${((r.doneAt - r.sentAt) / 1000).toFixed(1)} s; normal is at most ${(limit / 1000).toFixed(1)} s`);
  }
  notes.push(`untouched: ${c.runs.filter((r) => !r.touched).map((r) => `${r.tag} ${r.doneAt ? ((r.doneAt - r.sentAt) / 1000).toFixed(1) + 's' : 'not done'}`).join(', ') || 'none'}`);
  return { name: 'isolation', violations: v, notes };
}

// ---------------------------------------------------------------------------------------------------
// (5) The team was told
// ---------------------------------------------------------------------------------------------------
export async function healthFlags(stack: Stack): Promise<string[]> {
  const env = { ...stack.shared(), ALERT_WEBHOOK_URL: 'http://127.0.0.1:9/alerts', EXPIRE_PURCHASES_INTERVAL_SECONDS: '30', CHARGE_PENDING_INTERVAL_SECONDS: '5', RAISE_OPEN_MODEL_CALLS_INTERVAL_SECONDS: '5', DELIVER_ALERTS_INTERVAL_SECONDS: '2', EXPIRE_LEASES_INTERVAL_SECONDS: '10', SWEEP_STALE_JOBS_INTERVAL_SECONDS: '30' };
  const tasks = [
    ['expire_leases', 10], ['sweep_stale_jobs', 30], ['deliver_alerts', 2], ['charge_pending_model_calls', 5], ['expire_due_purchases', 30],
    ['raise_open_model_calls', 5], ['sweep_project_strays', 10], ['purge_deleted_project_files', 10],
  ].map(([name, intervalSeconds]) => ({ name: name as string, intervalSeconds: intervalSeconds as number }));
  const h = await health(stack.db.pool, { config: loadOpsConfig(env), ledgerConfig: ledgerTestConfig(), alertDeliveryConfigured: true, tasks });
  return h.flags;
}

export async function checkTold(c: CheckContext): Promise<CheckResult> {
  const notes: string[] = [];
  const alerts = (await c.stack.alerts(c.faultStart)).filter((a) => a.created_at.getTime() >= c.faultStart - 1000);
  const fitting = alerts.filter((a) => (c.toldBy ? c.toldBy(a) : true));
  const inTime = fitting.filter((a) => a.created_at.getTime() <= c.faultStart + TOLD_MS);
  notes.push(`alerts since the fault: ${[...new Set(alerts.map((a) => a.kind))].join(', ') || 'none'}`);
  const flagged = (c.healthNew ?? []).filter((h) => h.at <= c.faultStart + TOLD_MS);
  notes.push(`new health flags during the failure: ${[...new Set(flagged.flatMap((h) => h.flags))].join(', ') || 'none'}`);
  const delivered = c.stack.delivered.filter((d) => d.at >= c.faultStart).length;
  notes.push(`alerts delivered to the team's address since the fault: ${delivered}`);
  if (c.quiet) { notes.push(`no alert needed: ${c.quiet}`); return { name: 'told', violations: [], notes }; }
  if (inTime.length || flagged.length) return { name: 'told', violations: [], notes };
  return { name: 'told', violations: [`no ${c.toldBy ? 'fitting ' : ''}alert and no new health flag for the failure within ${TOLD_MS / 1000} s of it (${fitting.length ? `the first fitting alert came after ${((fitting[0].created_at.getTime() - c.faultStart) / 1000).toFixed(0)} s` : 'no fitting alert at all'})`], notes };
}

// ---------------------------------------------------------------------------------------------------
// (6) New work afterwards
// ---------------------------------------------------------------------------------------------------
export async function checkAfterwards(c: CheckContext): Promise<CheckResult> {
  if (!c.afterwards) return { name: 'afterwards', violations: ['the app did not take a new project after the failure'], notes: [] };
  if (c.afterwards.doneAt === null) return { name: 'afterwards', violations: [`a new project after the failure (${c.afterwards.tag}) did not finish`], notes: [] };
  const t = c.afterwards.doneAt - c.afterwards.sentAt;
  return { name: 'afterwards', violations: t > c.normalMs ? [`a new project after the failure took ${(t / 1000).toFixed(1)} s (normal ≤ ${(c.normalMs / 1000).toFixed(1)} s)`] : [], notes: [`new project finished in ${(t / 1000).toFixed(1)} s`] };
}

// ---------------------------------------------------------------------------------------------------
// (0) Nothing else went down: no program ended by itself (the failure took it down) unless the scenario killed it.
// ---------------------------------------------------------------------------------------------------
export async function checkDown(c: CheckContext): Promise<CheckResult> {
  const v: string[] = [];
  const notes: string[] = [];
  const last = new Map<string, string>();
  for (const e of c.stack.events) {
    if (e.what.startsWith('exit') && !(last.get(e.proc) ?? '').startsWith('signal')) {
      const p = c.stack.procs.get(e.proc);
      const why = p?.lines.filter((l) => /Error|error|throw/.test(l) && !l.startsWith('{')).slice(-1)[0] ?? '';
      v.push(`${e.proc} went down by itself at +${((e.at - c.faultStart) / 1000).toFixed(1)} s from the failure (${e.what})${why ? `: ${why.trim().slice(0, 160)}` : ''}`);
    }
    if (e.what.startsWith('restart failed')) notes.push(`${e.proc}: a restart failed (${e.what.slice(0, 120)})`);
    last.set(e.proc, e.what);
  }
  return { name: 'nothing else down', violations: [...new Set(v)], notes: [...new Set(notes)] };
}

export async function allChecks(c: CheckContext): Promise<CheckResult[]> {
  const out: CheckResult[] = [];
  for (const f of [checkDown, checkMoney, checkWork, checkLeftovers, checkIsolation, checkTold, checkAfterwards]) {
    try { out.push(await f(c)); } catch (e) { out.push({ name: f.name, violations: [`the check itself failed: ${String((e as Error)?.stack ?? e).slice(0, 400)}`], notes: [] }); }
  }
  return out;
}
