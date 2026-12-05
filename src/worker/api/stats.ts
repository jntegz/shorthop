import { Hono, type Context } from "hono";
import { z } from "zod";
import { periodBounds } from "../../shared/dates";
import { HOSTNAME_RE, linkKey, linkLabel } from "../../shared/domains";
import { clearMissesSchema, ignoreMissesSchema, linkParamSchema, missExportQuerySchema, missPolicySchema, rangeQuerySchema } from "../../shared/schemas";
import { can } from "../../shared/permissions";
import { IMPORT_SLUG_RE } from "../../shared/slug";
import type { OverviewDTO, RecentHit } from "../../shared/types";
import { aeAvailable, HIT_DEVICES, HIT_EVENTS, queryLive, queryRecent, queryScanners } from "../ae";
import { seesMisses } from "../auth";
import { domainsOf } from "../domains";
import { csv, validate, type AppEnv } from "../hono";
import { clearMisses, ignoredMisses, ignoreMisses, saveMissPolicy, unignoreAllMisses, unignoreMisses } from "../misses";
import { FORBIDDEN } from "../permissions";
import { clickPeakHours, linkStats, missReport, overview } from "../stats-data";
import { isTimeZone } from "../../shared/sites";

const peakQuery = z.object({
  tz: z.string().max(64).refine(isTimeZone, "Not a time zone").default("UTC"),
  days: z.coerce.number().int().min(1).max(89).default(30),
});

/** The heatmap, or an empty one with the reason when Analytics Engine fails. */
async function safePeak(env: Env, link: { domain: string; slug: string } | undefined, days: number, tz: string) {
  try {
    return await clickPeakHours(env, link, days, tz);
  } catch (err) {
    console.error(JSON.stringify({ message: "peak hours failed", error: String(err) }));
    return { metric: "visits" as const, cells: Array.from({ length: 7 }, () => new Array<number>(24).fill(0)), top: [], total: 0, aeAvailable: true, days, error: "Analytics Engine didn't answer." };
  }
}

const recentQuerySchema = z.object({
  /** With a slug and no domain, the primary domain. */
  domain: z.string().regex(HOSTNAME_RE).optional(),
  slug: z.string().regex(IMPORT_SLUG_RE).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
  /** Only one hit type. "miss" also marks each miss with whether the scanner rule counts it as a bot. */
  event: z.enum(HIT_EVENTS).optional(),
  country: z.string().regex(/^[A-Z0-9]{2}$/).optional(),
  device: z.enum(HIT_DEVICES).optional(),
  /** How far back to look. Analytics Engine keeps 90 days. */
  hours: z.coerce.number().int().min(1).max(30 * 24).default(7 * 24),
});

/** Top links name their destinations: empty for a password-protected link unless this person can edit links. */
async function hideProtectedTargets<T extends OverviewDTO>(c: Context<AppEnv>, data: T): Promise<T> {
  if (can(c.get("actor"), "links.edit") || !data.topLinks.length) return data;
  const { results } = await c.env.DB.prepare(
    `SELECT l.domain, l.slug FROM json_each(?1) j
     JOIN links l ON l.domain = json_extract(j.value, '$[0]') AND l.slug = json_extract(j.value, '$[1]')
     WHERE l.password_hash IS NOT NULL`,
  )
    .bind(JSON.stringify(data.topLinks.map((l) => [l.domain, l.slug])))
    .all<{ domain: string; slug: string }>();
  const hidden = new Set(results.map((r) => linkKey(r.domain, r.slug)));
  return { ...data, topLinks: data.topLinks.map((l) => (hidden.has(linkKey(l.domain, l.slug)) ? { ...l, target: "", fileName: null } : l)) };
}

