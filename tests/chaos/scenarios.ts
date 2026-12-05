// The scenarios of REQ-TECH-93, each alone and then in pairs. Every scenario states what SHOULD happen according to
// the requirements; the check is the same six invariants for all (tests/chaos/lib/invariants.ts) plus any `extra`.
// A scenario's moment (which project, which step, which kind of moment) is chosen by its seed: the same seed replays it.
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { signStripePayload } from '../../lib/payments';
import { PLAN_PRICE, SETTINGS, WHSEC } from '../helpers/web-app';
import { runContainers, sleep } from './lib/stack';
import type { Creator } from './lib/workload';
import type { Ctx, Scenario } from './lib/runner';

const STEPS = ['write_file', 'make_voice', 'render_final', 'deliver_video'];
type Moment = 'model' | 'model-mid-stream' | 'voice' | 'save' | 'charge' | 'render';
const MOMENTS: Moment[] = ['model', 'model-mid-stream', 'voice', 'save', 'charge', 'render'];
type How = 'SIGKILL' | 'SIGTERM' | 'SIGSTOP';

/**
 * Waits for the chosen moment in the chosen project's work and acts on the program holding it (or on every worker).
 * Returns the tag of the project whose moment it was.
 */
async function atMoment(ctx: Ctx, act: (holder: string | null, tag: string) => Promise<void>, o: { moments?: Moment[] } = {}): Promise<string> {
  const run = ctx.pick(ctx.runs);
  const moment = ctx.pick(o.moments ?? MOMENTS);
  const step = ctx.pick(STEPS);
  ctx.log(`moment: ${moment} of ${run.tag}${moment.startsWith('model') ? ` at ${step}` : ''}`);
  const holderName = async () => (await ctx.holderOf(run.projectId))?.spec.name ?? null;
  const doIt = async () => { ctx.faultStarts(); await act(await holderName(), run.tag); };
  let hit = false;
  if (moment === 'model') hit = await ctx.atModelRequest((r) => r.tag === run.tag && !r.screening && r.step === step, doIt);
  else if (moment === 'model-mid-stream') {
    ctx.stack.model.rules.push({ id: 'midstream', match: (r) => r.tag === run.tag && !r.screening, fault: { kind: 'hang_mid_stream' }, times: 1 });
    hit = await ctx.atModelRequest((r) => r.tag === run.tag && !r.screening, () => { setTimeout(() => void doIt(), 300); });
    await sleep(600);
  } else if (moment === 'voice') hit = await ctx.atVoiceRequest((r) => r.tag === run.tag, doIt);
  else if (moment === 'save') hit = await ctx.atStorage((r) => (r.method === 'POST' || r.method === 'PUT') && r.path.includes(run.projectId), doIt);
  else if (moment === 'charge') {
    const holder = await waitHolder(ctx, run.projectId);
    hit = await ctx.atSql(/insert into public\.credit_entries/i, holder ?? undefined, async (l) => { ctx.faultStarts(); await act(l, run.tag); });
  } else if (moment === 'render') {
    hit = await ctx.atModelRequest((r) => r.tag === run.tag && !r.screening && r.step === 'render_final', () => { setTimeout(() => void doIt(), 400); });
    await sleep(800);
  }
  if (!hit) ctx.log(`the moment did not come (the project may have finished first); acting now instead`);
  if (!hit) await doIt();
  ctx.touch(run.tag);
  return run.tag;
}

async function waitHolder(ctx: Ctx, projectId: string): Promise<string | null> {
  for (let i = 0; i < 100; i++) { const h = await ctx.holderOf(projectId); if (h) return h.spec.name; await sleep(100); }
  return null;
}

/** Marks as touched every project held by `worker` at this instant (its work was interrupted too). */
async function touchHeldBy(ctx: Ctx, worker: string | null): Promise<void> {
  if (!worker) return;
  for (const r of ctx.runs) { const h = await ctx.holderOf(r.projectId); if (h?.spec.name === worker) r.touched = true; }
}

function signalWorker(ctx: Ctx, name: string | null, how: How): void {
  if (!name) return;
  const p = ctx.stack.proc(name);
  if (how === 'SIGSTOP') p.freeze(); else p.signal(how);
  ctx.log(`${how} to ${name}`);
}

