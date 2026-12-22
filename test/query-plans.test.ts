// How D1 finds its rows. Reads are what an installation runs out of first, and a
// query that takes the wrong index still gives the right answer: only its plan
// shows it. These tests run the real code, then ask SQLite how it would run each
// statement that was sent.

import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SiteDTO } from "../src/shared/sites";
import { nowSec } from "../src/worker/db";
import { deletedLink, deletedLinks } from "../src/worker/history";
import { inheritedCredit } from "../src/worker/revenue/attribute";
import { findMatch, type PaymentRow } from "../src/worker/revenue/match";
import { storePayment } from "../src/worker/revenue/ingest";
import { announcePayments } from "../src/worker/revenue/notify";
import { digestData } from "../src/worker/digest";
import { linkStats, multiLinkStats, overview } from "../src/worker/stats-data";
import { recordTrackedClick } from "../src/worker/tracking";
import { findSpikes } from "../src/worker/web/alerts";
import { customerValue, purchasePaths } from "../src/worker/web/insights";
import { campaignRevenue, linkRevenue, linkRouteResults, visitorProfile } from "../src/worker/web/queries";
import { touchSession } from "../src/worker/web/sessions";
import { API, call, json, ORIGIN, resetData } from "./helpers";

const DAY = 86400;
const LINK = { domain: "sh.example", slug: "promo" };
const REAL = Symbol("real statement");

/** D1 as usual, with every statement noted. */
function recorder() {
  const sent: { sql: string; values: unknown[] }[] = [];
  const wrap = (real: D1PreparedStatement, sql: string, values: unknown[]): D1PreparedStatement => {
    const note = () => sent.push({ sql, values });
    return {
      [REAL]: { real, note },
      bind: (...v: unknown[]) => wrap(real.bind(...v), sql, v),
      first: (...a: [string?]) => (note(), (real.first as (...x: unknown[]) => unknown)(...a)),
      run: () => (note(), real.run()),
      all: () => (note(), real.all()),
    } as unknown as D1PreparedStatement;
  };
  const DB = {
    prepare: (sql: string) => wrap(env.DB.prepare(sql), sql, []),
    batch: (stmts: D1PreparedStatement[]) =>
      env.DB.batch(
        stmts.map((s) => {
          const w = (s as unknown as Record<symbol, { real: D1PreparedStatement; note: () => void }>)[REAL]!;
          w.note();
          return w.real;
        }),
      ),
  } as unknown as D1Database;
  /** The steps SQLite takes for the statements that contain `part`. */
  const plan = async (part = ""): Promise<string[]> => {
    const picked = sent.filter((s) => s.sql.includes(part));
    expect(picked.length).toBeGreaterThan(0);
    const plans = await Promise.all(picked.map((s) => env.DB.prepare(`EXPLAIN QUERY PLAN ${s.sql}`).bind(...s.values).all<{ detail: string }>()));
    return plans.flatMap((p) => p.results.map((r) => r.detail));
  };
  return { DB, sent, plan };
}

let site: SiteDTO;
beforeEach(async () => {
  vi.restoreAllMocks();
  await resetData();
  vi.spyOn(globalThis, "fetch").mockImplementation(() => Promise.resolve(new Response("offline", { status: 503 })));
  const res = await call(`${API}/sites`, json({ name: "Shop", domains: ["shop.example.com"] }));
  expect(res.status).toBe(201);
  site = await res.json<SiteDTO>();
});

const window = () => ({ from: "2026-01-01", to: "2026-01-31", start: nowSec() - 30 * DAY, end: nowSec() + 1, granularity: "day" as const });
/** A read of all of a website's visits in time order, or of a whole table. */
const WHOLE_SITE = /web_sessions_site_started|web_sessions_site_seen|SCAN (web_sessions|payments|s|v|p|e)\b/;
const ALL_LINKS = /daily_dims_dim|SCAN (daily_dims|daily_stats)/;
const payment = (over: Partial<PaymentRow> = {}): PaymentRow => ({ id: "new", site_id: site.id, provider: "stripe", kind: "charge", occurred_at: nowSec(), started_at: null, customer_id: "cus_1", email: "a@example.com", subscription_id: "sub_1", order_ref: null, ref: null, session_id: null, personal_cleared_at: null, ...over }) as PaymentRow;

