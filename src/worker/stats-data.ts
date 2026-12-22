// Stats reads: completed days come from the D1 rollups, and only days that
// haven't been rolled up yet (normally just today) come from Analytics Engine.

import { addDays, dayStartSec, daysBetween, periodBounds, utcDate } from "../shared/dates";
import { linkKey } from "../shared/domains";
import { parseFile } from "../shared/files";
import { isProbePath } from "../shared/slug";
import {
  DIMS,
  type BreakdownRow,
  type CampaignStatsDTO,
  type ComparisonDTO,
  type Dim,
  type AccountStatsDTO,
  type LinkStatsDTO,
  type MissPolicy,
  type MissRow,
  type OverviewDTO,
  type Period,
  type Range,
  type SeriesPoint,
  type TopLink,
  type Totals,
} from "../shared/types";
import { aeAvailable, queryHourly, queryTotalsByLink, type LinkFilter } from "./ae";
import { localSlot } from "./web/insights";
import type { PeakHoursDTO } from "../shared/sites";
import { jsonChunks, nowSec } from "./db";
import { getMissPolicy, ignoredMisses, isCleared, isProbeCleared, keptByPolicy, missesCleared, missKind } from "./misses";
import { collectFromAE } from "./rollup";
import { STATS_REV_KEY, storedStats } from "./stored-stats";

const TOP_N = 50;

interface Windows {
  from: string;
  to: string;
  /** Inclusive D1 date span, or null when nothing has been rolled up for it. */
  d1: { from: string; to: string } | null;
  /** AE window in unix seconds, or null. */
  ae: { fromSec: number; toSec: number } | null;
  aeAvailable: boolean;
  /** Which version of the stored days these are (stored-stats.ts). */
  rev: string | null;
}

/** How far the rollup got, and the version of the stored days. */
async function rolledUp(db: D1Database): Promise<{ last: string | null; rev: string | null }> {
  const { results } = await db.prepare("SELECT key, value FROM settings WHERE key IN ('last_rolled', ?1)").bind(STATS_REV_KEY).all<{ key: string; value: string }>();
  const value = (key: string) => results.find((r) => r.key === key)?.value ?? null;
  return { last: value("last_rolled"), rev: value(STATS_REV_KEY) };
}

export async function windows(env: Env, period: Period | Range, now: Date = new Date()): Promise<Windows> {
  return windowsFor(env, period, now, await rolledUp(env.DB));
}

function windowsFor(env: Env, period: Period | Range, now: Date, { last: lastRolled, rev }: { last: string | null; rev: string | null }): Windows {
  const { from, to } = periodBounds(period, now);
  const d1To = lastRolled && lastRolled < to ? lastRolled : lastRolled ? to : null;
  const d1 = d1To && d1To >= from ? { from, to: d1To } : null;

  const available = aeAvailable(env);
  let ae: Windows["ae"] = null;
  if (available) {
    const oldest = addDays(utcDate(now), -89);
    let start = d1To ? addDays(d1To, 1) : from;
    if (start < from) start = from;
    if (start < oldest) start = oldest;
    // A custom period can end before today.
    if (start <= to) ae = { fromSec: dayStartSec(start), toSec: Math.min(Math.floor(now.getTime() / 1000) + 60, dayStartSec(addDays(to, 1))) };
  }
  return { from, to, d1, ae, aeAvailable: available, rev };
}

class Aggregate {
  series = new Map<string, Totals>();
  dims = new Map<Dim, Map<string, { clicks: number; bots: number }>>();

  addSeries(date: string, clicks: number, uniques: number, bots: number) {
    const t = this.series.get(date) ?? { clicks: 0, uniques: 0, bots: 0 };
    t.clicks += clicks;
    t.uniques += uniques;
    t.bots += bots;
    this.series.set(date, t);
  }

  addDim(dim: Dim, value: string, clicks: number, bots: number) {
    let m = this.dims.get(dim);
    if (!m) this.dims.set(dim, (m = new Map()));
    const v = m.get(value) ?? { clicks: 0, bots: 0 };
    v.clicks += clicks;
    v.bots += bots;
    m.set(value, v);
  }

