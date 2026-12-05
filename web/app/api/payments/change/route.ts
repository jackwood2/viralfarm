// POST /api/payments/change {plan}: REQ-MON-16, the creator moves their active plan to another (lib/payments changePlan):
// to a dearer plan at once, charged in full, a new month from today; to a cheaper one at the end of the month already
// paid for; back to the plan paid for, a waiting downgrade is cancelled. Credits come only from Stripe's notice of a paid
// invoice, never from this answer. An unconfirmed or blocked account is refused first (REQ-PROD-38, 79).
import { changePlan, PaymentsError } from '@backend/payments';
import { asCreatorChanging, BODY, HttpError, json, readJson } from '@/server/http';
import { paymentsDeps } from '@/server/payments';
import { requireCanWork } from '@/server/guard';

const day = (d: Date) => d.toISOString().slice(0, 10);

export async function POST(req: Request): Promise<Response> {
  return asCreatorChanging(req, async (c) => {
    await requireCanWork(c);
    const b = await readJson(req, BODY.payment);
    if (typeof b.plan !== 'string' || !/^[a-z0-9_-]{1,40}$/.test(b.plan)) throw new HttpError(400, 'Choose a plan.');
    try {
      const r = await changePlan(paymentsDeps(), { creatorId: c.creatorId, planKey: b.plan });
      const message = r.kind === 'upgrade'
        ? (r.payment === 'paid'
          ? `You are now on the ${r.to} plan. It was charged in full and a new month starts today; its credits appear here as soon as the payment is confirmed to us.`
          : `The payment for the ${r.to} plan did not go through, so nothing changed. You can pay it from "Manage or cancel the plan".`)
        : r.kind === 'downgrade'
          ? `Your plan changes to ${r.to} at the end of the month you have paid for${r.takesEffectAt ? ` (${day(r.takesEffectAt)})` : ''}. Until then nothing changes.`
          : r.kind === 'downgrade_cancelled'
            ? `You stay on the ${r.to} plan: the change you asked for before is cancelled. Nothing was charged.`
            : `You are already on the ${r.to} plan.`;
      return json({ ok: true, kind: r.kind, message });
    } catch (e) {
      if (e instanceof PaymentsError && e.code === 'no_paid_plan') throw new HttpError(409, 'You have no plan to change. Subscribe to a plan first.');
      throw e;
    }
  }, 'plan_change');
}
