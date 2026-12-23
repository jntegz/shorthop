// Outbound webhooks. Events become rows in an outbox (webhook_deliveries),
// one per subscribed endpoint; admin actions send them at once in the
// background, and the half-hourly cron retries what's due with backoff.
//
// Each POST is signed like the digest webhook: X-Shorthop-Signature:
// t=<unix seconds>,v1=<hex HMAC-SHA256 of "<t>.<body>">. Secrets are stored
// encrypted (AES-GCM, key derived from SESSION_SECRET) and shown only once.
// Endpoints must be public https addresses, and redirects aren't followed.

import { linkKey } from "../shared/domains";
import { parseFile } from "../shared/files";
import { diffSnapshots, snapshotOf, type HistoryField } from "../shared/history";
import { isFetchableUrl } from "../shared/link-check";
import { fromBase64Url, toBase64Url } from "../shared/password";
import type { WebhookDTO, WebhookDeliveryDTO } from "../shared/types";
import { DELIVERY_RETENTION_DAYS, DELIVERY_TIMEOUT_MS, milestoneFor, RETRY_DELAYS_SEC, type WebhookEvent, type WebhookFieldSet } from "../shared/webhooks";
import { getSetting, nowSec, setSettingStmt, usesBackup, type LinkRow } from "./db";
import { webhookSignature } from "./mailer";
import { planLimits } from "./plan";
import { limiterKey } from "./session";

// ---- Secrets ------------------------------------------------------------------

// Stored secrets (webhook signing secrets, share links' secrets, payment
// connections' secrets) are AES-256-GCM encrypted:
//   v2:<e|s>:<iv>:<data>  a key from ENCRYPTION_KEY (e) or, without one,
//                         SESSION_SECRET (s), with what the secret is for as
//                         associated data, so one can't stand in for another.
//   v1:<iv>:<data>        older: SESSION_SECRET, nothing bound. Still read.
// The daily cleanup re-encrypts older values with the current key
// (reencryptSecrets), so setting ENCRYPTION_KEY later moves everything over,
// after which SESSION_SECRET can be rotated without losing them.

/** What a stored secret is for. */
export type SecretPurpose = "webhook" | "share" | "connection:webhook_secret" | "connection:api_key" | "tracking:ip" | "totp";

async function deriveKey(material: string, salt: string, info: string): Promise<CryptoKey> {
  // Never from nothing: a key derived from an empty secret is one anyone can compute. Encrypting
  // then fails, and decrypting gives null.
  if (!material) throw new Error("No key for stored secrets: SESSION_SECRET (or ENCRYPTION_KEY) is missing");
  const base = await crypto.subtle.importKey("raw", new TextEncoder().encode(material), "HKDF", false, ["deriveKey"]);
  return crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: new TextEncoder().encode(salt), info: new TextEncoder().encode(info) },
    base,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

const v1Key = (env: Env) => deriveKey(env.SESSION_SECRET, "shorthop-webhooks", "webhook-secret-v1");
const v2Key = (material: string) => deriveKey(material, "shorthop-secrets", "stored-secret-v2");

/** The key new values are encrypted with: ENCRYPTION_KEY when set. */
function currentKeyTag(env: Env): "e" | "s" {
  return env.ENCRYPTION_KEY ? "e" : "s";
}

/** Whether a stored value is encrypted with something other than the current key. */
export function isStaleSecret(env: Env, stored: string): boolean {
  return !stored.startsWith(`v2:${currentKeyTag(env)}:`);
}

export function newSecret(): string {
  return `whsec_${toBase64Url(crypto.getRandomValues(new Uint8Array(32)))}`;
}

export async function encryptSecret(env: Env, purpose: SecretPurpose, secret: string): Promise<string> {
  const tag = currentKeyTag(env);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await v2Key(tag === "e" ? env.ENCRYPTION_KEY! : env.SESSION_SECRET);
  const data = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: new TextEncoder().encode(purpose) }, key, new TextEncoder().encode(secret));
  return `v2:${tag}:${toBase64Url(iv)}:${toBase64Url(new Uint8Array(data))}`;
}

