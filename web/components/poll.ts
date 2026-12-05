'use client';
// How the pages ask the server again for what they show: one request at a time (the next is only planned when the
// last has answered, so slow answers never pile up), every `everyMs`; told 429 (too many requests: server/limits.ts),
// the page waits what Retry-After says and then asks less often (twice as long each time, up to a minute), as it does
// after any failure; back to `everyMs` after an answer. With `stamped`, the page sends the stamp of what it shows
// (`since`) and the server answers {unchanged: true} from one query when nothing has changed; every tenth request, or
// whenever `wantFull()` says so, it asks for everything.
import { useCallback, useEffect, useRef } from 'react';

const MAX_WAIT_MS = 60_000;

export function usePoll<T extends object>(
  url: string,
  everyMs: number,
  onData: (body: T) => void,
  o: { stamped?: boolean; wantFull?: () => boolean } = {},
): () => Promise<void> {
  const stamp = useRef<string | null>(null);
  const count = useRef(0);
  const data = useRef(onData);
  data.current = onData;
  const opts = useRef(o);
  opts.current = o;

  const ask = useCallback(async (full: boolean): Promise<{ status: number; retryAfter: number }> => {
    const since = opts.current.stamped && !full && stamp.current ? stamp.current : null;
    const r = await fetch(since ? `${url}${url.includes('?') ? '&' : '?'}since=${encodeURIComponent(since)}` : url, { credentials: 'same-origin', cache: 'no-store' });
    if (r.status === 401) {
      window.location.href = '/sign-in';
      return { status: 401, retryAfter: 0 };
    }
    const retryAfter = Number(r.headers.get('retry-after') ?? 0) || 0;
    if (!r.ok) return { status: r.status, retryAfter };
    const body = (await r.json().catch(() => null)) as (T & { stamp?: string; unchanged?: boolean }) | null;
    if (!body) return { status: 500, retryAfter: 0 };
    if (typeof body.stamp === 'string') stamp.current = body.stamp;
    if (!body.unchanged) data.current(body);
    return { status: r.status, retryAfter };
  }, [url]);

  useEffect(() => {
    let live = true;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let wait = everyMs;
    const tick = async () => {
      if (!live) return;
      count.current += 1;
      const full = count.current % 10 === 0 || (opts.current.wantFull?.() ?? false);
      let r: { status: number; retryAfter: number };
      try {
        r = await ask(full);
      } catch {
        r = { status: 0, retryAfter: 0 };
      }
      if (!live) return;
      if (r.status >= 200 && r.status < 300) wait = everyMs;
      else wait = Math.min(MAX_WAIT_MS, Math.max(wait * 2, r.retryAfter * 1000));
      timer = setTimeout(() => void tick(), wait);
    };
    timer = setTimeout(() => void tick(), everyMs);
    return () => { live = false; if (timer) clearTimeout(timer); };
  }, [ask, everyMs]);

  // Asks for everything at once (after the creator sent something, for one).
  return useCallback(async () => { await ask(true).catch(() => undefined); }, [ask]);
}