describe("a visitor's visits are read, not the website's", () => {
  it("for a payment's announcement", async () => {
    await call(`${API}/webhooks`, json({ url: "https://hooks.example.com/x", events: ["site.payment"] }));
    const r = recorder();
    await announcePayments({ ...env, DB: r.DB }, site, ["stripe:x"]);
    const steps = await r.plan("first_seen");
    expect(steps.join("\n")).not.toMatch(WHOLE_SITE);
    expect(steps.filter((s) => s.includes("web_sessions_site_visitor"))).toHaveLength(3);
  });

  it("when an email or an earlier payment says who paid", async () => {
    const r = recorder();
    await findMatch(r.DB, payment());
    expect((await r.plan("web_visitors v")).join("\n")).toMatch(/web_visitors_email[\s\S]*web_sessions_site_visitor/);
    const earlier = (await r.plan("proves_identity FROM payments")).join("\n");
    expect(earlier).toMatch(/payments_subscription[\s\S]*payments_customer/);
    expect(earlier).not.toMatch(/payments_site_time|SCAN payments/);
    await inheritedCredit(r.DB, payment(), "customer");
    expect((await r.plan("credited_session_id IS NOT NULL")).join("\n")).toMatch(/payments_subscription[\s\S]*payments_customer/);
  });

  it("in a profile, the path to purchase and customer value", async () => {
    const r = recorder();
    await visitorProfile(r.DB, site, "v1");
    await customerValue(r.DB, site, window());
    await purchasePaths(r.DB, site, window());
    expect((await r.plan("web_sessions")).join("\n")).not.toMatch(WHOLE_SITE);
    // When each customer first paid is worked out once, not per payment.
    expect((await r.plan("firsts")).filter((s) => s === "MATERIALIZE firsts")).toHaveLength(2);
  });

  it("when a visit moves to the visitor's new id", async () => {
    const r = recorder();
    const now = nowSec();
    await touchSession(r.DB, { siteId: site.id, visitorId: "new", now, earlierVisitors: () => Promise.resolve(["old1", "old2"]) } as unknown as Parameters<typeof touchSession>[1]).catch(() => null);
    expect((await r.plan("visitor_id IN (")).join("\n")).not.toMatch(WHOLE_SITE);
  });
});

describe("a short link's own rows are read", () => {
  it("for its statistics, and for several links'", async () => {
    const r = recorder();
    await linkStats({ ...env, DB: r.DB }, LINK.domain, LINK.slug, { range: "30d" });
    await multiLinkStats({ ...env, DB: r.DB }, [LINK, { ...LINK, slug: "other" }], { range: "30d" });
    expect((await r.plan("daily_")).join("\n")).toContain("daily_dims_slug");
    expect((await r.plan("slug")).join("\n")).not.toMatch(ALL_LINKS);
  });

  it("for the revenue it brought", async () => {
    const r = recorder();
    await linkRevenue(r.DB, LINK.domain, LINK.slug, 0);
    await linkRouteResults(r.DB, LINK.domain, LINK.slug, 0, nowSec(), true);
    const steps = (await r.plan("link_slug")).join("\n");
    expect(steps).toContain("web_sessions_link");
    expect(steps).toContain("payments_credited");
    expect(steps).not.toMatch(WHOLE_SITE);
    // A campaign's: the payments in its period.
    await campaignRevenue(r.DB, [LINK], 0, nowSec());
    expect((await r.plan("json_each(?1)")).join("\n")).toMatch(/payments_site_time[^\n]*occurred_at/);
  });
});

describe("the index of daily totals", () => {
  it("holds the totals and missed paths only, and every question about them uses it", async () => {
    const insert = (dim: string, value: string) => env.DB.prepare("INSERT INTO daily_dims (date, domain, slug, dim, value, clicks, uniques, bots) VALUES ('2026-01-01', 'sh.example', 'promo', ?, ?, 1, 1, 0)").bind(dim, value).run();
    const [total, country] = [await insert("total", ""), await insert("country", "DE")];
    expect(total.meta.rows_written - country.meta.rows_written).toBe(1);

    const r = recorder();
    await digestData({ ...env, DB: r.DB });
    await overview({ ...env, DB: r.DB }, { range: "30d" });
    for (const dim of ["'total'", "'miss'"]) expect((await r.plan(`dim = ${dim}`)).join("\n")).toContain("daily_dims_dim");
    expect((await r.plan("daily_dims")).join("\n")).not.toMatch(/SCAN (d|daily_dims)\b/);
  });
});

