import { requireCreator } from '@/server/session';
import { creditsView } from '@/server/views';
import { CreditsPage } from '@/components/Credits';
import { BALANCE_POLL_MS } from '@/server/constants';

export const dynamic = 'force-dynamic';

export default async function Page({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const q = await searchParams;
  const c = await requireCreator();
  const v = await creditsView(c.creatorId);
  const returned = q.returned === 'paid' || q.returned === 'cancelled' ? q.returned : null;
  return <CreditsPage initial={v} pollMs={BALANCE_POLL_MS} returned={returned} />;
}
