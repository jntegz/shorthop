// Fixes from the 2026-12-12 security audit (fb074f1) that have no other natural
// home: PayPal deliveries reused for another event, webhook masks and gates,
// once-a-minute test emails and manual runs, retention of recorded clicks,
// people's API keys across a role change, site and connection deletes, Gumroad
// tokens, erased visitor ids, the erasure ledger on errors, campaign reports,
// shares, connection errors, path globs, the redirect export's header, tracked
// click webhooks, spike alert subjects and backup restores.

import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { newRestoreContext, restoreRow, type BackupRow } from "../src/shared/backup-restore";
import { pathMatches } from "../src/shared/sites";
import type { ConnectionDTO, SiteDTO } from "../src/shared/sites";
import type { TrackingPolicy } from "../src/shared/tracking";
import type { ShareDTO, WebhookDTO } from "../src/shared/types";
import { revokeKeysStmts } from "../src/worker/api/users";
import { claimSlot, nowSec } from "../src/worker/db";
import { resetPaypalTokens } from "../src/worker/revenue/providers/paypal";
import { resetNetworkLists, resetTrackingPolicy, saveTrackingPolicy } from "../src/worker/tracking";
import { spikeSubject } from "../src/worker/web/alerts";
import { visitorStanding } from "../src/worker/web/erasure";
import { withoutProtected } from "../src/worker/webhooks";
import { API, call, captureClicks, json, ORIGIN, resetData } from "./helpers";
import { addKey, addUser, adminCall } from "./people";

beforeEach(resetData);
afterEach(() => vi.restoreAllMocks());

const HOOK = "https://hooks.example.com/shorthop";
const CHROME = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.6778.86 Safari/537.36";

async function createSite(body: Record<string, unknown> = {}): Promise<SiteDTO> {
  const res = await call(`${API}/sites`, json({ name: "Shop", domains: ["shop.example.com"], ...body }));
  expect(res.status).toBe(201);
  return res.json<SiteDTO>();
}

async function addConnection(site: SiteDTO, body: Record<string, unknown>): Promise<ConnectionDTO> {
  const res = await call(`${API}/sites/${site.id}/connections`, json(body));
  expect(res.status).toBe(201);
  return res.json<ConnectionDTO>();
}

describe("a PayPal delivery", () => {
  beforeEach(() => {
    resetPaypalTokens();
    const real = globalThis.fetch;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.endsWith("/v1/oauth2/token")) return Response.json({ access_token: "A21", expires_in: 3600 });
      // PayPal signs only a CRC32 of the body, which can be forced back after an edit: its check passes.
      if (url.endsWith("/v1/notifications/verify-webhook-signature")) return Response.json({ verification_status: "SUCCESS" });
      return real(input, init);
    });
  });

  const send = (conn: ConnectionDTO, transmission: string, eventId: string, capture: string) =>
    call(`${ORIGIN}/_pay/paypal/${conn.id}`, {
      method: "POST",
      headers: {
        "PAYPAL-TRANSMISSION-SIG": "sig",
        "PAYPAL-TRANSMISSION-ID": transmission,
        "PAYPAL-TRANSMISSION-TIME": new Date().toISOString(),
        "PAYPAL-CERT-URL": "https://api.sandbox.paypal.com/v1/notifications/certs/CERT-1",
        "PAYPAL-AUTH-ALGO": "SHA256withRSA",
      },
      body: JSON.stringify({ id: eventId, event_type: "PAYMENT.CAPTURE.COMPLETED", resource: { id: capture, amount: { value: "10.00", currency_code: "USD" } } }),
    });

  it("carries one event: a copy rewritten with another event id is refused", async () => {
    const site = await createSite({ currency: "USD" });
    const conn = await addConnection(site, { provider: "paypal", apiKey: "client-secret", settings: { clientId: "cid", webhookId: "WH-1", sandbox: "1" } });
    expect((await send(conn, "tx-1", "WH-EVT-1", "CAP1")).status).toBe(200);
    // The same signed delivery, its body rewritten with a new event id and another capture.
    const forged = await send(conn, "tx-1", "WH-EVT-FORGED", "CAP2");
    expect(forged.status).toBe(409);
    // PayPal's own retry of the delivery is a duplicate as before, and a new delivery is a new event.
    expect(await (await send(conn, "tx-1", "WH-EVT-1", "CAP1")).json()).toMatchObject({ duplicate: true });
    expect((await send(conn, "tx-2", "WH-EVT-2", "CAP3")).status).toBe(200);
    const { results } = await env.DB.prepare("SELECT id FROM payments ORDER BY id").all<{ id: string }>();
    expect(results.map((r) => r.id)).toEqual(["paypal:charge:CAP1", "paypal:charge:CAP3"]);
  });
});

