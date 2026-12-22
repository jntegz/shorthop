// Stripe. Signature: Stripe-Signature "t=<unix>,v1=<hex>[,v1=…]", HMAC-SHA256
// of "<t>.<body>" keyed with the endpoint's whsec_ secret as text.
//
// One-time payments come from Checkout (checkout.session.completed once paid,
// or async_payment_succeeded), keyed by their PaymentIntent. Subscription
// payments come from invoice.paid; their checkout only passes the visit
// reference on (as a claim on the subscription). Refunds arrive as a running
// total per charge (charge.refunded), disputes as charge.dispute.*.
//
// From API version 2025-03-31 an invoice no longer names its PaymentIntent or
// charge, and a charge no longer names its invoice: the two are joined by
// InvoicePayment objects. A refund or dispute (which names only the charge
// and its PaymentIntent) finds its invoice, in this order:
//   1. ids the stored invoice has: its own fields (older API versions), its
//      payments list when the payload includes one, and what
//      invoice_payment.paid reported (before or after invoice.paid);
//   2. with an API key, the PaymentIntent's invoice payments, asked of Stripe;
//   3. a refund only: the customer's one payment of the charged amount within
//      a day. With two alike it is left without a charge, not guessed.
// The invoice learns the ids from 2 and 3.

import type { Billing, NormalizedEvent, NormalizedSubscription, ProviderAdapter } from "../types";
import { emptyEvent } from "../types";
import { bytesToHex, hexToBytes, hmacKey, sign, TOLERANCE_SEC, verifyAny } from "../crypto";
import { apiCheck, TEST_BODY, testContext } from "./check";
import { arr, compact, currency, email, idOf, num, obj, parseJson, sec, str, visitRef, type Obj } from "../read";
import { recurringTotal } from "../recurring";

const SUB_STATUS: Record<string, NormalizedSubscription["status"]> = {
  active: "active",
  trialing: "trialing",
  past_due: "past_due",
  unpaid: "past_due",
  incomplete: "past_due",
  paused: "past_due",
  canceled: "canceled",
  incomplete_expired: "ended",
};

/** Stripe counts these in hundredths although they have no minor unit: 5 ISK comes as 500 (docs.stripe.com/currencies, special cases). */
const HUNDREDTHS: ReadonlySet<string> = new Set(["ISK", "UGX"]);

/** A Stripe amount in the currency's own minor units, as stored (minorFactor in src/shared/sites.ts). */
const minor = (v: unknown, cur: string | null): number | null => {
  const n = num(v);
  return n !== null && cur && HUNDREDTHS.has(cur) ? Math.round(n / 100) : n;
};

function invoiceSubscription(inv: Obj): string | null {
  return str(inv.subscription) ?? str(obj(obj(inv.parent).subscription_details).subscription) ?? str(obj(inv.subscription_details).subscription);
}

/** The PaymentIntents and charges that paid an invoice: its own fields (older API versions) and its payments list (newer ones, when included). */
function invoicePaymentIds(inv: Obj): string[] {
  const ids = [idOf(inv.payment_intent), idOf(inv.charge)];
  for (const entry of arr(obj(inv.payments).data)) {
    const payment = obj(obj(entry).payment);
    ids.push(idOf(payment.payment_intent), idOf(payment.charge));
  }
  return compact(ids);
}

/** The invoices a PaymentIntent paid, by its InvoicePayments. Throws when Stripe can't be asked. */
async function invoicesOfPaymentIntent(apiKey: string, paymentIntent: string): Promise<string[]> {
  const url = `https://api.stripe.com/v1/invoice_payments?limit=10&payment[type]=payment_intent&payment[payment_intent]=${encodeURIComponent(paymentIntent)}`;
  const res = await fetch(url, { headers: { Authorization: `Bearer ${apiKey}` }, redirect: "manual", signal: AbortSignal.timeout(5000) });
  if (!res.ok) throw new Error(`api.stripe.com answered ${res.status}: ${(await res.text()).slice(0, 160)}`);
  return compact(arr(obj(await res.json()).data).map((entry) => idOf(obj(entry).invoice)));
}