/** Null when it can't be decrypted (its key changed or is gone): the owner replaces the secret. */
export async function decryptSecret(env: Env, purpose: SecretPurpose, stored: string): Promise<string | null> {
  const parts = stored.split(":");
  let key: Promise<CryptoKey>;
  let aad: Uint8Array | undefined;
  if (parts[0] === "v1" && parts.length === 3) {
    key = v1Key(env);
  } else if (parts[0] === "v2" && parts.length === 4 && (parts[1] === "e" || parts[1] === "s")) {
    const material = parts[1] === "e" ? env.ENCRYPTION_KEY : env.SESSION_SECRET;
    if (!material) return null;
    key = v2Key(material);
    aad = new TextEncoder().encode(purpose);
  } else {
    return null;
  }
  const iv = fromBase64Url(parts.at(-2) ?? "");
  const data = fromBase64Url(parts.at(-1) ?? "");
  if (!iv || !data) return null;
  try {
    return new TextDecoder().decode(await crypto.subtle.decrypt({ name: "AES-GCM", iv, ...(aad ? { additionalData: aad } : {}) }, await key, data));
  } catch {
    return null;
  }
}

// ---- Events ---------------------------------------------------------------------

const randomId = (prefix: string) => `${prefix}_${toBase64Url(crypto.getRandomValues(new Uint8Array(12)))}`;
const iso = (sec: number | null) => (sec === null ? null : new Date(sec * 1000).toISOString());

/** A link as webhooks describe it. Never includes the password hash. */
export function linkPayload(row: LinkRow): Record<string, unknown> {
  return {
    domain: row.domain,
    slug: row.slug,
    short_url: `https://${row.domain}/${encodeURIComponent(row.slug)}`,
    target: row.target,
    title: row.title,
    tags: row.tags ? row.tags.split(",") : [],
    active: row.active === 1,
    expires_at: iso(row.expires_at),
    no_longer_working: row.broken === 1,
    password_protected: Boolean(row.password_hash),
    max_clicks: row.max_clicks,
    smart_routing: Boolean(row.routing),
    /** The uploaded file's name, when the link serves one. */
    file: parseFile(row.file)?.name ?? null,
    /** Where people go while destination checks find the target down, and whether they do now. */
    backup_url: row.backup_url ?? null,
    using_backup: usesBackup(row),
    created_at: iso(row.created_at),
    updated_at: iso(row.updated_at),
  };
}

/** Field names as webhook payloads call them. */
const FIELD_NAMES: Record<HistoryField, string> = {
  target: "target",
  routing: "smart_routing",
  preview: "social_preview",
  qr: "qr_design",
  password_hash: "password",
  max_clicks: "max_clicks",
  backup_url: "backup_url",
  bio: "bio_page",
  file: "file",
  title: "title",
  active: "active",
  expires_at: "expires_at",
  broken: "no_longer_working",
  replacement: "replacement",
  off_redirect: "off_redirect",
  utm: "utm",
  utm_template: "utm_template",
  pass_query: "pass_query",
  monitor: "destination_checks",
  tags: "tags",
  notes: "notes",
};

/** What changed between two saved states of a link, by name. */
export function changedFields(before: LinkRow, after: LinkRow): string[] {
  return diffSnapshots(snapshotOf(before), snapshotOf(after)).map((c) => FIELD_NAMES[c.field]);
}

interface HookRow {
  id: number;
  url: string;
  description: string;
  events: string;
  secret: string;
  active: number;
  /** JSON {"tags": [...], "hideProtected": true}: narrows link.clicked; leaves out where password-protected links go. */
  filters?: string | null;
  /** "minimal" leaves personal details out of what it is sent. */
  fields?: string | null;
  created_at: number;
  updated_at: number;
  /** Who created or last changed it: an identity as history records one. */
  changed_by: string | null;
  /** The API key that did, if one did. */
  key_id: string | null;
  /** When that key was revoked: until someone saves the webhook again, it's flagged for review. */
  key_revoked_at: number | null;
}

