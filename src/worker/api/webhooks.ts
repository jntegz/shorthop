import { Hono, type Context } from "hono";
import { z } from "zod";
import { can, PERMISSION_INFO, type Actor, type Permission } from "../../shared/permissions";
import { EVENT_TYPES, MAX_WEBHOOKS, WEBHOOK_EVENTS, WEBHOOK_FIELD_SETS, webhookUrlProblem } from "../../shared/webhooks";
import { normalizeTags } from "../../shared/schemas";
import { claimSlot, nowSec, SEND_PREFIX } from "../db";
import { validate, type AppEnv } from "../hono";
import type { WebhookDeliveryDTO, WebhookDTO } from "../../shared/types";
import { withinLimit } from "./previews";
import { deliver, emit, encryptSecret, getDelivery, hidesProtected, listDeliveries, listWebhooks, newSecret, protectedLinks, redeliver, resetClickHooks, withoutProtected } from "../webhooks";

/** Events that carry data with its own permission: subscribing to them, or reading their payloads, needs it too. */
const EVENT_PERMISSION: Partial<Record<string, Permission>> = {
  "site.payment": "revenue.view",
  "site.traffic_spike": "stats.view",
  "link.milestone": "stats.view",
  // Every click's country, city, device and referrer.
  "link.clicked": "stats.view",
  // What the destination checks found, as on Link health.
  "link.health_changed": "health.manage",
  // A tracked click's full detail (src/worker/tracking.ts).
  "link.tracked_click": "clicks.view",
};

function forbiddenEvent(actor: Actor, events: string[]): string | null {
  for (const e of events) {
    const need = EVENT_PERMISSION[e];
    if (need && !can(actor, need)) return `events: "${e}" needs the ${PERMISSION_INFO[need].label} permission.`;
  }
  return null;
}

/** Who last changed a webhook, and through which key; saving one also settles a "key revoked" flag. */
const changedBy = (c: Context<AppEnv>) => [c.get("identity"), c.get("actor").key?.id ?? null] as const;

/** Whether someone may see, and send again, a delivery of this event. */
const visible = (actor: Actor, type: string) => forbiddenEvent(actor, [type]) === null;

/** Delivery payloads as this person may read them: where password-protected links go takes Edit links. */
async function readable(c: Context<AppEnv>, deliveries: WebhookDeliveryDTO[]): Promise<WebhookDeliveryDTO[]> {
  if (can(c.get("actor"), "links.edit")) return deliveries;
  const hidden = await protectedLinks(c.env.DB);
  return deliveries.map((d) => ({ ...d, payload: withoutProtected(d.type, d.payload, hidden) }));
}

/**
 * A stored webhook: its address and filters, and the events it carries: the
 * ones it subscribes to, and those of deliveries still waiting to be sent,
 * which go to its address as it is when they are (also after the event was
 * taken off it). Undefined when there's no such webhook.
 */
async function storedHook(db: D1Database, id: number): Promise<{ url: string; filters: string | null; events: string[] } | undefined> {
  const [hook, waiting] = await db.batch<{ url?: string; filters?: string | null; events?: string; event_type?: string }>([
    db.prepare("SELECT url, filters, events FROM webhooks WHERE id = ?").bind(id),
    db.prepare("SELECT DISTINCT event_type FROM webhook_deliveries WHERE webhook_id = ? AND status = 'pending'").bind(id),
  ]);
  const row = hook?.results[0];
  if (!row) return undefined;
  let events: string[] = [];
  try {
    const v = JSON.parse(row.events ?? "") as unknown;
    if (Array.isArray(v)) events = v.filter((e): e is string => typeof e === "string");
  } catch {
    // Not JSON: no events of its own.
  }
  return { url: row.url ?? "", filters: row.filters ?? null, events: [...new Set([...events, ...(waiting?.results ?? []).flatMap((r) => (r.event_type ? [r.event_type] : []))])] };
}

/** Between two tests of one webhook, and between two times one delivery is sent again. */
const SEND_INTERVAL_SEC = 5;

const idParam = z.object({ id: z.coerce.number().int().positive() });
const body = z.object({
  url: z.string().trim().max(2048),
  description: z.string().trim().max(120).default(""),
  events: z.array(z.string()).min(1, "Choose at least one event").max(EVENT_TYPES.length),
  active: z.boolean().default(true),
  /** link.clicked: only links with one of these tags. */
  clickTags: z.array(z.string()).max(20).default([]),
  /** How much it is sent about people. New webhooks get "full" unless told otherwise; saving without it keeps what the webhook has. */
  fields: z.enum(WEBHOOK_FIELD_SETS).optional(),
});

