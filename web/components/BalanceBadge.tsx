'use client';
// The credit balance, on every signed-in page (REQ-PROD-76), asked for again every few seconds, so a payment's credits
// appear without a reload once Stripe's notice has arrived.
import { useState } from 'react';
import { usePoll } from './poll';

export function BalanceBadge({ initial, pollMs }: { initial: string; pollMs: number }) {
  const [text, setText] = useState(initial);
  usePoll<{ balanceText?: string }>('/api/me', pollMs, (b) => { if (typeof b.balanceText === 'string') setText(b.balanceText); });
  return <span data-testid="balance">Credits: <strong>{text}</strong></span>;
}
