// Currency conversion. Each payment keeps its own amount and currency, plus
// the amount in the site's currency at the reference rate of the payment's
// day (ECB rates through frankfurter.dev, kept in fx_rates). A payment whose
// rate isn't known yet is converted by the daily job once it is. A payment in
// the site's own currency needs no rate. One in a currency the ECB publishes
// no rate for (not in FX_CURRENCIES) can't be converted: it keeps its own
// amount, counts as 0 in the site's totals, and the overview says how many.

import { FX_CURRENCIES, minorFactor } from "../../shared/sites";
import { jsonChunks } from "../db";
import { noteAnomaly } from "./anomalies";
import { monthlyMinor } from "./recurring";

const FX_API = "https://api.frankfurter.dev/v1";
/** Units per EUR no currency comes near, either way: a value outside is not a rate and isn't stored. */
const MIN_RATE = 1e-6;
const MAX_RATE = 1e7;
/** A rate this many times away from the last stored one is reported. Real moves can be large, so it is stored all the same. */
const RATE_JUMP = 3;
/** Weekends and holidays have no rates: the latest earlier day counts. */
const LOOKBACK_DAYS = 7;

function addDays(date: string, days: number): string {
  return new Date(Date.parse(`${date}T00:00:00Z`) + days * 86400_000).toISOString().slice(0, 10);
}

/** Units per 1 EUR on a day (or the latest day before it), null when unknown. */
async function eurRate(db: D1Database, currency: string, date: string, cache?: RateCache): Promise<number | null> {
  if (currency === "EUR") return 1;
  const key = `${currency}|${date}`;
  if (cache?.has(key)) return cache.get(key)!;
  const row = await db
    .prepare("SELECT rate FROM fx_rates WHERE currency = ?1 AND date <= ?2 AND date >= ?3 ORDER BY date DESC LIMIT 1")
    .bind(currency, date, addDays(date, -LOOKBACK_DAYS))
    .first<{ rate: number }>();
  cache?.set(key, row?.rate ?? null);
  return row?.rate ?? null;
}

/** Rates already looked up during one job, so converting many payments doesn't repeat queries. */
export type RateCache = Map<string, number | null>;

/**
 * Loads the rates of these currencies and days at once, as eurRate would find
 * them one by one, so a job over many payments makes one query instead of one
 * or two for each day it covers.
 */
async function loadRates(db: D1Database, pairs: Iterable<readonly [currency: string, day: string]>, cache: RateCache = new Map()): Promise<RateCache> {
  const wanted = new Map<string, [currency: string, day: string, from: string]>();
  for (const [currency, day] of pairs) {
    const key = `${currency}|${day}`;
    if (currency !== "EUR" && !cache.has(key)) wanted.set(key, [currency, day, addDays(day, -LOOKBACK_DAYS)]);
  }
  if (!wanted.size) return cache;
  const found = await db.batch<{ currency: string; day: string; rate: number | null }>(
    jsonChunks([...wanted.values()]).map((chunk) =>
      db
        .prepare(
          `SELECT json_extract(j.value, '$[0]') AS currency, json_extract(j.value, '$[1]') AS day,
             (SELECT r.rate FROM fx_rates r WHERE r.currency = json_extract(j.value, '$[0]') AND r.date <= json_extract(j.value, '$[1]') AND r.date >= json_extract(j.value, '$[2]')
              ORDER BY r.date DESC LIMIT 1) AS rate
           FROM json_each(?1) j`,
        )
        .bind(chunk),
    ),
  );
  for (const { results } of found) for (const r of results) cache.set(`${r.currency}|${r.day}`, r.rate);
  return cache;
}

/** An amount in another currency's minor units, or null when a rate is missing. */
export async function convert(db: D1Database, amountMinor: number, from: string, to: string, date: string, cache?: RateCache): Promise<number | null> {
  if (from === to) return amountMinor;
  const [rf, rt] = await Promise.all([eurRate(db, from, date, cache), eurRate(db, to, date, cache)]);
  if (!rf || !rt) return null;
  const major = amountMinor / minorFactor(from);
  return Math.round((major / rf) * rt * minorFactor(to));
}