export const statsApi = new Hono<AppEnv>()
  .get("/overview", validate("query", rangeQuerySchema), async (c) => {
    return c.json(await hideProtectedTargets(c, await overview(c.env, c.req.valid("query"))));
  })

  .get("/account", validate("query", rangeQuerySchema), async (c) => {
    return c.json(await hideProtectedTargets(c, await overview(c.env, c.req.valid("query"), undefined, { dims: true })));
  })

  .get("/links/:domain/:slug", validate("param", linkParamSchema), validate("query", rangeQuerySchema), async (c) => {
    const { domain, slug } = c.req.valid("param");
    return c.json(await linkStats(c.env, domain, slug, c.req.valid("query")));
  })

  .get("/misses", validate("query", rangeQuerySchema), async (c) => {
    return c.json(await missReport(c.env, c.req.valid("query")));
  })

  .post("/misses/clear", validate("json", clearMissesSchema), async (c) => {
    const { links, probes } = c.req.valid("json");
    const target = links ?? (probes ? "probes" : "all");
    await clearMisses(c.env, target);
    const cleared: "all" | "probes" | number = Array.isArray(target) ? target.length : target;
    console.log(JSON.stringify({ message: "misses cleared", count: cleared }));
    return c.json({ cleared });
  })

  .get("/misses/ignored", async (c) => {
    const ignored = await ignoredMisses(c.env.DB);
    const rows = Object.entries(ignored)
      .map(([key, since]) => {
        const i = key.indexOf("/");
        return { domain: key.slice(0, i), slug: key.slice(i + 1), since };
      })
      .sort((a, b) => b.since.localeCompare(a.since) || a.slug.localeCompare(b.slug));
    return c.json({ rows });
  })

  .get("/misses/ignored.csv", async (c) => {
    const ignored = await ignoredMisses(c.env.DB);
    const { primary } = domainsOf(c.env);
    const rows = Object.entries(ignored)
      .map(([key, since]) => {
        const i = key.indexOf("/");
        return { domain: key.slice(0, i), slug: key.slice(i + 1), since };
      })
      .sort((a, b) => b.since.localeCompare(a.since) || a.slug.localeCompare(b.slug));
    const body = csv([["domain", "path", "short_url", "ignored_on"], ...rows.map((r) => [r.domain, r.slug, linkLabel(r.domain, r.slug, primary), r.since])]);
    return c.body(body, 200, {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": `attachment; filename="shorthop-ignored-misses-${new Date().toISOString().slice(0, 10)}.csv"`,
    });
  })

  .post("/misses/ignored/clear", async (c) => {
    const count = await unignoreAllMisses(c.env);
    console.log(JSON.stringify({ message: "ignored misses cleared", count }));
    return c.json({ unignored: count });
  })

  .post("/misses/ignore", validate("json", ignoreMissesSchema), async (c) => {
    const { links } = c.req.valid("json");
    await ignoreMisses(c.env, links);
    console.log(JSON.stringify({ message: "misses ignored", count: links.length }));
    return c.json({ ignored: links.length });
  })

  .post("/misses/unignore", validate("json", ignoreMissesSchema), async (c) => {
    const { links } = c.req.valid("json");
    await unignoreMisses(c.env, links);
    return c.json({ unignored: links.length });
  })

  .put("/misses/policy", validate("json", missPolicySchema), async (c) => {
    const policy = c.req.valid("json");
    const removed = await saveMissPolicy(c.env, policy);
    console.log(JSON.stringify({ message: "miss policy saved", ...policy, removed }));
    return c.json({ policy, removed });
  })

  .get("/misses/export.csv", validate("query", missExportQuerySchema), async (c) => {
    const { probes, bots, ...period } = c.req.valid("query");
    const { range } = period;
    const { rows } = await missReport(c.env, period);
    const { primary } = domainsOf(c.env);
    const why = (r: (typeof rows)[number]) =>
      r.link === "disabled"
        ? "link disabled"
        : r.link === "expired"
          ? "link expired"
          : r.link === "active"
            ? "created since"
            : r.probe
              ? "scanner probe"
              : r.suggestion
                ? "case differs"
                : "no such link";
    const body = csv([
      ["domain", "path", "link", "human_visits", "bot_visits", "last_seen", "why", "case_match"],
      ...rows
        .filter((r) => (probes === "1" || !r.probe) && (bots === "1" || r.hits > 0))
        .map((r) => [r.domain, r.slug, linkLabel(r.domain, r.slug, primary), r.hits, r.bots, r.lastSeen, why(r), r.suggestion ?? ""]),
    ]);
    return c.body(body, 200, {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": `attachment; filename="shorthop-misses-${range}-${new Date().toISOString().slice(0, 10)}.csv"`,
    });
  })

  /** All links' clicks by weekday and hour, in the viewer's time zone (tz), over the last `days`. */
  .get("/peak-hours", validate("query", peakQuery), async (c) => {
    const { tz, days } = c.req.valid("query");
    return c.json(await safePeak(c.env, undefined, days, tz));
  })

  .get("/links/:domain/:slug/peak-hours", validate("param", linkParamSchema), validate("query", peakQuery), async (c) => {
    const { tz, days } = c.req.valid("query");
    return c.json(await safePeak(c.env, c.req.valid("param"), days, tz));
  })

  /** Human clicks with a city-level location in the last few minutes, for the live map. */
  .get("/live", validate("query", z.object({ minutes: z.coerce.number().int().min(1).max(1440).default(15), domain: z.string().regex(HOSTNAME_RE).optional() })), async (c) => {
    if (!aeAvailable(c.env)) return c.json({ aeAvailable: false, clicks: [] });
    const { minutes, domain } = c.req.valid("query");
    try {
      // The same for everyone who may see statistics: reused for 20 seconds, so reloads and
      // several open tabs don't each wait for (and spend) an Analytics Engine query.
      const cache = (globalThis as { caches?: { default?: Cache } }).caches?.default;
      const key = new Request(`https://live-cache.invalid/${minutes}/${domain ?? "all"}`);
      const hit = cache ? await cache.match(key).catch(() => undefined) : undefined;
      if (hit) return c.json({ aeAvailable: true, clicks: (await hit.json()) as Awaited<ReturnType<typeof queryLive>> });
      const clicks = await queryLive(c.env, minutes, { domain });
      if (cache) c.executionCtx.waitUntil(cache.put(key, new Response(JSON.stringify(clicks), { headers: { "Cache-Control": "max-age=20" } })).catch(() => undefined));
      return c.json({ aeAvailable: true, clicks });
    } catch (err) {
      console.error(JSON.stringify({ message: "live clicks failed", error: String(err) }));
      return c.json({ aeAvailable: true, clicks: [], error: "Analytics Engine didn't answer. Try again in a moment." });
    }
  })

  .get("/recent", validate("query", recentQuerySchema), async (c) => {
    const { slug, limit, event, country, device, hours } = c.req.valid("query");
    const domain = c.req.valid("query").domain ?? (slug ? domainsOf(c.env).primary : undefined);
    // Missed visits belong to Link health, like every /stats/misses route: asked for, they're refused; otherwise left out.
    const withMisses = seesMisses(c.get("actor"), c.env);
    if (event === "miss" && !withMisses) return c.json(FORBIDDEN, 403);
    if (!aeAvailable(c.env)) return c.json({ aeAvailable: false, hits: [] as RecentHit[], error: undefined as string | undefined });
    try {
      const nowSec = Date.now() / 1000;
      const since = nowSec - hours * 3600;
      const misses = event === "miss";
      const [rows, scanners] = await Promise.all([
        queryRecent(c.env, since, { domain, slug, event, country, device, noMisses: !withMisses }, limit),
        misses ? queryScanners(c.env, since, nowSec + 60) : Promise.resolve([]),
      ]);
      const flagged = new Set(scanners);
      // The visitor hash stays on the server.
      const hits: RecentHit[] = rows.map(({ visitor, ...r }) => ({
        ...r,
        event: r.event === "bot" || r.event === "miss" ? r.event : "click",
        ...(misses ? { scanner: flagged.has(visitor) } : {}),
      }));
      return c.json({ aeAvailable: true, hits, error: undefined as string | undefined });
    } catch (err) {
      // Configured but failing: say so, rather than "not configured".
      console.error(JSON.stringify({ message: "recent hits query failed", error: String(err) }));
      return c.json({ aeAvailable: true, hits: [] as RecentHit[], error: "Analytics Engine didn't answer. Try again in a moment." as string | undefined });
    }
  })

  .get("/export.csv", validate("query", rangeQuerySchema), async (c) => {
    // Daily totals per link from the D1 rollups (completed days only).
    const period = c.req.valid("query");
    const { range } = period;
    const { from, to } = periodBounds(period);
    const { results } = await c.env.DB.prepare(
      `SELECT date, domain, slug, clicks, uniques, bots FROM daily_dims WHERE dim = 'total' AND date BETWEEN ?1 AND ?2
       ORDER BY date, domain, slug`,
    )
      .bind(from, to)
      .all<{ date: string; domain: string; slug: string; clicks: number; uniques: number; bots: number }>();
    const body = csv([
      ["date", "domain", "slug", "clicks", "daily_uniques", "bots"],
      ...results.map((r) => [r.date, r.domain, r.slug, r.clicks, r.uniques, r.bots]),
    ]);
    return c.body(body, 200, {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": `attachment; filename="shorthop-stats-${range}-${to}.csv"`,
    });
  });
