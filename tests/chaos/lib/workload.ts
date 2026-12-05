// Creators using the web app over HTTP, as their browser would (the same routes, the Origin header, the session
// cookies), without a browser. Each creator's ideas carry the marker `[chaos <creator>/<project>]` so the stand-ins can
// tell whose request they are answering.
import { randomBytes } from 'node:crypto';
import type { Stack } from './stack';

export interface ProjectRun {
  tag: string;
  creator: Creator;
  projectId: string;
  sentAt: number;
  /** When it reached its normal end (a video shown, the project waiting for the creator), if it did. */
  doneAt: number | null;
  /** Stays null for a project the scenario did not touch. */
  touched: boolean;
}

export class Creator {
  cookies = new Map<string, string>();
  creatorId = '';
  readonly projects: ProjectRun[] = [];
  constructor(readonly stack: Stack, readonly tag: string, readonly email: string, readonly password: string) {}

  private cookieHeader(): string { return [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; '); }
  private keep(res: Response) {
    for (const c of res.headers.getSetCookie()) {
      const [pair] = c.split(';');
      const i = pair.indexOf('=');
      const k = pair.slice(0, i).trim();
      const v = pair.slice(i + 1).trim();
      if (/max-age=0|expires=thu, 01 jan 1970/i.test(c) || v === '') this.cookies.delete(k);
      else this.cookies.set(k, v);
    }
  }

  async request(path: string, init: { method?: string; json?: unknown; form?: FormData; timeoutMs?: number } = {}): Promise<{ status: number; body: any }> {
    const headers: Record<string, string> = { origin: this.stack.appOrigin, cookie: this.cookieHeader() };
    let body: BodyInit | undefined;
    if (init.json !== undefined) { headers['content-type'] = 'application/json'; body = JSON.stringify(init.json); }
    if (init.form) body = init.form;
    const res = await fetch(`${this.stack.appOrigin}${path}`, { method: init.method ?? (body ? 'POST' : 'GET'), headers, body, redirect: 'manual', signal: AbortSignal.timeout(init.timeoutMs ?? 30_000) });
    this.keep(res);
    const text = await res.text();
    let parsed: unknown = text;
    try { parsed = JSON.parse(text); } catch { /* not JSON */ }
    return { status: res.status, body: parsed };
  }

  async signIn(): Promise<void> {
    const r = await this.request('/auth/sign-in', { json: { email: this.email, password: this.password } });
    if (r.status !== 200) throw new Error(`sign-in ${r.status}: ${JSON.stringify(r.body).slice(0, 300)}`);
    const u = this.stack.supabase.auth.userByEmail(this.email);
    const { rows } = await this.stack.db.pool.query(`select id from public.creators where user_id = $1`, [u?.id]);
    if (!rows[0]) throw new Error('no creator row after sign-in');
    this.creatorId = rows[0].id;
  }

  /** A new project with an idea that wants the video. Returns its run; throws if the app did not take it. */
  async startProject(n: number, o: { wants?: 'video' | 'plan'; extra?: string; retryMs?: number } = {}): Promise<ProjectRun> {
    const tag = `${this.tag}/p${n}`;
    const form = new FormData();
    form.set('description', `A short film about the sea at dawn. ${o.extra ?? ''} [chaos ${tag}]`);
    form.set('wants', o.wants ?? 'video');
    const end = Date.now() + (o.retryMs ?? 0);
    for (;;) {
      let r: { status: number; body: any };
      try { r = await this.request('/api/projects', { form }); } catch (e) { r = { status: 0, body: String(e) }; }
      if (r.status === 201 && r.body?.projectId && r.body.sent) {
        const run: ProjectRun = { tag, creator: this, projectId: r.body.projectId, sentAt: Date.now(), doneAt: null, touched: false };
        this.projects.push(run);
        return run;
      }
      if (Date.now() > end) throw new Error(`project not started: ${r.status} ${JSON.stringify(r.body).slice(0, 300)}`);
      await new Promise((res) => setTimeout(res, 1000));
    }
  }
}

export async function makeCreators(stack: Stack, n: number, credits: number): Promise<Creator[]> {
  const out: Creator[] = [];
  for (let i = 0; i < n; i++) {
    const tag = `c${i + 1}`;
    const email = `chaos-${tag}-${randomBytes(3).toString('hex')}@example.com`;
    const password = `pw-${randomBytes(8).toString('hex')}`;
    stack.supabase.auth.createUser(email, password);
    const c = new Creator(stack, tag, email, password);
    await c.signIn();
    await stack.give(c.creatorId, credits);
    out.push(c);
  }
  return out;
}

export interface ProjectRow { id: string; status: string; creator_id: string; updated_at: Date; lease_expires_at: Date | null; lease_holder: string | null }

export async function projectRows(stack: Stack): Promise<ProjectRow[]> {
  return (await stack.db.pool.query(`select id, status, creator_id, updated_at, lease_expires_at, lease_holder from public.projects order by created_at`)).rows;
}

/** The project's last closed turn's outcome, or null. */
export async function lastOutcome(stack: Stack, projectId: string): Promise<{ outcome: string | null; ended_at: Date | null; ours: boolean | null; internal_reason: string | null } | null> {
  const { rows } = await stack.db.pool.query(`select outcome, ended_at, ours, internal_reason from public.project_turns where project_id = $1 order by started_at desc limit 1`, [projectId]);
  return rows[0] ?? null;
}

/** A project reached its normal end (waiting for the creator, its latest turn's outcome a normal one): when, or null. */
export async function doneAt(stack: Stack, projectId: string): Promise<number | null> {
  const { rows } = await stack.db.pool.query(
    `select p.status, t.outcome, t.ended_at from public.projects p
       left join lateral (select outcome, ended_at from public.project_turns t where t.project_id = p.id order by started_at desc limit 1) t on true
      where p.id = $1`, [projectId]);
  const r = rows[0];
  return r?.status === 'awaiting_input' && stack.normalOutcomes.includes(r?.outcome) && r.ended_at ? new Date(r.ended_at).getTime() : null;
}

export async function isDone(stack: Stack, projectId: string): Promise<boolean> { return (await doneAt(stack, projectId)) !== null; }

/** Polls every project of `runs` until each is done or `ms` passes; sets doneAt. */
export async function watchDone(stack: Stack, runs: ProjectRun[], ms: number, stopEarly?: () => boolean): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    for (const r of runs) if (r.doneAt === null) r.doneAt = await doneAt(stack, r.projectId);
    if (runs.every((r) => r.doneAt !== null)) return;
    if (stopEarly?.()) return;
    await new Promise((res) => setTimeout(res, 500));
  }
}
