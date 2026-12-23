// Amounts: the units each provider counts in, changes of a site's currency and
// attribution, disputes that end without a loss, payments that share an id, and
// what a subscription with several items is worth.

import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { minorFactor, type ConnectionDTO, type SiteDTO, type SiteOverviewDTO } from "../src/shared/sites";
import { convertNow, reconvertStmts, refreshFx } from "../src/worker/revenue/fx";
import { storePayment, storeSubscription } from "../src/worker/revenue/ingest";
import { ADAPTERS } from "../src/worker/revenue/providers";
import { recurringTotal } from "../src/worker/revenue/recurring";
import type { NormalizedEvent, NormalizedPayment } from "../src/worker/revenue/types";
import { subscriptionStats } from "../src/worker/web/queries";
import { resetSiteCaches } from "../src/worker/web/sites";
import { API, call, json, resetData, skipWaits } from "./helpers";

const DAY = 86400;
const headers = json({}).headers;
const now = () => Math.floor(Date.now() / 1000);
const dayOf = (at: number) => new Date(at * 1000).toISOString().slice(0, 10);

let asked: string[] = [];
let gumroadSales: Record<string, unknown>[] = [];
/** Units per euro, the same every day. */
const RATES: Record<string, number> = { USD: 1.25, HUF: 400, ISK: 150, GBP: 0.8 };

beforeEach(async () => {
  vi.restoreAllMocks();
  await resetData();
  await env.DB.prepare("DELETE FROM fx_rates").run();
  resetSiteCaches();
  asked = [];
  gumroadSales = [];
  vi.spyOn(globalThis, "fetch").mockImplementation((input) => {
    const url = String(input instanceof Request ? input.url : input);
    asked.push(url);
    if (url.startsWith("https://api.gumroad.com/v2/sales?")) return Promise.resolve(Response.json({ success: true, sales: gumroadSales }));
    return Promise.resolve(new Response("offline", { status: 503 }));
  });
});
afterEach(() => {
  vi.useRealTimers();
});

async function createSite(over: Record<string, unknown> = {}): Promise<SiteDTO> {
  const res = await call(`${API}/sites`, json({ name: "Shop", domains: ["shop.example.com"], ...over }));
  expect(res.status).toBe(201);
  return res.json<SiteDTO>();
}

const patch = (site: SiteDTO, body: Record<string, unknown>, extra: Partial<Env> = {}) => call(`${API}/sites/${site.id}`, { ...json(body), method: "PATCH" }, extra);
const siteNow = async (site: SiteDTO) => (await call(`${API}/sites/${site.id}`, { headers })).json<SiteDTO>();
const all = async <T>(sql: string) => (await env.DB.prepare(sql).all<T>()).results;
const amounts = () => all<{ id: string; amount_minor: number; amount_site_minor: number | null }>("SELECT id, amount_minor, amount_site_minor FROM payments ORDER BY id");

/** The rates above for each of the last `days` days. */
async function addRates(days: number) {
  const rows = Array.from({ length: days }, (_, i) => dayOf(now() - i * DAY)).flatMap((d) => Object.entries(RATES).map(([c, r]) => [d, c, r]));
  await env.DB.prepare("INSERT INTO fx_rates (date, currency, rate) SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]'), json_extract(value, '$[2]') FROM json_each(?)").bind(JSON.stringify(rows)).run();
}

const charge = (id: string, over: Partial<NormalizedPayment> = {}): NormalizedPayment => ({
  kind: "charge",
  providerId: id,
  occurredAt: now() - DAY,
  amountMinor: 1000,
  currency: "USD",
  billing: "one_time",
  refs: [],
  productIds: [],
  testMode: false,
  ...over,
});

const parse = (provider: keyof typeof ADAPTERS, body: unknown, header: Record<string, string> = {}): Promise<NormalizedEvent> =>
  Promise.resolve(ADAPTERS[provider].parse(typeof body === "string" ? body : JSON.stringify(body), new Headers(header), { apiKey: null, settings: {} }));

const stripeEvent = (type: string, object: object) => parse("stripe", { id: "evt_1", type, livemode: true, created: now(), data: { object } });

