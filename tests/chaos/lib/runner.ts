// Runs one scenario with one seed on a fresh stack: creators start their projects, the scenario makes its failure
// happen at a moment chosen by the seed, takes it away, the work is let finish, a new project is started, and the
// six checks of ./invariants.ts run. The result says, for each check, what was violated; a scenario whose checks are
// violated is a FINDING.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { allChecks, healthFlags, STUCK_MS, TOLD_MS, workStates, type CheckResult } from './invariants';
import { killLeftovers, removeContainers, runContainers, runProcesses, sleep, Stack, type Alert, type StackOptions } from './stack';
import { makeCreators, watchDone, type Creator, type ProjectRun } from './workload';
import type { ManagedProc } from './proc';

// ---------------------------------------------------------------------------------------------------
// A seeded random source (mulberry32): the same seed makes the same choices, so a failure can be replayed.
// ---------------------------------------------------------------------------------------------------
export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export interface Ctx {
  stack: Stack;
  seed: number;
  rand: () => number;
  pick<T>(xs: T[]): T;
  creators: Creator[];
  runs: ProjectRun[];
  log(s: string): void;
  touch(...tags: string[]): void;
  touchAll(): void;
  /** Marks the fault's start (default: when inject begins) and end (default: when inject returns). */
  faultStarts(): void;
  faultEnds(): void;
  /** The program (a worker) holding a project's lease now, or null. */
  holderOf(projectId: string): Promise<ManagedProc | null>;
  /** Resolves when a model request matching `f` arrives; `then` runs while the request is held (the reply waits). */
  atModelRequest(f: (r: { tag: string | null; screening: boolean; step: string }) => boolean, then: (r: { tag: string | null; step: string }) => Promise<void> | void, timeoutMs?: number): Promise<boolean>;
  atVoiceRequest(f: (r: { tag: string | null }) => boolean, then: (r: { tag: string | null }) => Promise<void> | void, timeoutMs?: number): Promise<boolean>;
  atStorage(f: (r: { method: string; path: string }) => boolean, then: (r: { method: string; path: string }) => Promise<void> | void, timeoutMs?: number): Promise<boolean>;
  atSql(pattern: RegExp, listener: string | undefined, then: (listener: string) => Promise<void> | void, timeoutMs?: number): Promise<boolean>;
  runByTag(tag: string): ProjectRun;
}

export interface Scenario {
  id: string;
  title: string;
  /** What should happen, according to the requirements (the check is the six invariants plus `extra`). */
  should: string;
  /** Run in the quick set. */
  quick?: boolean;
  /** How many times the full set runs it (default 3), each with its own seed. */
  runs?: number;
  creators?: number;
  projectsEach?: number;
  stack?: Partial<StackOptions>;
  everyoneTouched?: boolean;
  toldBy?: (a: Alert) => boolean;
  /** Why the team need not be told (a normal stop is not a failure). */
  quiet?: string;
  /** The scenario renders in Docker (slow): the new project after it gets the settle time too. */
  renderer?: boolean;
  /** How long the work may take to settle after the fault is taken away (default 150 s). */
  settleMs?: number;
  inject(ctx: Ctx): Promise<void>;
  /** Checks of its own, beside the six. */
  extra?(ctx: Ctx): Promise<string[]>;
}

export interface RunResult {
  scenario: string;
  seed: number;
  ok: boolean;
  checks: CheckResult[];
  extra: string[];
  log: string[];
  durationMs: number;
  runDir: string;
  error: string | null;
  afterClose: string[];
  tree: string;
}

const now = () => Date.now();

