// Starts the web app or the worker on this machine with ONLY the settings that process needs:
// web/local.settings.env (test values), then the repository's root .env (the owner's secrets), filtered by name.
//
//   node web/scripts/run.mjs web             # next start (build first: npm --prefix web run build)
//   node web/scripts/run.mjs worker --dry    # the worker, scripted model and stand-ins: spends nothing
//   node web/scripts/run.mjs worker          # the worker, REAL: Anthropic and ElevenLabs, charged to creators' credits
//
// SCREENING_SECRET and MEDIA_LINK_SECRET, when not set, are made once and kept in tmp/web-local-secrets.env (git-ignored),
// so the app and the worker share them. Nothing is printed but names.
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const WEB = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ROOT = path.resolve(WEB, '..');
const [what, ...rest] = process.argv.slice(2);
if (what !== 'web' && what !== 'worker') {
  process.stderr.write('usage: node web/scripts/run.mjs web | worker [--dry]\n');
  process.exit(2);
}

function parse(file) {
  const out = {};
  if (!fs.existsSync(file)) return out;
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
    if (!m || line.trim().startsWith('#')) continue;
    out[m[1]] = m[2].replace(/\s+#.*$/, '').replace(/^(['"])(.*)\1$/, '$2');
  }
  return out;
}

const SETTINGS = [
  'CREDIT_COVERS_USD_MICROS', 'CREDITS_PER_USD', 'PLAN_MONTHLY_CREDITS', 'FREE_TIER_CREDITS', 'ROLLOVER_CAP_CREDITS', 'BOUGHT_CREDITS_MONTHS',
  'FREE_ALLOWANCE_ACCOUNTS', 'OPEN_MODEL_CALL_ALERT_MINUTES', 'REFERENCE_MAX_PIXELS', 'REFERENCE_MAX_COUNT', 'CODE_MAX_FILES', 'CODE_MAX_FILE_BYTES', 'CODE_MAX_TOTAL_BYTES',
  'VOICE_MAX_FILES', 'VOICE_MAX_FILE_BYTES', 'VIDEO_MAX_BYTES', 'PROJECT_LEASE_MS', 'MEDIA_LINK_SECONDS', 'PROJECT_STORE_DIR',
  'SCREENING_SECRET', 'DATABASE_URL', 'SUPABASE_DB_URL', 'DATABASE_CA_FILE', 'DATABASE_TLS_INSECURE',
  // lib/projects' store (projectStoreFromEnv): PROJECT_STORE=local (PROJECT_STORE_DIR) or supabase (the bucket, the
  // project's address and its secret key, for the app's signed links and the worker's files alike).
  'PROJECT_STORE', 'PROJECT_STORE_BUCKET', 'SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY',
];
const ALLOW = {
  web: [...SETTINGS, 'APP_ORIGIN', 'SUPABASE_ANON_KEY', 'SUPABASE_PUBLISHABLE_KEY', 'SCREENING_URL', 'MEDIA_LINK_SECRET',
    'STRIPE_SECRET_KEY', 'STRIPE_WEBHOOK_SECRET', 'STRIPE_PLAN_PRICE_ID', 'PLAN_PRICE_CENTS', 'PLAN_CURRENCY', 'CREDIT_PACKS',
    'PLANS', 'PLAN_END_KEEP_CREDITS', 'TEAM_MEMBERS',
    'CHECKOUT_SUCCESS_URL', 'CHECKOUT_CANCEL_URL', 'PORTAL_RETURN_URL', 'WEB_DB_POOL_MAX',
    'CHECKOUT_LIMIT', 'CHECKOUT_LIMIT_WINDOW_SECONDS', 'POLL_BURST', 'POLL_PER_SECOND', 'VF_WEB_DIST_DIR'],
  worker: [...SETTINGS, 'SCREENING_PORT', 'WORKER_DATA_DIR', 'WORKER_RENDERER', 'WORKER_DB_POOL_MAX', 'WORKER_STOP_GRACE_MS', 'AGENT_MODEL', 'SCREEN_MODEL', 'SCREEN_EFFORT',
    'LOW_CREDITS_THRESHOLD', 'AGENT_MAX_TURNS', 'AGENT_MAX_OUTPUT_TOKENS', 'AGENT_EFFORT', 'AGENT_PROMPT_CACHE_1H', 'ANTHROPIC_API_KEY',
    'ELEVENLABS_API_KEY', 'VOICE_MODEL', 'VOICE_ID', 'VOICE_USD_MICROS_PER_CHARACTER', 'VOICE_RETRIES', 'VOICE_MAX_CHARACTERS', 'VOICE_OUTPUT_FORMAT'],
};

const secretsFile = path.join(ROOT, 'tmp', 'web-local-secrets.env');
const merged = { ...parse(path.join(WEB, 'local.settings.env')), ...parse(path.join(ROOT, '.env')), ...parse(secretsFile) };
for (const name of ['SCREENING_SECRET', 'MEDIA_LINK_SECRET']) {
  if (!merged[name] || merged[name].length < 32) {
    merged[name] = randomBytes(32).toString('hex');
    fs.mkdirSync(path.dirname(secretsFile), { recursive: true });
    fs.appendFileSync(secretsFile, `${name}=${merged[name]}\n`, { mode: 0o600 });
  }
}
if (what === 'worker' && !rest.includes('--dry') && merged.WORKER_RENDERER === undefined) merged.WORKER_RENDERER = 'sandbox';
// RENDER_* settings (lib/render) go to the worker as they are.
const env = { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', LANG: 'C.UTF-8', NEXT_TELEMETRY_DISABLED: '1' };
for (const [k, v] of Object.entries(merged)) if (ALLOW[what].includes(k) || (what === 'worker' && k.startsWith('RENDER_'))) env[k] = v;
for (const k of ['PROJECT_STORE_DIR', 'WORKER_DATA_DIR']) if (env[k] && !path.isAbsolute(env[k])) env[k] = path.join(ROOT, env[k]);
// The Supabase store needs no folder: the files are in the bucket (both processes must say the same PROJECT_STORE).
if (env.PROJECT_STORE === 'supabase') delete env.PROJECT_STORE_DIR;
if (env.PROJECT_STORE_DIR) fs.mkdirSync(env.PROJECT_STORE_DIR, { recursive: true });

let cmd;
let args;
let cwd;
if (what === 'web') {
  const port = new URL(env.APP_ORIGIN ?? 'http://localhost:3000').port || '3000';
  cmd = process.execPath;
  args = [path.join(WEB, 'node_modules', 'next', 'dist', 'bin', 'next'), 'start', '-p', port, ...rest];
  cwd = WEB;
} else {
  cmd = process.execPath;
  args = ['--import', 'tsx', path.join(ROOT, 'tools', 'worker', 'run-worker.ts'), ...rest];
  cwd = ROOT;
}
process.stdout.write(`starting ${what} with: ${Object.keys(env).sort().join(', ')}\n`);
const child = spawn(cmd, args, { cwd, env, stdio: 'inherit' });
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => child.kill(sig));
child.on('exit', (code) => process.exit(code ?? 1));