function filtersOf(h: Pick<HookRow, "filters">): { tags?: unknown; hideProtected?: unknown } {
  try {
    return (JSON.parse(h.filters ?? "null") as { tags?: unknown; hideProtected?: unknown } | null) ?? {};
  } catch {
    return {};
  }
}

function clickTagsOf(h: Pick<HookRow, "filters">): string[] {
  const { tags } = filtersOf(h);
  return Array.isArray(tags) ? tags.filter((t): t is string => typeof t === "string") : [];
}

/**
 * Whether this webhook's address was set by someone who can't edit links. Where
 * password-protected links go takes that permission, so such an address isn't
 * sent it, until someone who can edit links saves the webhook.
 */
export const hidesProtected = (h: Pick<HookRow, "filters">): boolean => filtersOf(h).hideProtected === true;

/** The password-protected links, as linkKeys. */
export async function protectedLinks(db: D1Database): Promise<Set<string>> {
  const { results } = await db.prepare("SELECT domain, slug FROM links WHERE password_hash IS NOT NULL").all<{ domain: string; slug: string }>();
  return new Set(results.map((r) => linkKey(r.domain, r.slug)));
}

type PayloadLink = { domain: string; slug: string; target?: string; file?: string | null; backup_url?: string | null; using_backup?: boolean; password_protected?: boolean };

/**
 * A stored event without where password-protected links go: those that had a
 * password when it happened, and those in `hidden` (which have one now). A
 * destination other links share stays, without the protected ones among them.
 */
export function withoutProtected(type: string, payload: string, hidden: ReadonlySet<string>): string {
  if (!type.startsWith("link.")) return payload;
  let event: { data?: { link?: PayloadLink; destination?: string; links?: PayloadLink[] } };
  try {
    event = JSON.parse(payload) as typeof event;
  } catch {
    return "{}";
  }
  const data = event.data;
  const isHidden = (l: PayloadLink) => hidden.has(linkKey(l.domain, l.slug));
  if (data?.link && "target" in data.link && (data.link.password_protected || isHidden(data.link))) {
    data.link.target = "";
    if ("file" in data.link) data.link.file = null;
    // The backup is where the link sends people while its target is down: as hidden as the target.
    if ("backup_url" in data.link) data.link.backup_url = null;
    if ("using_backup" in data.link) data.link.using_backup = false;
    return JSON.stringify(event);
  }
  if (data && Array.isArray(data.links) && data.links.some(isHidden)) {
    data.links = data.links.filter((l) => !isHidden(l));
    if (!data.links.length) data.destination = "";
    return JSON.stringify(event);
  }
  return payload;
}

interface DeliveryRow {
  id: string;
  webhook_id: number;
  event_id: string;
  event_type: string;
  payload: string;
  status: "pending" | "delivered" | "failed";
  attempts: number;
  next_at: number | null;
  last_status: number | null;
  last_error: string | null;
  last_at: number | null;
  duration_ms: number | null;
  created_at: number;
}

const subscribed = (h: Pick<HookRow, "events">, type: string) => {
  try {
    return (JSON.parse(h.events) as string[]).includes(type);
  } catch {
    return false;
  }
};

/** Anything that can keep background work alive (Workers' or Hono's execution context). */
export interface Background {
  waitUntil(p: Promise<unknown>): void;
}

/** Whether any active endpoint wants this event: for events that cost something to put together. */
export async function wanted(db: D1Database, type: WebhookEvent): Promise<boolean> {
  const { results } = await db.prepare("SELECT events FROM webhooks WHERE active = 1").all<Pick<HookRow, "events">>();
  return results.some((h) => subscribed(h, type));
}

/**
 * Queues an event for every active endpoint that wants it. With `ctx`, the
 * deliveries are attempted right away in the background; otherwise the next
 * cron run sends them. Never throws: a webhook problem must not fail the
 * action that caused it.
 */