describe("currency units", () => {
  it("come from a fixed table, not from how many decimals the runtime shows", () => {
    expect(["USD", "EUR", "HUF", "IDR", "COP", "PKR", "RSD", "TWD"].map(minorFactor)).toEqual(Array(8).fill(100));
    expect(["JPY", "KRW", "CLP", "ISK", "UGX", "VND", "XOF"].map(minorFactor)).toEqual(Array(7).fill(1));
    expect(["BHD", "KWD", "OMR", "TND"].map(minorFactor)).toEqual(Array(4).fill(1000));
    expect(["CLF", "UYW"].map(minorFactor)).toEqual(Array(2).fill(10_000));
  });

  it("Stripe counts króna and Uganda shillings in hundredths, though they have none", async () => {
    const session = { id: "cs_1", mode: "payment", payment_status: "paid", payment_intent: "pi_1", created: now(), amount_total: 500000, currency: "isk" };
    expect((await stripeEvent("checkout.session.completed", session)).payments[0]).toMatchObject({ amountMinor: 5000, currency: "ISK" });
    expect((await stripeEvent("invoice.paid", { id: "in_1", amount_paid: 500000, currency: "ugx" })).payments[0]).toMatchObject({ amountMinor: 5000, currency: "UGX" });
    expect((await stripeEvent("charge.refunded", { id: "ch_1", customer: "cus_1", amount: 500000, amount_refunded: 200000, currency: "isk" })).payments[0]).toMatchObject({
      amountMinor: 2000,
      parentHint: { amountMinor: 5000 },
    });
    expect((await stripeEvent("charge.dispute.created", { id: "dp_1", amount: 500000, currency: "isk", status: "needs_response" })).payments[0]).toMatchObject({ amountMinor: 5000 });
    // Forints are charged in hundredths and stay so.
    expect((await stripeEvent("checkout.session.completed", { ...session, currency: "huf" })).payments[0]).toMatchObject({ amountMinor: 500000, currency: "HUF" });
  });

  it("converts them at what they are worth, from Stripe and from the API alike", async () => {
    await addRates(3);
    const site = await createSite({ currency: "EUR" });
    for (const p of (await stripeEvent("checkout.session.completed", { id: "cs_1", mode: "payment", payment_status: "paid", payment_intent: "pi_isk", created: now(), amount_total: 1500000, currency: "isk" })).payments) await storePayment(env.DB, site, "stripe", null, p);
    for (const p of (await stripeEvent("checkout.session.completed", { id: "cs_2", mode: "payment", payment_status: "paid", payment_intent: "pi_huf", created: now(), amount_total: 4000000, currency: "huf" })).payments) await storePayment(env.DB, site, "stripe", null, p);
    expect((await call(`${API}/sites/${site.id}/payments`, json({ id: "isk", amount: 15000, currency: "ISK" }))).status).toBe(201);
    expect((await call(`${API}/sites/${site.id}/payments`, json({ id: "huf", amount: 40000, currency: "HUF" }))).status).toBe(201);
    // 15,000 ISK at 150 and 40,000 HUF at 400: €100 each.
    expect((await amounts()).map((r) => r.amount_site_minor)).toEqual([10000, 10000, 10000, 10000]);
  });

  it("doesn't ask for rates that are never published", async () => {
    await addRates(1);
    expect(await convertNow(env.DB, 1000, "AED", "USD", dayOf(now()))).toBeNull();
    expect(asked).toEqual([]);
    // One that is published but not stored yet is asked for.
    expect(await convertNow(env.DB, 1000, "SEK", "USD", dayOf(now()))).toBeNull();
    expect(asked).toHaveLength(1);
  });
});

