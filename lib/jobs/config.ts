// The jobs code's config constants, in one place, read from environment variables.
//
// MAX_ATTEMPTS is decided: REQ-PROD-50 fixes it at 3, so it is not read from the environment, and
// the database holds the same number in a CHECK (supabase/migrations/*_jobs.sql).
// LEASE_SECONDS has no decided value (docs/research/job-queue-patterns.md proposes 2 minutes); the
// default is a placeholder for tests and local runs, not a decision.
// MAX_CONCURRENT_JOBS (REQ-PROD-56) has no decided value and no default: it waits on one measured
// job (docs/DECISIONS-PENDING.md). Claiming without it fails loudly.

export interface JobsConfig {
  /** REQ-TECH-46: how long a claim holds a job without being renewed. */
  leaseSeconds: number;
  /** REQ-PROD-56, REQ-TECH-49: jobs a creator may have running at once. */
  maxConcurrentJobs: number | undefined;
  /** REQ-PROD-50: attempts per stage. Always 3. */
  maxAttempts: 3;
}

export const MAX_ATTEMPTS = 3 as const;
const PLACEHOLDER_LEASE_SECONDS = 120;

function wholeNumber(env: Record<string, string | undefined>, name: string, min: number): number | undefined {
  const raw = env[name];
  if (raw === undefined || raw === '') return undefined;
  if (!/^\d+$/.test(raw.trim())) throw new Error(`${name} must be a whole number, got "${raw}"`);
  const n = Number(raw.trim());
  if (!Number.isSafeInteger(n) || n < min) throw new Error(`${name} must be a whole number of at least ${min}, got "${raw}"`);
  return n;
}

export function loadJobsConfig(env: Record<string, string | undefined> = process.env): JobsConfig {
  return {
    leaseSeconds: wholeNumber(env, 'LEASE_SECONDS', 1) ?? PLACEHOLDER_LEASE_SECONDS,
    maxConcurrentJobs: wholeNumber(env, 'MAX_CONCURRENT_JOBS', 1),
    maxAttempts: MAX_ATTEMPTS,
  };
}