function invoiceMetadata(inv: Obj): unknown[] {
  return [obj(obj(inv.parent).subscription_details).metadata, obj(inv.subscription_details).metadata, inv.metadata];
}

export const stripe: ProviderAdapter = {
  provider: "stripe",

  async testSignature(secret, settings) {
    const t = Math.floor(Date.now() / 1000);
    const sig = bytesToHex(await sign(secret, `${t}.${TEST_BODY}`));
    return this.verify(new Headers({ "Stripe-Signature": `t=${t},v1=${sig}` }), TEST_BODY, secret, t, testContext(settings));
  },

  testApiKey: (key) => apiCheck("https://api.stripe.com/v1/checkout/sessions?limit=1", { Authorization: `Bearer ${key}` }),

  async parentRefs(p, ctx) {
    // Invoice payments can be listed by PaymentIntent only, not by charge.
    const pi = [p.parentRef, ...(p.parentRefs ?? [])].find((r) => r?.startsWith("pi_"));
    return ctx.apiKey && pi ? invoicesOfPaymentIntent(ctx.apiKey, pi) : [];
  },

  async verify(headers, body, secret, now) {
    if (!secret) return "No signing secret";
    const header = headers.get("Stripe-Signature");
    if (!header) return "Missing Stripe-Signature header";
    let t = 0;
    const sigs: string[] = [];
    for (const part of header.split(",")) {
      const [k, v] = part.split("=", 2);
      if (k?.trim() === "t") t = Number(v);
      else if (k?.trim() === "v1" && v) sigs.push(v.trim());
    }
    if (!t || !sigs.length) return "Malformed Stripe-Signature header";
    if (Math.abs(now - t) > TOLERANCE_SEC) return "Signature timestamp is too old";
    const ok = await verifyAny(await hmacKey(secret), `${t}.${body}`, sigs.map(hexToBytes));
    return ok ? null : "Signature doesn't match the signing secret";
  },

  async parse(body) {
    const evt = parseJson(body);
    const type = str(evt.type) ?? "";
    const out: NormalizedEvent = emptyEvent(str(evt.id) ?? "", type);
    const o = obj(obj(evt.data).object);
    const testMode = evt.livemode === false;
    const at = sec(evt.created) ?? Math.floor(Date.now() / 1000);

    if (type === "checkout.session.completed" || type === "checkout.session.async_payment_succeeded") {
      const ref = visitRef(o.client_reference_id, o.metadata);
      const customer = str(o.customer);
      if (o.mode === "subscription") {
        // The money comes with invoice.paid; this tells which visit it belongs to.
        if (ref) out.claims.push({ ref, ids: compact([str(o.subscription), str(o.invoice), customer]) });
        return out;
      }
      if (o.payment_status !== "paid") return out;
      const pi = str(o.payment_intent);
      const cur = currency(o.currency) ?? "USD";
      out.payments.push({
        kind: "charge",
        providerId: pi ?? str(o.id) ?? "",
        occurredAt: at,
        // A bank debit completes days after its checkout; the buyer's return page belongs to the checkout.
        startedAt: sec(o.created),
        amountMinor: minor(o.amount_total, cur) ?? 0,
        currency: cur,
        billing: "one_time",
        customerId: customer,
        email: email(obj(o.customer_details).email) ?? email(o.customer_email),
        refs: compact([str(o.id), pi, str(o.invoice)]),
        ref,
        productIds: [],
        testMode,
      });
      return out;
    }

    if (type === "invoice.paid" || type === "invoice.payment_succeeded") {
      const cur = currency(o.currency) ?? "USD";
      const paid = minor(o.amount_paid, cur) ?? 0;
      if (paid <= 0) return out;
      const sub = invoiceSubscription(o);
      const reason = str(o.billing_reason);
      const billing: Billing = !sub ? "one_time" : reason === "subscription_create" ? "sub_new" : "sub_renewal";
      out.payments.push({
        kind: "charge",
        providerId: str(o.id) ?? "",
        occurredAt: sec(obj(o.status_transitions).paid_at) ?? at,
        amountMinor: paid,
        currency: cur,
        billing,
        customerId: str(o.customer),
        email: email(o.customer_email),
        subscriptionId: sub,
        refs: compact([str(o.id), ...invoicePaymentIds(o)]),
        ref: visitRef(...invoiceMetadata(o)),
        productIds: compact(arr(obj(o.lines).data).map((l) => str(obj(obj(l).price).product) ?? str(obj(obj(obj(l).pricing).price_details).product))),
        testMode,
      });
      return out;
    }

    if (type === "invoice_payment.paid") {
      // The InvoicePayment that joins an invoice to what paid it. Its invoice may not be stored yet.
      const invoice = idOf(o.invoice);
      const payment = obj(o.payment);
      const refs = compact([idOf(payment.payment_intent), idOf(payment.charge)]);
      if (invoice && refs.length && (str(o.status) ?? "paid") === "paid") out.links.push({ chargeRef: invoice, refs });
      return out;
    }

    if (type === "charge.refunded") {
      const cur = currency(o.currency) ?? "USD";
      const refunded = minor(o.amount_refunded, cur) ?? 0;
      if (refunded <= 0) return out;
      const customer = idOf(o.customer);
      const charged = minor(o.amount, cur);
      out.payments.push({
        kind: "refund",
        providerId: str(o.id) ?? "",
        occurredAt: at,
        amountMinor: refunded,
        currency: cur,
        billing: null,
        customerId: customer,
        refs: [],
        parentRef: idOf(o.payment_intent) ?? idOf(o.invoice) ?? str(o.id),
        parentRefs: compact([idOf(o.invoice), str(o.id)]),
        // An invoice stored without its PaymentIntent: the customer's payment of the charged amount at that time.
        parentHint: customer && charged ? { customerId: customer, amountMinor: charged, currency: cur, at: sec(o.created) ?? at, lacking: ["pi_", "ch_", "py_"] } : null,
        productIds: [],
        testMode,
        cumulative: true,
      });
      return out;
    }

    if (type === "charge.dispute.created" || type === "charge.dispute.closed") {
      // An inquiry closed without becoming a dispute (warning_closed) takes nothing either: what its opening took back is returned.
      const won = type === "charge.dispute.closed" && (o.status === "won" || o.status === "warning_closed");
      if (type === "charge.dispute.closed" && !won) return out;
      const cur = currency(o.currency) ?? "USD";
      out.payments.push({
        kind: won ? "dispute_won" : "dispute",
        providerId: str(o.id) ?? "",
        occurredAt: at,
        amountMinor: minor(o.amount, cur) ?? 0,
        currency: cur,
        billing: null,
        refs: [],
        parentRef: idOf(o.payment_intent) ?? idOf(o.charge),
        parentRefs: compact([idOf(o.charge)]),
        productIds: [],
        testMode,
      });
      return out;
    }

    if (type.startsWith("customer.subscription.")) {
      const items = arr(obj(o.items).data).map(obj);
      const cur = currency(obj(items[0]?.price).currency) ?? currency(o.currency);
      // What metered usage will come to isn't known ahead, so it isn't part of the monthly value. With nothing else, that value is unknown.
      const metered = (item: Obj) => obj(obj(item.price).recurring).usage_type === "metered";
      const fixed = items.filter((item) => !metered(item));
      const total = recurringTotal(
        (fixed.length ? fixed : items)
          .map((item) => {
            const price = obj(item.price);
            const recurring = obj(price.recurring);
            // Fractions of a cent come only as unit_amount_decimal; a tiered price has neither.
            const each = metered(item) ? null : minor(price.unit_amount ?? price.unit_amount_decimal, cur);
            return { amount: each === null ? null : each * (num(item.quantity) ?? 1), unit: str(recurring.interval), count: num(recurring.interval_count) ?? 1 };
          }),
      );
      const status = type === "customer.subscription.deleted" ? "canceled" : SUB_STATUS[str(o.status) ?? ""] ?? "active";
      out.subscriptions.push({
        eventAt: sec(evt.created),
        providerId: str(o.id) ?? "",
        status: o.ended_at ? "ended" : status,
        customerId: str(o.customer),
        ...total,
        currency: cur,
        startedAt: sec(o.start_date) ?? sec(o.created),
        canceledAt: sec(o.canceled_at),
        endedAt: sec(o.ended_at),
      });
    }
    return out;
  },
};