const PUBLISHED: ReadonlySet<string> = new Set(FX_CURRENCIES);

/**
 * Converts, fetching the day's rates first when they aren't stored yet (a new
 * install, or a currency seen for the first time). A failed fetch leaves the
 * amount for the daily job. A currency without published rates isn't worth
 * asking for: no fetch could bring one.
 */
export async function convertNow(db: D1Database, amountMinor: number, from: string, to: string, date: string): Promise<number | null> {
  if (from !== to && !(PUBLISHED.has(from) && PUBLISHED.has(to))) return null;
  const first = await convert(db, amountMinor, from, to, date);
  if (first !== null) return first;
  try {
    const today = new Date().toISOString().slice(0, 10);
    await fetchRates(db, date >= today ? "latest" : date);
  } catch (err) {
    console.error(JSON.stringify({ message: "fx rates fetch failed", date, error: String(err) }));
    return null;
  }
  return convert(db, amountMinor, from, to, date);
}

/** Stores the rates of one day ("latest" for today's), returns the day they're for. */
export async function fetchRates(db: D1Database, day: string | "latest"): Promise<string | null> {
  const res = await fetch(`${FX_API}/${day}?base=EUR`, { signal: AbortSignal.timeout(10_000) });
  if (!res.ok) throw new Error(`FX rates ${day}: HTTP ${res.status}`);
  const body = (await res.json()) as { date?: string; rates?: Record<string, number> };
  if (!body.date || !body.rates) return null;
  const all = Object.entries(body.rates).filter(([c, r]) => /^[A-Z]{3}$/.test(c) && Number.isFinite(r) && r > 0);
  const rates = all.filter(([, r]) => r >= MIN_RATE && r <= MAX_RATE);
  if (rates.length < all.length) await noteAnomaly(db, "", "fx_rate", `Not stored for ${body.date}: ${all.filter(([, r]) => r < MIN_RATE || r > MAX_RATE).map(([c]) => c).join(", ")}`);
  await reportRateJumps(db, body.date, rates);
  const stmts = rates.map(([c, r]) => db.prepare("INSERT INTO fx_rates (date, currency, rate) VALUES (?1, ?2, ?3) ON CONFLICT (date, currency) DO UPDATE SET rate = excluded.rate").bind(body.date, c, r));
  if (stmts.length) await db.batch(stmts);
  return body.date;
}

/** Rates far from the latest ones stored before them: logged and counted for System status. */
async function reportRateJumps(db: D1Database, date: string, rates: [string, number][]): Promise<void> {
  try {
    const { results } = await db.prepare("SELECT currency, rate FROM fx_rates WHERE date = (SELECT MAX(date) FROM fx_rates WHERE date < ?1)").bind(date).all<{ currency: string; rate: number }>();
    const before = new Map(results.map((r) => [r.currency, r.rate]));
    const jumped = rates.filter(([c, r]) => {
      const old = before.get(c);
      return old !== undefined && old > 0 && Math.max(r / old, old / r) >= RATE_JUMP;
    });
    if (jumped.length) await noteAnomaly(db, "", "fx_rate", `${date}: ${jumped.map(([c]) => c).join(", ")}`);
  } catch (err) {
    console.error(JSON.stringify({ message: "fx rate check failed", date, error: String(err) }));
  }
}

/** SQL: the payment (alias `p`, or `a`) of a site (alias `s`) can be converted once rates are in; ?N is FX_CURRENCIES as JSON. */
const convertible = (n: number, a = "p") => `(${a}.currency = s.currency OR (${a}.currency IN (SELECT value FROM json_each(?${n})) AND s.currency IN (SELECT value FROM json_each(?${n}))))`;
const FX_JSON = JSON.stringify(FX_CURRENCIES);

/**
 * The daily job: today's rates, the rates of days that unconverted payments
 * need (a few days per run), then converts what it can. Payments wait in
 * turns (the longest since its last try first), so ones whose rate isn't
 * published yet can't keep the others out of a run; ones that can never be
 * converted aren't tried at all.
 */