describe("changing a site's currency or attribution", () => {
  async function siteWithPayments(n: number) {
    await addRates(n + 3);
    const site = await createSite({ currency: "USD" });
    for (let i = 0; i < n; i++) await storePayment(env.DB, site, "api", null, charge(`p${String(i).padStart(3, "0")}`, { occurredAt: now() - i * DAY }));
    await env.DB.prepare(
      "INSERT INTO subscriptions (id, site_id, provider, status, interval_unit, interval_count, amount_minor, currency, mrr_site_minor, started_at, updated_at) VALUES ('api:s', ?1, 'api', 'active', 'year', 1, 12000, 'USD', 1000, 1, 1)",
    )
      .bind(site.id)
      .run();
    return site;
  }

  it("converts every payment and subscription with the setting", async () => {
    const site = await siteWithPayments(5);
    expect(await (await patch(site, { currency: "GBP" })).json()).toMatchObject({ currency: "GBP" });
    // $10.00 at 1.25 and 0.8 per euro.
    expect((await amounts()).map((r) => r.amount_site_minor)).toEqual(Array(5).fill(640));
    expect(await all("SELECT mrr_site_minor FROM subscriptions")).toEqual([{ mrr_site_minor: 640 }]);
    // No rate that day: empty for the daily job, never the old currency's amount.
    await env.DB.prepare("DELETE FROM fx_rates WHERE currency = 'ISK'").run();
    await patch(site, { currency: "ISK" });
    expect((await amounts()).map((r) => r.amount_site_minor)).toEqual(Array(5).fill(null));
  });

  it("changes nothing when it fails, and can be made again", async () => {
    const site = await siteWithPayments(5);
    let failing = true;
    const DB = new Proxy(env.DB, {
      get(target, key) {
        if (key === "batch" && failing)
          return (stmts: D1PreparedStatement[]) => target.batch([...stmts, ...(stmts.length > 2 ? [target.prepare("INSERT INTO sites (id) VALUES (NULL)")] : [])]);
        const value = Reflect.get(target, key) as unknown;
        return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
      },
    });
    expect((await patch(site, { currency: "GBP", name: "Renamed" }, { DB })).status).toBe(500);
    expect(await siteNow(site)).toMatchObject({ currency: "USD", name: "Shop" });
    expect((await amounts()).map((r) => r.amount_site_minor)).toEqual(Array(5).fill(1000));
    failing = false;
    expect((await patch(site, { currency: "GBP", name: "Renamed" }, { DB })).status).toBe(200);
    expect(await siteNow(site)).toMatchObject({ currency: "GBP", name: "Renamed" });
    expect((await amounts()).map((r) => r.amount_site_minor)).toEqual(Array(5).fill(640));
  });

  it("leaves nothing in the old currency when a subscription changes or arrives meanwhile", async () => {
    const site = await siteWithPayments(1);
    await env.DB.prepare(
      "INSERT INTO subscriptions (id, site_id, provider, status, interval_unit, interval_count, amount_minor, currency, mrr_site_minor, started_at, updated_at) VALUES ('api:changed', ?1, 'api', 'active', 'month', 1, 1000, 'USD', 1000, 1, 1)",
    )
      .bind(site.id)
      .run();
    const stmts = await reconvertStmts(env.DB, site.id, "GBP");
    // Between the read and the batch: a new price, and a new subscription, in the old currency.
    await env.DB.batch([
      env.DB.prepare("UPDATE subscriptions SET amount_minor = 5000, mrr_site_minor = 5000 WHERE id = 'api:changed'"),
      env.DB.prepare(
        "INSERT INTO subscriptions (id, site_id, provider, status, interval_unit, interval_count, amount_minor, currency, mrr_site_minor, started_at, updated_at) VALUES ('api:new', ?1, 'api', 'active', 'month', 1, 2000, 'USD', 2000, 1, 1)",
      ).bind(site.id),
    ]);
    await env.DB.batch([...stmts, env.DB.prepare("UPDATE sites SET currency = 'GBP' WHERE id = ?1").bind(site.id)]);
    const mrr = () => all("SELECT id, mrr_site_minor AS mrr FROM subscriptions ORDER BY id");
    expect(await mrr()).toEqual([{ id: "api:changed", mrr: null }, { id: "api:new", mrr: null }, { id: "api:s", mrr: 640 }]);
    // The daily job fills in the rest.
    await refreshFx(env.DB);
    expect(await mrr()).toEqual([{ id: "api:changed", mrr: 3200 }, { id: "api:new", mrr: 1280 }, { id: "api:s", mrr: 640 }]);
  });

  it("leaves a refund that grew and a charge that was confirmed meanwhile to the daily job", async () => {
    const site = await siteWithPayments(2);
    const pay = (id: string, kind: string, amount: number, inSite: number, unverified: number) =>
      env.DB.prepare("INSERT INTO payments (id, site_id, provider, kind, occurred_at, amount_minor, currency, amount_site_minor, created_at, unverified) VALUES (?1, ?2, 'api', ?3, ?4, ?5, 'USD', ?6, 1, ?7)").bind(id, site.id, kind, now(), amount, inSite, unverified);
    await env.DB.batch([pay("refund", "refund", -300, -300, 0), pay("held", "charge", 1000, 0, 1), pay("still-held", "charge", 1000, 0, 1)]);
    const stmts = await reconvertStmts(env.DB, site.id, "GBP");
    await env.DB.batch([
      env.DB.prepare("UPDATE payments SET amount_minor = -900, amount_site_minor = -900 WHERE id = 'refund'"),
      env.DB.prepare("UPDATE payments SET unverified = 0, amount_site_minor = 1000 WHERE id = 'held'"),
    ]);
    await env.DB.batch([...stmts, env.DB.prepare("UPDATE sites SET currency = 'GBP' WHERE id = ?1").bind(site.id)]);
    const inSite = async () => Object.fromEntries((await amounts()).map((r) => [r.id, r.amount_site_minor]));
    expect(await inSite()).toEqual({ "api:charge:p000": 640, "api:charge:p001": 640, refund: null, held: null, "still-held": 0 });
    await refreshFx(env.DB);
    expect(await inSite()).toEqual({ "api:charge:p000": 640, "api:charge:p001": 640, refund: -576, held: 640, "still-held": 0 });
  });

  it("doesn't write the daily job's amounts in a currency the site no longer has", async () => {
    const site = await siteWithPayments(1);
    /** The site changes its currency while the job, which has read it already, looks up rates. */
    const changedMeanwhile = () => {
      let changed = false;
      return new Proxy(env.DB, {
        get(target, key) {
          if (key === "batch")
            return async (stmts: D1PreparedStatement[]) => {
              if (!changed) await target.prepare("UPDATE sites SET currency = 'GBP' WHERE id = ?1").bind(site.id).run();
              changed = true;
              return target.batch(stmts);
            };
          const value = Reflect.get(target, key) as unknown;
          return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
        },
      });
    };
    const values = async () => [(await amounts())[0]!.amount_site_minor, (await all<{ m: number | null }>("SELECT mrr_site_minor AS m FROM subscriptions"))[0]!.m];
    const usdAgain = () => env.DB.prepare("UPDATE sites SET currency = 'USD' WHERE id = ?1").bind(site.id).run();

    // A payment in another currency, so the job needs rates for it.
    await env.DB.batch([env.DB.prepare("UPDATE payments SET currency = 'HUF', amount_minor = 400000, amount_site_minor = NULL")]);
    await refreshFx(changedMeanwhile());
    expect((await values())[0]).toBeNull();
    await refreshFx(env.DB);
    expect((await values())[0]).toBe(800);

    // And a subscription, with no payment waiting.
    await usdAgain();
    await env.DB.prepare("UPDATE subscriptions SET currency = 'HUF', amount_minor = 4800000, mrr_site_minor = NULL").run();
    await refreshFx(changedMeanwhile());
    expect((await values())[1]).toBeNull();
    await refreshFx(env.DB);
    expect((await values())[1]).toBe(800);
  });

  it("credits payments again by the new model, refunds with their charge", async () => {
    const site = await createSite({ idMode: "persistent" });
    const visit = (id: string, daysAgo: number, channel: string) =>
      env.DB.prepare("INSERT INTO web_sessions (id, site_id, visitor_id, started_at, last_seen_at, channel, source) VALUES (?1, ?2, 'visitor-1', ?3, ?3, ?4, ?4)").bind(id, site.id, now() - daysAgo * DAY, channel).run();
    await visit("first-visit-0001", 9, "Search");
    await visit("paid-visit-00001", 5, "Paid");
    await visit("last-visit-00001", 2, "Direct");
    await storePayment(env.DB, site, "api", null, charge("a", { ref: "last-visit-00001" }));
    await storePayment(env.DB, site, "api", null, charge("r", { kind: "refund", amountMinor: 300, billing: null, parentRef: "a" }));
    const credited = async () => (await all<{ c: string }>("SELECT credited_session_id AS c FROM payments ORDER BY id")).map((r) => r.c);
    expect(await credited()).toEqual(["paid-visit-00001", "paid-visit-00001"]);
    await patch(site, { attributionModel: "first_touch" });
    expect(await credited()).toEqual(["first-visit-0001", "first-visit-0001"]);
    await patch(site, { attributionModel: "last_touch" });
    expect(await credited()).toEqual(["last-visit-00001", "last-visit-00001"]);
    await patch(site, { attributionModel: "first_touch", lookbackDays: 7 });
    expect(await credited()).toEqual(["paid-visit-00001", "paid-visit-00001"]);
  });
});

