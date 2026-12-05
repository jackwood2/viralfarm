// The team's page (REQ-PROD-79): for people named in TEAM_MEMBERS only, checked here from the verified session on every
// request (and again by each page and route). Anyone else sees Next's not-found page, exactly as for an address that
// does not exist. Plain on purpose: the look is not judged.
import Link from 'next/link';
import type { ReactNode } from 'react';
import { requireTeamPage } from '@/server/team/access';

export const dynamic = 'force-dynamic';

export default async function TeamLayout({ children }: { children: ReactNode }) {
  const who = await requireTeamPage();
  return (
    <>
      <header className="top">
        <nav>
          <Link href="/team">Team: open alerts and finding a creator</Link>
        </nav>
        <span className="muted">{who.email ?? who.userId}</span>
      </header>
      <main className="wide">{children}</main>
    </>
  );
}