export async function emit(env: Env, type: WebhookEvent, data: Record<string, unknown>, opts: { ctx?: Background; only?: number } = {}): Promise<string[]> {
  return emitAll(env, [{ type, data }], opts);
}

export interface Event {
  type: WebhookEvent;
  data: Record<string, unknown>;
  /** What endpoints set to "minimal" receive instead, when it differs. */
  minimal?: Record<string, unknown>;
}

const fieldsOf = (h: Pick<HookRow, "fields">): WebhookFieldSet => (h.fields === "minimal" ? "minimal" : "full");

/**
 * Queues several events in one D1 round trip (an import creates many links at
 * once). With `ctx`, the first `now` deliveries (the plan's allowance by
 * default) are attempted right away in the background; the cron sends the
 * rest a few at a time, so one request can't spend its whole subrequest
 * budget on webhooks.
 */
export async function emitAll(env: Env, events: readonly Event[], opts: { ctx?: Background; only?: number; now?: number } = {}): Promise<string[]> {
  if (!events.length) return [];
  try {
    const { results } = await env.DB.prepare("SELECT * FROM webhooks WHERE active = 1").all<HookRow>();
    const now = nowSec();
    const stmt = env.DB.prepare(
      "INSERT INTO webhook_deliveries (id, webhook_id, event_id, event_type, payload, status, attempts, next_at, created_at) VALUES (?, ?, ?, ?, ?, 'pending', 0, ?, ?)",
    );
    const writes: D1PreparedStatement[] = [];
    const ids: string[] = [];
    for (const { type, data, minimal } of events) {
      const hooks = results.filter((h) => (opts.only === undefined ? subscribed(h, type) : h.id === opts.only));
      if (!hooks.length) continue;
      const eventId = randomId("evt");
      const bodyOf = (d: Record<string, unknown>) => JSON.stringify({ id: eventId, type, created_at: iso(now), api_version: 1, data: d });
      const body = bodyOf(data);
      const small = minimal ? bodyOf(minimal) : body;
      for (const h of hooks) {
        const id = randomId("dlv");
        ids.push(id);
        writes.push(stmt.bind(id, h.id, eventId, type, fieldsOf(h) === "minimal" ? small : body, now, now));
      }
    }
    if (!writes.length) return [];
    await env.DB.batch(writes);
    if (opts.ctx) {
      const first = ids.slice(0, opts.now ?? planLimits(env).deliveriesNow);
      if (first.length) opts.ctx.waitUntil(deliver(env, { ids: first }));
    }
    return ids;
  } catch (err) {
    console.error(JSON.stringify({ message: "webhook emit failed", types: [...new Set(events.map((e) => e.type))], error: String(err) }));
    return [];
  }
}

// ---- Delivery ---------------------------------------------------------------------