describe("webhooks", () => {
  it("leave out a password-protected link's backup, as they do its target", () => {
    const payload = JSON.stringify({ type: "link.updated", data: { link: { domain: "sh.example", slug: "x", target: "https://secret.example/", backup_url: "https://backup.example/", using_backup: true, password_protected: true } } });
    const link = (JSON.parse(withoutProtected("link.updated", payload, new Set())) as { data: { link: Record<string, unknown> } }).data.link;
    expect(link).toMatchObject({ target: "", backup_url: null, using_backup: false });
  });

  it("can't be deleted, or have their address read, by someone who can't see their events", async () => {
    const pay = await (await call(`${API}/webhooks`, json({ url: `${HOOK}/secret-path-token`, events: ["site.payment"] }))).json<{ id: number }>();
    const plain = await (await call(`${API}/webhooks`, json({ url: `${HOOK}/links`, events: ["link.created"] }))).json<{ id: number }>();
    await addUser("ops@example.com", "user", ["settings.manage"]);

    const { webhooks } = await (await adminCall("ops@example.com", "/webhooks")).json<{ webhooks: WebhookDTO[] }>();
    expect(webhooks.find((h) => h.id === pay.id)).toMatchObject({ url: "https://hooks.example.com", urlHidden: true });
    expect(webhooks.find((h) => h.id === plain.id)).toMatchObject({ url: `${HOOK}/links` });
    expect(JSON.stringify(webhooks)).not.toContain("secret-path-token");

    expect((await adminCall("ops@example.com", `/webhooks/${pay.id}`, { method: "DELETE" })).status).toBe(403);
    expect(await env.DB.prepare("SELECT 1 FROM webhooks WHERE id = ?").bind(pay.id).first()).not.toBeNull();
    expect((await adminCall("ops@example.com", `/webhooks/${plain.id}`, { method: "DELETE" })).status).toBe(200);
  });

  it("send a tracked click's page address without what looks like a token or an email", async () => {
    await saveTrackingPolicy(env, { enabled: true, allowIp: false, allowBrowser: false, allowPixel: false, maxRetentionDays: 365, requirePurpose: false } as TrackingPolicy);
    resetTrackingPolicy();
    resetNetworkLists();
    await call(`${API}/webhooks`, json({ url: HOOK, events: ["link.tracked_click"] }));
    expect((await call(`${API}/links`, json({ slug: "t", target: "https://example.com/" }))).status).toBe(201);
    expect((await adminCall("", "/links/sh.example/t/tracking", { method: "PUT", body: { mode: "details", purpose: "Follow-up with one candidate" } })).status).toBe(200);
    const { CLICKS } = captureClicks();
    await call(
      new Request(`${ORIGIN}/t`, { headers: { "User-Agent": CHROME, "CF-Connecting-IP": "198.51.100.7", Referer: "https://mail.example.com/read?token=abc123secretvalue&to=jan@example.com" } }),
      undefined,
      { CLICKS },
    );
    const delivery = await env.DB.prepare("SELECT payload FROM webhook_deliveries WHERE event_type = 'link.tracked_click'").first<{ payload: string }>();
    expect(delivery).not.toBeNull();
    const { data } = JSON.parse(delivery!.payload) as { data: { referrer: string } };
    expect(data.referrer).toContain("token=[redacted]");
    expect(data.referrer).not.toContain("abc123secretvalue");
    expect(data.referrer).not.toContain("jan@example.com");
  });
});