const filtersOf = (b: z.infer<typeof body>, hideProtected: boolean) => {
  const tags = normalizeTags(b.clickTags);
  return tags.length || hideProtected ? JSON.stringify({ ...(tags.length ? { tags } : {}), ...(hideProtected ? { hideProtected } : {}) }) : null;
};

function check(b: z.infer<typeof body>): string | null {
  const urlProblem = webhookUrlProblem(b.url);
  if (urlProblem) return `url: ${urlProblem}`;
  const unknown = b.events.find((e) => !EVENT_TYPES.includes(e));
  return unknown ? `events: "${unknown}" isn't an event.` : null;
}

/**
 * The webhooks as this person may see them: the address of one carrying
 * events they may not see is cut to its origin (catch-hook services often put
 * their secret in the path), as its deliveries are left out for them.
 */
async function webhooksFor(c: Context<AppEnv>): Promise<WebhookDTO[]> {
  const actor = c.get("actor");
  return (await listWebhooks(c.env)).map((h) => {
    if (!forbiddenEvent(actor, h.events)) return h;
    let origin = "";
    try {
      origin = new URL(h.url).origin;
    } catch {
      // Not a URL: nothing of it is shown.
    }
    return { ...h, url: origin, urlHidden: true };
  });
}

export const webhooksApi = new Hono<AppEnv>()
  .get("/", async (c) => c.json({ webhooks: await webhooksFor(c), events: WEBHOOK_EVENTS }))

  /** The signing secret is in this answer only; it can't be read back later, only rotated. */
  .post("/", validate("json", body), async (c) => {
    // The link.clicked subscribers are cached a minute per isolate: read them again.
    resetClickHooks();
    const b = c.req.valid("json");
    const problem = check(b);
    if (problem) return c.json({ error: problem }, 400);
    const forbidden = forbiddenEvent(c.get("actor"), b.events);
    if (forbidden) return c.json({ error: forbidden }, 403);
    const count = await c.env.DB.prepare("SELECT COUNT(*) AS n FROM webhooks").first<{ n: number }>();
    if ((count?.n ?? 0) >= MAX_WEBHOOKS) return c.json({ error: `Keep at most ${MAX_WEBHOOKS} webhooks.` }, 400);
    const secret = newSecret();
    const now = nowSec();
    const r = await c.env.DB.prepare("INSERT INTO webhooks (url, description, events, secret, active, filters, fields, created_at, updated_at, changed_by, key_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id")
      // An address chosen by someone who can't edit links isn't sent where protected links go.
      .bind(new URL(b.url).href, b.description, JSON.stringify([...new Set(b.events)]), await encryptSecret(c.env, "webhook", secret), b.active ? 1 : 0, filtersOf(b, !can(c.get("actor"), "links.edit")), b.fields ?? "full", now, now, ...changedBy(c))
      .first<{ id: number }>();
    return c.json({ id: r!.id, secret, webhooks: await webhooksFor(c) }, 201);
  })

  .put("/:id", validate("param", idParam), validate("json", body), async (c) => {
    // The link.clicked subscribers are cached a minute per isolate: read them again.
    resetClickHooks();
    const { id } = c.req.valid("param");
    const b = c.req.valid("json");
    const problem = check(b);
    if (problem) return c.json({ error: problem }, 400);
    // Changing where a webhook sends needs the permission for what it already carries (deliveries still
    // waiting included), and for what it will.
    const before = await storedHook(c.env.DB, id);
    if (!before) return c.json({ error: "Webhook not found" }, 404);
    const forbidden = forbiddenEvent(c.get("actor"), [...before.events, ...b.events]);
    if (forbidden) return c.json({ error: forbidden }, 403);
    // Moving it without Edit links stops protected links' destinations going there; saving it with Edit links is the review.
    const url = new URL(b.url).href;
    const hide = !can(c.get("actor"), "links.edit") && (url !== before.url || hidesProtected(before));
    const { meta } = await c.env.DB.prepare("UPDATE webhooks SET url = ?, description = ?, events = ?, active = ?, filters = ?, fields = COALESCE(?, fields), updated_at = ?, changed_by = ?, key_id = ?, key_revoked_at = NULL WHERE id = ?")
      .bind(url, b.description, JSON.stringify([...new Set(b.events)]), b.active ? 1 : 0, filtersOf(b, hide), b.fields ?? null, nowSec(), ...changedBy(c), id)
      .run();
    if (!meta.changes) return c.json({ error: "Webhook not found" }, 404);
    return c.json({ webhooks: await webhooksFor(c) });
  })

  /** A new secret; the old one stops working at once. */
  .post("/:id/rotate", validate("param", idParam), async (c) => {
    const { id } = c.req.valid("param");
    // Whoever holds the secret can sign as this webhook: the same permissions as changing it.
    const forbidden = forbiddenEvent(c.get("actor"), (await storedHook(c.env.DB, id))?.events ?? []);
    if (forbidden) return c.json({ error: forbidden }, 403);
    const secret = newSecret();
    const { meta } = await c.env.DB.prepare("UPDATE webhooks SET secret = ?, updated_at = ?, changed_by = ?, key_id = ?, key_revoked_at = NULL WHERE id = ?")
      .bind(await encryptSecret(c.env, "webhook", secret), nowSec(), ...changedBy(c), id)
      .run();
    if (!meta.changes) return c.json({ error: "Webhook not found" }, 404);
    return c.json({ secret, webhooks: await webhooksFor(c) });
  })

  .delete("/:id", validate("param", idParam), async (c) => {
    // The link.clicked subscribers are cached a minute per isolate: read them again.
    resetClickHooks();
    const { id } = c.req.valid("param");
    // Deleting stops what it carries, deliveries still waiting included: the same permissions as changing it.
    const forbidden = forbiddenEvent(c.get("actor"), (await storedHook(c.env.DB, id))?.events ?? []);
    if (forbidden) return c.json({ error: forbidden }, 403);
    const [, del] = await c.env.DB.batch([c.env.DB.prepare("DELETE FROM webhook_deliveries WHERE webhook_id = ?").bind(id), c.env.DB.prepare("DELETE FROM webhooks WHERE id = ?").bind(id)]);
    if (!del?.meta.changes) return c.json({ error: "Webhook not found" }, 404);
    return c.json({ webhooks: await webhooksFor(c) });
  })

  /** Sends a webhook.test event to this endpoint now and reports how it went. */
  .post("/:id/test", validate("param", idParam), async (c) => {
    const { id } = c.req.valid("param");
    const hook = await storedHook(c.env.DB, id);
    if (!hook) return c.json({ error: "Webhook not found, or paused" }, 404);
    // The test says nothing, but its answer does: whether the endpoint is up, and what it replies. The same permissions as changing it.
    const forbidden = forbiddenEvent(c.get("actor"), hook.events);
    if (forbidden) return c.json({ error: forbidden }, 403);
    // Each test is a request to someone's server and a row in the log.
    const wait = await claimSlot(c.env.DB, `${SEND_PREFIX}hook:${id}`, SEND_INTERVAL_SEC);
    if (wait !== null) return c.json({ error: `Wait ${wait} seconds between tests.` }, 429);
    const ids = await emit(c.env, "webhook.test", { message: "A test event from Shorthop. Your endpoint received and can verify webhooks." }, { only: id });
    if (!ids.length) return c.json({ error: "Webhook not found, or paused" }, 404);
    await deliver(c.env, { ids });
    const delivery = await getDelivery(c.env, ids[0]!);
    if (!delivery) return c.json({ error: "Webhook not found, or paused" }, 404);
    return c.json({ delivery });
  })

  /** Deliveries of events the caller may not see are left out, and only counted in `hidden`. */
  .get("/:id/deliveries", validate("param", idParam), async (c) => {
    const all = await listDeliveries(c.env, c.req.valid("param").id);
    const deliveries = all.filter((d) => visible(c.get("actor"), d.type));
    return c.json({ deliveries: await readable(c, deliveries), hidden: all.length - deliveries.length });
  })

  .post("/deliveries/:delivery/redeliver", validate("param", z.object({ delivery: z.string().regex(/^dlv_[A-Za-z0-9_-]{16}$/) })), async (c) => {
    const id = c.req.valid("param").delivery;
    const row = await getDelivery(c.env, id);
    if (!row) return c.json({ error: "Delivery not found" }, 404);
    // Sending it again posts the stored payload to the webhook's address as it is now.
    const forbidden = forbiddenEvent(c.get("actor"), [row.type]);
    if (forbidden) return c.json({ error: forbidden }, 403);
    // Per delivery, so several can be sent again one after the other; per person for all of them together.
    if (!(await withinLimit(c.env, `redeliver:${c.get("identity")}`))) return c.json({ error: "Too many deliveries sent again in a minute. Try again shortly." }, 429);
    const wait = await claimSlot(c.env.DB, `${SEND_PREFIX}delivery:${id}`, SEND_INTERVAL_SEC);
    if (wait !== null) return c.json({ error: `This delivery was just sent again. Wait ${wait} seconds.` }, 429);
    if (!(await redeliver(c.env, id))) return c.json({ error: "Delivery not found" }, 404);
    // By its id: the log's list ends at the latest 100, and older ones can be sent again too.
    const sent = await getDelivery(c.env, id);
    if (!sent) return c.json({ error: "Delivery not found" }, 404);
    const [delivery] = await readable(c, [sent]);
    return c.json({ delivery: delivery! });
  });
