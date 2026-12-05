// POST /api/payments/portal: opens Stripe's hosted customer portal (manage or cancel the plan, change the card).
import { startPortal } from '@backend/payments';
import { asCreatorChanging, json } from '@/server/http';
import { paymentsDeps } from '@/server/payments';

export async function POST(req: Request): Promise<Response> {
  return asCreatorChanging(req, async (c) => json({ url: (await startPortal(paymentsDeps(), { creatorId: c.creatorId })).url }));
}
