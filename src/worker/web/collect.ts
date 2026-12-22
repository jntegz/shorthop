// The collector: POST /_t/e from the tracker on a tracked site. One event per
// request, a small JSON body sent as text/plain (no CORS preflight).
//
// Checked before anything is stored: the client isn't over the rate limit,
// the site exists, the request's Origin and the page URL both belong to it,
// it isn't a bot, and on Workers Free the day's budget isn't spent (budget.ts). Every event updates the visit's D1 row and writes one data
// point to Analytics Engine (the AE_WEB_DATASET dataset, layout in WEB_BLOBS).
// No IP address is stored; cookieless sites get a visitor hash that changes
// every day at midnight UTC. A visit in progress at midnight UTC is continued
// for up to 30 minutes (by matching yesterday's hash); otherwise days are not linked.
//
// A browser sending Global Privacy Control or Do Not Track is never tied to a
// person or a payment from here: its identify is ignored, no checkout reference is
// handed out or stored, and its checkout clicks aren't kept for timing matches.
// A browser id that was erased, or whose consent was taken back, isn't used again
// (./erasure.ts): the event counts under the daily hash and the browser is told to
// drop the id, so its next page starts with a new, unconnected one.

import { hashRoute, scrubText } from "../../shared/scrub";
import { hostBelongs, pathMatches, type SiteDTO } from "../../shared/sites";
import { daySaltFor, detectBot, detectBrowser, detectDevice, detectOs, primaryLanguage, sendsPrivacySignal, truncateUtf8, visitorHash } from "../analytics";
import { readTextCapped } from "../body";
import { claimRefs, liveSession } from "../revenue/match";
import { limiterKey } from "../session";
import { chargeCollectBudget, collectBudgetAllows } from "./budget";
import { visitorRefused, visitorStanding, withdrawVisitor } from "./erasure";
import { attributionOf, inAppBrowser } from "./source";
import { identifyVisitor, SESSION_GAP_SEC, touchSession, type TouchKind } from "./sessions";
import { cachedSite } from "./sites";
import { clickTokenUsable, verifyClickToken, type ClickToken, type VerifiedClickToken } from "./token";

export const COLLECT_PATH = "/_t/e";
const MAX_BODY = 8 * 1024;

/**
 * A provider id a return page may claim: the random, prefixed ids the tracker
 * reads (claims() in src/tracker/tracker.js), nothing else. Anyone can post to
 * this endpoint, so an id that counts up (an order number, a numeric customer
 * id) would let them claim purchases that aren't theirs.
 */
export const CLAIM_REF_RE = /^(cs_|ch_|ord_|pay_|sub_|txn_|in_|pi_)[A-Za-z0-9_]{4,190}$/;
/** How much of a path the excluded-path rules look at. */
const MAX_MATCHED_PATH = 2000;

const TYPES: Record<string, TouchKind | "identify" | "withdraw"> = {
  pageview: "pageview",
  goal: "goal",
  outbound: "outbound",
  checkout: "checkout",
  engage: "engage",
  vitals: "vitals",
  identify: "identify",
  withdraw: "withdraw",
};

/** A first-party visitor id as the tracker makes them. */
const OWN_ID_RE = /^[A-Za-z0-9_-]{16,40}$/;

interface Payload {
  /** Site id. */
  s: string;
  /** Event type (TYPES). */
  t: string;
  /** Page URL. */
  u: string;
  /** document.referrer. */
  r?: string;
  /** Screen width. */
  w?: number;
  /** Persistent visitor id (persistent sites only). */
  v?: string;
  /** Goal name, or the outbound/checkout URL. */
  n?: string;
  /** Goal properties. */
  p?: Record<string, unknown>;
  /** Engaged milliseconds (engage). */
  d?: number;
  /** Deepest scroll of the page so far, 0–100 (engage). */
  sd?: number;
  /** Page speed of the page as loaded (vitals): largest contentful paint and slowest interaction in ms, layout shift. */
  lcp?: number;
  cls?: number;
  inp?: number;
  /** The visitor consented to a persistent id (consent sites). */
  cs?: number;
  /** Short-link click token from ?sh_c=. */
  c?: string;
  /** Provider ids from a return page's URL (?session_id=, ?order_id=…). */
  k?: string[];
  /** identify: email, name, id. */
  e?: { email?: unknown; name?: unknown; id?: unknown };
}

