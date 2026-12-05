// A local stand-in for the part of Supabase Auth (GoTrue, /auth/v1) the web app uses, for the web tests that must be
// deterministic and offline (tests/req-prod-38 ... 41, 73 ... 77, req-tech-91, 92). The real project is exercised by
// tests/web-supabase-remote.spec.ts instead.
//
// WHAT IT FAKES, exactly:
//   GET  /auth/v1/settings                 {external: {email: true, google: <switchable>}, disable_signup, mailer_autoconfirm: false}
//   GET  /auth/v1/.well-known/jwks.json    one ES256 public key with a kid (as the real project publishes: measured)
//   POST /auth/v1/signup                   email + password; a new email gets an UNCONFIRMED user and a confirmation
//                                          email in `outbox`; an email already confirmed gets an obfuscated user and no
//                                          email (as Supabase documents); no session (email confirmation is on, as on
//                                          the real project)
//   POST /auth/v1/token?grant_type=password|refresh_token|pkce
//   GET  /auth/v1/user, PUT /auth/v1/user (password change), POST /auth/v1/logout
//   POST /auth/v1/recover, POST /auth/v1/resend   always 200; an email only when the account exists
//   GET  /auth/v1/verify?token&type&redirect_to   the emailed link: valid -> redirect_to?code=<auth code> (the PKCE
//                                          flow); expired or used -> redirect_to?error=access_denied&error_code=otp_expired
//   GET  /auth/v1/authorize?provider=google        disabled -> 400 validation_failed "provider is not enabled";
//                                          enabled -> as if the person chose `googleAccount` at Google: the identity
//                                          is linked to the user with the same (verified) email, or a new user is
//                                          made; -> redirect_to?code=<auth code>
// Access tokens are ES256 JWTs with Supabase's claims (sub, email, role "authenticated", aud, session_id, ...).
// Repeated wrong passwords for one email (more than `rateLimitAfter` in a row) answer 429 over_request_rate_limit.
//   GET  /auth/v1/admin/users?page&per_page&filter, GET /auth/v1/admin/users/<id>   the admin API's two reads (for the
//                                          team's page, REQ-PROD-79), answering only to STANDIN_SERVICE_KEY as apikey and
//                                          bearer, as the real one answers only to the secret key; `filter` matches
//                                          part of the email, as GoTrue's does
//   `allowUnconfirmedSignIn`: plays a project whose sign-in lets an unconfirmed email in (Confirm email off for sign-in,
//                                          or an identity whose email is not verified), so the back end's own check
//                                          (REQ-PROD-38 as amended, web/server/guard.ts) can be tested; `confirm(email)`
//                                          confirms a user as the emailed link would.
// NOT faked: phone, MFA, magic links, anonymous users, SAML, email templates, captcha, the rest of the admin API.
import http from 'node:http';
import { createHash, generateKeyPairSync, randomBytes, randomUUID, scryptSync, sign, timingSafeEqual, verify, type KeyObject } from 'node:crypto';
import type { AddressInfo } from 'node:net';

export const STANDIN_PUBLISHABLE_KEY = 'sb_publishable_standin_for_tests_only';
/** The stand-in's secret key: the only key its admin API answers to. */
export const STANDIN_SERVICE_KEY = 'sb_secret_standin_for_tests_only_0123456789';

interface User {
  id: string;
  email: string;
  passwordHash: string | null;
  confirmedAt: string | null;
  providers: string[];
  createdAt: string;
}

interface Pending {
  userId: string;
  type: 'signup' | 'recovery';
  codeChallenge: string | null;
  expiresAt: number;
  used: boolean;
}

interface FlowState {
  userId: string;
  codeChallenge: string | null;
  provider: string;
  expiresAt: number;
  used: boolean;
}

export interface Mail { to: string; kind: 'signup' | 'recovery'; link: string; at: number }

const b64url = (b: Buffer | string) => Buffer.from(b).toString('base64url');