  totals(): Totals {
    const t = { clicks: 0, uniques: 0, bots: 0 };
    for (const s of this.series.values()) {
      t.clicks += s.clicks;
      t.uniques += s.uniques;
      t.bots += s.bots;
    }
    return t;
  }

  seriesList(from: string, to: string): SeriesPoint[] {
    // "all" starts in 2000: begin at the first day with data instead.
    let start = from;
    if (from === "2000-01-01") {
      const dates = [...this.series.keys()].sort();
      start = dates[0] ?? to;
    }
    const out: SeriesPoint[] = [];
    for (let d = start; d <= to; d = addDays(d, 1)) {
      out.push({ date: d, ...(this.series.get(d) ?? { clicks: 0, uniques: 0, bots: 0 }) });
    }
    return out;
  }

  breakdown(dim: Dim, limit = TOP_N): BreakdownRow[] {
    const m = this.dims.get(dim);
    if (!m) return [];
    return [...m.entries()]
      .map(([value, v]) => ({ value, clicks: v.clicks, bots: v.bots }))
      .sort((a, b) => b.clicks - a.clicks || b.bots - a.bots)
      .slice(0, limit);
  }
}

const COMBO_DIMS = ["country", "device", "source"] as const;

type Link = { domain: string; slug: string };
/** One link, several (a campaign report), or every link when undefined. */
type Scope = Link | readonly Link[] | undefined;

/**
 * The D1 condition for a scope, with its values bound from ?3, and the one for
 * the daily totals. Limited to certain links, the + keeps SQLite on those
 * links' rows (daily_dims_slug) instead of every link's totals (daily_dims_dim).
 */
function scopeSql(scope: Scope): { sql: string; total: string; binds: string[] } {
  if (scope === undefined) return { sql: "", total: "dim = 'total'", binds: [] };
  const total = "+dim = 'total'";
  if (Array.isArray(scope)) return { sql: " AND (domain, slug) IN (SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]') FROM json_each(?3))", total, binds: [JSON.stringify(scope.map((l) => [l.domain, l.slug]))] };
  const one = scope as Link;
  return { sql: " AND domain = ?3 AND slug = ?4", total, binds: [one.domain, one.slug] };
}

function aeFilter(scope: Scope): LinkFilter | undefined {
  if (scope === undefined) return undefined;
  return Array.isArray(scope) ? { links: scope } : (scope as Link);
}

async function addD1(env: Env, agg: Aggregate, w: Windows, link: Scope, withDims: boolean) {
  if (!w.d1) return;
  const scoped = scopeSql(link);
  const slugSql = scoped.sql;
  const bind = (s: D1PreparedStatement) => s.bind(w.d1!.from, w.d1!.to, ...scoped.binds);
  const read = async () => (await env.DB.batch<Record<string, string | number>>([
    bind(
      env.DB.prepare(
        `SELECT country, device, source, SUM(clicks) AS clicks, SUM(bots) AS bots FROM daily_stats
         WHERE date BETWEEN ?1 AND ?2${slugSql} GROUP BY country, device, source`,
      ),
    ),
    // The daily totals come with the breakdowns, whose rows they are stored between: a query of their own would read them all again.
    bind(
      env.DB.prepare(
        `SELECT dim, CASE WHEN dim = 'total' THEN date ELSE value END AS value, SUM(clicks) AS clicks, SUM(uniques) AS uniques, SUM(bots) AS bots FROM daily_dims
         WHERE ${withDims ? "dim != 'miss'" : scoped.total} AND date BETWEEN ?1 AND ?2${slugSql} GROUP BY 1, 2`,
      ),
    ),
  ])).map((r) => r.results);
  // For every link together the rows are many and the question is asked often.
  const [combos, dims] = link === undefined ? await storedStats(w.rev, `all/${withDims ? "dims" : "totals"}/${w.d1.from}/${w.d1.to}`, read) : await read();
  for (const r of combos ?? []) {
    for (const d of COMBO_DIMS) agg.addDim(d, String(r[d] ?? ""), Number(r.clicks), Number(r.bots));
  }
  for (const r of dims ?? []) {
    if (r.dim === "total") agg.addSeries(String(r.value), Number(r.clicks), Number(r.uniques), Number(r.bots));
    else agg.addDim(r.dim as Dim, String(r.value ?? ""), Number(r.clicks), Number(r.bots));
  }
}