async function attempt(env: Env, d: DeliveryRow, hook: HookRow | undefined, fetcher: typeof fetch, hidden: ReadonlySet<string> | null): Promise<void> {
  const now = nowSec();
  // Decided when sending, so a retry or a resend to a changed address follows the rule too.
  const body = hook && hidden && hidesProtected(hook) ? withoutProtected(d.event_type, d.payload, hidden) : d.payload;
  // Claim it first, so the cron and a background send can't both deliver it.
  const claim = await env.DB.prepare("UPDATE webhook_deliveries SET next_at = ?1 WHERE id = ?2 AND status = 'pending' AND next_at <= ?3")
    .bind(now + 600, d.id, now)
    .run();
  if (!claim.meta.changes) return;

  const started = Date.now();
  let status: number | null = null;
  let error: string | null = null;
  const secret = hook ? await decryptSecret(env, "webhook", hook.secret) : null;
  if (!hook) error = "The webhook was deleted.";
  else if (!hook.active) error = "The webhook is paused.";
  else if (!secret) error = "The signing secret can't be read (ENCRYPTION_KEY or SESSION_SECRET changed). Rotate the secret.";
  else {
    let url: URL | null = null;
    try {
      url = new URL(hook.url);
    } catch {
      url = null;
    }
    if (!url || url.protocol !== "https:" || !isFetchableUrl(url)) error = "The address isn't a public https:// address.";
    else {
      try {
        const res = await fetcher(url.href, {
          method: "POST",
          redirect: "manual",
          headers: {
            "Content-Type": "application/json",
            "User-Agent": "ShorthopWebhooks/1.0",
            "X-Shorthop-Event": d.event_type,
            "X-Shorthop-Delivery": d.id,
            "X-Shorthop-Signature": await webhookSignature(secret, body, Math.floor(Date.now() / 1000)),
          },
          body,
          signal: AbortSignal.timeout(DELIVERY_TIMEOUT_MS),
        });
        status = res.status;
        await res.body?.cancel().catch(() => undefined);
        if (res.status >= 300 && res.status < 400) error = "The endpoint redirected; redirects aren't followed. Use its final address.";
        else if (!res.ok) error = `The endpoint answered HTTP ${res.status}.`;
      } catch (err) {
        error = /timeout|abort/i.test(String(err)) ? "No answer within 10 seconds." : "Couldn't connect to the endpoint.";
      }
    }
  }

  const attempts = d.attempts + 1;
  const ms = Date.now() - started;
  if (!error) {
    await env.DB.prepare(
      "UPDATE webhook_deliveries SET status = 'delivered', attempts = ?1, next_at = NULL, last_status = ?2, last_error = NULL, last_at = ?3, duration_ms = ?4 WHERE id = ?5",
    )
      .bind(attempts, status, now, ms, d.id)
      .run();
    return;
  }
  // Paused or deleted endpoints and unreadable secrets aren't retried (nothing would change),
  // and neither are test events: the owner is watching and can send another.
  const permanent = !hook || !hook.active || !secret || d.event_type === "webhook.test";
  const delay = RETRY_DELAYS_SEC[attempts - 1];
  const giveUp = permanent || delay === undefined;
  await env.DB.prepare(
    "UPDATE webhook_deliveries SET status = ?1, attempts = ?2, next_at = ?3, last_status = ?4, last_error = ?5, last_at = ?6, duration_ms = ?7 WHERE id = ?8",
  )
    .bind(giveUp ? "failed" : "pending", attempts, giveUp ? null : now + delay!, status, error, now, ms, d.id)
    .run();
}

/**
 * What a cron run sends: payments first, then the oldest of the rest with
 * traffic spikes and tracked clicks (which any visitor can set off) behind
 * everything else.
 * One place stays for the rest, so a run of payments can't hold it back for good.
 */
async function dueDeliveries(db: D1Database, now: number, budget: number): Promise<DeliveryRow[]> {
  const [payments, others] = await db.batch<DeliveryRow>([
    db.prepare("SELECT * FROM webhook_deliveries WHERE status = 'pending' AND next_at <= ?1 AND event_type = 'site.payment' ORDER BY next_at LIMIT ?2").bind(now, budget),
    db.prepare("SELECT * FROM webhook_deliveries WHERE status = 'pending' AND next_at <= ?1 AND event_type != 'site.payment' ORDER BY event_type IN ('site.traffic_spike', 'link.tracked_click'), next_at LIMIT ?2").bind(now, budget),
  ]);
  const rest = others?.results ?? [];
  const first = (payments?.results ?? []).slice(0, rest.length && budget > 1 ? budget - 1 : budget);
  return [...first, ...rest.slice(0, budget - first.length)];
}

