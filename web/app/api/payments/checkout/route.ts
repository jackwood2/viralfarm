// POST /api/payments/checkout {kind: "plan"} | {kind: "pack", pack}: opens Stripe's hosted payment page for the creator
// signed in (DECISIONS-PENDING 92) and answers its address; the page sends the browser there. Paying grants nothing
// by itself: Stripe's signed notice does (/api/stripe/webhook).
import { startPackCheckout, startPlanCheckout } from '@backend/payments';
import { asCreatorChanging, BODY, HttpError, json, readJson } from '@/server/http';
import { paymentsDeps } from '@/server/payments';
import { requireCanWork } from '@/server/guard';

export async function POST(req: Request): Promise<Response> {
  return asCreatorChanging(req, async (c) => {
    await requireCanWork(c); // REQ-PROD-38, 79: an unconfirmed or blocked account buys nothing
    const b = await readJson(req, BODY.payment);
    if (b.kind === 'plan') {
      // Decision 103: the plan asked for, by our key (may be left out while one plan is on sale).
      const planKey = typeof b.plan === 'string' && /^[a-z0-9_-]{1,40}$/.test(b.plan) ? b.plan : undefined;
      return json({ url: (await startPlanCheckout(paymentsDeps(), { creatorId: c.creatorId, planKey })).url });
    }
    if (b.kind === 'pack' && typeof b.pack === 'string' && /^[a-z0-9_-]{1,40}$/.test(b.pack)) {
      return json({ url: (await startPackCheckout(paymentsDeps(), { creatorId: c.creatorId, packKey: b.pack })).url });
    }
    throw new HttpError(400, 'Choose the plan or a pack of credits.');
  });
}