/** The tree the run saw: the commit, how many files differ from it, and a short hash of the difference. */
export function treeState(): string {
  try {
    const cwd = fileURLToPath(new URL('../../..', import.meta.url));
    const head = execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd }).toString().trim();
    const status = execFileSync('git', ['status', '--short'], { cwd }).toString().split('\n').filter(Boolean);
    const diff = execFileSync('git', ['diff', 'HEAD'], { cwd, maxBuffer: 64 * 1024 * 1024 });
    return `${head}${status.length ? ` + ${status.length} changed files (diff ${createHash('sha256').update(diff).digest('hex').slice(0, 10)})` : ' (clean)'}`;
  } catch (e) {
    return `unknown (${String(e).slice(0, 80)})`;
  }
}

export async function runScenario(sc: Scenario, seed: number, normalMs: number, o: { keepDir?: boolean } = {}): Promise<RunResult> {
  const t0 = now();
  const tree = treeState();
  const logLines: string[] = [];
  const log = (s: string) => { const l = `[${((now() - t0) / 1000).toFixed(1)}s] ${s}`; logLines.push(l); if (process.env.CHAOS_VERBOSE) process.stdout.write(`${sc.id}#${seed} ${l}\n`); };
  const stack = new Stack({ seed, label: sc.id, ...(sc.stack ?? {}) });
  let checks: CheckResult[] = [];
  let extra: string[] = [];
  let error: string | null = null;
  const afterClose: string[] = [];
  try {
    await stack.start();
    log(`stack up: ${stack.runId}; web build ${stack.webDist}${stack.webNote ? ` (NOTE: ${stack.webNote})` : ''}`);
    const creators = await makeCreators(stack, sc.creators ?? 3, 300);
    const tmpBaseline = new Map<string, Set<string>>();
    for (const name of stack.procs.keys()) { const d = path.join(stack.runDir, 'tmp', name); tmpBaseline.set(name, new Set(fs.existsSync(d) ? fs.readdirSync(d) : [])); }
    const runs: ProjectRun[] = [];
    const r = rng(seed);
    let faultStart = 0;
    let faultEnd = 0;
    // Health readings: one before the failure (the baseline), then every 10 s from its start to the checks.
    const healthSamples: { at: number; flags: string[] }[] = [];
    const baselineFlags = new Set(await healthFlags(stack).catch(() => []));
    let sampling = true;
    const sampler = (async () => {
      while (sampling) {
        if (faultStart) healthSamples.push({ at: now(), flags: await healthFlags(stack).catch(() => ['health_unreadable']) });
        await sleep(faultStart ? 10_000 : 300);
      }
    })();
    const ctx: Ctx = {
      stack, seed, rand: r, creators, runs, log,
      pick: (xs) => xs[Math.floor(r() * xs.length) % xs.length],
      touch: (...tags) => { for (const t of tags) for (const x of runs) if (x.tag === t || x.tag.startsWith(`${t}/`)) x.touched = true; },
      touchAll: () => { for (const x of runs) x.touched = true; },
      faultStarts: () => { if (!faultStart) { faultStart = now(); log('fault starts'); } },
      faultEnds: () => { if (!faultEnd) { faultEnd = now(); log('fault ends'); } },
      runByTag: (tag) => { const x = runs.find((y) => y.tag === tag); if (!x) throw new Error(`no project ${tag}`); return x; },
      async holderOf(projectId) {
        const { rows } = await stack.db.pool.query(`select lease_holder from public.projects where id = $1`, [projectId]);
        const pid = Number(/-(\d+)$/.exec(rows[0]?.lease_holder ?? '')?.[1] ?? 0);
        return [...stack.procs.values()].find((p) => p.pid === pid) ?? null;
      },
      atModelRequest: (f, then, timeoutMs = 60_000) => hookOnce((cb) => { stack.model.onRequest = cb; }, f, then, timeoutMs),
      atVoiceRequest: (f, then, timeoutMs = 60_000) => hookOnce((cb) => { stack.voice.onRequest = cb; }, f, then, timeoutMs),
      atStorage: (f, then, timeoutMs = 60_000) => hookOnce((cb) => { stack.supabase.onStorage = cb; }, f, then, timeoutMs),
      atSql: (pattern, listener, then, timeoutMs = 60_000) => new Promise<boolean>((resolve) => {
        const id = `w${Math.random()}`;
        const t = setTimeout(() => { const i = stack.proxy.watches.findIndex((w) => w.id === id); if (i >= 0) stack.proxy.watches.splice(i, 1); resolve(false); }, timeoutMs);
        stack.proxy.watches.push({ id, pattern, listener, once: true, onMatch: async (l) => { clearTimeout(t); try { await then(l); } finally { resolve(true); } } });
      }),
    };
    // A request whose conversation lost the creator's marker is still attributed, through its session's project.
    stack.model.tagOfSession = async (session) => {
      const { rows } = await stack.db.pool.query(`select project_id from public.project_sessions where session_id = $1 union select project_id from public.project_turns where session_id_out = $1 or session_id_in = $1 limit 1`, [session]);
      return runs.find((x) => x.projectId === rows[0]?.project_id)?.tag ?? null;
    };
    // The work: every creator starts its projects at once.
    for (const c of creators) for (let i = 1; i <= (sc.projectsEach ?? 2); i++) runs.push(await c.startProject(i));
    log(`${runs.length} projects sent`);
    try {
      await sc.inject(ctx);
    } finally {
      if (!faultStart) faultStart = t0;
      if (!faultEnd) faultEnd = now();
      stack.model.onRequest = null; stack.voice.onRequest = null; stack.supabase.onStorage = null;
      stack.model.rules.length = 0; stack.voice.rules.length = 0; stack.supabase.rules.length = 0;
      stack.proxy.watches.length = 0;
      stack.proxy.set({ kind: 'pass' });
      for (const p of stack.procs.values()) { p.thaw(); if (!p.running && p.spec.restartAfterMs !== null) await p.start().catch((e) => log(`restart of ${p.spec.name} failed: ${e}`)); }
    }
    if (sc.everyoneTouched) ctx.touchAll();
    log(`fault taken away; touched: ${runs.filter((x) => x.touched).map((x) => x.tag).join(', ') || 'none'}`);
    // Let the work settle: until every project ended, or none progressed for STUCK_MS.
    const settleEnd = now() + (sc.settleMs ?? 150_000);
    let quiet = 0;
    for (;;) {
      await watchDone(stack, runs, 2000);
      if (runs.every((x) => x.doneAt !== null)) break;
      const states = await workStates({ stack, creators, runs, faultStart, faultEnd, normalMs, afterwards: null, tmpBaseline });
      const open = [...states.values()].filter((s) => s.status === 'queued' || s.status === 'running');
      // Nothing queued or running twice in a row, 4 s apart: the rest has stopped where it stopped.
      if (!open.length) { quiet += 1; if (quiet >= 2) break; await sleep(2000); continue; }
      quiet = 0;
      if (open.every((s) => now() - s.lastProgress > STUCK_MS)) { log('every open project is without progress: stuck'); break; }
      if (now() > settleEnd) { log('settle time over'); break; }
    }
    log(`settled: ${runs.map((x) => `${x.tag}=${x.doneAt ? 'done' : 'not done'}`).join(' ')}`);
    for (const x of runs.filter((y) => y.doneAt === null)) {
      const { rows } = await stack.db.pool.query(`select p.status, t.outcome, t.ours, t.internal_reason, t.outcome_detail from public.projects p left join lateral (select * from public.project_turns t where t.project_id = p.id order by started_at desc limit 1) t on true where p.id = $1`, [x.projectId]);
      log(`  ${x.tag} (${x.projectId}): ${JSON.stringify(rows[0]).slice(0, 600)}`);
    }
    // (6) a new creator starts new work.
    let afterwards: ProjectRun | null = null;
    try {
      const [nc] = await makeCreators(stack, 1, 300);
      nc.tag; // a fresh creator, tagged c1 by makeCreators: rename to keep tags unique
      (nc as { tag: string }).tag = 'new';
      creators.push(nc);
      afterwards = await nc.startProject(1, { retryMs: 20_000 });
      await watchDone(stack, [afterwards], Math.max(normalMs * 2, 60_000, sc.renderer ? (sc.settleMs ?? 0) : 0));
    } catch (e) { log(`new work refused: ${String(e).slice(0, 300)}`); }
    // Sweeps and alerts get their stated time (TOLD_MS; an open call's alert: OPEN_MODEL_CALL_ALERT_MINUTES = 1 and a 5 s
    // sweep), but no longer than needed: until no call is open without an alert, and the team has been told (a fitting
    // alert, or a new health flag when the scenario names no alert), or the scenario needs no telling.
    const toldEnd = faultStart + TOLD_MS;
    for (;;) {
      const alerts = await stack.alerts(faultStart);
      const open = (await stack.db.pool.query(`select call_id from public.credit_model_calls where outcome = 'open' or (outcome = 'abandoned' and entry_id is null and cost_usd_micros is not null)`)).rows as { call_id: string }[];
      const unraised = open.filter((k) => !alerts.some((a) => JSON.stringify(a.detail ?? {}).includes(k.call_id)));
      const fitting = alerts.some((a) => a.created_at.getTime() >= faultStart - 1000 && (sc.toldBy ? sc.toldBy(a) : true));
      const flagged = !sc.toldBy && healthSamples.some((h) => h.flags.some((f) => !baselineFlags.has(f)));
      if (!unraised.length && (fitting || flagged || sc.quiet) && now() > faultEnd + 5000) break;
      if (now() > toldEnd) break;
      await sleep(2000);
    }
    log('sweeps and alerts waited for');
    // Leftovers are judged with nothing running: wait (up to 2 minutes) until no project is queued or running.
    for (let i = 0; i < 60; i++) {
      const busy = (await stack.db.pool.query(`select count(*)::int as n from public.projects where status in ('queued', 'running')`)).rows[0].n;
      if (!busy) break;
      if (i === 59) log(`${busy} project(s) still queued or running when the checks ran`);
      await sleep(2000);
    }
    sampling = false;
    await sampler;
    const healthNew = healthSamples.map((h) => ({ at: h.at, flags: h.flags.filter((f) => !baselineFlags.has(f)) })).filter((h) => h.flags.length);
    checks = await allChecks({ stack, creators, runs, faultStart, faultEnd, normalMs, toldBy: sc.toldBy, quiet: sc.quiet, everyoneTouched: sc.everyoneTouched, afterwards, tmpBaseline, healthNew });
    if (sc.extra) extra = await sc.extra(ctx);
    const blocked = stack.guardBlocks();
    if (blocked.length) extra.push(`the network guard refused connections off this machine: ${blocked.slice(0, 3).join(' | ')}`);
  } catch (e) {
    error = String((e as Error)?.stack ?? e).slice(0, 2000);
    log(`ERROR ${error}`);
  } finally {
    // What the stand-ins saw, for whoever reads a failed run's folder.
    try {
      fs.writeFileSync(path.join(stack.runDir, 'standins.json'), JSON.stringify({
        model: stack.model?.records, voice: stack.voice?.records, storage: stack.supabase?.seen.slice(-2000), stripe: stack.stripeFaults?.seen,
        dbProxy: stack.proxy?.history, events: stack.events, alerts: await stack.alerts(0).catch(() => []),
        projects: await stack.db?.pool.query(`select p.id, p.status, c.title from public.projects p left join lateral (select 1) c(title) on true`).then((r) => r.rows).catch(() => []),
        turns: await stack.db?.pool.query(`select project_id, worker, runner_input_kind, outcome, ours, internal_reason, started_at, ended_at, fresh_after_loss from public.project_turns order by started_at`).then((r) => r.rows).catch(() => []),
        entries: await stack.db?.pool.query(`select id, creator_id, project_id, kind, micro_credits::text, provider_cost_usd_micros::text, idempotency_key, created_at from public.credit_entries order by id`).then((r) => r.rows).catch(() => []),
        calls: await stack.db?.pool.query(`select * from public.credit_model_calls order by opened_at`).then((r) => r.rows).catch(() => []),
      }, null, 1));
    } catch { /* the record is a help, not a check */ }
    const pids = stack.allPids();
    await stack.close({ keepDir: true }).catch((e) => log(`close failed: ${e}`));
    // Nothing of the run may be left once it is closed (a fault of the harness itself if so).
    const procs = runProcesses(stack.runId, pids);
    if (procs.length) { afterClose.push(`processes still running after close: ${procs.map((p) => `${p.pid} ${p.cmd.slice(0, 60)}`).join('; ')}`); await killLeftovers(stack.runId, pids); }
    const ctrs = await runContainers(stack.runId);
    if (ctrs.length) { afterClose.push(`containers after close: ${ctrs.join(', ')}`); await removeContainers(stack.runId); }
    if (!o.keepDir && !error && checks.every((c) => !c.violations.length) && !extra.length) fs.rmSync(stack.runDir, { recursive: true, force: true });
  }
  const ok = !error && checks.length > 0 && checks.every((c) => c.violations.length === 0) && extra.length === 0;
  return { scenario: sc.id, seed, ok, checks, extra, log: logLines, durationMs: now() - t0, runDir: stack.runDir, error, afterClose, tree };
}