async function addAE(env: Env, agg: Aggregate, w: Windows, link: Scope, withDims: boolean) {
  if (!w.ae) return;
  const { stats, dims } = await collectFromAE(env, w.ae.fromSec, w.ae.toSec, { link: aeFilter(link), dims: withDims, misses: false });
  for (const r of stats) for (const d of COMBO_DIMS) agg.addDim(d, r[d], r.clicks, r.bots);
  for (const r of dims) {
    if (r.dim === "total") agg.addSeries(r.date, r.clicks, r.uniques, r.bots);
    else if ((DIMS as readonly string[]).includes(r.dim)) agg.addDim(r.dim as Dim, r.value, r.clicks, r.bots);
  }
}

/** Runs the AE part but never lets an AE outage break the page. */
async function safeAE(fn: () => Promise<void>): Promise<boolean> {
  try {
    await fn();
    return true;
  } catch (err) {
    console.error(JSON.stringify({ message: "AE stats query failed", error: String(err) }));
    return false;
  }
}

/**
 * The previous period for a comparison. Both sides cover completed days only,
 * so a period that includes today isn't measured against full days; the
 * previous one ends the day before the selected period starts.
 */
async function comparison(env: Env, period: Period, { from, rev }: Pick<Windows, "from" | "rev">, series: SeriesPoint[], now: Date, link?: Scope): Promise<ComparisonDTO | null> {
  if (period.range === "all" || period.range === "today") return null;
  const today = utcDate(now);
  const done = series.filter((p) => p.date < today);
  if (!done.length) return null;
  const to = done.at(-1)!.date;
  const days = daysBetween(from, to) + 1;
  const prevTo = addDays(from, -1);
  const prevFrom = addDays(prevTo, -(days - 1));
  const scoped = scopeSql(link);
  const read = async () =>
    (
      await env.DB.prepare(
        `SELECT date, SUM(clicks) AS clicks, SUM(uniques) AS uniques, SUM(bots) AS bots FROM daily_dims
         WHERE ${scoped.total} AND date BETWEEN ?1 AND ?2${scoped.sql} GROUP BY date`,
      )
        .bind(prevFrom, prevTo, ...scoped.binds)
        .all<SeriesPoint>()
    ).results;
  const results = link === undefined ? await storedStats(rev, `all/previous/${prevFrom}/${prevTo}`, read) : await read();
  const byDate = new Map(results.map((r) => [r.date, r]));
  const prevSeries: SeriesPoint[] = [];
  for (let d = prevFrom; d <= prevTo; d = addDays(d, 1)) {
    const r = byDate.get(d);
    prevSeries.push({ date: d, clicks: Number(r?.clicks ?? 0), uniques: Number(r?.uniques ?? 0), bots: Number(r?.bots ?? 0) });
  }
  const sum = (list: SeriesPoint[]) => list.reduce((t, p) => ({ clicks: t.clicks + p.clicks, uniques: t.uniques + p.uniques, bots: t.bots + p.bots }), { clicks: 0, uniques: 0, bots: 0 });
  return { current: { ...sum(done), from, to }, previous: { ...sum(prevSeries), from: prevFrom, to: prevTo }, series: prevSeries };
}

export async function linkStats(env: Env, domain: string, slug: string, period: Period, now = new Date()): Promise<LinkStatsDTO> {
  const w = await windows(env, period, now);
  const agg = new Aggregate();
  const link = { domain, slug };
  const [, aeOk] = await Promise.all([addD1(env, agg, w, link, true), safeAE(() => addAE(env, agg, w, link, true))]);
  const dims = Object.fromEntries(DIMS.map((d) => [d, agg.breakdown(d)])) as Record<Dim, BreakdownRow[]>;
  const series = agg.seriesList(w.from, w.to);
  return {
    domain,
    slug,
    range: period.range,
    from: w.from,
    to: w.to,
    aeAvailable: w.aeAvailable && aeOk,
    totals: agg.totals(),
    series,
    dims,
    comparison: await comparison(env, period, w, series, now, link),
  };
}

