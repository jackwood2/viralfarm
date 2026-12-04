// The studio's settings: read once at start from the environment, every missing one named in one error.
// tools/studio/README.md lists them. Keys are copied out of process.env here and deleted from it, so nothing started
// later (the Agent SDK's process, ffmpeg) can inherit them; they are never printed.
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

export type RendererChoice = 'standin' | 'sandbox' | 'sandbox-gpu' | 'local-gpu-test-only';

/** The renderer's name as shown on the page and in the start-up log. */
export function rendererLabelFor(r: RendererChoice): string {
  if (r === 'sandbox') return 'sandbox (lib/render, in a job container)';
  if (r === 'sandbox-gpu') return 'sandbox-gpu (lib/render, in a job container on the graphics card)';
  if (r === 'local-gpu-test-only') return 'local-gpu-test-only (lib/render, UNSANDBOXED on this machine)';
  return 'standin (lib/runner stand-in; a test picture, not the film)';
}

export interface StudioConfig {
  dry: boolean;
  port: number;
  /** The full URL of the studio's own database (created and migrated if missing). */
  databaseUrl: string;
  /** Where the store, the turns' workspaces, the spend file and the gateway's spill file live. */
  dataDir: string;
  spendLimitUsdMicros: number;
  /** Counted against the limit for a model call the gateway could not measure (abandoned with no usage). */
  unmeasuredCallUsdMicros: number;
  /** Whole credits given at the first start, if fewer than the limit buys. */
  startCredits: number | null;
  uploadMaxBytes: number;
  renderer: RendererChoice;
  coversUsdMicros: number;
  /** The settings handed to lib/credits, lib/projects, lib/screening, lib/voice, lib/render. No key is in it. */
  env: Record<string, string>;
  /** lib/runner's settings (AGENT_*, LOW_CREDITS_THRESHOLD). */
  runnerSettings: Record<string, string>;
  /** Held privately: handed only to the gateway (Anthropic) and the voice tool (ElevenLabs), and only in a real run. */
  secrets: { anthropicKey: string | null; elevenLabsKey: string | null };
}

export class StudioConfigError extends Error {}

/** Required in every mode. */
const ALWAYS = [
  'STUDIO_SPEND_LIMIT_USD', 'STUDIO_DATABASE_URL', 'STUDIO_UNMEASURED_CALL_USD', 'STUDIO_UPLOAD_MAX_BYTES',
  'AGENT_MODEL', 'SCREEN_MODEL', 'LOW_CREDITS_THRESHOLD',
  'CREDIT_COVERS_USD_MICROS', 'CREDITS_PER_USD',
  'REFERENCE_MAX_PIXELS', 'REFERENCE_MAX_COUNT', 'CODE_MAX_FILES', 'CODE_MAX_FILE_BYTES', 'CODE_MAX_TOTAL_BYTES',
  'VOICE_MAX_FILES', 'VOICE_MAX_FILE_BYTES', 'VIDEO_MAX_BYTES', 'PROJECT_LEASE_MS',
] as const;

/**
 * Required for a real run only (a dry run uses the scripted model and the stand-in voice). AGENT_MAX_OUTPUT_TOKENS is
 * the one setting that bounds how far the last request can pass the spend limit (unset, the CLI asks for 128,000
 * output tokens a request): a real run refuses to start without it.
 */
const REAL_ONLY = [
  'ANTHROPIC_API_KEY', 'ELEVENLABS_API_KEY', 'AGENT_MAX_OUTPUT_TOKENS',
  'VOICE_MODEL', 'VOICE_ID', 'VOICE_USD_MICROS_PER_CHARACTER', 'VOICE_RETRIES', 'VOICE_MAX_CHARACTERS',
] as const;

/** Passed on to the modules when set (each module checks its own). */
const OPTIONAL_PASSED = [
  'AGENT_EFFORT', 'AGENT_MAX_OUTPUT_TOKENS', 'AGENT_MAX_TURNS', 'AGENT_PROMPT_CACHE_1H', 'SCREEN_EFFORT',
  'BOUGHT_CREDITS_MONTHS', 'VOICE_OUTPUT_FORMAT',
];

const SECRET_NAMES = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ELEVENLABS_API_KEY'];

function usdToMicros(name: string, raw: string, allowZero = false): number {
  const s = raw.trim();
  if (!/^\d+(\.\d{1,6})?$/.test(s)) throw new StudioConfigError(`${name} must be a number of US dollars (up to 6 decimals), got "${raw}"`);
  const [whole, frac = ''] = s.split('.');
  const micros = Number(whole) * 1_000_000 + Number((frac + '000000').slice(0, 6));
  if (!Number.isSafeInteger(micros) || (!allowZero && micros <= 0)) throw new StudioConfigError(`${name} must be above 0, got "${raw}"`);
  return micros;
}

function wholeAtLeast(name: string, raw: string, min: number): number {
  const s = raw.trim();
  const n = Number(s);
  if (!/^\d+$/.test(s) || !Number.isSafeInteger(n) || n < min) throw new StudioConfigError(`${name} must be a whole number of at least ${min}, got "${raw}"`);
  return n;
}

/**
 * Reads the settings. `source` is process.env by default; keys found there are removed from it (whatever the source,
 * process.env's copies are removed).
 */
