// D1 link records and their KV read copies.

import { linkKey, splitKey } from "../shared/domains";
import { parseBio, type BioPage } from "../shared/bio";
import { MONITOR_NEVER, MONITOR_ON } from "../shared/link-check";
import { parseFile } from "../shared/files";
import { parsePreview, PREVIEW_IMAGE_PATH } from "../shared/preview";
import { parseQrStyle } from "../shared/qr";
import { parseRouting, type RouteDevice } from "../shared/routing";
import { parseTracking } from "../shared/tracking";
import type { KvFile } from "./files";
import type { KvPreview } from "./preview";
import { IMPORT_SOURCES, type ImportSource, type LinkDTO, type LinkSource } from "../shared/types";

/** links.off_redirect for "send visitors to the main site". */
export const OFF_HOME = "home";

export interface LinkRow {
  domain: string;
  slug: string;
  target: string;
  active: number;
  expires_at: number | null;
  utm: number;
  utm_template: string | null;
  pass_query: number;
  title: string | null;
  tags: string;
  notes: string;
  source: LinkSource;
  imported_clicks: number | null;
  /** Imported links: where from (src/shared/types.ts IMPORT_SOURCES). Absent on rows built in code. */
  import_from?: string | null;
  /** 1: Cloudflare's security DNS flags the destination; 2: the owner trusts it anyway (src/worker/safety.ts). */
  unsafe?: number;
  /** When the destinations were last looked up. */
  unsafe_at?: number | null;
  /** Link-in-bio page JSON (src/shared/bio.ts): shown instead of redirecting. */
  bio?: string | null;
  /** Uploaded file JSON (src/shared/files.ts): served instead of redirecting. */
  file?: string | null;
  /** 1 when marked "no longer working". */
  broken: number;
  /** "domain/slug" of the link shown instead, when broken. */
  replacement: string | null;
  /** While off (active 0): null shows the not-found page, "home" sends visitors to FALLBACK_URL, "domain/slug" to that link. */
  off_redirect: string | null;
  /** MONITOR_DEFAULT (0): checked only when Link health checks all links; MONITOR_ON (1): checked; MONITOR_NEVER (2): never checked. */
  monitor: number;
  /** Smart routing JSON (src/shared/routing.ts), or null. */
  routing: string | null;
  /** Custom social preview JSON (src/shared/preview.ts), or null. */
  preview: string | null;
  /** QR code design JSON (src/shared/qr.ts), or null for the default. */
  qr: string | null;
  /** PBKDF2 hash of the link's password, or null. Never sent to the admin. */
  password_hash: string | null;
  /** Most human clicks allowed, or null for no limit. */
  max_clicks: number | null;
  /** Replaced by every saved change: the link's version (null reads as "0"). */
  rev?: string | null;
  /** When an imported link's click limit began: a counter from before starts again. */
  cap_since?: number | null;
  /** Advanced tracking JSON (src/shared/tracking.ts), or null when off. Saved by its own route; edits leave it. */
  tracking?: string | null;
  /** Where people go while destination checks find the target down, or null. */
  backup_url?: string | null;
  /** 1 while the backup is in use (the target is confirmed down): kept by syncBackups in src/worker/link-check.ts. */
  backup_on?: number;
  created_at: number;
  updated_at: number;
}

/** The KV value read by the redirect path. Short keys keep reads small. */
export interface KvLink {
  /** target */
  u: string;
  /** active */
  a: 0 | 1;
  /** expiry, unix seconds */
  e: number | null;
  /** append UTM */
  utm: 0 | 1;
  /** pass query params through */
  qp: 0 | 1;
  /** effective UTM template, present when utm is 1 */
  t?: string;
  /** marked "no longer working" */
  b?: 1;
  /** replacement link, "domain/slug", present when b is 1 */
  r?: string;
  /** where visitors go while the link is off: "home" or "domain/slug"; absent shows the not-found page */
  o?: string;
  /** enabled routing rules, in order; absent without routing */
  ro?: KvRule[];
  /** custom social preview, for link-preview crawlers */
  og?: KvPreview;
  /** password hash: visitors must enter the password first */
  pw?: string;
  /** click limit, counted by the ClickCap Durable Object */
  mc?: number;
  /** a click count from before this moment (unix seconds) doesn't apply: the link came back through an import */
  cs?: number;
  /** the destination is flagged as malware or phishing: visitors see a warning first */
  w?: 1;
  /** the backup (bk) is flagged: visitors sent to it see a warning first */
  wb?: 1;
  /** a link-in-bio page, shown instead of redirecting (u stays as the fallback) */
  bio?: BioPage;
  /** an uploaded file, served instead of redirecting (u stays as the fallback) */
  f?: KvFile;
  /** advanced tracking (src/worker/tracking.ts): 1 every detail but the IP, 2 with the IP address */
  tk?: 1 | 2;
  /** advanced tracking: days a click is kept */
  tr?: number;
  /** advanced tracking: show the browser-details page first */
  tj?: 1;
  /** advanced tracking: email the owner on the first person's click (1) or on every one (2) */
  tn?: 1 | 2;
  /** advanced tracking: the email-open pixel records opens */
  tp?: 1;
  /** the backup destination, present only while it is in use: people go there instead of u */
  bk?: string;
}