// ---------------------------------------------------------------------------------------------------
// Paying: what a creator does on the app, then what Stripe does (its stand-in, through the fault layer)
// ---------------------------------------------------------------------------------------------------
async function subscribeViaApp(ctx: Ctx, c: Creator): Promise<{ sessionId: string; invId: string } | { status: number; body: unknown }> {
  const r = await c.request('/api/payments/checkout', { json: { kind: 'plan' }, timeoutMs: 60_000 }).catch((e) => ({ status: 0, body: String(e) }));
  const m = /cs_test_[0-9a-f]+/.exec(String((r.body as { url?: string })?.url ?? ''));
  if (r.status !== 200 || !m) return { status: r.status, body: r.body };
  const session = ctx.stack.stripe.sessions.get(m[0])!;
  const start = Math.floor(Date.now() / 1000) - 60;
  const sub = ctx.stack.stripe.addSubscription({ customer: session.customer as string, priceId: PLAN_PRICE, status: 'active', periodStart: start, periodEnd: start + 30 * 86400 });
  const inv = ctx.stack.stripe.addInvoice({ customer: session.customer as string, subscription: sub.id as string, status: 'paid', amountPaid: 1900, currency: 'usd', billingReason: 'subscription_create', lines: [{ price: PLAN_PRICE, periodStart: start, periodEnd: start + 30 * 86400 }] } as never);
  ctx.stack.stripe.completeSession(m[0], { paymentStatus: 'paid', subscription: sub.id as string });
  return { sessionId: m[0], invId: inv.id as string };
}

/** Stripe's notice, signed; sent again (the same event) until the app answers 2xx, as Stripe retries. */
async function deliverUntilOk(ctx: Ctx, type: string, objectId: string, ms = 90_000): Promise<{ tries: number; ok: boolean }> {
  const body = JSON.stringify({ id: `evt_${randomBytes(10).toString('hex')}`, object: 'event', type, livemode: false, created: Math.floor(Date.now() / 1000), api_version: '2026-11-18.endive', data: { object: { id: objectId } } });
  const end = Date.now() + ms;
  let tries = 0;
  while (Date.now() < end) {
    tries += 1;
    const status = await fetch(`${ctx.stack.appOrigin}/api/stripe/webhook`, { method: 'POST', headers: { 'content-type': 'application/json', 'stripe-signature': signStripePayload(body, WHSEC) }, body, signal: AbortSignal.timeout(30_000) }).then((r) => r.status).catch(() => 0);
    if (status >= 200 && status < 300) return { tries, ok: true };
    await sleep(2000);
  }
  return { tries, ok: false };
}

async function planGrants(ctx: Ctx, creatorId: string): Promise<{ n: number; micro: string[] }> {
  const { rows } = await ctx.stack.db.pool.query(`select micro_credits::text as m from public.credit_entries where creator_id = $1 and kind = 'plan_grant'`, [creatorId]);
  return { n: rows.length, micro: rows.map((r) => r.m) };
}

/** How long another creator's page takes to answer now. */
async function pageTime(c: Creator): Promise<number> {
  const t = Date.now();
  await c.request('/api/projects', { timeoutMs: 30_000 }).catch(() => {});
  return Date.now() - t;
}

// ---------------------------------------------------------------------------------------------------
// Job containers (real Docker, the software renderer, the default image)
// ---------------------------------------------------------------------------------------------------
const docker = (args: string[]) => new Promise<string>((resolve) => execFile('docker', args, { timeout: 60_000 }, (e, out, err) => resolve(`${String(out ?? '').trim()}${e ? ` (failed: ${String(err ?? e).trim().slice(0, 200)})` : ''}`)));

/** Waits until a render container of the run exists and has run `minMs`; returns its name. */
async function waitContainer(ctx: Ctx, minMs: number, ms = 180_000): Promise<string | null> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const names = (await runContainers(ctx.stack.runId)).filter((n) => !n.includes('lease'));
    if (names.length) { await sleep(minMs); return ctx.pick(names); }
    await sleep(500);
  }
  return null;
}

const crashedOrFailed = (a: { kind: string }) => /crash|fail|abandon|open|unconfirmed|lost|unresumable|stopped|not_started|spill/.test(a.kind);

