// Totals over the stored days (daily_stats, daily_dims), kept until those days
// change. A long period reads thousands of rows, the dashboard asks again every
// minute, and the answer only changes with the nightly rollup.

import { setSettingStmt } from "./db";

/** The settings key that says which version of the stored days this is. */
export const STATS_REV_KEY = "stats_rev";

/**
 * Goes in the same batch as every change of the stored days. Random rather than
 * counted up: installations on one zone share a cache, and must not read each
 * other's totals.
 */
export const statsChangedStmt = (db: D1Database): D1PreparedStatement => setSettingStmt(db, STATS_REV_KEY, crypto.randomUUID());

/** Totals this isolate keeps, the latest used last. */
const KEPT = 12;
const kept = new Map<string, unknown>();
/** The data center's copy ends after this, in case the days were changed by hand (a restored backup). */
const MAX_AGE_SEC = 6 * 3600;

const keep = (key: string, value: unknown) => {
  kept.delete(key);
  kept.set(key, value);
  for (const old of kept.keys()) {
    if (kept.size <= KEPT) break;
    kept.delete(old);
  }
};

/**
 * What `read` gives, from this isolate or this data center when either has it.
 * `name` says what it is of, dates included. Without a version (nothing rolled up
 * since this was added) it is read every time. The value must be plain JSON, and
 * is shared: don't change it.
 */
export async function storedStats<T>(rev: string | null, name: string, read: () => Promise<T>): Promise<T> {
  if (!rev) return read();
  const id = `${rev}/${name}`;
  if (kept.has(id)) {
    const value = kept.get(id) as T;
    keep(id, value);
    return value;
  }
  const cache = (globalThis as { caches?: { default?: Cache } }).caches?.default;
  const url = `https://stats-cache.invalid/${encodeURIComponent(rev)}/${encodeURIComponent(name)}`;
  const hit = await cache?.match(url).catch(() => undefined);
  if (hit) {
    const value = (await hit.json()) as T;
    keep(id, value);
    return value;
  }
  const value = await read();
  keep(id, value);
  await cache?.put(url, new Response(JSON.stringify(value), { headers: { "Content-Type": "application/json", "Cache-Control": `max-age=${MAX_AGE_SEC}` } })).catch(() => undefined);
  return value;
}

/** Tests only: forgets what this isolate keeps. */
export function forgetStoredStats(): void {
  kept.clear();
}
