// GET /api/me: the creator signed in and their balance, for the balance shown on every page (REQ-PROD-76).
import { asCreatorPolling, json } from '@/server/http';
import { balanceView } from '@/server/views';
import { accountState } from '@/server/guard';

export const dynamic = 'force-dynamic';

export async function GET(): Promise<Response> {
  return asCreatorPolling(async (c) => json({ email: c.email, ...(await balanceView(c.creatorId)), account: await accountState(c) }));
}