export class AuthStandIn {
  url = '';
  googleEnabled = false;
  googleAccount: { email: string } | null = null;
  rateLimitAfter = 5;
  readonly users = new Map<string, User>();
  readonly outbox: Mail[] = [];
  readonly requests: { method: string; path: string }[] = [];
  private readonly pending = new Map<string, Pending>();
  private readonly flows = new Map<string, FlowState>();
  private readonly refresh = new Map<string, { userId: string; sessionId: string; revoked: boolean }>();
  private readonly loggedOutSessions = new Set<string>();
  private readonly failures = new Map<string, number>();
  private readonly kid = randomUUID();
  private readonly priv: KeyObject;
  private readonly pub: KeyObject;
  private readonly pubJwk: Record<string, unknown>;
  private server: http.Server | null = null;

  constructor() {
    const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    this.priv = privateKey;
    this.pub = publicKey;
    this.pubJwk = { ...publicKey.export({ format: 'jwk' }), kid: this.kid, alg: 'ES256', use: 'sig', key_ops: ['verify'] };
  }

  async start(): Promise<void> {
    this.server = http.createServer((req, res) => void this.handle(req, res).catch((e) => this.send(res, 500, { code: 'unexpected_failure', msg: String(e?.message ?? e) })));
    await new Promise<void>((r) => this.server!.listen(0, '127.0.0.1', r));
    this.url = `http://127.0.0.1:${(this.server!.address() as AddressInfo).port}`;
  }

  async stop(): Promise<void> {
    if (!this.server) return;
    this.server.closeAllConnections();
    await new Promise<void>((r) => this.server!.close(() => r()));
  }

  // --- what a test does directly --------------------------------------------------------------

  /** When true, a password sign-in is allowed before the email is confirmed (see the header). */
  allowUnconfirmedSignIn = false;

  /** Confirms the user's email now, as following the emailed link would. */
  confirm(email: string): void {
    const u = this.userByEmail(email);
    if (!u) throw new Error(`no user ${email}`);
    u.confirmedAt = new Date().toISOString();
  }

  /** A user made as the admin API would (confirmed: no email). */
  createUser(email: string, password: string | null, o: { confirmed?: boolean; provider?: string } = {}): User {
    const u: User = {
      id: randomUUID(), email: email.toLowerCase(), passwordHash: password ? this.hash(password) : null,
      confirmedAt: o.confirmed === false ? null : new Date().toISOString(), providers: [o.provider ?? 'email'], createdAt: new Date().toISOString(),
    };
    this.users.set(u.id, u);
    return u;
  }

  userByEmail(email: string): User | undefined {
    return [...this.users.values()].find((u) => u.email === email.toLowerCase());
  }

  lastMail(to: string, kind?: Mail['kind']): Mail | undefined {
    return [...this.outbox].reverse().find((m) => m.to === to.toLowerCase() && (!kind || m.kind === kind));
  }

  /** Every emailed link not yet used expires now. */
  expireLinks(): void {
    for (const p of this.pending.values()) p.expiresAt = 0;
  }

  /** A valid access token for a user (tests that call routes without a browser). */
  accessTokenFor(userId: string): string {
    return this.session(this.users.get(userId)!, 'password').access_token as string;
  }

  // --- the HTTP side ------------------------------------------------------------------------

  private hash(pw: string): string {
    const salt = randomBytes(16);
    return `${salt.toString('hex')}:${scryptSync(pw, salt, 32).toString('hex')}`;
  }

  private passwordOk(u: User, pw: string): boolean {
    if (!u.passwordHash) return false;
    const [salt, h] = u.passwordHash.split(':');
    const got = scryptSync(pw, Buffer.from(salt, 'hex'), 32);
    return timingSafeEqual(got, Buffer.from(h, 'hex'));
  }

  private jwt(claims: Record<string, unknown>): string {
    const head = b64url(JSON.stringify({ alg: 'ES256', kid: this.kid, typ: 'JWT' }));
    const body = b64url(JSON.stringify(claims));
    const sig = sign('sha256', Buffer.from(`${head}.${body}`), { key: this.priv, dsaEncoding: 'ieee-p1363' });
    return `${head}.${body}.${b64url(sig)}`;
  }