export async function refreshFx(db: D1Database, maxDays = 10, siteId?: string, maxPending = 500): Promise<{ converted: number }> {
  try {
    await fetchRates(db, "latest");
  } catch (err) {
    // Payments in the site's own currency, and days whose rates are stored, don't need it.
    console.error(JSON.stringify({ message: "fx rates fetch failed", day: "latest", error: String(err) }));
  }
  const { results: pending } = await db
    .prepare(
      `SELECT p.id, p.amount_minor, p.currency, s.currency AS site_currency, date(p.occurred_at, 'unixepoch') AS day
       FROM payments p JOIN sites s ON s.id = p.site_id
       WHERE p.amount_site_minor IS NULL AND (?1 IS NULL OR p.site_id = ?1) AND ${convertible(3)}
       ORDER BY p.fx_tried_at IS NOT NULL, p.fx_tried_at, p.occurred_at DESC LIMIT ?2`,
    )
    .bind(siteId ?? null, maxPending, FX_JSON)
    .all<{ id: string; amount_minor: number; currency: string; site_currency: string; day: string }>();
  // Each day with the currencies its payments need: a day is fetched when any of them is missing.
  const needs = new Map<string, Set<string>>();
  for (const p of pending) {
    if (p.currency === p.site_currency) continue;
    const set = needs.get(p.day) ?? new Set<string>();
    set.add(p.currency).add(p.site_currency);
    needs.set(p.day, set);
  }
  const pairs = [...needs].flatMap(([day, currencies]) => [...currencies].map((c) => [c, day] as const));
  let cache = await loadRates(db, pairs);
  let fetched = 0;
  for (const [day, currencies] of needs) {
    if (fetched >= maxDays) break;
    if ([...currencies].every((c) => c === "EUR" || cache.get(`${c}|${day}`) != null)) continue;
    try {
      await fetchRates(db, day);
    } catch (err) {
      console.error(JSON.stringify({ message: "fx rates fetch failed", day, error: String(err) }));
    }
    fetched++;
    // What was missing is looked up again: one day's rates also count for the days after it.
    cache = await loadRates(db, pairs, new Map([...cache].filter(([, rate]) => rate !== null)));
  }
  const done: [id: string, amount: number, minor: number, currency: string, siteCurrency: string][] = [];
  const waiting: string[] = [];
  for (const p of pending) {
    const amount = await convert(db, p.amount_minor, p.currency, p.site_currency, p.day, cache);
    if (amount === null) waiting.push(p.id);
    else done.push([p.id, amount, p.amount_minor, p.currency, p.site_currency]);
  }
  if (pending.length) {
    await db.batch([
      ...jsonChunks(done).map((chunk) => db.prepare(SET_WAITING).bind(chunk)),
      // Still waiting: to the back of the queue.
      db.prepare("UPDATE payments SET fx_tried_at = ?1 WHERE id IN (SELECT value FROM json_each(?2))").bind(Math.floor(Date.now() / 1000), JSON.stringify(waiting)),
    ]);
  }
  await convertSubscriptions(db, siteId);
  return { converted: done.length };
}

/** The payment still has the amount and currency it was read with: elements 2 and 3 of its list. */
const SAME_AMOUNT = "payments.amount_minor IS json_extract(j.value, '$[2]') AND payments.currency IS json_extract(j.value, '$[3]')";

/**
 * Amounts in the site's currency for payments that wait for one: a JSON list of
 * [payment id, amount, its own amount, its currency, the site's currency].
 * Fetching rates takes a while; what changed since the payments were read, the
 * site's currency above all, leaves them waiting for the next run.
 */
const SET_WAITING = `UPDATE payments SET amount_site_minor = json_extract(j.value, '$[1]'), fx_tried_at = NULL
  FROM json_each(?1) j WHERE payments.id = json_extract(j.value, '$[0]') AND payments.amount_site_minor IS NULL AND ${SAME_AMOUNT}
    AND (SELECT s.currency FROM sites s WHERE s.id = payments.site_id) IS json_extract(j.value, '$[4]')`;

