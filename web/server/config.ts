// The web server's settings, read from the environment on the server only. Nothing here is ever sent to a browser
// except `supabaseUrl` and `publishableKey` (the project's address and its public key: REQ-TECH-91).
//
// Names (web/.env.example lists them all):
//   DATABASE_URL (or SUPABASE_DB_URL)   the database; every connection runs `set role service_role` itself (db.ts)
//   SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY (or SUPABASE_ANON_KEY)   Supabase Auth, the public key
//   APP_ORIGIN                           this app's own address, e.g. http://localhost:3000 (origin checks, links)
//   PROJECT_STORE_DIR                    lib/projects' local-folder store, shared with the worker
//   SCREENING_URL, SCREENING_SECRET      the worker's screening service (tools/worker/run-worker.ts)
//   MEDIA_LINK_SECRET, MEDIA_LINK_SECONDS   the short-lived links to a video or a reference (media-link.ts)
//   STRIPE_* and lib/payments' settings, lib/credits' and lib/projects' settings: read by those modules
import { DEFAULT_MEDIA_LINK_SECONDS } from './constants';

export class ConfigError extends Error {}

function need(name: string, ...alternatives: string[]): string {
  for (const n of [name, ...alternatives]) {
    const v = process.env[n]?.trim();
    if (v) return v;
  }
  throw new ConfigError(`the web server needs ${[name, ...alternatives].join(' or ')} (web/.env.example)`);
}

export interface WebConfig {
  databaseUrl: string;
  supabaseUrl: string;
  publishableKey: string;
  appOrigin: string;
  storeDir: string;
  screeningUrl: string;
  screeningSecret: string;
  mediaSecret: string;
  mediaSeconds: number;
}

let cached: WebConfig | null = null;

export function config(): WebConfig {
  if (cached) return cached;
  const appOrigin = new URL(need('APP_ORIGIN')).origin;
  const mediaSecret = need('MEDIA_LINK_SECRET');
  if (mediaSecret.length < 32) throw new ConfigError('MEDIA_LINK_SECRET must be at least 32 characters');
  const screeningSecret = need('SCREENING_SECRET');
  if (screeningSecret.length < 32) throw new ConfigError('SCREENING_SECRET must be at least 32 characters');
  const secondsRaw = process.env.MEDIA_LINK_SECONDS?.trim();
  const mediaSeconds = secondsRaw ? Number(secondsRaw) : DEFAULT_MEDIA_LINK_SECONDS;
  if (!Number.isSafeInteger(mediaSeconds) || mediaSeconds < 10 || mediaSeconds > 86_400) throw new ConfigError('MEDIA_LINK_SECONDS must be a whole number from 10 to 86400');
  cached = {
    databaseUrl: need('DATABASE_URL', 'SUPABASE_DB_URL'),
    supabaseUrl: need('SUPABASE_URL').replace(/\/+$/, ''),
    publishableKey: need('SUPABASE_PUBLISHABLE_KEY', 'SUPABASE_ANON_KEY'),
    appOrigin,
    storeDir: need('PROJECT_STORE_DIR'),
    screeningUrl: need('SCREENING_URL').replace(/\/+$/, ''),
    screeningSecret,
    mediaSecret,
    mediaSeconds,
  };
  return cached;
}

/**
 * Every value the server holds that must never reach a browser: no response is sent that contains one (http.ts).
 * Read from the environment by name, so a key added to the environment later is covered too.
 */
export function secretValues(): string[] {
  const names = [
    'DATABASE_URL', 'SUPABASE_DB_URL', 'SUPABASE_SERVICE_ROLE_KEY', 'SUPABASE_SECRET_KEY', 'STRIPE_SECRET_KEY',
    'STRIPE_WEBHOOK_SECRET', 'SCREENING_SECRET', 'MEDIA_LINK_SECRET', 'ANTHROPIC_API_KEY', 'ELEVENLABS_API_KEY',
    'MODAL_TOKEN_ID', 'MODAL_TOKEN_SECRET',
  ];
  const out: string[] = [];
  for (const n of names) {
    const v = process.env[n]?.trim();
    if (v && v.length >= 8) out.push(v);
  }
  // The database's password on its own, too (it can appear without the rest of the address).
  for (const n of ['DATABASE_URL', 'SUPABASE_DB_URL']) {
    const v = process.env[n]?.trim();
    if (!v) continue;
    try {
      const p = decodeURIComponent(new URL(v).password);
      if (p.length >= 6) out.push(p);
    } catch {
      /* not a URL */
    }
  }
  return out;
}