export function readConfig(argv: string[], source: Record<string, string | undefined> = process.env): StudioConfig {
  const dry = argv.includes('--dry');
  const portArg = argv.indexOf('--port');
  const portRaw = portArg >= 0 ? argv[portArg + 1] : source.STUDIO_PORT ?? '4777';
  const port = wholeAtLeast('--port / STUDIO_PORT', String(portRaw), 0);
  if (port > 65535) throw new StudioConfigError('the port must be at most 65535');

  const secrets = {
    anthropicKey: source.ANTHROPIC_API_KEY?.trim() || null,
    elevenLabsKey: source.ELEVENLABS_API_KEY?.trim() || null,
  };
  // Checked BEFORE the keys are deleted from process.env: `source` is process.env by default (S1 of
  // docs/verification/projects-runner-render-2026-12-04.md: deleting first made every real start refuse).
  const required: string[] = dry ? [...ALWAYS] : [...ALWAYS, ...REAL_ONLY];
  if (source.STUDIO_RENDERER?.trim() === 'sandbox-gpu') required.push('RENDER_GPU_IMAGE');
  const missing = required.filter((n) => !source[n]?.trim());
  for (const n of SECRET_NAMES) delete process.env[n];
  if (missing.length) {
    throw new StudioConfigError(`refusing to start: these settings are not set (see tools/studio/README.md): ${missing.join(', ')}`);
  }
  const get = (n: string) => source[n]!.trim();

  const renderer = (source.STUDIO_RENDERER?.trim() || 'standin') as RendererChoice;
  if (!['standin', 'sandbox', 'sandbox-gpu', 'local-gpu-test-only'].includes(renderer)) {
    throw new StudioConfigError(`STUDIO_RENDERER must be standin, sandbox, sandbox-gpu or local-gpu-test-only, got "${renderer}"`);
  }

  const env: Record<string, string> = {};
  for (const n of [...ALWAYS, ...REAL_ONLY, ...OPTIONAL_PASSED]) {
    if (SECRET_NAMES.includes(n) || n.startsWith('STUDIO_')) continue;
    const v = source[n]?.trim();
    if (v) env[n] = v;
  }
  // lib/render's and the render pipeline's own settings (RENDER_*, the pipeline's, the worker's, lib/host's): with a
  // real renderer, every setting of the environment whose name does not look like a secret is passed on.
  if (renderer !== 'standin') {
    for (const [k, v] of Object.entries(source)) {
      if (v === undefined || k in env || SECRET_NAMES.includes(k) || /KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL|DATABASE_URL/i.test(k)) continue;
      env[k] = v;
    }
    env.RENDER_MODE = renderer;
  }

  const runnerSettings: Record<string, string> = {};
  for (const n of ['AGENT_MODEL', 'LOW_CREDITS_THRESHOLD', 'AGENT_EFFORT', 'AGENT_MAX_OUTPUT_TOKENS', 'AGENT_MAX_TURNS', 'AGENT_PROMPT_CACHE_1H']) {
    const v = source[n]?.trim();
    if (v) runnerSettings[n] = v;
  }

  const dataDirRaw = source.STUDIO_DATA_DIR?.trim() || path.join('tmp', 'studio');
  const startRaw = source.STUDIO_START_CREDITS?.trim();
  let databaseUrl: string;
  try {
    const u = new URL(get('STUDIO_DATABASE_URL'));
    if (!/^postgres(ql)?:$/.test(u.protocol) || u.pathname.length < 2) throw new Error('not a database URL');
    databaseUrl = u.toString();
  } catch {
    throw new StudioConfigError('STUDIO_DATABASE_URL must be a postgres:// URL naming a database');
  }
  if (!/^\/[a-z_][a-z0-9_]{0,62}$/.test(new URL(databaseUrl).pathname)) {
    throw new StudioConfigError('the database named in STUDIO_DATABASE_URL must be lower-case letters, digits and _');
  }

  return {
    dry,
    port,
    databaseUrl,
    dataDir: path.resolve(ROOT, dataDirRaw),
    spendLimitUsdMicros: usdToMicros('STUDIO_SPEND_LIMIT_USD', get('STUDIO_SPEND_LIMIT_USD')),
    unmeasuredCallUsdMicros: usdToMicros('STUDIO_UNMEASURED_CALL_USD', get('STUDIO_UNMEASURED_CALL_USD'), true),
    startCredits: startRaw ? wholeAtLeast('STUDIO_START_CREDITS', startRaw, 0) : null,
    uploadMaxBytes: wholeAtLeast('STUDIO_UPLOAD_MAX_BYTES', get('STUDIO_UPLOAD_MAX_BYTES'), 1),
    renderer,
    coversUsdMicros: wholeAtLeast('CREDIT_COVERS_USD_MICROS', get('CREDIT_COVERS_USD_MICROS'), 1),
    env,
    runnerSettings,
    // In a dry run the keys are used for nothing (the gateway gets a placeholder); they are kept only so that
    // every line printed and every reply sent can be checked not to hold them.
    secrets,
  };
}

/** Every value that must never be printed or sent. */
export function secretValues(c: StudioConfig): string[] {
  return [c.secrets.anthropicKey, c.secrets.elevenLabsKey].filter((s): s is string => !!s && s.length >= 4);
}