/**
 * Statistics of several links together (a campaign or sponsor report), with
 * each link's own totals. Daily visitors are added up per link, so a person
 * who clicked two of the links counts twice.
 */
export async function multiLinkStats(env: Env, links: readonly Link[], period: Period, now = new Date()): Promise<CampaignStatsDTO> {
  const w = await windows(env, period, now);
  const agg = new Aggregate();
  const perLink = new Map<string, Totals & Link>(links.map((l) => [linkKey(l.domain, l.slug), { domain: l.domain, slug: l.slug, clicks: 0, uniques: 0, bots: 0 }]));
  const addLink = (domain: string, slug: string, clicks: number, uniques: number, bots: number) => {
    const t = perLink.get(linkKey(domain, slug));
    if (!t) return;
    t.clicks += clicks;
    t.uniques += uniques;
    t.bots += bots;
  };
  const scoped = scopeSql(links);
  const d1Links = async () => {
    if (!w.d1 || !links.length) return;
    const { results } = await env.DB.prepare(
      `SELECT domain, slug, SUM(clicks) AS clicks, SUM(uniques) AS uniques, SUM(bots) AS bots FROM daily_dims
       WHERE ${scoped.total} AND date BETWEEN ?1 AND ?2${scoped.sql} GROUP BY domain, slug`,
    )
      .bind(w.d1.from, w.d1.to, ...scoped.binds)
      .all<{ domain: string; slug: string; clicks: number; uniques: number; bots: number }>();
    for (const r of results) addLink(r.domain, r.slug, r.clicks, r.uniques, r.bots);
  };
  const ae = async () => {
    if (!w.ae || !links.length) return;
    const { stats, dims } = await collectFromAE(env, w.ae.fromSec, w.ae.toSec, { link: { links }, dims: true, misses: false });
    for (const r of stats) for (const d of COMBO_DIMS) agg.addDim(d, r[d], r.clicks, r.bots);
    for (const r of dims) {
      if (r.dim === "total") {
        agg.addSeries(r.date, r.clicks, r.uniques, r.bots);
        addLink(r.domain, r.slug, r.clicks, r.uniques, r.bots);
      } else if ((DIMS as readonly string[]).includes(r.dim)) agg.addDim(r.dim as Dim, r.value, r.clicks, r.bots);
    }
  };
  const [, , aeOk] = links.length
    ? await Promise.all([addD1(env, agg, w, links, true), d1Links(), safeAE(ae)])
    : [undefined, undefined, true];
  const series = agg.seriesList(w.from, w.to);
  return {
    range: period.range,
    from: w.from,
    to: w.to,
    aeAvailable: w.aeAvailable && aeOk,
    totals: agg.totals(),
    series,
    dims: Object.fromEntries(DIMS.map((d) => [d, agg.breakdown(d)])) as Record<Dim, BreakdownRow[]>,
    comparison: links.length ? await comparison(env, period, w, series, now, links) : null,
    links: [...perLink.values()].sort((a, b) => b.clicks - a.clicks || a.slug.localeCompare(b.slug)),
  };
}