describe("disputes that end without a loss", () => {
  it("are given back: a closed Stripe inquiry, one PayPal's buyer canceled, one withdrawn at Dodo", async () => {
    const site = await createSite();
    const net = async () => (await all<{ n: number }>("SELECT SUM(amount_site_minor) AS n FROM payments"))[0]!.n;
    const store = async (provider: "stripe" | "paypal" | "dodo", event: NormalizedEvent) => {
      for (const p of event.payments) await storePayment(env.DB, site, provider, null, p);
    };
    await storePayment(env.DB, site, "stripe", null, charge("pi_1", { refs: ["ch_1"] }));
    const inquiry = { id: "dp_1", amount: 1000, currency: "usd", payment_intent: "pi_1", charge: "ch_1" };
    await store("stripe", await stripeEvent("charge.dispute.created", { ...inquiry, status: "warning_needs_response" }));
    expect(await net()).toBe(0);
    await store("stripe", await stripeEvent("charge.dispute.closed", { ...inquiry, status: "warning_closed" }));
    expect(await net()).toBe(1000);
    // One that is lost stays taken back.
    expect((await stripeEvent("charge.dispute.closed", { ...inquiry, status: "lost" })).payments).toEqual([]);

    await storePayment(env.DB, site, "paypal", null, charge("CAP1"));
    const paypal = (type: string, outcome?: string) =>
      parse("paypal", {
        id: `WH-${type}`,
        event_type: type,
        create_time: new Date().toISOString(),
        resource: { dispute_id: "PP-1", dispute_amount: { currency_code: "USD", value: "10.00" }, disputed_transactions: [{ seller_transaction_id: "CAP1" }], dispute_outcome: outcome ? { outcome_code: outcome } : undefined },
      });
    await store("paypal", await paypal("CUSTOMER.DISPUTE.CREATED"));
    expect(await net()).toBe(1000);
    expect((await paypal("CUSTOMER.DISPUTE.RESOLVED", "RESOLVED_BUYER_FAVOUR")).payments).toEqual([]);
    await store("paypal", await paypal("CUSTOMER.DISPUTE.RESOLVED", "CANCELED_BY_BUYER"));
    expect(await net()).toBe(2000);

    await storePayment(env.DB, site, "dodo", null, charge("pay_1"));
    const dodo = (type: string) => parse("dodo", { type, timestamp: new Date().toISOString(), data: { dispute_id: "dis_1", payment_id: "pay_1", amount: "1000", currency: "USD" } }, { "webhook-id": type });
    await store("dodo", await dodo("dispute.opened"));
    expect(await net()).toBe(2000);
    await store("dodo", await dodo("dispute.cancelled"));
    expect(await net()).toBe(3000);
  });
});

