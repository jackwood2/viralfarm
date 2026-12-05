// A stand-in for the parts of Stripe's REST API lib/payments uses, as a local http server, for every deterministic and
// adversarial payments test. It answers like Stripe's documented shapes (docs.stripe.com/api, retrieved 2026-12-05):
// form-encoded requests, JSON objects with `id`, `object` and `livemode`, `{error: {type, code, message}}` on failure,
// 404 for an object it does not hold, the Idempotency-Key header honoured on POST. Tests put objects into it directly
// (a subscription, an invoice, a completed session) to play what Stripe's side would have done after a payment.
import http from 'node:http';
import { randomBytes } from 'node:crypto';
import type { AddressInfo } from 'node:net';

export const STANDIN_KEY = 'sk_test_standin_not_a_real_key';

export interface RecordedRequest {
  method: string;
  path: string;
  query: URLSearchParams;
  form: URLSearchParams;
  headers: http.IncomingHttpHeaders;
}

export interface PriceDef {
  id: string;
  unit_amount: number;
  currency: string;
  recurring: boolean;
}

const rid = (prefix: string) => `${prefix}_${randomBytes(9).toString('hex')}`;
type Obj = Record<string, any> & { id: string; object: string };

export class StripeStandIn {
  url = '';
  readonly requests: RecordedRequest[] = [];
  readonly prices = new Map<string, PriceDef>();
  readonly customers = new Map<string, Obj>();
  readonly sessions = new Map<string, Obj>();
  readonly invoices = new Map<string, Obj>();
  readonly subscriptions = new Map<string, Obj>();
  readonly charges = new Map<string, Obj>();
  readonly disputes = new Map<string, Obj>();
  /** Refunds made through POST /v1/refunds (docs.stripe.com/api/refunds/create). */
  readonly refunds = new Map<string, Obj>();
  /** When set, POST /v1/refunds answers with this HTTP status (to play a refund that fails). */
  failRefunds: number | null = null;
  private readonly idem = new Map<string, Obj>();
  private server?: http.Server;
  /** When set, every GET answers with this HTTP status (to play an outage). */
  failGets: number | null = null;
  /** When true, every object returned carries livemode: true (to play a live-mode answer). */
  liveObjects = false;
  /** Called just before an expire request is answered (to play a page paid at that very moment). */
  onExpire: ((sessionId: string) => void) | null = null;
  /**
   * REQ-MON-16: when true, the payment of an upgrade's invoice fails (a declined card): the invoice stays open and, with
   * payment_behavior=pending_if_incomplete, the change is held in `pending_update` and not applied (as Stripe documents).
   */
  declineUpgrades = false;
  /** The time the stand-in takes as "now" for a billing cycle reset (seconds); the wall clock when null. */
  nowSeconds: number | null = null;
  /** Every subscription update asked for (POST /v1/subscriptions/:id), in order. */
  readonly updates: { subscription: string; form: URLSearchParams }[] = [];
  /** Strictly increasing `created` times, so "older" and "newer" are well defined. */
  private clock = Math.floor(Date.now() / 1000);

  constructor(private readonly key = STANDIN_KEY) {}