export function overview(env: Env, period: Period, now?: Date): Promise<OverviewDTO>;
export function overview(env: Env, period: Period, now: Date | undefined, opts: { dims: true }): Promise<AccountStatsDTO>;
/** The dashboard's summary; with `dims`, every breakdown too (the account-wide stats page). */
export async function overview(env: Env, period: Period, now = new Date(), opts: { dims?: boolean } = {}): Promise<OverviewDTO | AccountStatsDTO> {
  const withDims = opts.dims === true;
  const w = await windows(env, period, now);
  const agg = new Aggregate();
  const perLink = new Map<string, Totals & Link>();
  const addLink = (domain: string, slug: string, clicks: number, uniques: number, bots: number) => {
    const key = linkKey(domain, slug);
    const t = perLink.get(key) ?? { domain, slug, clicks: 0, uniques: 0, bots: 0 };
    t.clicks += clicks;
    t.uniques += uniques;
    t.bots += bots;
    perLink.set(key, t);
  };

  const d1Links = async () => {
    if (!w.d1) return;
    const { from, to } = w.d1;
    const rows = await storedStats(w.rev, `all/links/${from}/${to}`, async () => {
      const { results } = await env.DB.prepare(
        `SELECT domain, slug, SUM(clicks) AS clicks, SUM(uniques) AS uniques, SUM(bots) AS bots FROM daily_dims
         WHERE dim = 'total' AND date BETWEEN ?1 AND ?2 GROUP BY domain, slug ORDER BY clicks DESC LIMIT 500`,
      )
        .bind(from, to)
        .all<{ domain: string; slug: string; clicks: number; uniques: number; bots: number }>();
      return results;
    });
    for (const r of rows) addLink(r.domain, r.slug, r.clicks, r.uniques, r.bots);
  };

  const ae = async () => {
    if (!w.ae) return;
    const { stats, dims } = await collectFromAE(env, w.ae.fromSec, w.ae.toSec, { dims: withDims, misses: false });
    for (const r of stats) for (const d of COMBO_DIMS) agg.addDim(d, r[d], r.clicks, r.bots);
    for (const r of dims) {
      if (r.dim === "total") {
        agg.addSeries(r.date, r.clicks, r.uniques, r.bots);
        addLink(r.domain, r.slug, r.clicks, r.uniques, r.bots);
      } else if (withDims && (DIMS as readonly string[]).includes(r.dim)) agg.addDim(r.dim as Dim, r.value, r.clicks, r.bots);
    }
  };

  const [, , aeOk] = await Promise.all([addD1(env, agg, w, undefined, withDims), d1Links(), safeAE(ae)]);

  const top = [...perLink.values()].sort((a, b) => b.clicks - a.clicks || b.bots - a.bots).slice(0, 20);
  const targets = await targetsFor(env, top);
  const topLinks: TopLink[] = top.map((t) => ({ ...t, target: targets.get(linkKey(t.domain, t.slug))?.target ?? null, fileName: parseFile(targets.get(linkKey(t.domain, t.slug))?.file)?.name ?? null }));

  const series = agg.seriesList(w.from, w.to);
  const summary: OverviewDTO = {
    range: period.range,
    from: w.from,
    to: w.to,
    aeAvailable: w.aeAvailable && aeOk,
    totals: agg.totals(),
    series,
    comparison: await comparison(env, period, w, series, now),
    topLinks,
    countries: agg.breakdown("country", 15),
    sources: agg.breakdown("source", 15),
    devices: agg.breakdown("device", 10),
  };
  if (!withDims) return summary;
  return { ...summary, dims: Object.fromEntries(DIMS.map((d) => [d, agg.breakdown(d)])) as Record<Dim, BreakdownRow[]> };
}

/** Where links lead, keyed by linkKey. */
async function targetsFor(env: Env, links: Link[]): Promise<Map<string, { target: string; file: string | null }>> {
  if (links.length === 0) return new Map();
  const { results } = await env.DB.prepare(
    `SELECT l.domain, l.slug, l.target, l.file FROM json_each(?1) j
     JOIN links l ON l.domain = json_extract(j.value, '$[0]') AND l.slug = json_extract(j.value, '$[1]')`,
  )
    .bind(JSON.stringify(links.map((l) => [l.domain, l.slug])))
    .all<{ domain: string; slug: string; target: string; file: string | null }>();
  return new Map(results.map((r) => [linkKey(r.domain, r.slug), r]));
}

/** Display cap when real misses have no limit. */
const MAX_REPORT_ROWS = 5000;