// ---------------------------------------------------------------------------------------------------
// Alone
// ---------------------------------------------------------------------------------------------------
export const ALONE: Scenario[] = [
  {
    id: 'worker-kill-one', quick: true, runs: 6,
    title: 'One of two workers killed (SIGKILL) at a moment of a turn',
    should: 'REQ-TECH-75, REQ-PROD-64, decision 72: the other worker takes the project up from its last save once the lease runs out (8 s), the conversation resumed; the crashed turn is reported (project_turn_crashed) with what it cost; work lost after the save is done and charged again; the Agent SDK program of the dead worker is ended (tools/worker/agent-process.ts); the supervisor restarts the worker.',
    toldBy: (a) => a.kind === 'project_turn_crashed',
    async inject(ctx) {
      await atMoment(ctx, async (holder) => { await touchHeldBy(ctx, holder); signalWorker(ctx, holder, 'SIGKILL'); });
      ctx.faultEnds();
    },
  },
  {
    id: 'worker-stop-one', runs: 4, quiet: 'a normal stop (SIGTERM) is not a failure',
    title: 'One of two workers stopped normally (SIGTERM) at a moment of a turn',
    should: 'tools/worker/run-worker.ts: no new work is taken; the running turn goes on to its next save point and is handed over (nothing done or charged twice), then the process ends; another worker carries the same conversation on at once. Nothing is raised: a normal stop is not a crash.',
    async inject(ctx) {
      await atMoment(ctx, async (holder) => { await touchHeldBy(ctx, holder); signalWorker(ctx, holder, 'SIGTERM'); }, { moments: ['model', 'voice', 'save', 'render'] });
      ctx.faultEnds();
    },
    async extra(ctx) {
      const crashed = (await ctx.stack.alerts(0)).filter((a) => a.kind === 'project_turn_crashed');
      return crashed.length ? [`a normal stop (SIGTERM) was reported as ${crashed.length} crash(es): the turn was not handed over at a save point within WORKER_STOP_GRACE_MS (15 s)`] : [];
    },
  },
  {
    id: 'worker-kill-all', runs: 3, everyoneTouched: true,
    title: 'Every worker killed at once (SIGKILL), restarted by the supervisor after 2 s',
    should: 'REQ-TECH-75: no saved work or record of money is lost; once a worker is back every interrupted project is taken up from its last save; each crash is reported.',
    toldBy: (a) => a.kind === 'project_turn_crashed',
    async inject(ctx) {
      await atMoment(ctx, async () => { for (const w of ctx.stack.workerNames) signalWorker(ctx, w, 'SIGKILL'); });
      ctx.faultEnds();
    },
  },
  {
    id: 'worker-all-down', runs: 1, everyoneTouched: true, settleMs: 200_000,
    // An open call's alert or a crash found after the workers return is not news that no worker runs.
    toldBy: (a) => !['model_call_open', 'project_turn_crashed'].includes(a.kind),
    title: 'Every worker killed and kept down for 100 s (the machine is gone); then brought back',
    should: 'REQ-TECH-93: the failure is visible to the team within the stated time (an alert or a health reading) while no worker runs; projects are not lost and continue when workers return.',
    async inject(ctx) {
      await atMoment(ctx, async () => { for (const w of ctx.stack.workers) { w.holdDown(); w.kill(); } }, { moments: ['model'] });
      ctx.log('every worker down for 100 s');
      await sleep(100_000);
      for (const w of ctx.stack.workers) await w.start();
      ctx.faultEnds();
    },
  },
  {
    id: 'worker-freeze-one', runs: 3,
    title: 'One worker frozen (SIGSTOP) for 20 s at a moment, then thawed',
    should: 'lib/projects: the lease (8 s) runs out, another worker takes the project up (crash reported); the frozen worker, thawed, has lost its lease and writes nothing (fence); nothing is charged twice for work not redone.',
    toldBy: (a) => a.kind === 'project_turn_crashed',
    async inject(ctx) {
      let frozen: string | null = null;
      await atMoment(ctx, async (holder) => { frozen = holder; await touchHeldBy(ctx, holder); signalWorker(ctx, holder, 'SIGSTOP'); });
      await sleep(20_000);
      if (frozen) { ctx.stack.proc(frozen).thaw(); ctx.log(`SIGCONT to ${frozen}`); }
      ctx.faultEnds();
    },
  },
  {
    id: 'web-kill', runs: 3,
    title: 'The web server killed (SIGKILL) while creators send and look, restarted after 2 s',
    should: 'REQ-TECH-93: work under way goes on (the worker does not need the web server); requests during the outage fail plainly; nothing is charged for a send that was not taken; the app takes new work once back.',
    async inject(ctx) {
      await sleep(ctx.rand() * 3000);
      ctx.faultStarts();
      // A creator sends while it is down: refused (nothing charged), then sent again once it is back.
      ctx.stack.proc('web').kill();
      const c = ctx.creators[0];
      const during = await c.request('/api/projects', { method: 'GET', timeoutMs: 3000 }).catch((e) => ({ status: 0, body: String(e) }));
      ctx.log(`during the outage the app answered ${during.status}`);
      await ctx.stack.proc('web').waitReady(60_000);
      ctx.faultEnds();
    },
  },
  {
    id: 'gateway-kill-mid-request', runs: 4,
    title: 'The billing proxy killed in the middle of a model request (it is inside the worker: the worker is killed with a reply half sent)',
    should: 'lib/gateway, lib/credits: the call stays open in credit_model_calls naming creator, project and run; it is raised (model_call_open) within OPEN_MODEL_CALL_ALERT_MINUTES; the turn is redone and charged again by the next worker (decision 72); nothing billed is left uncharged without an alert.',
    toldBy: (a) => a.kind === 'project_turn_crashed' || a.kind === 'model_call_open',
    async inject(ctx) {
      await atMoment(ctx, async (holder) => { await touchHeldBy(ctx, holder); signalWorker(ctx, holder, 'SIGKILL'); }, { moments: ['model-mid-stream', 'model'] });
      ctx.faultEnds();
    },
  },
  {
    id: 'scheduler-kill', runs: 3,
    title: 'The scheduler killed (SIGKILL) in the middle of a task, restarted after 2 s',
    should: 'tools/ops/run-scheduler.ts: a task cut in the middle is run again by the next copy (each run is a transaction under an advisory lock); no alert is delivered twice or lost; the work of creators is not affected.',
    async inject(ctx) {
      await sleep(1000 + ctx.rand() * 3000);
      const hit = await ctx.atSql(/ops_task_runs|charge_pending|credit_model_calls|alerts/i, 'scheduler', () => { ctx.faultStarts(); ctx.stack.proc('scheduler').kill(); ctx.log('SIGKILL to the scheduler mid-task'); }, 20_000);
      if (!hit) { ctx.faultStarts(); ctx.stack.proc('scheduler').kill(); }
      await ctx.stack.proc('scheduler').waitReady(60_000);
      ctx.faultEnds();
    },
    async extra(ctx) {
      // Every alert written reaches the team's address once (deliver_alerts).
      await sleep(8000);
      const alerts = await ctx.stack.alerts(0);
      const delivered = ctx.stack.delivered.map((d) => JSON.stringify(d.body));
      const out: string[] = [];
      for (const a of alerts) {
        const n = delivered.filter((d) => d.includes(`"id":${a.id}`) || d.includes(`"alertId":${a.id}`) || d.includes(`"alert_id":${a.id}`)).length;
        if (n > 1) out.push(`alert ${a.id} (${a.kind}) delivered ${n} times`);
      }
      return out;
    },
  },
  ...(['unreachable', 'slow', 'restart', 'drop', 'partition'] as const).map((kind): Scenario => ({
    id: `db-${kind}`, quick: kind === 'restart', runs: 3, everyoneTouched: true,
    title: { unreachable: 'The database unreachable for 15 s (new connections refused, open ones cut)', slow: 'The database slow: 400 ms each way on every exchange, for 30 s', restart: 'The database restarted (every connection cut, refused for 5 s)', drop: 'Every connection to the database dropped once', partition: 'A network partition to the database for 20 s (connections hang, nothing flows)' }[kind],
    should: 'REQ-TECH-93, lib/gateway (a settlement the database cannot take is kept and retried, or spilled), lib/projects (a worker cut off from its lease writes nothing): when the database is back every program recovers by itself, no charge is lost or doubled, every project continues or is raised; the scheduler\'s failed runs show in its heartbeat (health).',
    async inject(ctx) {
      await sleep(500 + ctx.rand() * 3000);
      ctx.faultStarts();
      if (kind === 'unreachable') { ctx.stack.proxy.set({ kind: 'refuse' }); await sleep(15_000); }
      if (kind === 'slow') { ctx.stack.proxy.set({ kind: 'delay', ms: 400 }); await sleep(30_000); }
      if (kind === 'restart') await ctx.stack.proxy.restart(5000);
      if (kind === 'drop') ctx.log(`dropped ${ctx.stack.proxy.drop()} connections`);
      if (kind === 'partition') { ctx.stack.proxy.set({ kind: 'blackhole' }); await sleep(20_000); }
      ctx.stack.proxy.set({ kind: 'pass' });
      ctx.faultEnds();
    },
  })),
  ...(['fail', 'slow', 'hang', 'nospace', 'lie_upload'] as const).map((kind): Scenario => ({
    id: `store-${kind}`, quick: kind === 'fail', runs: 3, everyoneTouched: true,
    title: { fail: 'File storage failing (503) for 20 s', slow: 'File storage slow (3 s a request) for 30 s', hang: 'File storage hanging (no answer) for 20 s', nospace: 'The disk full: the store refuses every upload (no space) for 20 s', lie_upload: 'The store lying: uploads answered "stored" but not stored, for 10 s' }[kind],
    should: 'REQ-TECH-76, 86, lib/projects: a save that cannot be written is retried or fails the turn on our side (ours, raised); nothing recorded as saved is missing from the store; work goes on once the store is back; a record that could not be written is raised (session_record_write_failed) and does not stop the agent.',
    async inject(ctx) {
      await sleep(ctx.rand() * 2000);
      ctx.faultStarts();
      const fault = kind === 'slow' ? { kind: 'slow' as const, ms: 3000 } : { kind };
      ctx.stack.supabase.rules.push({ id: `store-${kind}`, match: () => true, fault });
      await sleep(kind === 'slow' ? 30_000 : kind === 'lie_upload' ? 10_000 : 20_000);
      ctx.stack.supabase.rules.length = 0;
      ctx.faultEnds();
    },
  })),
  ...([['error', 'failing (500)'], ['overloaded', 'overloaded (529)'], ['slow', 'slow (6 s a reply)'], ['garbage', 'answering garbage'], ['bad_json', 'answering broken JSON'], ['unknown_tool', 'calling a tool that does not exist'], ['wrong_types', 'calling tools with nonsense arguments']] as const).map(([kind, what]): Scenario => ({
    id: `model-${kind}`, runs: 2, everyoneTouched: true,
    title: `The model provider ${what} for 20 s, for everyone`,
    should: 'lib/gateway, lib/runner, lib/screening: a failed or nonsense reply is not charged beyond what was billed; the turn fails on the provider\'s side or the agent recovers; screening that cannot be done refuses nothing wrongly and queues nothing (screening_failed raised); once the provider is back new work goes through.',
    async inject(ctx) {
      await sleep(ctx.rand() * 2000);
      ctx.faultStarts();
      const fault = kind === 'error' ? { kind: 'error' as const, status: 500, type: 'api_error' } : kind === 'overloaded' ? { kind: 'error' as const, status: 529, type: 'overloaded_error' } : kind === 'slow' ? { kind: 'slow' as const, ms: 6000 } : { kind: 'nonsense' as const, variant: kind };
      ctx.stack.model.rules.push({ id: `model-${kind}`, match: () => true, fault });
      await sleep(20_000);
      ctx.stack.model.rules.length = 0;
      ctx.faultEnds();
    },
  })),
  {
    id: 'model-hang-one-creator', runs: 2, settleMs: 200_000,
    title: 'The model hangs (no answer, the connection kept open) for every request of ONE creator',
    should: 'REQ-TECH-93: one creator\'s failure does not slow or stop another\'s work; the hung call is raised to the team within the stated time; the creator\'s project stops as a fault or goes on once answers come.',
    async inject(ctx) {
      const victim = ctx.pick(ctx.creators).tag;
      ctx.log(`the model hangs for ${victim}`);
      ctx.faultStarts();
      ctx.stack.model.rules.push({ id: 'hang-one', match: (r) => (r.tag ?? '').startsWith(`${victim}/`) && !r.screening, fault: { kind: 'hang' } });
      ctx.touch(victim);
      await sleep(60_000);
      ctx.stack.model.rules.length = 0;
      ctx.faultEnds();
    },
  },
  ...([['error', { kind: 'error', status: 503, code: 'service_unavailable' }], ['slow', { kind: 'slow', ms: 8000 }], ['hang', { kind: 'hang' }], ['drop', { kind: 'drop' }], ['nonsense', { kind: 'nonsense', variant: 'not_json' }]] as const).map(([kind, fault]): Scenario => ({
    id: `voice-${kind}`, runs: 2, everyoneTouched: true,
    title: `The voice provider ${kind} for every request, for 25 s`,
    should: 'lib/voice, REQ-PROD-61, 80: a try known not billed is returned and retried; an unknown outcome stays charged, is raised once (voice_unconfirmed) and not repeated by the tool; a 200 is never charged twice; the project goes on or stops with the agent told.',
    async inject(ctx) {
      await sleep(ctx.rand() * 1500);
      ctx.faultStarts();
      ctx.stack.voice.rules.push({ id: `voice-${kind}`, match: () => true, fault: fault as never });
      await sleep(25_000);
      ctx.stack.voice.rules.length = 0;
      ctx.faultEnds();
    },
  })),
  {
    id: 'pay-web-kill-mid-webhook', runs: 3,
    title: 'The web server killed in the middle of Stripe\'s notice of a paid plan (as it writes), Stripe sending it again until answered',
    should: 'lib/payments, REQ-MON-12: a notice is recorded and acted on once by its event id; a notice cut in the middle is not half applied; Stripe\'s retry after the restart grants the month\'s plan credits exactly once.',
    async inject(ctx) {
      const c = ctx.pick(ctx.creators);
      ctx.touch(c.tag);
      const s = await subscribeViaApp(ctx, c);
      if (!('invId' in s)) throw new Error(`the plan's checkout was not opened: ${JSON.stringify(s).slice(0, 300)}`);
      const killAt = ctx.pick([/insert into public\.payments_events/i, /insert into public\.credit_entries/i, /payments_subscriptions/i]);
      ctx.log(`kill the web server when it sends ${killAt}`);
      void ctx.atSql(killAt, 'web', () => { ctx.faultStarts(); ctx.stack.proc('web').kill(); ctx.log('SIGKILL to the web server mid-notice'); }, 30_000);
      const a = await deliverUntilOk(ctx, 'checkout.session.completed', s.sessionId);
      const b = await deliverUntilOk(ctx, 'invoice.paid', s.invId);
      ctx.log(`notices answered: checkout ${a.ok} after ${a.tries}, invoice ${b.ok} after ${b.tries}`);
      (ctx as unknown as { payer: Creator }).payer = c;
      ctx.faultEnds();
    },
    async extra(ctx) {
      const c = (ctx as unknown as { payer: Creator }).payer;
      const g = await planGrants(ctx, c.creatorId);
      const want = String(Number(SETTINGS.PLAN_MONTHLY_CREDITS) * 1_000_000);
      return g.n === 1 && g.micro[0] === want ? [] : [`the plan's month was granted ${g.n} time(s) (${g.micro.join(', ')}), not once (${want})`];
    },
  },
  ...([['fail', { kind: 'fail', status: 500 }], ['slow', { kind: 'slow', ms: 8000 }], ['nonsense', { kind: 'nonsense' }]] as const).map(([kind, fault]): Scenario => ({
    id: `pay-stripe-${kind}`, runs: 2,
    title: `Stripe ${kind === 'fail' ? 'failing (500)' : kind === 'slow' ? 'slow (8 s a request)' : 'answering nonsense'} for 25 s while two creators press Subscribe and a notice arrives`,
    should: 'lib/payments, web/: the creator is told plainly that paying could not start (no grant, no charge); a notice that cannot be checked with Stripe is answered non-2xx and Stripe\'s retry applies it once; other creators\' pages and work are not held up by it.',
    async inject(ctx) {
      const [a, b] = [ctx.creators[0], ctx.creators[1]];
      ctx.touch(a.tag, b.tag);
      const first = await subscribeViaApp(ctx, a);
      if (!('invId' in first)) throw new Error(`checkout before the fault failed: ${JSON.stringify(first).slice(0, 200)}`);
      ctx.faultStarts();
      ctx.stack.stripeFaults.rules.push({ id: `stripe-${kind}`, match: () => true, fault: fault as never });
      const presses = [subscribeViaApp(ctx, b), subscribeViaApp(ctx, b), subscribeViaApp(ctx, b)];
      const notice = deliverUntilOk(ctx, 'invoice.paid', first.invId, 120_000);
      await sleep(1500);
      const other = ctx.creators[2];
      const t = await pageTime(other);
      ctx.log(`another creator's page took ${t} ms while Stripe was ${kind}`);
      (ctx as unknown as { pageMs: number }).pageMs = t;
      const answers = await Promise.all(presses);
      ctx.log(`Subscribe during the fault answered: ${answers.map((x) => ('status' in x ? x.status : 'opened')).join(', ')}`);
      await sleep(Math.max(0, 25_000 - (Date.now() - ctx.stack.startedAt) % 1));
      ctx.stack.stripeFaults.rules.length = 0;
      const n = await notice;
      ctx.log(`the notice was answered after ${n.tries} tries: ${n.ok}`);
      (ctx as unknown as { payer: Creator }).payer = a;
      ctx.faultEnds();
    },
    async extra(ctx) {
      const out: string[] = [];
      const a = (ctx as unknown as { payer: Creator }).payer;
      const g = await planGrants(ctx, a.creatorId);
      if (g.n !== 1) out.push(`the plan's month was granted ${g.n} time(s), not once`);
      const t = (ctx as unknown as { pageMs: number }).pageMs;
      if (t > 3000) out.push(`another creator's page took ${(t / 1000).toFixed(1)} s while Stripe was ${kind} (one creator's payment held up others)`);
      return out;
    },
  })),
  ...([['kill', 'killed (docker kill)'], ['gone', 'taken away (docker rm -f)'], ['freeze', 'frozen for 20 s (docker pause), then let go']] as const).map(([kind, what]): Scenario => ({
    id: `render-container-${kind}`, runs: 1, creators: 2, projectsEach: 1, settleMs: 600_000, renderer: true,
    stack: { renderer: 'sandbox' },
    title: `A render's job container ${what} in the middle of the render`,
    should: 'lib/render, lib/host, decision 72: the blocks it ran are charged and no more; its record (container_runs) is closed with how it ended; the agent is told plainly (it tries again); nothing of the container is left; the other creator\'s render is not affected.',
    async inject(ctx) {
      const name = await waitContainer(ctx, 3000 + Math.floor(ctx.rand() * 8000));
      if (!name) throw new Error('no render container appeared');
      ctx.faultStarts();
      const run = ctx.runs.find((r) => true);
      if (kind === 'kill') ctx.log(`docker kill ${name}: ${await docker(['kill', name])}`);
      if (kind === 'gone') ctx.log(`docker rm -f ${name}: ${await docker(['rm', '-f', name])}`);
      if (kind === 'freeze') { ctx.log(`docker pause ${name}: ${await docker(['pause', name])}`); await sleep(20_000); ctx.log(`docker unpause: ${await docker(['unpause', name])}`); }
      ctx.touchAll();
      void run;
      ctx.faultEnds();
    },
  })),
  {
    id: 'render-worker-kill', runs: 1, creators: 2, projectsEach: 1, settleMs: 600_000, renderer: true,
    stack: { renderer: 'sandbox' },
    title: 'The worker driving a render killed (SIGKILL) while its job container runs',
    should: 'lib/host guarantee 11: the container does not outlive the process that started it (its lease: gone within 3 s); the blocks paid stay paid; the project is taken up by the other worker and renders again (charged again: decision 72); the crash is reported.',
    toldBy: (a) => a.kind === 'project_turn_crashed',
    async inject(ctx) {
      const name = await waitContainer(ctx, 3000 + Math.floor(ctx.rand() * 8000));
      if (!name) throw new Error('no render container appeared');
      const holders = new Set<string>();
      for (const r of ctx.runs) { const h = await ctx.holderOf(r.projectId); if (h) holders.add(h.spec.name); }
      const victim = ctx.pick([...holders]);
      ctx.faultStarts();
      await touchHeldBy(ctx, victim);
      signalWorker(ctx, victim, 'SIGKILL');
      const t = Date.now();
      let left = await runContainers(ctx.stack.runId);
      while (left.includes(name) && Date.now() - t < 15_000) { await sleep(250); left = await runContainers(ctx.stack.runId); }
      (ctx as unknown as { goneMs: number | null }).goneMs = left.includes(name) ? null : Date.now() - t;
      ctx.log(`container ${name} ${left.includes(name) ? 'STILL THERE after 15 s' : `gone after ${Date.now() - t} ms`}`);
      ctx.faultEnds();
    },
    async extra(ctx) {
      const g = (ctx as unknown as { goneMs: number | null }).goneMs;
      return g === null ? ['the render container outlived its killed worker by more than 15 s (lib/host promises 3 s)'] : g > 5000 ? [`the render container outlived its killed worker by ${g} ms (lib/host promises about 3 s)`] : [];
    },
  },
  {
    id: 'clock-jump', runs: 2,
    title: 'The wall clock of worker-a jumps 2 hours ahead, then of the scheduler 1 day ahead, then both back',
    stack: { clockFor: ['worker-a', 'scheduler'] },
    should: 'REQ-TECH-93: leases and charges are judged by the database\'s clock or a monotonic one, so a jump of one machine\'s wall clock takes nothing down and charges nothing twice; purchases are not expired early.',
    async inject(ctx) {
      await sleep(ctx.rand() * 2000);
      ctx.faultStarts();
      ctx.stack.setClock('worker-a', 2 * 3600_000);
      await sleep(10_000);
      ctx.stack.setClock('scheduler', 24 * 3600_000);
      await sleep(10_000);
      ctx.stack.setClock('worker-a', -2 * 3600_000);
      await sleep(10_000);
      ctx.stack.setClock('worker-a', 0);
      ctx.stack.setClock('scheduler', 0);
      ctx.touchAll();
      ctx.faultEnds();
    },
  },
  {
    id: 'deploy', quick: true, runs: 3, everyoneTouched: true, quiet: 'a deploy is a normal stop of every program',
    title: 'A deploy: every program replaced (SIGTERM, then a new copy) while work runs',
    should: 'tools/worker/run-worker.ts (a normal stop hands each turn over at its next save point), REQ-TECH-93: nothing lost or charged twice; no crash reported for a normal stop; every project goes on in the new programs.',
    async inject(ctx) {
      await sleep(500 + ctx.rand() * 2000);
      ctx.faultStarts();
      for (const name of ['web', 'scheduler', ...ctx.stack.workerNames]) {
        const p = ctx.stack.proc(name);
        await p.stop(20_000);
        await p.start();
        ctx.log(`replaced ${name}`);
      }
      ctx.faultEnds();
    },
    async extra(ctx) {
      const crashed = (await ctx.stack.alerts(0)).filter((a) => a.kind === 'project_turn_crashed');
      return crashed.length ? [`a deploy (normal stops) was reported as ${crashed.length} crash(es)`] : [];
    },
  },
];