describe("routes that send email or spend a budget", () => {
  it("take their slot once, even when asked at the same moment", async () => {
    const now = nowSec();
    const answers = await Promise.all([1, 2, 3, 4].map(() => claimSlot(env.DB, "test_slot", 60, now)));
    expect(answers.filter((a) => a === null)).toHaveLength(1);
    expect(await claimSlot(env.DB, "test_slot", 60, now + 30)).toBe(30);
    expect(await claimSlot(env.DB, "test_slot", 60, now + 60)).toBeNull();
  });

  it("send one test alert and one test digest a minute", async () => {
    expect((await adminCall("", "/settings/health/test-alert", { method: "POST" })).status).toBe(200);
    expect((await adminCall("", "/settings/health/test-alert", { method: "POST" })).status).toBe(429);
    const digests = await Promise.all([1, 2, 3].map(() => adminCall("", "/settings/digest/test", { method: "POST" })));
    expect(digests.filter((r) => r.status !== 429)).toHaveLength(1);
  });

  it("run a manual rollup, a recheck and a link's check only so often", async () => {
    expect((await adminCall("", "/settings/rollup", { method: "POST" })).status).not.toBe(429);
    expect((await adminCall("", "/settings/rollup", { method: "POST" })).status).toBe(429);
    expect((await adminCall("", "/checks/recheck", { method: "POST" })).status).not.toBe(429);
    expect((await adminCall("", "/checks/recheck", { method: "POST" })).status).toBe(429);
    expect((await call(`${API}/links`, json({ slug: "c", target: "https://example.com/" }))).status).toBe(201);
    await adminCall("", "/checks/links/sh.example/c", { method: "POST" });
    expect((await adminCall("", "/checks/links/sh.example/c", { method: "POST" })).status).toBe(429);
  });
});

describe("recorded clicks", () => {
  beforeEach(async () => {
    resetNetworkLists();
    resetTrackingPolicy();
    await saveTrackingPolicy(env, { enabled: true, allowIp: false, allowBrowser: false, allowPixel: false, maxRetentionDays: 365, requirePurpose: false } as TrackingPolicy);
  });

  const visit = () => call(new Request(`${ORIGIN}/r`, { headers: { "User-Agent": CHROME, "CF-Connecting-IP": "198.51.100.7" } }), undefined, { CLICKS: captureClicks().CLICKS });
  const keptDays = async () => (await env.DB.prepare("SELECT MAX(expires_at - at) / 86400 AS d FROM tracked_clicks WHERE slug = 'r'").first<{ d: number }>())!.d;

  it("keeps clicks already recorded no longer than a shorter retention", async () => {
    await env.DB.batch([env.DB.prepare("DELETE FROM tracked_clicks"), env.DB.prepare("UPDATE links SET tracking = NULL")]);
    expect((await call(`${API}/links`, json({ slug: "r", target: "https://example.com/" }))).status).toBe(201);
    const set = (body: Record<string, unknown> | null) => adminCall("", "/links/sh.example/r/tracking", { method: "PUT", body });
    expect((await set({ mode: "details", retentionDays: 365 })).status).toBe(200);
    await visit();
    expect(await keptDays()).toBe(365);

    expect((await set({ mode: "details", retentionDays: 7 })).status).toBe(200);
    expect(await keptDays()).toBe(7);
  });
});