describe("one payment or two", () => {
  const ids = async () => (await all<{ id: string }>("SELECT id FROM payments ORDER BY id")).map((r) => r.id);

  it("keeps both partial captures of one PayPal order", async () => {
    const site = await createSite();
    const capture = (id: string) =>
      parse("paypal", {
        id: `WH-${id}`,
        event_type: "PAYMENT.CAPTURE.COMPLETED",
        resource: { id, create_time: new Date().toISOString(), amount: { currency_code: "USD", value: "30.00" }, invoice_id: "INV-7", supplementary_data: { related_ids: { order_id: "ORDER1" } } },
      });
    for (const id of ["CAP1", "CAP2"]) for (const p of (await capture(id)).payments) await storePayment(env.DB, site, "paypal", null, p);
    expect(await ids()).toEqual(["paypal:charge:CAP1", "paypal:charge:CAP2"]);
  });

  it("keeps two Creem checkouts the shop gave the same request_id, and joins a checkout's own subscription payment", async () => {
    const site = await createSite();
    const checkout = (n: number) =>
      parse("creem", { id: `evt_${n}`, eventType: "checkout.completed", created_at: Date.now(), object: { id: `ch_${n}`, request_id: "cart-1", mode: "live", customer: "cus_1", order: { id: `ord_${n}`, transaction: `tran_${n}`, amount: 1000, currency: "USD" } } });
    for (const n of [1, 2]) for (const p of (await checkout(n)).payments) await storePayment(env.DB, site, "creem", null, p);
    expect(await ids()).toEqual(["creem:charge:tran_1", "creem:charge:tran_2"]);
    // The return page's request_id still leads to the payment.
    expect((await all<{ order_ref: string }>("SELECT order_ref FROM payments LIMIT 1"))[0]!.order_ref.split(" ")).toContain("cart-1");
    await storePayment(env.DB, site, "creem", null, charge("other-id", { refs: ["tran_1"], subscriptionId: "sub_1", billing: null }));
    expect(await ids()).toHaveLength(2);
    expect(await all("SELECT subscription_id FROM payments WHERE id = 'creem:charge:tran_1'")).toEqual([{ subscription_id: "sub_1" }]);
  });

  it("stores a Stripe sale once when its two events arrive together", async () => {
    const site = await createSite();
    const checkout = charge("pi_1", { refs: ["cs_1", "pi_1", "in_1"], email: "buyer@example.com" });
    const invoice = charge("in_1", { refs: ["in_1", "pi_1"], customerId: "cus_1" });
    // The invoice's event is stored after the checkout's looked for it, just before the checkout is written.
    let raced = false;
    const db = new Proxy(env.DB, {
      get(target, key) {
        if (key === "prepare")
          return (sql: string) => {
            const stmt = target.prepare(sql);
            if (raced || !/^\s*INSERT INTO payments\b/.test(sql)) return stmt;
            return {
              bind: (...args: unknown[]) => {
                const bound = stmt.bind(...args);
                return {
                  run: async () => {
                    raced = true;
                    await storePayment(env.DB, site, "stripe", null, invoice);
                    return bound.run();
                  },
                };
              },
            };
          };
        const value = Reflect.get(target, key) as unknown;
        return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
      },
    });
    expect(await storePayment(db, site, "stripe", null, checkout)).toBe("stripe:charge:in_1");
    expect(raced).toBe(true);
    expect(await all("SELECT id, email, customer_id FROM payments")).toEqual([{ id: "stripe:charge:in_1", email: "buyer@example.com", customer_id: "cus_1" }]);
    // The same event again finds it too.
    expect(await storePayment(env.DB, site, "stripe", null, checkout)).toBe("stripe:charge:in_1");
    expect(await ids()).toEqual(["stripe:charge:in_1"]);
  });
});