const str = (v: unknown, max: number) => (typeof v === "string" ? v.slice(0, max) : "");

function cors(origin: string | null): Record<string, string> {
  return {
    "Access-Control-Allow-Origin": origin ?? "*",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Access-Control-Max-Age": "86400",
    Vary: "Origin",
    "Cache-Control": "no-store",
  };
}

function reply(status: number, origin: string | null, body?: unknown): Response {
  return body === undefined
    ? new Response(null, { status, headers: cors(origin) })
    : new Response(JSON.stringify(body), { status, headers: { ...cors(origin), "Content-Type": "application/json" } });
}

/** "/Pricing/?x" → "/Pricing": decoded, no trailing slash. What a site's excluded paths are written against. */
function cleanPath(pathname: string): string {
  let p = pathname;
  try {
    p = decodeURI(p);
  } catch {
    // Keep it encoded.
  }
  if (p.length > 1 && p.endsWith("/")) p = p.replace(/\/+$/, "") || "/";
  return p;
}

/** A clean path as it is stored: without emails or tokens, capped. */
const storedPath = (clean: string) => truncateUtf8(scrubText(clean) || "/", 300);

function referrerHost(raw: string, site: SiteDTO): string {
  if (!raw) return "";
  try {
    const u = new URL(raw);
    if (u.protocol === "android-app:") return u.hostname.slice(0, 100);
    const host = u.hostname.toLowerCase().replace(/^www\./, "");
    return hostBelongs(host, site.domains) ? "" : host.slice(0, 200);
  } catch {
    return "";
  }
}