/** A routing rule as the redirect needs it: no names, enabled rules only. */
export interface KvRule {
  id: string;
  devices: RouteDevice[];
  countries: string[];
  countryMode: "in" | "not_in";
  /** l: label, for the {variant} UTM placeholder. */
  variants: { id: string; url: string; weight: number; l: string }[];
  /** The rule's name, for {variant} when it has one destination. */
  n?: string;
}

export const DEFAULT_UTM_FALLBACK = "utm_source={domain}&utm_medium=shortlink&utm_campaign={slug}";

export function isKvLink(v: unknown): v is KvLink {
  if (typeof v !== "object" || v === null) return false;
  const r = v as Record<string, unknown>;
  return (
    typeof r.u === "string" &&
    (r.a === 0 || r.a === 1) &&
    (r.e === null || typeof r.e === "number") &&
    (r.utm === 0 || r.utm === 1) &&
    (r.qp === 0 || r.qp === 1) &&
    (r.t === undefined || typeof r.t === "string") &&
    (r.b === undefined || r.b === 1) &&
    (r.r === undefined || typeof r.r === "string") &&
    (r.o === undefined || typeof r.o === "string") &&
    (r.ro === undefined || Array.isArray(r.ro)) &&
    (r.og === undefined || (typeof r.og === "object" && r.og !== null)) &&
    (r.pw === undefined || typeof r.pw === "string") &&
    (r.mc === undefined || typeof r.mc === "number") &&
    (r.cs === undefined || typeof r.cs === "number") &&
    (r.f === undefined || (typeof r.f === "object" && r.f !== null && typeof (r.f as KvFile).k === "string")) &&
    (r.bk === undefined || typeof r.bk === "string")
  );
}

/** Whether people are sent to the link's backup right now: it has one, it's on, and the link redirects (no bio page or file). */
export function usesBackup(row: Pick<LinkRow, "backup_url" | "backup_on" | "bio" | "file">): boolean {
  return Boolean(row.backup_url) && row.backup_on === 1 && !row.bio && !row.file;
}

/** The record a link publishes to KV. */
export function toKv(row: LinkRow, defaultUtm: string): KvLink {
  const kv: KvLink = {
    u: row.target,
    a: row.active ? 1 : 0,
    e: row.expires_at,
    utm: row.utm ? 1 : 0,
    qp: row.pass_query ? 1 : 0,
  };
  if (row.utm) kv.t = row.utm_template ?? defaultUtm;
  if (row.broken) {
    kv.b = 1;
    if (row.replacement) kv.r = row.replacement;
  }
  if (!row.active && row.off_redirect) kv.o = row.off_redirect;
  const rules = parseRouting(row.routing)?.rules.filter((r) => r.enabled) ?? [];
  if (rules.length) {
    kv.ro = rules.map((r) => ({
      id: r.id,
      devices: r.devices,
      countries: r.countries,
      countryMode: r.countryMode,
      variants: r.variants.map((v) => ({ id: v.id, url: v.url, weight: v.weight, l: v.label })),
      ...(r.name ? { n: r.name } : {}),
    }));
  }
  if (row.password_hash) kv.pw = row.password_hash;
  if (row.max_clicks) kv.mc = row.max_clicks;
  if (row.max_clicks && row.cap_since) kv.cs = row.cap_since;
  // 1: flagged (src/worker/safety.ts UNSAFE_FLAGGED); 3: only the backup is (UNSAFE_BACKUP), which matters while it's in use.
  if (row.unsafe === 1) kv.w = 1;
  if (usesBackup(row)) {
    kv.bk = row.backup_url!;
    if (row.unsafe === 3) kv.wb = 1;
  }
  const bio = parseBio(row.bio);
  if (bio) kv.bio = bio;
  const file = parseFile(row.file);
  if (file) kv.f = { k: file.key, n: file.name, t: file.type, s: file.size, ...(file.download ? { d: 1 as const } : {}) };
  const tracking = parseTracking(row.tracking);
  if (tracking) {
    kv.tk = tracking.mode === "ip" ? 2 : 1;
    kv.tr = tracking.retentionDays;
    if (tracking.browser) kv.tj = 1;
    if (tracking.notify !== "off") kv.tn = tracking.notify === "first" ? 1 : 2;
    if (tracking.pixel) kv.tp = 1;
  }
  const preview = parsePreview(row.preview);
  if (preview) {
    const img = preview.image;
    kv.og = {
      t: preview.title,
      d: preview.description,
      i: img ? (img.kind === "upload" ? `${PREVIEW_IMAGE_PATH}${img.key}` : img.url) : null,
      ...(img?.kind === "upload" && img.width && img.height ? { w: img.width, h: img.height } : {}),
    };
  }
  return kv;
}