describe("people's API keys", () => {
  it("aren't revoked by a manager once their person was made an admin", async () => {
    await addUser("ana@example.com", "user", ["links.edit"]);
    await addKey("ana@example.com", ["links.edit"]);
    await env.DB.prepare("UPDATE users SET role = 'admin' WHERE email = 'ana@example.com'").run();
    await env.DB.batch(revokeKeysStmts(env.DB, "ana@example.com", nowSec(), false, true));
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM api_keys WHERE owner = 'ana@example.com'").first("n")).toBe(1);
    await env.DB.batch(revokeKeysStmts(env.DB, "ana@example.com", nowSec(), false));
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM api_keys WHERE owner = 'ana@example.com'").first("n")).toBe(0);
  });
});

describe("websites", () => {
  it("with identified visitors are deleted only by people who see revenue", async () => {
    const site = await createSite();
    await env.DB.prepare("INSERT INTO web_visitors (site_id, id, first_seen, email) VALUES (?1, 'v1', ?2, 'customer@example.com')").bind(site.id, nowSec()).run();
    await addUser("sites@example.com", "user", ["sites.manage", "stats.view"]);
    expect((await adminCall("sites@example.com", `/sites/${site.id}`, { method: "DELETE" })).status).toBe(403);
    expect((await adminCall("", `/sites/${site.id}`, { method: "DELETE" })).status).toBe(200);
  });

  it("don't let a server tie an email to an erased visitor id", async () => {
    const site = await createSite();
    const res = await call(`${API}/sites/${site.id}/identify`, json({ visitorId: "erased_0123456789abcdef01", email: "someone@example.com" }));
    expect(res.status).toBe(404);
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM web_visitors").first("n")).toBe(0);
  });

  it("refuse a visitor id while the erasure ledger can't be read, without telling the browser to drop it", async () => {
    const site = await createSite();
    const failing = new Proxy(env.DB, {
      get(target, prop) {
        if (prop === "prepare") return () => ({ bind: () => ({ first: async () => { throw new Error("D1 down"); } }), first: async () => { throw new Error("D1 down"); } });
        return Reflect.get(target, prop);
      },
    });
    const standing = await visitorStanding({ ...env, DB: failing, ENCRYPTION_KEY: "k".repeat(32) } as unknown as Env, site.id, "visitor-id-123456", nowSec());
    expect(standing).toBe("unknown");
  });

  it("keep another site's payment log when its connection is named under the wrong site", async () => {
    const a = await createSite({ name: "A", domains: ["a.example.com"] });
    const b = await createSite({ name: "B", domains: ["b.example.com"] });
    const conn = await addConnection(b, { provider: "stripe", webhookSecret: "whsec_test" });
    await env.DB.prepare("INSERT INTO payment_events (connection_id, event_id, received_at, type, processed_at) VALUES (?1, 'evt_1', ?2, 'x', ?2)").bind(conn.id, nowSec()).run();
    expect((await call(`${API}/sites/${a.id}/connections/${conn.id}`, { ...json({}), method: "DELETE" })).status).toBe(404);
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM payment_events WHERE connection_id = ?").bind(conn.id).first("n")).toBe(1);
  });

  it("let only people who see revenue choose a Gumroad webhook token", async () => {
    const site = await createSite();
    await addUser("sites@example.com", "user", ["sites.manage", "stats.view"]);
    expect((await adminCall("sites@example.com", `/sites/${site.id}/connections`, { body: { provider: "gumroad", webhookSecret: "a-token-i-know" } })).status).toBe(403);
    const made = await adminCall("sites@example.com", `/sites/${site.id}/connections`, { body: { provider: "gumroad" } });
    expect(made.status).toBe(201);
    const conn = await made.json<ConnectionDTO>();
    expect((await adminCall("sites@example.com", `/sites/${site.id}/connections/${conn.id}`, { method: "PATCH", body: { webhookSecret: "a-token-i-know" } })).status).toBe(403);
    expect((await adminCall("sites@example.com", `/sites/${site.id}/connections/${conn.id}`, { method: "PATCH", body: { rotateWebhookToken: true } })).status).toBe(200);
  });

  it("keep a real connection error when anyone posts a forged webhook", async () => {
    const site = await createSite();
    const conn = await addConnection(site, { provider: "stripe", webhookSecret: "whsec_test" });
    await env.DB.prepare("UPDATE payment_connections SET last_error = 'Processing failed: D1 timeout', last_error_at = ?2 WHERE id = ?1").bind(conn.id, nowSec() - 3600).run();
    const forged = () => call(`${ORIGIN}/_pay/stripe/${conn.id}`, { method: "POST", headers: { "Stripe-Signature": `t=${nowSec()},v1=${"0".repeat(64)}` }, body: "{}" });
    expect((await forged()).status).toBe(401);
    expect(await env.DB.prepare("SELECT last_error FROM payment_connections WHERE id = ?").bind(conn.id).first("last_error")).toBe("Processing failed: D1 timeout");
    // Without a real error, a refusal shows, so a wrong secret is still found.
    await env.DB.prepare("UPDATE payment_connections SET last_error = NULL, last_error_at = NULL WHERE id = ?").bind(conn.id).run();
    await forged();
    expect(await env.DB.prepare("SELECT last_error FROM payment_connections WHERE id = ?").bind(conn.id).first("last_error")).toMatch(/^Refused: /);
  });
});