export async function handleCollect(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const origin = request.headers.get("Origin");
  if (request.method === "OPTIONS") return reply(204, origin);
  if (request.method !== "POST") return new Response("Method not allowed", { status: 405, headers: { Allow: "POST, OPTIONS" } });

  const text = await readTextCapped(request, MAX_BODY);
  if (text === null) return reply(413, origin);
  let p: Payload;
  try {
    p = JSON.parse(text) as Payload;
  } catch {
    return reply(400, origin);
  }
  if (!p || typeof p !== "object" || typeof p.s !== "string" || typeof p.u !== "string") return reply(400, origin);
  const t = str(p.t, 20);
  const kind = Object.hasOwn(TYPES, t) ? TYPES[t] : undefined;
  if (!kind) return reply(400, origin);

  let page: URL;
  try {
    page = new URL(p.u);
  } catch {
    return reply(400, origin);
  }
  if (!/^[A-Za-z0-9_-]{6,40}$/.test(p.s.replace(/^st_/, ""))) return reply(404, origin);

  // Per network, before the site is looked up, so made-up site IDs can't cost a D1 read each.
  const ip = request.headers.get("CF-Connecting-IP") ?? "";
  if (ip && env.COLLECT_LIMITER) {
    try {
      const { success } = await env.COLLECT_LIMITER.limit({ key: await limiterKey(env, "collect", ip) });
      if (!success) return reply(429, origin);
    } catch (err) {
      console.error(JSON.stringify({ message: "collect rate limiter failed", error: String(err) }));
    }
  }
  const site = await cachedSite(env.DB, p.s);
  if (!site) return reply(404, origin);

  // Both the browser's Origin and the page URL must be the site's (or a subdomain).
  let originHost = "";
  try {
    originHost = origin ? new URL(origin).hostname : "";
  } catch {
    // Unparseable: refused below.
  }
  if (!originHost || !hostBelongs(originHost, site.domains) || !hostBelongs(page.hostname, site.domains)) return reply(403, origin);
  // Paused: accepted and dropped, like a bot, so the site's console stays quiet.
  if (!site.tracking) return reply(202, origin);

  const ua = request.headers.get("User-Agent") ?? "";
  const cf = request.cf as IncomingRequestCfProperties | undefined;
  if (detectBot(request, ua, Number(cf?.asn ?? 0))) return reply(202, origin);

  // Consent taken back: this id isn't accepted again. What was collected under it stays until retention or an erasure.
  // The browser has already dropped the id, and that is what ends the tracking. With the day's budget spent (or the site's
  // withdrawals for the day used up) the server just doesn't record it: no write, the same answer.
  if (kind === "withdraw") {
    if (site.idMode !== "cookieless" && typeof p.v === "string" && OWN_ID_RE.test(p.v)) {
      const at = Math.floor(Date.now() / 1000);
      if (await collectBudgetAllows(env, at)) {
        const rows = await withdrawVisitor(env, site.id, p.v, at);
        if (rows) ctx.waitUntil(chargeCollectBudget(env, at, rows));
      }
    }
    return reply(200, origin, { m: "c" });
  }

  // The tracker sends the hash only for sites with data-hash, where "#/route" is the page; anything else in a fragment isn't one.
  const clean = cleanPath(`${page.pathname}${hashRoute(page.hash)}`);
  const path = storedPath(clean);
  // A rule may name the real address, or what the reports show for it.
  if (site.excludePaths.some((g) => pathMatches(clean.slice(0, MAX_MATCHED_PATH), g) || pathMatches(path, g))) return reply(202, origin);

  const now = Math.floor(Date.now() / 1000);
  // Workers Free: past the day's budget of rows written, events are accepted and dropped, so the D1 allowance lasts the day.
  if (!(await collectBudgetAllows(env, now))) return reply(202, origin);
  const date = new Date(now * 1000).toISOString().slice(0, 10);

  // The visitor: the site's own first-party id, or a hash that changes daily.
  // Consent sites: only once the visitor said yes. GPC/DNT still wins when the site respects it.
  const wantsId = site.idMode === "persistent" || (site.idMode === "consent" && p.cs === 1);
  const privacySignal = sendsPrivacySignal(request);
  const gpcOff = site.respectGpc && privacySignal;
  const persistent = wantsId && !gpcOff;
  const sentId = persistent && typeof p.v === "string" && OWN_ID_RE.test(p.v) ? p.v : null;
  const standing = sentId !== null ? await visitorStanding(env, site.id, sentId, now) : "ok";
  // Not used while the ledger can't be read, but the browser keeps it: only a refusal makes it drop the id.
  const refusedId = standing !== "ok";
  // a: 1 lets a built-in consent banner know there's a question to ask (never when GPC/DNT already answered it).
  const mode = { m: persistent && standing !== "refused" ? "p" : "c", ...(site.idMode === "consent" && !gpcOff ? { a: 1 } : {}) };
  const hashOf = async (day: string) => visitorHash(ip, `${ua}|${site.id}`, day, `${env.VISITOR_SALT ?? ""}|${await daySaltFor(env.DB, day)}`);
  let visitorId: string;
  const ownId = refusedId ? null : sentId;
  if (ownId) {
    visitorId = ownId;
  } else {
    try {
      visitorId = await hashOf(date);
    } catch (err) {
      console.error(JSON.stringify({ message: "visitor salt unavailable", error: String(err) }));
      return reply(503, origin);
    }
  }
  // The daily hashes this visitor's open visit may still be under. On a consent site, a first-party id
  // may have only just been allowed: today's hash (and yesterday's just after midnight). A cookieless
  // visitor: yesterday's, while a visit from before midnight UTC can still be open. A first-party id
  // doesn't change at midnight, and a site that always uses one never had a hash to come from.
  const overMidnight = now % 86400 < SESSION_GAP_SEC;
  const afterConsent = ownId !== null && site.idMode === "consent";
  const yesterday = new Date((now - 86400) * 1000).toISOString().slice(0, 10);
  const hashDays = afterConsent ? [date, ...(overMidnight ? [yesterday] : [])] : !ownId && overMidnight ? [yesterday] : [];
  const earlierVisitors = hashDays.length
    ? async () => {
        try {
          return await Promise.all(hashDays.map(hashOf));
        } catch (err) {
          console.error(JSON.stringify({ message: "visitor salt unavailable", error: String(err) }));
          return [];
        }
      }
    : undefined;

  if (kind === "identify") {
    // A browser that asked not to be tracked, or whose id was erased, isn't tied to a name.
    if (privacySignal || refusedId) return reply(200, origin, mode);
    const e = p.e ?? {};
    const email = str(e.email, 254);
    const rows = await identifyVisitor(env.DB, site.id, visitorId, { email: /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ? email : undefined, name: str(e.name, 200), userId: str(e.id, 200) }, "client", now);
    if (rows) ctx.waitUntil(chargeCollectBudget(env, now, rows));
    return reply(200, origin, mode);
  }

  const click = kind === "pageview" && typeof p.c === "string" && env.SESSION_SECRET ? usableClick(await verifyClickToken(env.SESSION_SECRET, p.c, now), site, visitorId, now) : null;
  const refHost = referrerHost(str(p.r, 2000), site);
  const returnRefs = kind === "pageview" && Array.isArray(p.k) && p.k.length > 0;
  const attribution = attributionOf(page, refHost, click, { inApp: inAppBrowser(ua), checkoutReturn: returnRefs });
  const engagedMs = kind === "engage" && typeof p.d === "number" && Number.isFinite(p.d) ? Math.max(0, Math.round(p.d)) : 0;
  const scroll = kind === "engage" && typeof p.sd === "number" && Number.isFinite(p.sd) ? Math.min(100, Math.max(0, Math.round(p.sd))) : 0;
  const vitals = kind === "vitals" ? vitalsOf(p) : null;
  if (kind === "vitals" && !vitals) return reply(202, origin);
  const device = detectDevice(ua, request.headers.get("Sec-CH-UA-Mobile"));
  const width = typeof p.w === "number" && Number.isFinite(p.w) ? Math.round(p.w) : 0;
  const client = {
    // A "desktop" browser in a phone-sized window is a phone (in-app browsers, request-desktop-site).
    device: device === "desktop" && width > 0 && width < 600 ? "mobile" : device,
    os: detectOs(ua, request.headers.get("Sec-CH-UA-Platform")),
    browser: detectBrowser(ua),
    language: primaryLanguage(request.headers.get("Accept-Language")),
    screen: screenClass(width),
  };
  const geo = {
    country: str(cf?.country, 2),
    region: str(cf?.region, 100),
    city: str(cf?.city, 100),
    continent: str(cf?.continent, 2),
    timezone: str(cf?.timezone, 64),
    org: str(cf?.asOrganization, 120),
  };

  const session = await touchSession(env.DB, {
    siteId: site.id,
    visitorId,
    now,
    // With GPC or DNT a checkout click counts as an outbound one: nothing for a timing match to find.
    kind: privacySignal && kind === "checkout" ? "outbound" : kind,
    path,
    hostname: page.hostname.toLowerCase(),
    engagedMs,
    attribution,
    referrerHost: refHost,
    geo,
    client,
    earlierVisitors,
    // From one daily hash to the next only: a hash may be shared, a first-party id is kept for good.
    adoptIdentity: !ownId,
  });
  if (!session) return reply(202, origin);
  // Page speed reads the visit and writes no row. For the others 0 means D1 gave no figure, and is charged as a guess.
  if (kind !== "vitals" || session.rowsWritten) ctx.waitUntil(chargeCollectBudget(env, now, session.rowsWritten));

  const name = kind === "goal" ? scrubText(str(p.n, 64).trim()) : kind === "outbound" || kind === "checkout" ? outboundName(str(p.n, 2000)) : "";
  try {
    env.WEB?.writeDataPoint({
      indexes: [site.id],
      blobs: [
        kind,
        path,
        page.hostname.toLowerCase(),
        refHost,
        session.source,
        session.channel,
        session.utmSource,
        session.utmMedium,
        session.utmCampaign,
        geo.country,
        geo.region,
        geo.city,
        client.device,
        client.os,
        client.browser,
        session.id,
        visitorId,
        name,
        session.linkSlug,
        kind === "goal" ? goalProps(p.p) : client.language,
      ],
      // count, engaged ms, screen width, first event of a visit, scroll % (engage),
      // then (vitals) LCP ms, CLS × 1000 + 1, INP ms: 0 means not measured.
      doubles: [1, engagedMs, width, session.isNew ? 1 : 0, scroll, ...(vitals ? [vitals.lcp, vitals.cls, vitals.inp] : [])],
    });
  } catch (err) {
    console.error(JSON.stringify({ message: "web analytics write failed", site: site.id, error: String(err) }));
  }

  // A return page after checkout names the provider's ids: tie them to this visit.
  if (kind === "pageview" && !privacySignal && Array.isArray(p.k) && p.k.length) {
    const refs = p.k.filter((r): r is string => typeof r === "string" && CLAIM_REF_RE.test(r)).slice(0, 5);
    // Anyone can send refs: claimRefs keeps them to payments close in time, and they never say who the buyer is.
    if (refs.length) {
      ctx.waitUntil(
        claimRefs(env, site, session.id, refs, now, "browser")
          .then((rows) => (rows ? chargeCollectBudget(env, now, rows) : undefined))
          .catch((err: unknown) => console.error(JSON.stringify({ message: "payment claim failed", error: String(err) }))),
      );
    }
  }

  // The reply's s is the checkout reference (sh_ref): none for a browser that asked not to be tracked.
  return reply(200, origin, { ...(privacySignal ? {} : { s: session.id }), ...mode });
}