/** KV key of a link: "domain/slug". */
export const kvKey = linkKey;

export { splitKey };

/** `origin` is the base URL of the link's domain (see shortOrigin). */
export function toDTO(row: LinkRow, origin: string): LinkDTO {
  return {
    domain: row.domain,
    slug: row.slug,
    shortUrl: `${origin}/${encodeURIComponent(row.slug)}`,
    target: row.target,
    active: row.active === 1,
    expiresAt: row.expires_at,
    utm: row.utm === 1,
    utmTemplate: row.utm_template,
    passQuery: row.pass_query === 1,
    title: row.title,
    tags: row.tags ? row.tags.split(",") : [],
    notes: row.notes,
    source: row.source,
    importedClicks: row.imported_clicks,
    importFrom: (IMPORT_SOURCES as readonly string[]).includes(row.import_from ?? "") ? (row.import_from as ImportSource) : null,
    unsafe: row.unsafe === 1 ? "flagged" : row.unsafe === 2 ? "trusted" : row.unsafe === 3 ? "backup" : null,
    bio: parseBio(row.bio),
    file: parseFile(row.file),
    broken: row.broken === 1,
    replacement: splitKey(row.replacement),
    offRedirect: row.off_redirect === OFF_HOME ? "home" : splitKey(row.off_redirect),
    monitor: row.monitor === MONITOR_ON,
    neverCheck: row.monitor === MONITOR_NEVER,
    routing: parseRouting(row.routing),
    preview: parsePreview(row.preview),
    qr: parseQrStyle(row.qr),
    protected: Boolean(row.password_hash),
    maxClicks: row.max_clicks,
    version: row.rev ?? "0",
    tracking: parseTracking(row.tracking),
    backupUrl: row.backup_url ?? null,
    usingBackup: usesBackup(row),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export async function getSetting(db: D1Database, key: string): Promise<string | null> {
  const row = await db.prepare("SELECT value FROM settings WHERE key = ?").bind(key).first<{ value: string }>();
  return row?.value ?? null;
}

/**
 * Takes a once-per-`interval` slot kept under a settings key, in one
 * statement, so requests at the same moment can't all get it. null when this
 * one got it; otherwise the seconds until the next.
 */
export async function claimSlot(db: D1Database, key: string, interval: number, now = nowSec()): Promise<number | null> {
  const row = await db
    .prepare("INSERT INTO settings (key, value) VALUES (?1, ?2) ON CONFLICT (key) DO UPDATE SET value = excluded.value WHERE CAST(settings.value AS INTEGER) <= ?3 RETURNING value")
    .bind(key, String(now), now - interval)
    .first<{ value: string }>();
  if (row) return null;
  const last = Number((await getSetting(db, key)) ?? now);
  return Math.min(interval, Math.max(1, interval - (now - last)));
}

/** Keys of claimSlot for sending something out again: a webhook, a delivery, a payment connection. One row each. */
export const SEND_PREFIX = "send_at:";

export function setSettingStmt(db: D1Database, key: string, value: string): D1PreparedStatement {
  return db
    .prepare("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value")
    .bind(key, value);
}

export async function getDefaultUtm(db: D1Database): Promise<string> {
  return (await getSetting(db, "default_utm")) ?? DEFAULT_UTM_FALLBACK;
}

/** The first UTC day with stats or links: the earliest a custom period can start. */
export async function statsSince(db: D1Database): Promise<string | null> {
  const row = await db
    .prepare("SELECT MIN(d) AS d FROM (SELECT MIN(date) AS d FROM daily_dims UNION ALL SELECT date(MIN(created_at), 'unixepoch') FROM links)")
    .first<{ d: string | null }>();
  return row?.d ?? null;
}

export async function getLink(db: D1Database, domain: string, slug: string): Promise<LinkRow | null> {
  return db.prepare("SELECT * FROM links WHERE domain = ? AND slug = ?").bind(domain, slug).first<LinkRow>();
}

type LinkAddress = Pick<LinkRow, "domain" | "slug">;

/** Which of these links D1 has now, by their KV key, in one read. */
async function linksNow(db: D1Database, links: LinkAddress[]): Promise<Map<string, LinkRow>> {
  const { results } = await db
    .prepare("SELECT l.* FROM json_each(?1) j JOIN links l ON l.domain = json_extract(j.value, '$[0]') AND l.slug = json_extract(j.value, '$[1]')")
    .bind(JSON.stringify(links.map((l) => [l.domain, l.slug])))
    .all<LinkRow>();
  return new Map(results.map((r) => [kvKey(r.domain, r.slug), r]));
}

export async function publish(env: Env, row: LinkRow, defaultUtm: string): Promise<void> {
  await env.LINKS.put(kvKey(row.domain, row.slug), JSON.stringify(toKv(row, defaultUtm)));
}

/** Publishes a link D1 already holds, trying once more after a short pause (KV writes can fail transiently). */
export async function publishSaved(env: Env, row: LinkRow): Promise<void> {
  const defaultUtm = await getDefaultUtm(env.DB);
  try {
    await publish(env, row, defaultUtm);
  } catch {
    await new Promise((r) => setTimeout(r, 300));
    await publish(env, row, defaultUtm);
  }
}

/** Publishes a saved link to KV; false when that failed (it's saved in D1 either way: answer 502 with the link). */
export async function published(env: Env, row: LinkRow): Promise<boolean> {
  try {
    await publishSaved(env, row);
    return true;
  } catch (err) {
    console.error(JSON.stringify({ message: "kv publish failed", domain: row.domain, slug: row.slug, error: String(err) }));
    return false;
  }
}

/** Whether two states of a link publish the same record ("" stands in for the default UTM template on both sides). */
export const samePublished = (a: LinkRow, b: LinkRow) => JSON.stringify(toKv(a, "")) === JSON.stringify(toKv(b, ""));

/** KV takes about one write a second per key. */
const KV_RETRY_MS = 1200;

/**
 * Removes the record of a link that D1 no longer has. The key was often written a moment
 * ago, so a refused delete is tried once more a little later, unless the slug is in use
 * again by then. Never throws: what asked for it has been done in D1.
 */
export async function dropFromKv(env: Env, domain: string, slug: string): Promise<void> {
  const key = kvKey(domain, slug);
  try {
    await env.LINKS.delete(key);
  } catch {
    await new Promise((r) => setTimeout(r, KV_RETRY_MS));
    try {
      if (!(await getLink(env.DB, domain, slug))) await env.LINKS.delete(key);
    } catch (err) {
      console.error(JSON.stringify({ message: "kv delete of a deleted link failed", domain, slug, error: String(err) }));
    }
  }
}

/**
 * The second pass over KV after links were deleted: removes what was published
 * during the delete, unless the slug is in use again. One that comes back while
 * its record is being removed (created again, or restored) is published again.
 * Two reads and a KV call per link, whatever their number; more only for those
 * that came back. Never throws, like dropFromKv.
 */
export async function dropDeleted(env: Env, links: LinkAddress[]): Promise<void> {
  if (!links.length) return;
  try {
    const kept = await linksNow(env.DB, links);
    const gone = links.filter((l) => !kept.has(kvKey(l.domain, l.slug)));
    if (!gone.length) return;
    await Promise.all(gone.map((l) => dropFromKv(env, l.domain, l.slug)));
    const back = await linksNow(env.DB, gone);
    await Promise.all(
      [...back.values()].map(async (row) => {
        if ((await publishLatest(env, row)) !== "failed") return;
        await new Promise((r) => setTimeout(r, KV_RETRY_MS));
        await publishLatest(env, row);
      }),
    );
  } catch (err) {
    console.error(JSON.stringify({ message: "second pass over deleted links failed", links: links.map((l) => kvKey(l.domain, l.slug)), error: String(err) }));
  }
}

/**
 * Publishes a saved link and reads it back. Two saves can reach KV in the
 * opposite order from D1; whoever publishes last then sees that D1 holds
 * something else and publishes that, so KV ends up matching D1. "gone": the
 * link was deleted meanwhile, and its record is removed again (one created
 * again at that very moment is published instead).
 */
export async function publishLatest(env: Env, saved: LinkRow): Promise<"ok" | "failed" | "gone"> {
  let row = saved;
  for (let round = 0; round < 3; round++) {
    if (!(await published(env, row))) return "failed";
    const latest = await getLink(env.DB, row.domain, row.slug);
    if (!latest) {
      // Together with the delete's second KV pass, KV ends up matching D1 whichever way the two interleave.
      await dropFromKv(env, row.domain, row.slug);
      const back = await getLink(env.DB, row.domain, row.slug);
      if (!back) return "gone";
      row = back;
      continue;
    }
    if (samePublished(latest, row)) return "ok";
    row = latest;
  }
  return "ok";
}

/**
 * Publishes many links as D1 held them when they were read, then reads them
 * back once: one edited or deleted meanwhile may have reached KV first, and what
 * was published here would undo that (a deleted link would redirect again).
 * Returns the ones KV refused; never throws for those.
 */
export async function publishAll(env: Env, rows: LinkRow[], defaultUtm: string): Promise<{ row: LinkRow; error: unknown }[]> {
  const failed: { row: LinkRow; error: unknown }[] = [];
  const put = (row: LinkRow) => publish(env, row, defaultUtm).then(() => true, (error: unknown) => (failed.push({ row, error }), false));
  const sent = await Promise.all(rows.map(put));
  let check = rows.filter((_, i) => sent[i]);
  for (let round = 0; round < 3 && check.length; round++) {
    const latest = await linksNow(env.DB, check);
    const changed: LinkRow[] = [];
    await Promise.all([
      dropDeleted(env, check.filter((r) => !latest.has(kvKey(r.domain, r.slug)))),
      ...check.map(async (r) => {
        const now = latest.get(kvKey(r.domain, r.slug));
        if (!now || samePublished(now, r)) return;
        // The key was written a moment ago, which KV may refuse to do again so soon.
        await publish(env, now, defaultUtm).catch(() => new Promise((resolve) => setTimeout(resolve, KV_RETRY_MS)).then(() => put(now)));
        changed.push(now);
      }),
    ]);
    check = changed;
  }
  return failed;
}

/**
 * SQL: the link has this tag (a parameter). Not LIKE: D1 refuses patterns over
 * 50 bytes, which a tag's 40 characters can pass, above all accented ones.
 */
export const hasTag = (param: string) => `instr(',' || tags || ',', ',' || lower(${param}) || ',') > 0`;

/** Seconds since the epoch. */
export function nowSec(): number {
  return Math.floor(Date.now() / 1000);
}

const JSON_CHUNK_BYTES = 500_000;

/** Splits rows into JSON arrays small enough for one bound parameter. */
export function jsonChunks(rows: unknown[][]): string[] {
  const chunks: string[] = [];
  let current: string[] = [];
  let size = 2;
  for (const row of rows) {
    const s = JSON.stringify(row);
    if (current.length > 0 && size + s.length + 1 > JSON_CHUNK_BYTES) {
      chunks.push(`[${current.join(",")}]`);
      current = [];
      size = 2;
    }
    current.push(s);
    size += s.length + 1;
  }
  if (current.length > 0) chunks.push(`[${current.join(",")}]`);
  return chunks;
}

/** Budget for a KV read a visitor is waiting on (a redirect, a 404 page). */
export const KV_TIMEOUT_MS = 1000;

/** Rejects when `work` takes longer than `ms`; the timer never outlives it. */
export async function withTimeout<T>(work: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} timed out`)), ms);
  });
  try {
    return await Promise.race([work, timeout]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