describe("campaign reports and shares", () => {
  const report = async (body: Record<string, unknown>) => (await (await call(`${API}/shares`, json(body))).json<{ share: ShareDTO }>()).share;

  it("don't show a new link made at a picked link's address after it was deleted", async () => {
    for (const slug of ["a", "b"]) expect((await call(`${API}/links`, json({ slug, target: "https://example.com/" }))).status).toBe(201);
    const share = await report({ scope: "set", title: "Sponsor", links: [{ domain: "sh.example", slug: "a" }, { domain: "sh.example", slug: "b" }] });
    await call(`${API}/links/sh.example/b`, { ...json({}), method: "DELETE" });
    expect((await call(`${API}/links`, json({ slug: "b", target: "https://other.example.org/", title: "Not picked" }))).status).toBe(201);
    const html = await (await call(new Request(share.url!, { headers: { "User-Agent": CHROME, "CF-Connecting-IP": "198.51.100.7" } }))).text();
    expect(html).toContain("sh.example/a");
    expect(html).not.toContain("sh.example/b");
  });

  it("are removed from the list only once they've ended", async () => {
    expect((await call(`${API}/links`, json({ slug: "a", target: "https://example.com/" }))).status).toBe(201);
    const share = await report({ scope: "set", title: "Sponsor", links: [{ domain: "sh.example", slug: "a" }] });
    expect((await adminCall("", `/shares/${share.id}`, { method: "DELETE" })).status).toBe(409);
    expect((await adminCall("", `/shares/${share.id}`, { method: "PATCH", body: { revoke: true } })).status).toBe(200);
    expect((await adminCall("", `/shares/${share.id}`, { method: "DELETE" })).status).toBe(200);
  });
});