/** Installs a one-shot hook: the first event matching `f` runs `then` (the event waits for it). */
function hookOnce<E>(install: (cb: ((e: E) => Promise<void>) | null) => void, f: (e: E) => boolean, then: (e: E) => Promise<void> | void, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    let done = false;
    const t = setTimeout(() => { if (!done) { done = true; install(null); resolve(false); } }, timeoutMs);
    install(async (e: E) => {
      if (done || !f(e)) return;
      done = true;
      clearTimeout(t);
      install(null);
      try { await then(e); } finally { resolve(true); }
    });
  });
}

/** A run's result as plain lines for the report. */
export function describe(r: RunResult): string {
  const lines = [`${r.ok ? 'PASS' : 'FAIL'} ${r.scenario} seed=${r.seed} (${(r.durationMs / 1000).toFixed(0)} s) tree ${r.tree}${r.ok ? '' : ` run folder: ${r.runDir}`}`];
  if (r.error) lines.push(`  error: ${r.error.split('\n')[0]}`);
  for (const c of r.checks) {
    for (const v of c.violations) lines.push(`  [${c.name}] VIOLATED: ${v}`);
    for (const n of c.notes) lines.push(`  [${c.name}] ${n}`);
  }
  for (const e of r.extra) lines.push(`  [extra] ${e}`);
  for (const a of r.afterClose) lines.push(`  [after close] ${a}`);
  if (!r.ok) for (const l of r.log) lines.push(`  log ${l}`);
  return lines.join('\n');
}

/** The calm run: the same work with no failure, to know what normal timings are. Returns the slowest project's time. */
export async function calibrate(creators = 3, projectsEach = 2): Promise<{ maxMs: number; times: number[] }> {
  const stack = new Stack({ seed: 0, label: 'calm' });
  try {
    await stack.start();
    const cs = await makeCreators(stack, creators, 300);
    const runs: ProjectRun[] = [];
    for (const c of cs) for (let i = 1; i <= projectsEach; i++) runs.push(await c.startProject(i));
    await watchDone(stack, runs, 180_000);
    const times = runs.map((x) => (x.doneAt ?? now()) - x.sentAt);
    if (runs.some((x) => x.doneAt === null)) throw new Error(`the calm run did not finish: ${runs.filter((x) => !x.doneAt).map((x) => x.tag).join(', ')}`);
    return { maxMs: Math.max(...times), times };
  } finally {
    await stack.close();
  }
}