export async function missReport(
  env: Env,
  period: Period,
  now = new Date(),
): Promise<{ aeAvailable: boolean; policy: MissPolicy; rows: MissRow[]; ignored: number }> {
  const [w, cleared, policy, ignored] = await Promise.all([windows(env, period, now), missesCleared(env.DB, now), getMissPolicy(env.DB, true), ignoredMisses(env.DB)]);
  type Total = Link & { hits: number; bots: number; last: string };
  const totals = new Map<string, Total>();
  // Probe-looking paths on days "Clear scanner probes" hides, until the link check below says whether they're probes.
  const held = new Map<string, Total>();
  const addTo = (into: Map<string, Total>, domain: string, slug: string, hits: number, bots: number, last: string) => {
    const key = linkKey(domain, slug);
    const t = into.get(key) ?? { domain, slug, hits: 0, bots: 0, last };
    t.hits += hits;
    t.bots += bots;
    if (last > t.last) t.last = last;
    into.set(key, t);
  };
  const add = (domain: string, slug: string, hits: number, bots: number, last: string) => {
    // Ignored paths' rows are deleted, but today's visits still come from Analytics Engine.
    if (linkKey(domain, slug) in ignored) return;
    addTo(isProbeCleared(cleared, slug, last) ? held : totals, domain, slug, hits, bots, last);
  };
  const d1From = w.d1 && cleared.all !== null && cleared.all >= w.d1.from ? addDays(cleared.all, 1) : w.d1?.from;
  if (w.d1 && d1From && d1From <= w.d1.to) {
    const { results } = await env.DB.prepare(
      `SELECT d.domain, d.slug, SUM(d.clicks) AS hits, SUM(d.bots) AS bots, MAX(d.date) AS last FROM daily_dims d
       LEFT JOIN json_each(?3) c ON c.key = d.domain || '/' || d.slug
       WHERE d.dim = 'miss' AND d.date BETWEEN ?1 AND ?2 AND (c.value IS NULL OR d.date > c.value)
       GROUP BY d.domain, d.slug ORDER BY last DESC LIMIT 10000`,
    )
      .bind(d1From, w.d1.to, JSON.stringify(cleared.links))
      .all<{ domain: string; slug: string; hits: number; bots: number; last: string }>();
    for (const r of results) add(r.domain, r.slug, r.hits, r.bots, r.last);
  }
  const aeOk = await safeAE(async () => {
    if (!w.ae) return;
    const { dims } = await collectFromAE(env, w.ae.fromSec, w.ae.toSec, { dims: false, misses: true, missCutoffs: cleared.cutoffs });
    for (const r of dims) if (r.dim === "miss" && !isCleared(cleared, r.domain, r.slug, r.date)) add(r.domain, r.slug, r.clicks, r.bots, r.date);
  });

  // Flag misses that hit a disabled/expired link, or differ from a real slug on the same domain only by case.
  const matchStmt = env.DB.prepare(
    `SELECT json_extract(j.value, '$[0]') AS domain, json_extract(j.value, '$[1]') AS miss, l.slug, l.active, l.expires_at
     FROM json_each(?1) j
     JOIN links l ON l.domain = json_extract(j.value, '$[0]') AND l.slug = json_extract(j.value, '$[1]') COLLATE NOCASE`,
  );
  const chunks = jsonChunks([...totals.values(), ...held.values()].map((t) => [t.domain, t.slug]));
  const results = chunks.length
    ? (await env.DB.batch<{ domain: string; miss: string; slug: string; active: number; expires_at: number | null }>(chunks.map((c) => matchStmt.bind(c)))).flatMap(
        (r) => r.results,
      )
    : [];
  const matchesOf = new Map<string, typeof results>();
  for (const r of results) {
    const key = linkKey(r.domain, r.miss);
    matchesOf.set(key, [...(matchesOf.get(key) ?? []), r]);
  }
  // A held path that matches a link apart from case is a typo of it, not a probe: it stays. The rest stay cleared.
  for (const [key, t] of held) if (matchesOf.has(key)) addTo(totals, t.domain, t.slug, t.hits, t.bots, t.last);
  const all = [...totals.values()];
  const now_ = nowSec();
  const rows: MissRow[] = all.map((t) => {
    const matches = matchesOf.get(linkKey(t.domain, t.slug)) ?? [];
    const exact = matches.find((r) => r.slug === t.slug);
    const caseMatch = matches.find((r) => r.slug !== t.slug);
    let link: MissRow["link"] = "none";
    if (exact) link = !exact.active ? "disabled" : exact.expires_at !== null && exact.expires_at <= now_ ? "expired" : "active";
    // No link, not even one differing only by case: a scanner probe if the path looks like one.
    const probe = matches.length === 0 && isProbePath(t.slug);
    return { domain: t.domain, slug: t.slug, hits: t.hits, bots: t.bots, lastSeen: t.last, link, suggestion: caseMatch?.slug ?? null, probe };
  });

  // Each kind keeps its most recent paths, so a busy scanner can't push real misses out.
  // The pruner's rule: any link matching regardless of case means the path isn't a probe.
  const { kept } = keptByPolicy(
    policy,
    rows.map((r) => ({ ...r, last: r.lastSeen })),
    (r) => missKind(r.slug, r.hits, r.link !== "none" || r.suggestion !== null),
  );
  const shown = kept
    .map(({ last: _, ...r }) => r as MissRow)
    .sort((a, b) => b.hits - a.hits || b.bots - a.bots)
    .slice(0, MAX_REPORT_ROWS);
  return { aeAvailable: w.aeAvailable && aeOk, policy, rows: shown, ignored: Object.keys(ignored).length };
}