/** Sends the given deliveries, or whatever is due (the cron) within the plan's budget: each costs a fetch and two D1 writes. */
export async function deliver(env: Env, opts: { ids?: string[]; budget?: number; fetcher?: typeof fetch } = {}): Promise<number> {
  const now = nowSec();
  const results = opts.ids
    ? (await env.DB.prepare("SELECT * FROM webhook_deliveries WHERE id IN (SELECT value FROM json_each(?1)) AND status = 'pending'").bind(JSON.stringify(opts.ids)).all<DeliveryRow>()).results
    : await dueDeliveries(env.DB, now, opts.budget ?? planLimits(env).cronDeliveries);
  if (!results.length) return 0;
  const { results: hooks } = await env.DB.prepare("SELECT * FROM webhooks WHERE id IN (SELECT value FROM json_each(?1))")
    .bind(JSON.stringify([...new Set(results.map((d) => d.webhook_id))]))
    .all<HookRow>();
  const byId = new Map(hooks.map((h) => [h.id, h]));
  const hidden = hooks.some(hidesProtected) ? await protectedLinks(env.DB) : null;
  await Promise.all(results.map((d) => attempt(env, d, byId.get(d.webhook_id), opts.fetcher ?? fetch, hidden).catch((err) => console.error(JSON.stringify({ message: "webhook delivery crashed", id: d.id, error: String(err) })))));
  return results.length;
}

/** Sends a delivery again now, as a new attempt (the log keeps the count). */
export async function redeliver(env: Env, id: string, ctx?: Background): Promise<boolean> {
  const { meta } = await env.DB.prepare("UPDATE webhook_deliveries SET status = 'pending', next_at = ?1 WHERE id = ?2").bind(nowSec(), id).run();
  if (!meta.changes) return false;
  const work = deliver(env, { ids: [id] });
  if (ctx) ctx.waitUntil(work);
  else await work;
  return true;
}

// ---- Milestones and cleanup ---------------------------------------------------------

/**
 * Daily, after the rollup: announces links that passed a click milestone. The
 * first run only records where every link stands, so a new subscriber isn't
 * flooded with milestones passed long ago.
 */
export async function checkMilestones(env: Env): Promise<number> {
  const { results: hooks } = await env.DB.prepare("SELECT * FROM webhooks WHERE active = 1").all<HookRow>();
  if (!hooks.some((h) => subscribed(h, "link.milestone"))) return 0;
  const started = (await getSetting(env.DB, "milestones_started")) === "1";
  const { results } = await env.DB.prepare(
    `SELECT t.domain, t.slug, t.clicks, m.milestone FROM
       (SELECT domain, slug, SUM(clicks) AS clicks FROM daily_dims WHERE dim = 'total' GROUP BY domain, slug) t
     JOIN links l ON l.domain = t.domain AND l.slug = t.slug
     LEFT JOIN link_milestones m ON m.domain = t.domain AND m.slug = t.slug`,
  ).all<{ domain: string; slug: string; clicks: number; milestone: number | null }>();
  const upsert = env.DB.prepare(
    "INSERT INTO link_milestones (domain, slug, milestone) VALUES (?, ?, ?) ON CONFLICT (domain, slug) DO UPDATE SET milestone = excluded.milestone",
  );
  const writes: D1PreparedStatement[] = [];
  const passed: { domain: string; slug: string; clicks: number; milestone: number }[] = [];
  for (const r of results) {
    const m = milestoneFor(r.clicks);
    if (m > (r.milestone ?? 0)) {
      writes.push(upsert.bind(r.domain, r.slug, m));
      if (started) passed.push({ domain: r.domain, slug: r.slug, clicks: r.clicks, milestone: m });
    }
  }
  if (!started) writes.push(setSettingStmt(env.DB, "milestones_started", "1"));
  if (writes.length) await env.DB.batch(writes);
  if (!passed.length) return 0;
  // One read for every link and one write for every event, however many passed a milestone.
  const { results: rows } = await env.DB.prepare(
    `SELECT l.* FROM json_each(?1) j JOIN links l ON l.domain = json_extract(j.value, '$[0]') AND l.slug = json_extract(j.value, '$[1]')`,
  )
    .bind(JSON.stringify(passed.map((p) => [p.domain, p.slug])))
    .all<LinkRow>();
  const byKey = new Map(rows.map((r) => [`${r.domain}/${r.slug}`, r]));
  await emitAll(
    env,
    passed.flatMap((p) => {
      const row = byKey.get(`${p.domain}/${p.slug}`);
      return row ? [{ type: "link.milestone" as const, data: { link: linkPayload(row), milestone: p.milestone, clicks_total: p.clicks } }] : [];
    }),
  );
  return passed.length;
}