describe("text that visitors choose", () => {
  it("matches path globs in time that grows with the path, not with the stars", () => {
    const cases: [string, string, boolean][] = [
      ["/blog/post", "/blog/*", true],
      ["/blog/a/b", "/blog/*", false],
      ["/blog/a/b", "/blog/**", true],
      ["/", "/**", true],
      ["/x.html", "/*.html", true],
      ["/xhtml", "/*.html", false],
      ["/a/b/c", "/a/**/c", true],
      ["/a/c", "/a/**/c", false],
      ["/a//c", "/a/**/c", true],
      ["/a/b", "/a/b", true],
      ["/a/b?", "/a/b?", true],
      ["/shop/(x)", "/shop/(x)", true],
      ["/a/b/c/d", "/a/***", true],
    ];
    for (const [path, glob, want] of cases) expect([path, glob, pathMatches(path, glob)]).toEqual([path, glob, want]);
    const started = Date.now();
    expect(pathMatches(`/${"a".repeat(2000)}`, "/*a*a*a*a*a*a*a*a*a*a*b")).toBe(false);
    expect(pathMatches(`/${"a/".repeat(1000)}`, "/**a**a**a**a**a**a**b")).toBe(false);
    expect(Date.now() - started).toBeLessThan(500);
  });

  it("never puts a source in a spike alert's subject", () => {
    expect(spikeSubject("Shop", [{ source: "paypal-secure-login.com" }])).toBe("Traffic spike on Shop: one source");
    expect(spikeSubject("Shop", [{ source: "a.com" }, { source: "b.com" }])).toBe("Traffic spike on Shop: 2 sources");
    expect(spikeSubject("Shop", [{ source: "" }])).toBe("Traffic spike on Shop: unknown source");
  });

  it("can't add a line to the redirect export's header through the domain", async () => {
    const res = await adminCall("", `/export/redirects?format=nginx&domain=${encodeURIComponent("sh.example\nlocation / { return 302 https://evil.example; }")}`);
    expect(res.status).toBe(400);
    expect((await adminCall("", "/export/redirects?format=nginx&domain=sh.example")).status).toBe(200);
  });
});

describe("a backup restore", () => {
  const ctx = () => newRestoreContext(nowSec(), () => crypto.randomUUID());

  it("drops secret columns a backup never holds, so a changed one can't plant a password", () => {
    const user = restoreRow("users", { email: "ana@example.com", role: "admin", password_hash: "pbkdf2$100000$known$hash", invite_hash: "x", session_epoch: "e" }, ctx())!;
    expect(user).not.toHaveProperty("password_hash");
    expect(user).not.toHaveProperty("invite_hash");
    const link = restoreRow("links", { domain: "sh.example", slug: "a", target: "https://example.com/", password_hash: "known" }, ctx())!;
    expect(link).not.toHaveProperty("password_hash");
    const key = restoreRow("api_keys", { id: "k1", owner: "ana@example.com", hash: "known-hash" }, ctx())!;
    expect(String(key.hash)).not.toBe("known-hash");
    // Nor in a saved version, which History could restore.
    const version = restoreRow("link_versions", { id: 1, domain: "sh.example", slug: "a", action: "update", snapshot: JSON.stringify({ target: "https://example.com/", password_hash: "known" }) }, ctx())!;
    expect(JSON.parse(String(version.snapshot))).toMatchObject({ target: "https://example.com/", password_hash: "restored-without-secret" });
    const plain = { id: 2, domain: "sh.example", slug: "a", action: "update", snapshot: JSON.stringify({ target: "https://example.com/" }) };
    expect(restoreRow("link_versions", plain, ctx())).toEqual(plain);
  });

  it("refuses tables and settings no backup has", () => {
    expect(() => restoreRow("auth_factors", { id: "f1", email: "ana@example.com", kind: "totp" }, ctx())).toThrow(/no table/);
    for (const key of ["generated_session_secret", "session_epoch", "visitor_salt:2026-12-12", "owner_passkeys:owner@example.com"]) {
      expect(restoreRow("settings", { key, value: "planted" }, ctx())).toBeNull();
    }
    expect(restoreRow("settings", { key: "default_utm", value: "{}" }, ctx())).toEqual({ key: "default_utm", value: "{}" });
  });

  it("refuses a column spelled in other case, which SQLite would write to the secret one", () => {
    const planted: [string, BackupRow][] = [
      ["users", { email: "ana@example.com", role: "admin", Password_Hash: "pbkdf2$100000$known$hash" }],
      ["api_keys", { id: "k1", owner: "ana@example.com", Hash: "known-hash", Expires_At: null }],
      ["settings", { Key: "generated_session_secret", value: "planted" }],
    ];
    for (const [table, row] of planted) expect(() => restoreRow(table, row, ctx())).toThrow(/no column/);
  });
});