/** A valid click token counts on the site it was made for, for a few visitors. Otherwise the visit is an ordinary one. */
function usableClick(click: VerifiedClickToken | null, site: SiteDTO, visitorId: string, now: number): ClickToken | null {
  if (!click || (click.site && click.site !== site.id)) return null;
  return clickTokenUsable(click.id, visitorId, now) ? click : null;
}

const metric = (v: unknown, max: number) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.min(max, v) : 0);

/** A vitals event's numbers in the dataset's encoding (doubles 6–8); null when it measured nothing. */
export function vitalsOf(p: Pick<Payload, "lcp" | "cls" | "inp">): { lcp: number; cls: number; inp: number } | null {
  const lcp = Math.round(metric(p.lcp, 60_000));
  const inp = Math.round(metric(p.inp, 20_000));
  // A shift of 0 is a perfect score, so the stored value is offset by one.
  const cls = typeof p.cls === "number" && Number.isFinite(p.cls) && p.cls >= 0 ? Math.round(Math.min(10, p.cls) * 1000) + 1 : 0;
  if (!lcp && !inp) return null;
  return { lcp, cls: lcp ? cls : 0, inp };
}

/** The window width as a class: phone, tablet, laptop or wide ("" when not sent). */
export function screenClass(width: number): string {
  if (width <= 0) return "";
  if (width < 600) return "phone";
  if (width < 1024) return "tablet";
  if (width < 1600) return "laptop";
  return "wide";
}