export async function pruneDeliveries(env: Env, now = nowSec()): Promise<void> {
  await env.DB.prepare("DELETE FROM webhook_deliveries WHERE status != 'pending' AND created_at < ?").bind(now - DELIVERY_RETENTION_DAYS * 86400).run();
}

// ---- Admin views -------------------------------------------------------------------

export async function listWebhooks(env: Env): Promise<WebhookDTO[]> {
  const { results } = await env.DB.prepare(
    `SELECT h.*,
       (SELECT COUNT(*) FROM webhook_deliveries d WHERE d.webhook_id = h.id AND d.status = 'pending' AND d.attempts > 0) AS retrying,
       (SELECT COUNT(*) FROM webhook_deliveries d WHERE d.webhook_id = h.id AND d.status = 'failed' AND d.created_at > ?1) AS failed_recent,
       (SELECT json_object('status', d.status, 'last_status', d.last_status, 'last_at', d.last_at, 'last_error', d.last_error)
          FROM webhook_deliveries d WHERE d.webhook_id = h.id AND d.last_at IS NOT NULL ORDER BY d.last_at DESC LIMIT 1) AS last
     FROM webhooks h ORDER BY h.created_at`,
  )
    .bind(nowSec() - 7 * 86400)
    .all<HookRow & { retrying: number; failed_recent: number; last: string | null }>();
  return Promise.all(
    results.map(async (h) => {
      const last = h.last ? (JSON.parse(h.last) as { status: string; last_status: number | null; last_at: number; last_error: string | null }) : null;
      return {
        id: h.id,
        url: h.url,
        description: h.description,
        events: JSON.parse(h.events) as string[],
        active: h.active === 1,
        clickTags: clickTagsOf(h),
        fields: fieldsOf(h),
        createdAt: h.created_at,
        changedBy: h.changed_by,
        keyRevokedAt: h.key_revoked_at,
        hidesProtected: hidesProtected(h),
        secretReadable: (await decryptSecret(env, "webhook", h.secret)) !== null,
        retrying: h.retrying,
        failedRecent: h.failed_recent,
        last: last ? { ok: last.status === "delivered", httpStatus: last.last_status, at: last.last_at, error: last.last_error } : null,
      };
    }),
  );
}

const deliveryDTO = (d: DeliveryRow): WebhookDeliveryDTO => ({
  id: d.id,
  eventId: d.event_id,
  type: d.event_type,
  status: d.status,
  attempts: d.attempts,
  nextAt: d.next_at,
  httpStatus: d.last_status,
  error: d.last_error,
  lastAt: d.last_at,
  durationMs: d.duration_ms,
  createdAt: d.created_at,
  payload: d.payload,
});

/** A webhook's latest deliveries, as its log shows them. Older ones are kept too (DELIVERY_RETENTION_DAYS): read one with getDelivery. */
export async function listDeliveries(env: Env, webhookId: number): Promise<WebhookDeliveryDTO[]> {
  const { results } = await env.DB.prepare("SELECT * FROM webhook_deliveries WHERE webhook_id = ? ORDER BY created_at DESC, id LIMIT 100").bind(webhookId).all<DeliveryRow>();
  return results.map(deliveryDTO);
}

export async function getDelivery(env: Env, id: string): Promise<WebhookDeliveryDTO | null> {
  const row = await env.DB.prepare("SELECT * FROM webhook_deliveries WHERE id = ?").bind(id).first<DeliveryRow>();
  return row && deliveryDTO(row);
}

// ---- link.clicked: straight from the redirect -----------------------------------------------

const CLICK_HOOKS_TTL_MS = 60_000;
let clickHooks: { list: HookRow[]; at: number } | null = null;