  async start(): Promise<void> {
    this.server = http.createServer((req, res) => void this.handle(req, res));
    await new Promise<void>((r) => this.server!.listen(0, '127.0.0.1', r));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  async stop(): Promise<void> {
    await new Promise<void>((r) => this.server?.close(() => r()));
  }

  addPrice(p: PriceDef): void {
    this.prices.set(p.id, p);
  }

  // ---- What Stripe's side does after a payment, played by a test ----

  addSubscription(o: { customer: string; priceId: string; status?: string; periodStart: number; periodEnd: number; cancelAtPeriodEnd?: boolean; created?: number }): Obj {
    const s: Obj = {
      id: rid('sub'), object: 'subscription', livemode: false, customer: o.customer, status: o.status ?? 'active',
      created: o.created ?? ++this.clock, cancel_at_period_end: o.cancelAtPeriodEnd ?? false, canceled_at: null,
      cancellation_details: { comment: null, feedback: null, reason: null },
      items: { object: 'list', data: [{ id: rid('si'), object: 'subscription_item', current_period_start: o.periodStart, current_period_end: o.periodEnd, price: { id: o.priceId, object: 'price' }, quantity: 1 }] },
    };
    this.subscriptions.set(s.id, s);
    return s;
  }

  addInvoice(o: {
    customer: string; subscription: string | null; status?: string; amountPaid: number; currency: string;
    billingReason?: string; lines: { price: string; quantity?: number; periodStart: number; periodEnd: number }[];
  }): Obj {
    const inv: Obj = {
      id: rid('in'), object: 'invoice', livemode: false, customer: o.customer, status: o.status ?? 'paid', created: ++this.clock,
      // Not a field of the API's invoice: the payment behind it, answered through GET /v1/invoice_payments.
      _paymentIntent: rid('pi'),
      amount_paid: o.amountPaid, currency: o.currency, billing_reason: o.billingReason ?? 'subscription_create', attempt_count: 1,
      parent: o.subscription ? { type: 'subscription_details', subscription_details: { subscription: o.subscription } } : null,
      lines: {
        object: 'list', has_more: false,
        data: o.lines.map((l) => ({
          id: rid('il'), object: 'line_item', amount: o.amountPaid, currency: o.currency, quantity: l.quantity ?? 1,
          period: { start: l.periodStart, end: l.periodEnd },
          pricing: { type: 'price_details', price_details: { price: l.price, product: 'prod_x' } },
        })),
      },
    };
    this.invoices.set(inv.id, inv);
    return inv;
  }

  /** The hosted page completed: payment taken (paid), pending (unpaid), and so on. */
  completeSession(id: string, o: { paymentStatus: 'paid' | 'unpaid' | 'no_payment_required'; subscription?: string; paymentIntent?: string; amountTotal?: number; currency?: string }): Obj {
    const s = this.sessions.get(id);
    if (!s) throw new Error(`no session ${id}`);
    s.status = 'complete';
    s.payment_status = o.paymentStatus;
    if (o.subscription) s.subscription = o.subscription;
    if (s.mode === 'payment') s.payment_intent = o.paymentIntent ?? s.payment_intent ?? rid('pi');
    if (o.amountTotal !== undefined) s.amount_total = o.amountTotal;
    if (o.currency !== undefined) s.currency = o.currency;
    return s;
  }

  addCharge(o: { customer: string | null; paymentIntent: string | null; amountRefunded?: number; currency?: string }): Obj {
    const c: Obj = { id: rid('ch'), object: 'charge', livemode: false, customer: o.customer, payment_intent: o.paymentIntent, amount_refunded: o.amountRefunded ?? 0, currency: o.currency ?? 'usd', refunded: (o.amountRefunded ?? 0) > 0 };
    this.charges.set(c.id, c);
    return c;
  }

  addDispute(o: { charge: string; paymentIntent: string | null; amount: number }): Obj {
    const d: Obj = { id: rid('dp'), object: 'dispute', livemode: false, charge: o.charge, payment_intent: o.paymentIntent, amount: o.amount, currency: 'usd', reason: 'fraudulent', status: 'needs_response' };
    this.disputes.set(d.id, d);
    return d;
  }

  // ---- The API ----

  private send(res: http.ServerResponse, status: number, body: unknown): void {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  }

  private out(o: Obj, expand: string[] = []): Obj {
    const copy = JSON.parse(JSON.stringify(o));
    delete copy._paymentIntent;
    if (copy.object === 'checkout.session' && !expand.includes('line_items')) delete copy.line_items;
    if (this.liveObjects) copy.livemode = true;
    return copy;
  }

  private notFound(res: http.ServerResponse, what: string): void {
    this.send(res, 404, { error: { type: 'invalid_request_error', code: 'resource_missing', message: `No such ${what}` } });
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const u = new URL(req.url ?? '/', 'http://x');
    const form = new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
    this.requests.push({ method: req.method ?? '', path: u.pathname, query: u.searchParams, form, headers: req.headers });
    if (req.headers.authorization !== `Bearer ${this.key}`) {
      return this.send(res, 401, { error: { type: 'invalid_request_error', message: 'Invalid API Key provided' } });
    }
    const idemKey = req.method === 'POST' ? (req.headers['idempotency-key'] as string | undefined) : undefined;
    if (idemKey && this.idem.has(`${u.pathname}:${idemKey}`)) return this.send(res, 200, this.idem.get(`${u.pathname}:${idemKey}`));
    const reply = (o: Obj, expand: string[] = []) => {
      const body = this.out(o, expand);
      if (idemKey) this.idem.set(`${u.pathname}:${idemKey}`, body);
      this.send(res, 200, body);
    };
    const parts = u.pathname.split('/').filter(Boolean); // v1, kind, id
    const expand = u.searchParams.getAll('expand[]');

    if (req.method === 'GET' && this.failGets) return this.send(res, this.failGets, { error: { type: 'api_error', message: 'stand-in outage' } });

    if (req.method === 'POST' && u.pathname === '/v1/customers') {
      const c: Obj = { id: rid('cus'), object: 'customer', livemode: false, email: form.get('email'), metadata: { creator_id: form.get('metadata[creator_id]') } };
      this.customers.set(c.id, c);
      return reply(c);
    }
    if (req.method === 'POST' && u.pathname === '/v1/checkout/sessions') {
      const price = this.prices.get(form.get('line_items[0][price]') ?? '');
      if (!price) return this.send(res, 400, { error: { type: 'invalid_request_error', code: 'resource_missing', message: 'No such price' } });
      const quantity = Number(form.get('line_items[0][quantity]') ?? '1');
      const mode = form.get('mode');
      if ((mode === 'subscription') !== price.recurring) return this.send(res, 400, { error: { type: 'invalid_request_error', message: 'price type does not fit the mode' } });
      if (!this.customers.has(form.get('customer') ?? '')) return this.send(res, 400, { error: { type: 'invalid_request_error', code: 'resource_missing', message: 'No such customer' } });
      const id = rid('cs_test');
      const s: Obj = {
        id, object: 'checkout.session', livemode: false, mode, customer: form.get('customer'), client_reference_id: form.get('client_reference_id'), created: ++this.clock,
        status: 'open', payment_status: 'unpaid', amount_total: price.unit_amount * quantity, currency: price.currency,
        success_url: form.get('success_url'), cancel_url: form.get('cancel_url'), payment_intent: null, subscription: null,
        metadata: { creator_id: form.get('metadata[creator_id]'), kind: form.get('metadata[kind]') },
        url: `https://checkout.stripe.com/c/pay/${id}`,
        line_items: { object: 'list', has_more: false, data: [{ id: rid('li'), object: 'item', price: { id: price.id, object: 'price', unit_amount: price.unit_amount }, quantity, amount_total: price.unit_amount * quantity, currency: price.currency }] },
      };
      this.sessions.set(id, s);
      return reply(s, ['line_items']);
    }
    if (req.method === 'POST' && u.pathname === '/v1/billing_portal/sessions') {
      if (!this.customers.has(form.get('customer') ?? '')) return this.notFound(res, 'customer');
      return reply({ id: rid('bps'), object: 'billing_portal.session', livemode: false, customer: form.get('customer'), return_url: form.get('return_url'), url: `https://billing.stripe.com/p/session/test_${randomBytes(8).toString('hex')}` });
    }
    if (req.method === 'POST' && parts[1] === 'checkout' && parts[2] === 'sessions' && parts[4] === 'expire' && parts.length === 5) {
      const id = decodeURIComponent(parts[3]);
      this.onExpire?.(id);
      const s = this.sessions.get(id);
      if (!s) return this.notFound(res, 'checkout session');
      // Stripe: "A Checkout Session can be expired when it is in one of these statuses: open".
      if (s.status !== 'open') return this.send(res, 400, { error: { type: 'invalid_request_error', message: `Only Checkout Sessions with a status in [open] can be expired. This Checkout Session has a status of ${s.status}.` } });
      s.status = 'expired';
      s.url = null;
      return reply(s);
    }
    if (req.method === 'DELETE' && parts[1] === 'subscriptions' && parts.length === 3) {
      const s = this.subscriptions.get(decodeURIComponent(parts[2]));
      if (!s) return this.notFound(res, 'subscription');
      if (s.status === 'canceled') return this.send(res, 400, { error: { type: 'invalid_request_error', message: 'This subscription has already been canceled.' } });
      s.status = 'canceled';
      s.canceled_at = Math.floor(Date.now() / 1000);
      s.cancellation_details = { comment: u.searchParams.get('cancellation_details[comment]'), feedback: null, reason: 'cancellation_requested' };
      return reply(s);
    }
    // docs.stripe.com/billing/subscriptions/change-price and billing-cycle (read 2026-12-05), as far as lib/payments' plan
    // change uses them: the one item's price replaced; with billing_cycle_anchor[type]=now an invoice
    // (billing_reason subscription_update) for the new price in full (proration_behavior none) and a new period from now;
    // without it, no invoice and the same billing dates. pending_if_incomplete: a failed payment leaves the change in
    // pending_update. Other proration behaviours are not modelled.
    if (req.method === 'POST' && parts[1] === 'subscriptions' && parts.length === 3) {
      const s = this.subscriptions.get(decodeURIComponent(parts[2]));
      if (!s) return this.notFound(res, 'subscription');
      this.updates.push({ subscription: s.id, form });
      if (s.status === 'canceled') return this.send(res, 400, { error: { type: 'invalid_request_error', message: 'A canceled subscription can only update its cancellation_details and metadata.' } });
      const item = s.items.data[0];
      const itemId = form.get('items[0][id]');
      const priceId = form.get('items[0][price]');
      if (priceId && itemId !== item.id) return this.send(res, 400, { error: { type: 'invalid_request_error', message: 'stand-in: an update must name the subscription\'s item (otherwise Stripe adds a second item)' } });
      const price = priceId ? this.prices.get(priceId) : undefined;
      if (priceId && !price) return this.send(res, 400, { error: { type: 'invalid_request_error', code: 'resource_missing', message: 'No such price' } });
      const anchorNow = form.get('billing_cycle_anchor[type]') === 'now' || form.get('billing_cycle_anchor') === 'now';
      const pending = form.get('payment_behavior') === 'pending_if_incomplete';
      if (anchorNow && price) {
        const now = this.nowSeconds ?? Math.floor(Date.now() / 1000);
        const declined = this.declineUpgrades;
        const inv = this.addInvoice({
          customer: s.customer, subscription: s.id, status: declined ? 'open' : 'paid', amountPaid: declined ? 0 : price.unit_amount, currency: price.currency,
          billingReason: 'subscription_update', lines: [{ price: price.id, periodStart: now, periodEnd: now + 30 * 86400 }],
        });
        if (declined) inv.lines.data[0].amount = price.unit_amount;
        s.latest_invoice = inv.id;
        if (declined && pending) {
          s.pending_update = { expires_at: now + 23 * 3600, subscription_items: [{ id: item.id, price: price.id }] };
          return reply(s);
        }
        item.price = { id: price.id, object: 'price' };
        item.current_period_start = now;
        item.current_period_end = now + 30 * 86400;
        s.pending_update = null;
        if (declined) s.status = 'past_due';
        return reply(s);
      }
      if (price) item.price = { id: price.id, object: 'price' };
      return reply(s);
    }
    if (req.method === 'GET' && parts.length === 2 && parts[1] === 'subscriptions') {
      const status = u.searchParams.get('status');
      const customer = u.searchParams.get('customer');
      const data = [...this.subscriptions.values()]
        .filter((s) => !customer || s.customer === customer)
        // Stripe: "If no value is supplied, all subscriptions that have not been canceled are returned."
        .filter((s) => (status === 'all' ? true : status ? s.status === status : s.status !== 'canceled'))
        .sort((a, b) => b.created - a.created)
        .map((s) => this.out(s));
      return this.send(res, 200, { object: 'list', url: '/v1/subscriptions', has_more: false, data });
    }
    if (req.method === 'GET' && parts.length === 3 && parts[1] === 'checkout' && parts[2] === 'sessions') {
      const status = u.searchParams.get('status');
      const customer = u.searchParams.get('customer');
      const data = [...this.sessions.values()]
        .filter((s) => (!customer || s.customer === customer) && (!status || s.status === status))
        .sort((a, b) => b.created - a.created)
        .map((s) => this.out(s));
      return this.send(res, 200, { object: 'list', url: '/v1/checkout/sessions', has_more: false, data });
    }
    // docs.stripe.com/api/invoices/list: `subscription`, `status`; newest first.
    if (req.method === 'GET' && parts.length === 2 && parts[1] === 'invoices') {
      const sub = u.searchParams.get('subscription');
      const status = u.searchParams.get('status');
      const data = [...this.invoices.values()]
        .filter((i) => (!sub || i.parent?.subscription_details?.subscription === sub) && (!status || i.status === status))
        .sort((a, b) => b.created - a.created).map((i) => this.out(i));
      return this.send(res, 200, { object: 'list', url: '/v1/invoices', has_more: false, data });
    }
    // docs.stripe.com/api/invoice-payment/list: one payment per paid invoice here.
    if (req.method === 'GET' && parts.length === 2 && parts[1] === 'invoice_payments') {
      const inv = this.invoices.get(u.searchParams.get('invoice') ?? '');
      const status = u.searchParams.get('status');
      const data = inv && inv.status === 'paid' && (!status || status === 'paid')
        ? [{ id: rid('inpay'), object: 'invoice_payment', amount_paid: inv.amount_paid, currency: inv.currency, invoice: inv.id, is_default: true, livemode: false, payment: { type: 'payment_intent', payment_intent: inv._paymentIntent }, status: 'paid' }]
        : [];
      return this.send(res, 200, { object: 'list', url: '/v1/invoice_payments', has_more: false, data });
    }
    // docs.stripe.com/api/refunds/create: "Raises an error if the Charge/PaymentIntent has already been refunded".
    if (req.method === 'POST' && u.pathname === '/v1/refunds') {
      if (this.failRefunds) return this.send(res, this.failRefunds, { error: { type: 'api_error', message: 'stand-in refund failure' } });
      const pi = form.get('payment_intent');
      const inv = [...this.invoices.values()].find((i) => i._paymentIntent === pi);
      if (!inv) return this.send(res, 400, { error: { type: 'invalid_request_error', code: 'resource_missing', message: 'No such payment_intent' } });
      if ([...this.refunds.values()].some((r) => r.payment_intent === pi)) return this.send(res, 400, { error: { type: 'invalid_request_error', code: 'charge_already_refunded', message: 'Charge has already been refunded.' } });
      const r: Obj = { id: rid('re'), object: 'refund', livemode: false, amount: inv.amount_paid, currency: inv.currency, payment_intent: pi, reason: form.get('reason'), status: 'succeeded', metadata: { invoice: form.get('metadata[invoice]'), subscription: form.get('metadata[subscription]') } };
      this.refunds.set(r.id, r);
      return reply(r);
    }
    if (req.method === 'GET' && parts.length === 3) {
      const maps: Record<string, Map<string, Obj>> = { invoices: this.invoices, subscriptions: this.subscriptions, charges: this.charges, disputes: this.disputes, customers: this.customers };
      if (parts[1] === 'checkout') return this.notFound(res, 'object');
      const m = maps[parts[1]];
      const o = m?.get(decodeURIComponent(parts[2]));
      return o ? reply(o, expand) : this.notFound(res, parts[1]);
    }
    if (req.method === 'GET' && parts[1] === 'checkout' && parts[2] === 'sessions' && parts.length === 4) {
      const o = this.sessions.get(decodeURIComponent(parts[3]));
      return o ? reply(o, expand) : this.notFound(res, 'checkout session');
    }
    return this.send(res, 404, { error: { type: 'invalid_request_error', message: `stand-in has no ${req.method} ${u.pathname}` } });
  }
}