/** An outbound link as origin + path: no query strings, which can carry personal data. */
function outboundName(raw: string): string {
  try {
    const u = new URL(raw);
    return truncateUtf8(scrubText(`${u.hostname}${u.pathname === "/" ? "" : u.pathname}`), 200);
  } catch {
    return "";
  }
}

/** What a server-reported goal needs of the visit it belongs to: what the tracker's own events carry. */
interface ServerGoalVisit {
  id: string;
  visitor_id: string;
  hostname: string;
  exit_path: string;
  referrer_host: string;
  source: string;
  channel: string;
  utm_source: string;
  utm_medium: string;
  utm_campaign: string;
  country: string;
  region: string;
  city: string;
  device: string;
  os: string;
  browser: string;
  link_slug: string;
}

const SERVER_GOAL_COLS = "id, visitor_id, hostname, exit_path, referrer_host, source, channel, utm_source, utm_medium, utm_campaign, country, region, city, device, os, browser, link_slug";

/** The visit a server names: by its reference (sh_ref), or a visitor id's latest visit. Never an erased one. */
export async function serverGoalVisit(db: D1Database, siteId: string, ref: string | null, visitorId: string | null, now: number): Promise<ServerGoalVisit | null> {
  if (ref) return db.prepare(`SELECT ${SERVER_GOAL_COLS} FROM web_sessions s WHERE id = ?1 AND site_id = ?2 AND ${liveSession("s")}`).bind(ref, siteId).first<ServerGoalVisit>();
  if (!visitorId) return null;
  return db
    .prepare(`SELECT ${SERVER_GOAL_COLS} FROM web_sessions s WHERE site_id = ?1 AND visitor_id = ?2 AND +started_at <= ?3 AND ${liveSession("s")} ORDER BY +started_at DESC LIMIT 1`)
    .bind(siteId, visitorId, now + 60)
    .first<ServerGoalVisit>();
}