/** Webhooks subscribed to link.clicked, read at most once a minute per isolate. */
async function clickSubscribers(env: Env): Promise<HookRow[]> {
  if (!clickHooks || Date.now() - clickHooks.at >= CLICK_HOOKS_TTL_MS) {
    try {
      const { results } = await env.DB.prepare("SELECT * FROM webhooks WHERE active = 1 AND events LIKE '%\"link.clicked\"%'").all<HookRow>();
      clickHooks = { list: results, at: Date.now() };
    } catch (err) {
      console.error(JSON.stringify({ message: "click webhooks read failed", error: String(err) }));
      clickHooks = { list: clickHooks?.list ?? [], at: Date.now() };
    }
  }
  return clickHooks.list;
}

export function resetClickHooks(): void {
  clickHooks = null;
}

export interface ClickEvent {
  domain: string;
  slug: string;
  at: number;
  country: string;
  city: string;
  device: string;
  os: string;
  browser: string;
  source: string;
  referrer: string;
}

/**
 * Sends link.clicked for one human click, in the background of the redirect:
 * posted directly, signed like every delivery, without an outbox row or retries,
 * so a busy link writes nothing to D1. A tag filter reads the link's tags once
 * per click, only when some subscriber has one. `ip` is the visitor's address:
 * one network's clicks past the public limiter's rate send nothing, so a flood
 * of clicks isn't multiplied into every receiver.
 */
export async function sendClickWebhooks(env: Env, click: ClickEvent, fetcher: typeof fetch = fetch, ip: string | null = null): Promise<number> {
  const hooks = await clickSubscribers(env);
  if (!hooks.length) return 0;
  if (ip && env.PUBLIC_LIMITER) {
    try {
      if (!(await env.PUBLIC_LIMITER.limit({ key: await limiterKey(env, "clickhook", ip) })).success) return 0;
    } catch (err) {
      console.error(JSON.stringify({ message: "click webhook limiter failed", error: String(err) }));
    }
  }
  let tags: string[] | null = null;
  if (hooks.some((h) => clickTagsOf(h).length)) {
    const row = await env.DB.prepare("SELECT tags FROM links WHERE domain = ? AND slug = ?").bind(click.domain, click.slug).first<{ tags: string }>();
    tags = row?.tags ? row.tags.split(",") : [];
  }
  const wanted = hooks.filter((h) => {
    const only = clickTagsOf(h);
    return !only.length || (tags ?? []).some((t) => only.includes(t));
  });
  if (!wanted.length) return 0;
  const id = randomId("evt");
  const envelope = (data: Record<string, unknown>) => JSON.stringify({ id, type: "link.clicked", created_at: iso(click.at), api_version: 1, data });
  const link = { domain: click.domain, slug: click.slug };
  const full = envelope({ link, ...click, at: iso(click.at) });
  // No city, device, source or referrer: which link, when, and the country.
  const minimal = envelope({ link, domain: click.domain, slug: click.slug, at: iso(click.at), country: click.country });
  let sent = 0;
  await Promise.all(
    wanted.map(async (h) => {
      try {
        const secret = await decryptSecret(env, "webhook", h.secret);
        const url = new URL(h.url);
        if (!secret || url.protocol !== "https:" || !isFetchableUrl(url)) return;
        const body = fieldsOf(h) === "minimal" ? minimal : full;
        const res = await fetcher(url.href, {
          method: "POST",
          redirect: "manual",
          headers: {
            "Content-Type": "application/json",
            "User-Agent": "ShorthopWebhooks/1.0",
            "X-Shorthop-Event": "link.clicked",
            "X-Shorthop-Signature": await webhookSignature(secret, body, Math.floor(Date.now() / 1000)),
          },
          body,
          signal: AbortSignal.timeout(5_000),
        });
        await res.body?.cancel().catch(() => undefined);
        sent++;
      } catch {
        // Best effort: a failed click event isn't retried or logged per click.
      }
    }),
  );
  return sent;
}