  private publicUser(u: User): Record<string, unknown> {
    return {
      id: u.id, aud: 'authenticated', role: 'authenticated', email: u.email, email_confirmed_at: u.confirmedAt, confirmed_at: u.confirmedAt,
      phone: '', app_metadata: { provider: u.providers[0], providers: u.providers }, user_metadata: {},
      identities: u.providers.map((p) => ({ id: randomUUID(), user_id: u.id, provider: p, identity_data: { email: u.email, email_verified: true, sub: u.id } })),
      created_at: u.createdAt, updated_at: new Date().toISOString(), is_anonymous: false,
    };
  }

  private session(u: User, method: string, sessionId: string = randomUUID()): Record<string, unknown> {
    const now = Math.floor(Date.now() / 1000);
    const access = this.jwt({
      aud: 'authenticated', exp: now + 3600, iat: now, iss: `${this.url}/auth/v1`, sub: u.id, email: u.email, phone: '',
      app_metadata: { provider: u.providers[0], providers: u.providers }, user_metadata: {}, role: 'authenticated', aal: 'aal1',
      amr: [{ method, timestamp: now }], session_id: sessionId, is_anonymous: false,
    });
    const rt = randomBytes(18).toString('base64url');
    this.refresh.set(rt, { userId: u.id, sessionId, revoked: false });
    return { access_token: access, token_type: 'bearer', expires_in: 3600, expires_at: now + 3600, refresh_token: rt, user: this.publicUser(u) };
  }

  private userFromBearer(req: http.IncomingMessage): { user: User; sessionId: string } | null {
    const m = /^Bearer (.+)$/.exec(String(req.headers.authorization ?? ''));
    if (!m) return null;
    const [h, b, s] = m[1].split('.');
    if (!h || !b || !s) return null;
    const head = JSON.parse(Buffer.from(h, 'base64url').toString());
    if (head.kid !== this.kid) return null;
    const ok = verify('sha256', Buffer.from(`${h}.${b}`), { key: this.pub, dsaEncoding: 'ieee-p1363' }, Buffer.from(s, 'base64url'));
    if (!ok) return null;
    const claims = JSON.parse(Buffer.from(b, 'base64url').toString());
    if (claims.exp < Math.floor(Date.now() / 1000) || this.loggedOutSessions.has(claims.session_id)) return null;
    const user = this.users.get(claims.sub);
    return user ? { user, sessionId: claims.session_id } : null;
  }

  private send(res: http.ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
    res.writeHead(status, { 'content-type': 'application/json', 'x-supabase-api-version': '2024-01-01', ...headers });
    res.end(body === null ? undefined : JSON.stringify(body));
  }

  private redirect(res: http.ServerResponse, to: string): void {
    res.writeHead(303, { location: to });
    res.end();
  }

  private async body(req: http.IncomingMessage): Promise<Record<string, any>> {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const t = Buffer.concat(chunks).toString('utf8');
    return t ? JSON.parse(t) : {};
  }

  private mail(u: User, type: Pending['type'], redirectTo: string, codeChallenge: string | null): void {
    const token = randomBytes(20).toString('hex');
    this.pending.set(token, { userId: u.id, type, codeChallenge, expiresAt: Date.now() + 3600_000, used: false });
    const link = `${this.url}/auth/v1/verify?token=${token}&type=${type}&redirect_to=${encodeURIComponent(redirectTo)}`;
    this.outbox.push({ to: u.email, kind: type, link, at: Date.now() });
  }

  private flow(userId: string, codeChallenge: string | null, provider: string): string {
    const code = randomUUID();
    this.flows.set(code, { userId, codeChallenge, provider, expiresAt: Date.now() + 600_000, used: false });
    return code;
  }