/**
 * The same for a site that changes its currency (?2 is the site), whatever they
 * had before: [payment id, amount or null, its own amount, its currency, what it
 * had in the site's old currency]. One that changed since it was read (a refund
 * total that grew, a charge that was confirmed) is left to the daily job; what
 * counts as 0 stays at 0.
 */
const SET_AMOUNTS = `UPDATE payments SET fx_tried_at = NULL, amount_site_minor = CASE
    WHEN ${SAME_AMOUNT} AND payments.amount_site_minor IS json_extract(j.value, '$[4]') THEN json_extract(j.value, '$[1]')
    WHEN payments.amount_site_minor = 0 THEN 0 END
  FROM json_each(?1) j WHERE payments.id = json_extract(j.value, '$[0]') AND payments.site_id = ?2`;

/** Monthly values still waiting for a rate (a subscription stored, or a site's currency changed, before it was known). */
async function convertSubscriptions(db: D1Database, siteId?: string, limit = 200): Promise<void> {
  const { results } = await db
    .prepare(
      `SELECT b.id, b.amount_minor, b.currency, b.interval_unit, b.interval_count, s.currency AS site_currency
       FROM subscriptions b JOIN sites s ON s.id = b.site_id
       WHERE b.mrr_site_minor IS NULL AND b.amount_minor IS NOT NULL AND b.currency IS NOT NULL AND b.interval_unit IS NOT NULL AND (?1 IS NULL OR b.site_id = ?1)
         -- Ones that can never be converted would keep the rest out of every run.
         AND ${convertible(3, "b")}
       ORDER BY b.updated_at DESC LIMIT ?2`,
    )
    .bind(siteId ?? null, limit, FX_JSON)
    .all<SubscriptionPrice & { site_currency: string }>();
  const updates = await subscriptionUpdates(db, results, (b) => b.site_currency, true);
  if (updates.length) await db.batch(updates);
}

interface SubscriptionPrice {
  id: string;
  amount_minor: number;
  currency: string;
  interval_unit: "day" | "week" | "month" | "year";
  interval_count: number;
}

/** Statements that set each subscription's monthly value in a site currency, at today's rate (as when it is stored). One whose price changed since it was read is left alone, and with `waiting` also one whose site has another currency by now. */
async function subscriptionUpdates<T extends SubscriptionPrice>(db: D1Database, subs: T[], currencyOf: (s: T) => string, waiting: boolean): Promise<D1PreparedStatement[]> {
  const today = new Date().toISOString().slice(0, 10);
  const cache = await loadRates(db, subs.flatMap((b) => (b.currency === currencyOf(b) ? [] : [[b.currency, today] as const, [currencyOf(b), today] as const])));
  const values: [id: string, mrr: number | null, amount: number, currency: string, unit: string, count: number, siteCurrency: string | null][] = [];
  for (const b of subs) {
    const mrr = await convert(db, monthlyMinor(b.amount_minor, b.interval_unit, b.interval_count), b.currency, currencyOf(b), today, cache);
    if (mrr !== null || !waiting) values.push([b.id, mrr, b.amount_minor, b.currency, b.interval_unit, b.interval_count, waiting ? currencyOf(b) : null]);
  }
  return jsonChunks(values).map((chunk) =>
    db
      .prepare(
        `UPDATE subscriptions SET mrr_site_minor = json_extract(j.value, '$[1]') FROM json_each(?1) j
         WHERE subscriptions.id = json_extract(j.value, '$[0]') AND subscriptions.amount_minor IS json_extract(j.value, '$[2]') AND subscriptions.currency IS json_extract(j.value, '$[3]')
           AND subscriptions.interval_unit IS json_extract(j.value, '$[4]') AND subscriptions.interval_count IS json_extract(j.value, '$[5]')
           AND (json_extract(j.value, '$[6]') IS NULL OR json_extract(j.value, '$[6]') = (SELECT s.currency FROM sites s WHERE s.id = subscriptions.site_id))`,
      )
      .bind(chunk),
  );
}