/**
 * Human clicks per link (keyed by linkKey) over each range: the stored days,
 * kept until the next rollup, plus today's live data. Ranges that end today
 * share its one Analytics Engine query.
 */
export async function clicksByLink<R extends Range>(env: Env, ranges: readonly R[], now = new Date()): Promise<Record<R, Map<string, number>>> {
  const rolled = await rolledUp(env.DB);
  const live = new Map<string, ReturnType<typeof queryTotalsByLink>>();
  const one = async (range: R): Promise<[R, Map<string, number>]> => {
    const w = windowsFor(env, range, now, rolled);
    const { d1, ae } = w;
    const out = new Map<string, number>();
    if (d1) {
      const rows = await storedStats(w.rev, `all/clicks/${d1.from}/${d1.to}`, async () => {
        const { results } = await env.DB.prepare(
          `SELECT domain, slug, SUM(clicks) AS clicks FROM daily_dims WHERE dim = 'total' AND date BETWEEN ?1 AND ?2 GROUP BY domain, slug`,
        )
          .bind(d1.from, d1.to)
          .all<{ domain: string; slug: string; clicks: number }>();
        return results.map((r) => [linkKey(r.domain, r.slug), r.clicks] as const);
      });
      for (const [key, clicks] of rows) out.set(key, clicks);
    }
    await safeAE(async () => {
      if (!ae) return;
      const span = `${ae.fromSec}-${ae.toSec}`;
      const query = live.get(span) ?? queryTotalsByLink(env, ae.fromSec, ae.toSec);
      live.set(span, query);
      for (const r of await query) {
        const key = linkKey(r.domain, r.slug);
        out.set(key, (out.get(key) ?? 0) + r.clicks);
      }
    });
    return [range, out];
  };
  return Object.fromEntries(await Promise.all([...new Set(ranges)].map(one))) as Record<R, Map<string, number>>;
}

/**
 * Clicks by weekday and hour in the viewer's time zone, for one link or all:
 * from Analytics Engine (the rollups keep days, not hours), so 89 days at most.
 */
export async function clickPeakHours(env: Env, link: Link | undefined, days: number, tz: string, now = new Date()): Promise<PeakHoursDTO & { aeAvailable: boolean; days: number }> {
  const span = Math.min(Math.max(1, Math.floor(days)), 89);
  const cells = Array.from({ length: 7 }, () => new Array<number>(24).fill(0));
  if (!aeAvailable(env)) return { metric: "visits", cells, top: [], total: 0, aeAvailable: false, days: span };
  const to = Math.floor(now.getTime() / 1000) + 60;
  const rows = await queryHourly(env, to - span * 86400, to, link);
  let total = 0;
  for (const r of rows) {
    // The hour's middle, so a half-hour zone lands in the right local hour.
    const { day, hour } = localSlot(r.h + 1800, tz);
    cells[day]![hour]! += r.v;
    total += r.v;
  }
  const top = cells
    .flatMap((row, day) => row.map((value, hour) => ({ day, hour, value })))
    .filter((c) => c.value > 0)
    .sort((a, b) => b.value - a.value)
    .slice(0, 3);
  return { metric: "visits", cells, top, total, aeAvailable: true, days: span };
}
