// Every signed-in page: the session is checked here (and by the proxy before), the creator account made if new
// (REQ-TECH-92), and the balance shown (REQ-PROD-76).
import Link from 'next/link';
import { redirect } from 'next/navigation';
import type { ReactNode } from 'react';
import { requireCreator, type Creator } from '@/server/session';
import { balanceView } from '@/server/views';
import { BalanceBadge } from '@/components/BalanceBadge';
import { BALANCE_POLL_MS } from '@/server/constants';

export const dynamic = 'force-dynamic';

export default async function AppLayout({ children }: { children: ReactNode }) {
  let c: Creator;
  try {
    c = await requireCreator();
  } catch {
    redirect('/sign-in');
  }
  const b = await balanceView(c.creatorId);
  return (
    <>
      <header className="top">
        <nav>
          <Link href="/">Projects</Link>
          <Link href="/credits">Credits and plan</Link>
        </nav>
        <BalanceBadge initial={b.balanceText} pollMs={BALANCE_POLL_MS} />
        <span className="muted">{c.email}</span>
        <form method="post" action="/auth/signout"><button type="submit">Sign out</button></form>
      </header>
      <main>{children}</main>
    </>
  );
}