/**
 * A goal your server reports for a visit (POST /api/sites/:id/events): one more
 * goal on the visit in D1, and the same Analytics Engine event the tracker
 * writes for a goal, dated now, with the visit's source, place and device.
 * Ignored for a visitor who was erased, while the site's tracking is paused, and
 * past the day's write budget on Workers Free, as the tracker's would be.
 */
export async function recordServerGoal(
  env: Env,
  site: SiteDTO,
  visit: ServerGoalVisit,
  input: { name: string; props?: Record<string, string | number | boolean> },
  now: number,
): Promise<{ ok: true; visit: string; ignored?: "erased" | "paused" | "budget" }> {
  const done = { ok: true as const, visit: visit.id };
  if (!site.tracking) return { ...done, ignored: "paused" };
  if (await visitorRefused(env, site.id, visit.visitor_id, now)) return { ...done, ignored: "erased" };
  if (!(await collectBudgetAllows(env, now))) return { ...done, ignored: "budget" };
  const name = scrubText(input.name.trim()).slice(0, 64);
  const r = await env.DB.prepare("UPDATE web_sessions SET goals = goals + 1 WHERE id = ?1 AND site_id = ?2").bind(visit.id, site.id).run();
  await chargeCollectBudget(env, now, r.meta.rows_written);
  try {
    env.WEB?.writeDataPoint({
      indexes: [site.id],
      blobs: [
        "goal",
        visit.exit_path,
        visit.hostname,
        visit.referrer_host,
        visit.source,
        visit.channel,
        visit.utm_source,
        visit.utm_medium,
        visit.utm_campaign,
        visit.country,
        visit.region,
        visit.city,
        visit.device,
        visit.os,
        visit.browser,
        visit.id,
        visit.visitor_id,
        name,
        visit.link_slug,
        goalProps(input.props),
      ],
      doubles: [1, 0, 0, 0, 0],
    });
  } catch (err) {
    console.error(JSON.stringify({ message: "web analytics write failed", site: site.id, error: String(err) }));
  }
  return done;
}

/** Goal properties as "k=v; k=v", capped (the goal props blob). */
function goalProps(props: unknown): string {
  if (!props || typeof props !== "object") return "";
  const parts: string[] = [];
  for (const [k, v] of Object.entries(props as Record<string, unknown>).slice(0, 10)) {
    if (/^[\w-]{1,32}$/.test(k) && (typeof v === "string" || typeof v === "number" || typeof v === "boolean")) parts.push(`${k}=${scrubText(String(v).slice(0, 200)).slice(0, 60)}`);
  }
  return truncateUtf8(parts.join("; "), 300);
}