describe("work nobody asked for is skipped", () => {
  const click = async (DB: D1Database, id: string) => {
    const url = new URL(`${ORIGIN}/promo`);
    const request = new Request(url, { headers: { "User-Agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36", "CF-Connecting-IP": "198.51.100.7" } });
    await recordTrackedClick(request, { ...env, DB, TRACKING_NET: "off" } as Env, url, { ...LINK, id, link: { u: "https://example.com/", a: 1, e: null, utm: 0, qp: 0, tk: 1 }, sourceTag: null, qr: false });
  };

  it("a tracked click counts the visitor's earlier ones only for a webhook or an email", async () => {
    await env.DB.prepare("DELETE FROM tracked_clicks").run();
    const quiet = recorder();
    await click(quiet.DB, "click-1");
    expect(quiet.sent.some((s) => s.sql.startsWith("INSERT INTO tracked_clicks"))).toBe(true);
    expect(quiet.sent.some((s) => s.sql.includes("COUNT(*)"))).toBe(false);

    await call(`${API}/webhooks`, json({ url: "https://hooks.example.com/x", events: ["link.tracked_click"] }));
    const counted = recorder();
    await click(counted.DB, "click-2");
    // That visitor's clicks, not all of the link's.
    expect((await counted.plan("COUNT(*) AS n FROM tracked_clicks")).join("\n")).toContain("tracked_clicks_visitor");
    const sent = await env.DB.prepare("SELECT payload FROM webhook_deliveries WHERE event_type = 'link.tracked_click'").first<{ payload: string }>();
    expect(JSON.parse(sent!.payload)).toMatchObject({ data: { visit: 2 } });
  });

  it("a payment is put together only for a webhook or an email", async () => {
    const r = recorder();
    await announcePayments({ ...env, DB: r.DB }, { ...site, notifyPayments: false }, ["stripe:x"]);
    expect(r.sent).toHaveLength(1);
  });

  it("an hour without a busy source doesn't read the week before", async () => {
    const r = recorder();
    expect(await findSpikes(r.DB, site.id, nowSec())).toEqual([]);
    expect(r.sent).toHaveLength(1);
  });

  it("naming a visitor's email retries that person's payments, and no others", async () => {
    const now = nowSec();
    await env.DB.prepare("INSERT INTO web_sessions (id, site_id, visitor_id, started_at, last_seen_at, pageviews) VALUES ('sess0000000001', ?1, 'visitor-1', ?2, ?2, 1)").bind(site.id, now - 3600).run();
    for (const [id, email] of [["ch_a", "a@example.com"], ["ch_b", "b@example.com"]] as const)
      await storePayment(env.DB, site, "stripe", null, { kind: "charge", providerId: id, occurredAt: now - 60, amountMinor: 1000, currency: "USD", billing: "one_time", refs: [], productIds: [], testMode: false, email });
    await env.DB.prepare("UPDATE payments SET last_match_at = 1").run();
    const tries = async () => (await env.DB.prepare("SELECT email, visitor_id, last_match_at FROM payments ORDER BY email").all()).results; // only a try that fails is noted
    const identify = (body: Record<string, unknown>) => call(`${API}/sites/${site.id}/identify`, json({ visitorId: "visitor-1", ...body }));
    expect((await identify({ name: "Ann" })).status).toBe(200);
    expect(await tries()).toEqual([
      { email: "a@example.com", visitor_id: null, last_match_at: 1 },
      { email: "b@example.com", visitor_id: null, last_match_at: 1 },
    ]);
    expect((await identify({ email: "A@example.com" })).status).toBe(200);
    expect(await tries()).toEqual([
      { email: "a@example.com", visitor_id: "visitor-1", last_match_at: 1 },
      { email: "b@example.com", visitor_id: null, last_match_at: 1 },
    ]);
  });
});

describe("deleted links", () => {
  it("are found from the deletions, each checked in its own history", async () => {
    const r = recorder();
    await deletedLinks(r.DB);
    await deletedLink(r.DB, LINK.domain, LINK.slug);
    const steps = (await r.plan("link_versions")).join("\n");
    expect(steps).not.toMatch(/SCAN/);
    expect(steps).toContain("link_versions_action");
  });
});