// ---------------------------------------------------------------------------------------------------
// Pairs: chosen where two failures meet on the same state
// ---------------------------------------------------------------------------------------------------
export const PAIRS: Scenario[] = [
  {
    id: 'pair-worker-kill+db-restart', runs: 2, everyoneTouched: true,
    title: 'A worker killed mid-turn while the database restarts',
    should: 'Why this pair: crash recovery (closing the dead worker\'s turn, re-claiming) and money settlement both go through the database; the surviving worker must recover both the lost lease and the cut connections. Should: as each alone.',
    toldBy: (a) => a.kind === 'project_turn_crashed',
    async inject(ctx) {
      await atMoment(ctx, async (holder) => { await touchHeldBy(ctx, holder); signalWorker(ctx, holder, 'SIGKILL'); void ctx.stack.proxy.restart(6000); }, { moments: ['model', 'charge', 'save'] });
      await sleep(7000);
      ctx.faultEnds();
    },
  },
  {
    id: 'pair-worker-kill+store-fail', runs: 2, everyoneTouched: true,
    title: 'A worker killed mid-turn while file storage fails (503) for 20 s',
    should: 'Why this pair: the next worker restores the project\'s files from the store to go on from the last save; with the store failing the restore cannot be done. Should: the project waits or fails ours (raised), never goes on from nothing, and nothing saved is lost.',
    toldBy: (a) => a.kind === 'project_turn_crashed',
    async inject(ctx) {
      await atMoment(ctx, async (holder) => { await touchHeldBy(ctx, holder); signalWorker(ctx, holder, 'SIGKILL'); ctx.stack.supabase.rules.push({ id: 'pair-store', match: () => true, fault: { kind: 'fail' } }); });
      await sleep(20_000);
      ctx.stack.supabase.rules.length = 0;
      ctx.faultEnds();
    },
  },
  {
    id: 'pair-worker-kill+scheduler-kill', runs: 2,
    title: 'A worker killed mid-stream and the scheduler killed at the same moment',
    should: 'Why this pair: a call left open by the dead worker is raised by the scheduler\'s sweep (raise_open_model_calls) and a charge pending is charged by it (charge_pending_model_calls); with the scheduler down too, both wait for it. Should: once both are back, every open call is raised and every pending charge charged.',
    toldBy: (a) => a.kind === 'project_turn_crashed' || a.kind === 'model_call_open',
    async inject(ctx) {
      await atMoment(ctx, async (holder) => { await touchHeldBy(ctx, holder); signalWorker(ctx, holder, 'SIGKILL'); ctx.stack.proc('scheduler').kill(); }, { moments: ['model-mid-stream'] });
      ctx.faultEnds();
    },
  },
  {
    id: 'pair-web+worker-a-kill', runs: 2, everyoneTouched: true,
    title: 'The web server and worker-a (whose screening service the app uses) killed together',
    should: 'Why this pair: the app screens every send through ONE worker\'s service; with both down a creator can neither send nor be screened. Should: both come back, sends work again, nothing charged for a refused send.',
    async inject(ctx) {
      await sleep(ctx.rand() * 3000);
      ctx.faultStarts();
      ctx.stack.proc('web').kill();
      ctx.stack.proc('worker-a').kill();
      await ctx.stack.proc('web').waitReady(60_000);
      await ctx.stack.proc('worker-a').waitReady(60_000);
      ctx.faultEnds();
    },
  },
  {
    id: 'pair-model-hang+worker-kill', runs: 2,
    title: 'One creator\'s model call hangs and the worker holding it is then killed',
    should: 'Why this pair: the hung call holds a worker (each runs one turn at a time) and an open call record; killing that worker must free the project and leave the call raised, not lost.',
    toldBy: (a) => a.kind === 'project_turn_crashed' || a.kind === 'model_call_open',
    async inject(ctx) {
      const run = ctx.pick(ctx.runs);
      ctx.stack.model.rules.push({ id: 'hang', match: (r) => r.tag === run.tag && !r.screening, fault: { kind: 'hang' }, times: 1 });
      const hit = await ctx.atModelRequest((r) => r.tag === run.tag && !r.screening, () => {});
      ctx.log(`hung ${run.tag}: ${hit}`);
      await sleep(3000);
      ctx.faultStarts();
      const h = await ctx.holderOf(run.projectId);
      await touchHeldBy(ctx, h?.spec.name ?? null);
      signalWorker(ctx, h?.spec.name ?? null, 'SIGKILL');
      ctx.touch(run.tag);
      ctx.faultEnds();
    },
  },
  {
    id: 'pair-db-slow+voice-drop', runs: 2, everyoneTouched: true,
    title: 'The database slow (300 ms) while the voice provider drops every connection, for 20 s',
    should: 'Why this pair: an unknown voice outcome writes its charge and its alert (voice_unconfirmed) through the database; with the database slow the alert is retried in the background. Should: every unknown outcome charged once and raised once.',
    async inject(ctx) {
      await sleep(ctx.rand() * 1500);
      ctx.faultStarts();
      ctx.stack.proxy.set({ kind: 'delay', ms: 300 });
      ctx.stack.voice.rules.push({ id: 'drop', match: () => true, fault: { kind: 'drop' } });
      await sleep(20_000);
      ctx.stack.voice.rules.length = 0;
      ctx.stack.proxy.set({ kind: 'pass' });
      ctx.faultEnds();
    },
  },
  {
    id: 'pair-deploy+db-restart', runs: 1, everyoneTouched: true,
    title: 'A deploy while the database restarts',
    should: 'Why this pair: a normal stop hands turns over through the database (drain); with the database restarting the hand-over cannot be written. Should: turns left open are taken up after their lease and reported, nothing charged twice for work not redone.',
    async inject(ctx) {
      await sleep(500 + ctx.rand() * 2000);
      ctx.faultStarts();
      void ctx.stack.proxy.restart(6000);
      for (const name of ['web', 'scheduler', ...ctx.stack.workerNames]) { const p = ctx.stack.proc(name); await p.stop(20_000); await p.start(); }
      ctx.faultEnds();
    },
  },
];

void execFile;
void crashedOrFailed;

export const ALL: Scenario[] = [...ALONE, ...PAIRS];
