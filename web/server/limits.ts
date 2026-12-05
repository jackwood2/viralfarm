// How often one creator may poll (docs/verification/web-and-fixes-2026-12-05.md, W2 new fault 1: one creator hammering
// the polling route slowed every other creator in proportion). A bucket per signed-in user, in this server process:
// POLL_BURST requests at once, refilled at POLL_PER_SECOND a second. Checked after the session and BEFORE any database
// work, so a creator over the limit costs a signature check and nothing else. The pages ask every 3 to 5 seconds, a
// few tabs at most; a page told 429 waits for Retry-After and then asks less often (components/poll.ts).
//
// Per process: on a host that runs several copies of the app, each copy keeps its own buckets, so a creator may reach
// the limit once per copy. Neither number is a product value (stated in docs/handover/fix-web-payments.md).

const n = (name: string, dflt: number, min: number, max: number): number => {
  const v = Number(process.env[name]?.trim() || dflt);
  return Number.isFinite(v) && v >= min && v <= max ? v : dflt;
};

interface Bucket { tokens: number; at: number }
const buckets = new Map<string, Bucket>();
const MAX_BUCKETS = 50_000;

/**
 * 0 when the user may poll now (one token taken), else the whole seconds to wait. POLL_BURST (default 40) and
 * POLL_PER_SECOND (default 2) are read each time, so a test or an operator can change them without a rebuild.
 */
export function pollAllowed(userId: string, now = Date.now()): number {
  const burst = n('POLL_BURST', 40, 1, 1000);
  const rate = n('POLL_PER_SECOND', 2, 0.01, 1000);
  let b = buckets.get(userId);
  if (!b) {
    if (buckets.size >= MAX_BUCKETS) {
      // The oldest buckets go first (a Map keeps insertion order); a dropped one starts full again.
      for (const k of buckets.keys()) { buckets.delete(k); if (buckets.size < MAX_BUCKETS * 0.9) break; }
    }
    b = { tokens: burst, at: now };
    buckets.set(userId, b);
  }
  b.tokens = Math.min(burst, b.tokens + ((now - b.at) / 1000) * rate);
  b.at = now;
  if (b.tokens >= 1) {
    b.tokens -= 1;
    return 0;
  }
  return Math.max(1, Math.ceil((1 - b.tokens) / rate));
}
