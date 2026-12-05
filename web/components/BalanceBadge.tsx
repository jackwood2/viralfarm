'use client';
// The credit balance, on every signed-in page (REQ-PROD-76), asked for again every few seconds, so a payment's credits
// appear without a reload once Stripe's notice has arrived.
import { useEffect, useState } from 'react';
import { getJson } from './api';

export function BalanceBadge({ initial, pollMs }: { initial: string; pollMs: number }) {
  const [text, setText] = useState(initial);
  useEffect(() => {
    let live = true;
    const tick = async () => {
      const r = await getJson<{ balanceText?: string }>('/api/me');
      if (live && r.ok && typeof r.body.balanceText === 'string') setText(r.body.balanceText);
    };
    const t = setInterval(tick, pollMs);
    return () => { live = false; clearInterval(t); };
  }, [pollMs]);
  return <span data-testid="balance">Credits: <strong>{text}</strong></span>;
}