/**
 * For a change of a site's currency: every payment is converted again, and so is
 * each subscription's monthly value (MRR). What has no rate yet is left empty
 * for the daily job, never in the old currency.
 *
 * Returns the statements instead of running them, for the caller to put in one
 * batch with the site's new currency: D1 runs a batch as one transaction, so the
 * setting and the amounts change together or not at all, and a change that
 * failed can simply be made again. Reads take a handful of queries however many
 * payments there are (Workers Free allows 50 in one request).
 */
export async function reconvertStmts(db: D1Database, siteId: string, siteCurrency: string): Promise<D1PreparedStatement[]> {
  const startedAt = Math.floor(Date.now() / 1000);
  const { results } = await db
    // What counts as 0 until it is confirmed stays at 0 (heldCharge and heldBack in src/worker/revenue/ingest.ts): a charge the
    // provider hasn't confirmed, what is taken back from it, and an unconfirmed refund or dispute of a confirmed charge or of none.
    .prepare(
      `SELECT p.id, p.amount_minor, p.currency, p.amount_site_minor AS was, date(p.occurred_at, 'unixepoch') AS day, p.created_at,
         CASE WHEN p.kind = 'charge' THEN p.unverified = 1 AND p.amount_site_minor IS 0 AND p.amount_minor != 0
           ELSE (p.unverified = 1 AND COALESCE(c.unverified, 0) = 0) OR (c.unverified IS 1 AND c.amount_site_minor IS 0 AND c.amount_minor != 0) END AS held
       FROM payments p LEFT JOIN payments c ON c.id = p.parent_id WHERE p.site_id = ?1`,
    )
    .bind(siteId)
    .all<{ id: string; amount_minor: number; currency: string; was: number | null; day: string; created_at: number; held: number }>();
  const cache = await loadRates(db, results.flatMap((p) => (p.held || p.currency === siteCurrency ? [] : [[p.currency, p.day] as const, [siteCurrency, p.day] as const])));
  const amounts: [id: string, amount: number | null, minor: number, currency: string, was: number | null][] = [];
  for (const p of results) amounts.push([p.id, p.held ? 0 : await convert(db, p.amount_minor, p.currency, siteCurrency, p.day, cache), p.amount_minor, p.currency, p.was]);
  const { results: subs } = await db
    .prepare("SELECT id, amount_minor, currency, interval_unit, interval_count FROM subscriptions WHERE site_id = ?1 AND amount_minor IS NOT NULL AND currency IS NOT NULL AND interval_unit IS NOT NULL")
    .bind(siteId)
    .all<SubscriptionPrice>();
  return [
    ...jsonChunks(amounts).map((chunk) => db.prepare(SET_AMOUNTS).bind(chunk, siteId)),
    // Stored after the read above, still in the old currency: left to the daily job.
    db
      .prepare("UPDATE payments SET amount_site_minor = NULL, fx_tried_at = NULL WHERE site_id = ?1 AND created_at >= ?2 AND amount_site_minor IS NOT 0 AND id NOT IN (SELECT value FROM json_each(?3))")
      .bind(siteId, startedAt, JSON.stringify(results.filter((p) => p.created_at >= startedAt).map((p) => p.id))),
    // The same for subscriptions: emptied first, then set where the price is still the one read above.
    db.prepare("UPDATE subscriptions SET mrr_site_minor = NULL WHERE site_id = ?1 AND mrr_site_minor IS NOT NULL").bind(siteId),
    ...(await subscriptionUpdates(db, subs, () => siteCurrency, false)),
  ];
}

/** Payments of a period that count as 0 in the site's currency: no exchange rate yet, or none exists for their currency. */
export async function unconvertedCount(db: D1Database, siteId: string, start: number, end: number): Promise<number> {
  const row = await db
    .prepare("SELECT COUNT(*) AS n FROM payments WHERE site_id = ?1 AND occurred_at >= ?2 AND occurred_at < ?3 AND amount_site_minor IS NULL AND kind = 'charge' AND test_mode = 0")
    .bind(siteId, start, end)
    .first<{ n: number }>();
  return row?.n ?? 0;
}