describe("what a subscription is worth", () => {
  const items = (...list: [amount: number | null, quantity?: number, interval?: string, extra?: object][]) => ({
    data: list.map(([amount, quantity, interval, extra]) => ({ quantity: quantity ?? 1, price: { unit_amount: amount, currency: "usd", recurring: { interval: interval ?? "month", interval_count: 1, ...extra } } })),
  });
  const stripeSub = async (list: object) => (await stripeEvent("customer.subscription.updated", { id: "sub_1", status: "active", items: list })).subscriptions[0]!;

  it("adds up a Stripe subscription's items", async () => {
    expect(await stripeSub(items([4900], [1000, 5]))).toMatchObject({ amountMinor: 9900, intervalUnit: "month", intervalCount: 1, currency: "USD" });
    // $120 a year and $10 a month.
    expect(await stripeSub(items([12000, 1, "year"], [1000]))).toMatchObject({ amountMinor: 2000, intervalUnit: "month" });
    // Metered usage isn't known ahead; a tiered price isn't given.
    expect(await stripeSub(items([4900], [2, undefined, "month", { usage_type: "metered" }]))).toMatchObject({ amountMinor: 4900 });
    expect(await stripeSub(items([null, 1, "year"]))).toMatchObject({ amountMinor: null, priceUnknown: true, intervalUnit: "year" });
    expect(await stripeSub(items([2, undefined, "year", { usage_type: "metered" }]))).toMatchObject({ amountMinor: null, priceUnknown: true, intervalUnit: "year" });
  });

  it("forgets a price once it isn't known any more, and keeps one an event doesn't mention", async () => {
    const site = await createSite();
    const stored = () => env.DB.prepare("SELECT amount_minor AS amount, mrr_site_minor AS mrr, interval_unit AS unit FROM subscriptions WHERE id = 'stripe:sub_1'").first();
    const store = async (list: object, at: number) => storeSubscription(env.DB, site, "stripe", { ...(await stripeSub(list)), eventAt: at });
    await store(items([10_000]), now() - 30);
    expect(await stored()).toEqual({ amount: 10_000, mrr: 10_000, unit: "month" });
    await store({ data: [] }, now() - 20);
    expect(await stored()).toEqual({ amount: 10_000, mrr: 10_000, unit: "month" });
    await store(items([null]), now() - 10);
    expect(await stored()).toEqual({ amount: null, mrr: null, unit: "month" });
    // The latest payment stands in for it, unless it was made for the price before.
    const pay = (id: string, at: number, amount: number) =>
      storePayment(env.DB, site, "stripe", null, { kind: "charge", providerId: id, occurredAt: at, amountMinor: amount, currency: "USD", billing: "sub_renewal", subscriptionId: "sub_1", refs: [], productIds: [], testMode: false });
    const monthly = async () => (await subscriptionStats(env.DB, site, { start: now() - 86400, end: now() + 60 } as Parameters<typeof subscriptionStats>[2])).mrr;
    await pay("in_year", now() - 9 * 86400, 120_000);
    expect(await monthly()).toBe(0);
    await pay("in_1", now(), 7_300);
    expect(await monthly()).toBe(7_300);
    // Another event about the same price changes nothing, one about a yearly price starts again.
    await store(items([null]), now() + 100);
    expect(await monthly()).toBe(7_300);
    await store(items([null, 1, "year"]), now() + 200);
    expect(await monthly()).toBe(0);
    // And a price that is known again counts by itself.
    await store(items([2_000]), now() + 250);
    expect(await monthly()).toBe(2_000);
  });

  it("adds up a Paddle subscription's recurring items", async () => {
    const item = (amount: string, quantity: number, recurring = true) => ({ quantity, recurring, price: { unit_price: { amount, currency_code: "USD" } } });
    const event = await parse("paddle", {
      event_id: "e1",
      event_type: "subscription.updated",
      occurred_at: new Date().toISOString(),
      data: { id: "sub_1", status: "active", currency_code: "USD", billing_cycle: { interval: "month", frequency: 1 }, items: [item("4900", 1), item("1000", 5), item("9900", 1, false)] },
    });
    expect(event.subscriptions[0]).toMatchObject({ amountMinor: 9900, intervalUnit: "month" });
    expect(recurringTotal([])).toEqual({ amountMinor: null, intervalUnit: null, intervalCount: 1 });
  });

  it("without a price counts the latest payment, spread over its interval", async () => {
    const site = await createSite();
    await env.DB.prepare(
      "INSERT INTO subscriptions (id, site_id, provider, status, interval_unit, interval_count, started_at, updated_at) VALUES ('stripe:sub_1', ?1, 'stripe', 'active', 'year', 1, 1, 1), ('lemonsqueezy:sub_2', ?1, 'lemonsqueezy', 'active', NULL, 1, 1, 1)",
    )
      .bind(site.id)
      .run();
    await storePayment(env.DB, site, "stripe", null, charge("in_1", { amountMinor: 12000, subscriptionId: "sub_1", billing: "sub_new" }));
    await storePayment(env.DB, site, "lemonsqueezy", null, charge("order:1", { amountMinor: 500, subscriptionId: "sub_2", billing: "sub_new", occurredAt: now() - 40 * DAY }));
    await storePayment(env.DB, site, "lemonsqueezy", null, charge("invoice:2", { amountMinor: 700, subscriptionId: "sub_2", billing: "sub_renewal" }));
    expect((await subscriptionStats(env.DB, site, { start: now() - 30 * DAY, end: now(), prevStart: 0, prevEnd: 0 } as never)).mrr).toBe(1700);
  });
});

