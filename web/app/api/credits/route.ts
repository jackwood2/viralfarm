// GET /api/credits: the credits page's figures (REQ-PROD-76): no provider cost, no margin, no rate.
import { asCreatorPolling, json } from '@/server/http';
import { creditsPoll } from '@/server/views';

export const dynamic = 'force-dynamic';

export async function GET(req: Request): Promise<Response> {
  return asCreatorPolling(async (c) => json(await creditsPoll(c.creatorId, new URL(req.url).searchParams.get('since'))));
}
