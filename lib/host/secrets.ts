// The credential guard (REQ-TECH-42): nothing the control plane hands a job's container (environment,
// command lines, the host's labels, the files copied in) may carry a database password, a storage key or a
// provider key. The container is given nothing by default; this guard catches one passed by mistake.
//
// Two checks: (1) the value of any variable in the control plane's own environment whose name says it is a
// credential, found anywhere in what is handed over; (2) the shapes credentials commonly have (a URL with a
// password in it, a private key block, a signed token, well-known key prefixes), so a key that is not in the
// control plane's environment (read from a file, typed into a test) is caught too.
import { HostError } from './types';

/** Names that say a variable holds a credential. */
export const SECRET_NAME = /(KEY|SECRET|TOKEN|PASSWORD|PASSWD|PASSPHRASE|CREDENTIAL|DATABASE_URL|DB_URL|DSN|PRIVATE|AUTH|COOKIE|SESSION|SIGNING|WEBHOOK)/i;

/** Shapes of credentials, each with a name for the error. */
const SHAPES: [string, RegExp][] = [
  ['a URL with a password', /\b[a-z][a-z0-9+.-]*:\/\/[^\s:@/]+:[^\s@/]+@/i],
  ['a private key', /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ['a signed token (JWT)', /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/],
  ['an API key (sk-)', /\bsk-(?:ant-|proj-|live_|test_)?[A-Za-z0-9_-]{20,}/],
  ['an AWS access key id', /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/],
  ['a Supabase secret key', /\bsb_secret_[A-Za-z0-9_-]{16,}/],
  ['a GitHub token', /\bgh[pousr]_[A-Za-z0-9]{30,}/],
  ['a Slack token', /\bxox[abposr]-[A-Za-z0-9-]{10,}/],
  ['a Google API key', /\bAIza[0-9A-Za-z_-]{35}\b/],
  ['a Stripe key', /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}/],
];

/** The control plane's own credential values: variables whose names say so, 8 characters or longer. */
export function controlPlaneSecrets(env: Record<string, string | undefined> = process.env): { name: string; value: string }[] {
  const out: { name: string; value: string }[] = [];
  for (const [name, value] of Object.entries(env)) {
    if (!value || value.length < 8 || !SECRET_NAME.test(name)) continue;
    out.push({ name, value });
  }
  return out;
}

/** What credential `text` holds, described without the value, or null. */
export function findSecret(text: string, env: Record<string, string | undefined> = process.env): string | null {
  for (const s of controlPlaneSecrets(env)) if (text.includes(s.value)) return `the value of the control plane's ${s.name}`;
  for (const [what, re] of SHAPES) if (re.test(text)) return what;
  return null;
}

/** Throws `secret-refused` if any of `items` (where: text) holds a credential. */
export function assertNoSecrets(items: [string, string][], env: Record<string, string | undefined> = process.env): void {
  for (const [where, text] of items) {
    const hit = findSecret(text, env);
    if (hit) throw new HostError('secret-refused', `${where} holds ${hit}; a job's container gets no credential (REQ-TECH-42)`);
  }
}

/** Checks an environment for a container: names that say credential are refused even if the value looks harmless. */
export function assertSafeEnv(env: Record<string, string> | undefined, where: string): [string, string][] {
  if (!env) return [];
  const pairs: [string, string][] = [];
  for (const [name, value] of Object.entries(env)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) throw new HostError('bad-input', `${where}: "${name}" is not a variable name`);
    if (typeof value !== 'string') throw new HostError('bad-input', `${where}: ${name} must be a string (a name alone would pass the control plane's own value through)`);
    if (SECRET_NAME.test(name)) throw new HostError('secret-refused', `${where}: ${name} is named like a credential; a job's container gets no credential (REQ-TECH-42)`);
    assertNoSecrets([[`${where}: ${name}`, value]]);
    if (value.includes('\0') || value.includes('\n')) throw new HostError('bad-input', `${where}: ${name} holds a NUL or a line break`);
    pairs.push([name, value]);
  }
  return pairs;
}