describe("importing Gumroad's past sales", () => {
  it("brings refunds and chargebacks, dates a refund no earlier than its ping did, and adds nothing the second time", async () => {
    const site = await createSite();
    const conn = await (await call(`${API}/sites/${site.id}/connections`, json({ provider: "gumroad", apiKey: "tok" }))).json<ConnectionDTO>();
    const soldAt = now() - 60 * DAY;
    const sale = (id: string, over: object = {}) => ({ id, price: 1000, currency_symbol: "$", created_at: new Date(soldAt * 1000).toISOString(), order_id: id, ...over });
    gumroadSales = [
      sale("s1", { refunded: true }),
      sale("s2", { partially_refunded: true, amount_refundable_in_currency: "7.00" }),
      sale("s3", { chargedback: true }),
      // Its size isn't known: left out, not stored as 0.
      sale("s4", { partially_refunded: true, currency_symbol: "€", amount_refundable_in_currency: "7.00" }),
    ];
    // A ping told of the first refund when it happened.
    const refundedAt = now() - 5 * DAY;
    await storePayment(env.DB, site, "gumroad", conn.id, charge("s1", { occurredAt: soldAt }));
    await storePayment(env.DB, site, "gumroad", conn.id, charge("s1", { kind: "refund", billing: null, parentRef: "s1", occurredAt: refundedAt, cumulative: true }));

    const run = async () => {
      let cursor: string | null = null;
      let imported = 0;
      await skipWaits();
      do {
        const res = await call(`${API}/sites/${site.id}/connections/${conn.id}/import`, json({ days: 365, cursor }));
        expect(res.status).toBe(200);
        const r = await res.json<{ imported: number; next: string | null }>();
        imported += r.imported;
        cursor = r.next;
      } while (cursor);
      return imported;
    };
    const stored = () => all<{ id: string; amount_minor: number; occurred_at: number }>("SELECT id, amount_minor, occurred_at FROM payments ORDER BY id");
    expect(await run()).toBe(3);
    const once = await stored();
    expect(once.map((r) => [r.id.slice("gumroad:".length), r.amount_minor])).toEqual([
      ["charge:s1", 1000],
      ["charge:s2", 1000],
      ["charge:s3", 1000],
      ["charge:s4", 1000],
      ["dispute:s3", -1000],
      ["refund:s1", -1000],
      ["refund:s2", -300],
    ]);
    const at = Object.fromEntries(once.map((r) => [r.id, r.occurred_at]));
    expect(at["gumroad:refund:s1"]).toBe(refundedAt);
    expect(at["gumroad:refund:s2"]).toBe(soldAt);
    expect(at["gumroad:dispute:s3"]).toBe(soldAt);
    expect(await run()).toBe(0);
    expect(await stored()).toEqual(once);
    expect((await (await call(`${API}/sites/${site.id}/overview?range=7d`, { headers })).json<SiteOverviewDTO>()).totals.revenue).toBe(-1000);
  });
});
