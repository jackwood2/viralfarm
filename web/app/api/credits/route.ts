// GET /api/credits: the credits page's figures (REQ-PROD-76): no provider cost, no margin, no rate.
import { asCreator, json } from '@/server/http';
import { creditsView } from '@/server/views';

export const dynamic = 'force-dynamic';

export async function GET(): Promise<Response> {
  return asCreator(async (c) => json(await creditsView(c.creatorId)));
}