  private withQuery(to: string, q: Record<string, string>): string {
    const u = new URL(to);
    for (const [k, v] of Object.entries(q)) u.searchParams.set(k, v);
    return u.toString();
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const u = new URL(req.url ?? '/', this.url);
    const p = u.pathname.replace(/^\/auth\/v1/, '');
    this.requests.push({ method: req.method ?? '', path: p });
    const redirectTo = u.searchParams.get('redirect_to') ?? 'http://127.0.0.1/';

    if (req.method === 'GET' && p === '/settings') return this.send(res, 200, { external: { email: true, google: this.googleEnabled, phone: false }, disable_signup: false, mailer_autoconfirm: false, phone_autoconfirm: false });
    if (req.method === 'GET' && p === '/.well-known/jwks.json') return this.send(res, 200, { keys: [this.pubJwk] });

    if (req.method === 'GET' && p.startsWith('/admin/users')) {
      if (req.headers.apikey !== STANDIN_SERVICE_KEY || req.headers.authorization !== `Bearer ${STANDIN_SERVICE_KEY}`) {
        return this.send(res, 403, { code: 'not_admin', msg: 'User not allowed' });
      }
      const one = /^\/admin\/users\/([0-9a-f-]{36})$/.exec(p);
      if (one) {
        const user = this.users.get(one[1]);
        return user ? this.send(res, 200, this.publicUser(user)) : this.send(res, 404, { code: 'user_not_found', msg: 'User not found' });
      }
      const page = Math.max(1, Number(u.searchParams.get('page') ?? 1));
      const per = Math.min(1000, Math.max(1, Number(u.searchParams.get('per_page') ?? 50)));
      const filter = (u.searchParams.get('filter') ?? '').toLowerCase();
      const all = [...this.users.values()].filter((x) => !filter || x.email.includes(filter));
      return this.send(res, 200, { users: all.slice((page - 1) * per, page * per).map((x) => this.publicUser(x)), aud: 'authenticated' });
    }

    if (req.method === 'POST' && p === '/signup') {
      const b = await this.body(req);
      const email = String(b.email ?? '').toLowerCase();
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return this.send(res, 400, { code: 'validation_failed', msg: 'Unable to validate email address: invalid format' });
      if (String(b.password ?? '').length < 6) return this.send(res, 422, { code: 'weak_password', msg: 'Password should be at least 6 characters.', weak_password: { reasons: ['length'] } });
      const found = this.userByEmail(email);
      if (found && found.confirmedAt) {
        // Supabase: an obfuscated user, no email sent (prevents finding out who has an account).
        return this.send(res, 200, { id: randomUUID(), aud: 'authenticated', role: 'authenticated', email, phone: '', confirmation_sent_at: new Date().toISOString(), app_metadata: {}, user_metadata: {}, identities: [], created_at: new Date().toISOString(), updated_at: new Date().toISOString(), is_anonymous: false });
      }
      const user = found ?? this.createUser(email, String(b.password), { confirmed: false });
      if (found) user.passwordHash = this.hash(String(b.password));
      this.mail(user, 'signup', redirectTo, b.code_challenge ?? null);
      return this.send(res, 200, { ...this.publicUser(user), confirmation_sent_at: new Date().toISOString() });
    }

    if (req.method === 'POST' && p === '/token') {
      const grant = u.searchParams.get('grant_type');
      const b = await this.body(req);
      if (grant === 'password') {
        const email = String(b.email ?? '').toLowerCase();
        if ((this.failures.get(email) ?? 0) >= this.rateLimitAfter) return this.send(res, 429, { code: 'over_request_rate_limit', msg: 'Request rate limit reached' });
        const user = this.userByEmail(email);
        if (!user || !this.passwordOk(user, String(b.password ?? ''))) {
          this.failures.set(email, (this.failures.get(email) ?? 0) + 1);
          return this.send(res, 400, { code: 'invalid_credentials', msg: 'Invalid login credentials' });
        }
        if (!user.confirmedAt && !this.allowUnconfirmedSignIn) return this.send(res, 400, { code: 'email_not_confirmed', msg: 'Email not confirmed' });
        this.failures.delete(email);
        return this.send(res, 200, this.session(user, 'password'));
      }
      if (grant === 'refresh_token') {
        const r = this.refresh.get(String(b.refresh_token ?? ''));
        if (!r || r.revoked || this.loggedOutSessions.has(r.sessionId)) return this.send(res, 400, { code: 'refresh_token_not_found', msg: 'Invalid Refresh Token: Refresh Token Not Found' });
        r.revoked = true;
        return this.send(res, 200, this.session(this.users.get(r.userId)!, 'password', r.sessionId));
      }
      if (grant === 'pkce') {
        const f = this.flows.get(String(b.auth_code ?? ''));
        if (!f || f.used || f.expiresAt < Date.now()) return this.send(res, 404, { code: 'flow_state_not_found', msg: 'invalid flow state, no valid flow state found' });
        const verifier = String(b.code_verifier ?? '');
        const challenge = createHash('sha256').update(verifier).digest('base64url');
        if (f.codeChallenge && f.codeChallenge !== challenge) return this.send(res, 400, { code: 'bad_code_verifier', msg: 'code challenge does not match previously saved code verifier' });
        f.used = true;
        return this.send(res, 200, this.session(this.users.get(f.userId)!, f.provider === 'email' ? 'otp' : 'oauth'));
      }
      return this.send(res, 400, { code: 'validation_failed', msg: 'unsupported grant_type' });
    }

    if (p === '/user') {
      const who = this.userFromBearer(req);
      if (!who) return this.send(res, 401, { code: 'bad_jwt', msg: 'invalid JWT' });
      if (req.method === 'GET') return this.send(res, 200, this.publicUser(who.user));
      if (req.method === 'PUT') {
        const b = await this.body(req);
        if (typeof b.password === 'string') {
          if (b.password.length < 6) return this.send(res, 422, { code: 'weak_password', msg: 'Password should be at least 6 characters.', weak_password: { reasons: ['length'] } });
          who.user.passwordHash = this.hash(b.password);
        }
        return this.send(res, 200, this.publicUser(who.user));
      }
    }

    if (req.method === 'POST' && p === '/logout') {
      const who = this.userFromBearer(req);
      if (who) {
        this.loggedOutSessions.add(who.sessionId);
        for (const r of this.refresh.values()) if (r.sessionId === who.sessionId) r.revoked = true;
      }
      return this.send(res, 204, null);
    }

    if (req.method === 'POST' && (p === '/recover' || p === '/resend')) {
      const b = await this.body(req);
      const user = this.userByEmail(String(b.email ?? ''));
      if (p === '/recover' && user) this.mail(user, 'recovery', redirectTo, b.code_challenge ?? null);
      if (p === '/resend' && user && !user.confirmedAt) this.mail(user, 'signup', redirectTo, b.code_challenge ?? null);
      return this.send(res, 200, {});
    }

    if (req.method === 'GET' && p === '/verify') {
      const t = this.pending.get(u.searchParams.get('token') ?? '');
      if (!t || t.used || t.expiresAt < Date.now()) {
        return this.redirect(res, this.withQuery(redirectTo, { error: 'access_denied', error_code: 'otp_expired', error_description: 'Email link is invalid or has expired' }));
      }
      t.used = true;
      const user = this.users.get(t.userId)!;
      if (t.type === 'signup') user.confirmedAt = new Date().toISOString();
      const code = this.flow(user.id, t.codeChallenge, 'email');
      return this.redirect(res, this.withQuery(redirectTo, { code }));
    }

    if (req.method === 'GET' && p === '/authorize') {
      if (u.searchParams.get('provider') !== 'google' || !this.googleEnabled) return this.send(res, 400, { code: 'validation_failed', msg: 'Unsupported provider: provider is not enabled' });
      if (!this.googleAccount) return this.redirect(res, this.withQuery(redirectTo, { error: 'access_denied', error_description: 'no Google account chosen' }));
      const email = this.googleAccount.email.toLowerCase();
      let user = this.userByEmail(email);
      if (user) {
        // Automatic linking: Google says the email is verified, so the identity joins the user with that email.
        if (!user.providers.includes('google')) user.providers.push('google');
        if (!user.confirmedAt) { user.confirmedAt = new Date().toISOString(); user.passwordHash = null; user.providers = ['google']; }
      } else {
        user = this.createUser(email, null, { provider: 'google' });
      }
      const code = this.flow(user.id, u.searchParams.get('code_challenge'), 'google');
      return this.redirect(res, this.withQuery(redirectTo, { code }));
    }

    return this.send(res, 404, { code: 'not_found', msg: `the stand-in does not serve ${req.method} ${p}` });
  }
}
