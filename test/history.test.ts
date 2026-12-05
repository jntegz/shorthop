import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { daysText, DEFAULT_HISTORY_POLICY, diffSnapshots, parseHistoryPolicy, restorableFor, snapshotOfLink, type HistoryPolicy } from "../src/shared/history";
import { DEFAULT_QR_STYLE } from "../src/shared/qr";
import type { DeletedLinkDTO, DeletedLinksDTO, LinkDTO, MeDTO, SettingsDTO, VersionDTO } from "../src/shared/types";
import { nowSec } from "../src/worker/db";
import { DELETED_PAGE, pruneHistory } from "../src/worker/history";
import { API, bearer, call, json, resetData } from "./helpers";
import { addUser, adminCall } from "./people";

beforeEach(resetData);

const patch = (slug: string, body: unknown) => call(`${API}/links/sh.example/${slug}`, { ...json(body), method: "PATCH" });
const history = async (slug: string) =>
  ((await (await call(`${API}/links/sh.example/${slug}/history`, { headers: bearer })).json()) as { versions: VersionDTO[] }).versions;
const deleted = async () => ((await (await call(`${API}/deleted`, { headers: bearer })).json()) as { links: DeletedLinkDTO[] }).links;
const kv = (slug: string) => env.LINKS.get(`sh.example/${slug}`, "json") as Promise<{ u: string; a: number } | null>;

async function create(slug: string, extra: Record<string, unknown> = {}) {
  const res = await call(`${API}/links`, json({ slug, target: "https://example.com/one", title: "First", tags: ["a"], ...extra }));
  expect(res.status).toBe(201);
}

describe("what the admin offers to restore", () => {
  /** What the link page compares each version with (LinkHistory), and which fields it finds changed. */
  const changed = async (slug: string, v: VersionDTO) => {
    const { link } = (await (await call(`${API}/links/sh.example/${slug}`, { headers: bearer })).json()) as { link: LinkDTO };
    return diffSnapshots(snapshotOfLink(link), v.snapshot).map((c) => c.field).filter((f) => f !== "password_hash");
  };
  const page = (label: string) => ({ name: "Me", text: "", avatarKey: null, theme: "auto", accent: "#6554c0", blocks: [{ label, url: "https://example.com/a" }] });

  it("sees a bio page and a QR design as they are, so only versions that differ can be restored", async () => {
    await create("me", { bio: page("Old") });
    expect((await patch("me", { bio: page("New") })).status).toBe(200);
    expect((await patch("me", { qr: { ...DEFAULT_QR_STYLE, fg: "#112233" } })).status).toBe(200);
    const [current, beforeQr, first] = await history("me");
    expect(await changed("me", current!)).toEqual([]);
    expect(await changed("me", beforeQr!)).toEqual(["qr"]);
    expect(await changed("me", first!)).toEqual(["qr", "bio"]);
    // A version saved with its keys in another order says the same.
    const reordered = JSON.stringify(Object.fromEntries(Object.entries(JSON.parse(current!.snapshot.bio!) as Record<string, unknown>).reverse()));
    expect(diffSnapshots(current!.snapshot, { ...current!.snapshot, bio: reordered })).toEqual([]);
  });
});

describe("recording", () => {
  it("records creation and each real change, newest first, with who made it", async () => {
    await create("guide");
    await patch("guide", { target: "https://example.com/two" });
    await patch("guide", { title: "First" }); // no change: no version
    await patch("guide", { active: false, tags: ["a", "b"] });
    const v = await history("guide");
    expect(v.map((x) => x.action)).toEqual(["update", "update", "create"]);
    expect(v.every((x) => /^api-token · network [0-9a-f]{8}$/.test(x.actor))).toBe(true);
    expect(v[0]!.snapshot).toMatchObject({ target: "https://example.com/two", active: 0, tags: "a,b", source: "native" });
    expect(diffSnapshots(v[1]!.snapshot, v[0]!.snapshot).map((c) => c.field)).toEqual(["active", "tags"]);
  });

  it("records imports with what was saved", async () => {
    await call(`${API}/import`, json({ rows: [{ slug: "old", target: "https://example.com/x", title: "Old" }] }));
    const v = await history("old");
    expect(v).toHaveLength(1);
    expect(v[0]).toMatchObject({ action: "import", snapshot: { target: "https://example.com/x", source: "import" } });
  });
});

describe("restoring a version", () => {
  it("puts the fields back, republishes, and records the restore", async () => {
    await create("guide");
    await patch("guide", { target: "https://example.com/two", notes: "changed" });
    const [, first] = await history("guide");
    const res = await call(`${API}/links/sh.example/guide/history/${first!.id}/restore`, { method: "POST", headers: bearer });
    expect(res.status).toBe(200);
    const { link } = (await res.json()) as { link: LinkDTO };
    expect(link).toMatchObject({ target: "https://example.com/one", notes: "" });
    expect((await kv("guide"))?.u).toBe("https://example.com/one");
    const v = await history("guide");
    expect(v[0]).toMatchObject({ action: "restore", restoredFrom: first!.id });

    // Restoring what the link already is changes nothing.
    const again = await call(`${API}/links/sh.example/guide/history/${first!.id}/restore`, { method: "POST", headers: bearer });
    expect(again.status).toBe(409);
  });

  it("refuses versions of other links and unknown ids", async () => {
    await create("guide");
    await create("other");
    const [otherV] = await history("other");
    expect((await call(`${API}/links/sh.example/guide/history/${otherV!.id}/restore`, { method: "POST", headers: bearer })).status).toBe(404);
    expect((await call(`${API}/links/sh.example/guide/history/999999/restore`, { method: "POST", headers: bearer })).status).toBe(404);
  });
});

describe("deleted links", () => {
  it("can be brought back with their settings and creation date", async () => {
    await create("guide", { notes: "keep me" });
    const createdAt = (await env.DB.prepare("SELECT created_at FROM links WHERE slug = 'guide'").first<{ created_at: number }>())!.created_at;
    await call(`${API}/links/sh.example/guide`, { method: "DELETE", headers: bearer });
    expect(await kv("guide")).toBeNull();
    const list = await deleted();
    expect(list).toMatchObject([{ domain: "sh.example", slug: "guide", target: "https://example.com/one", title: "First", actor: expect.stringMatching(/^api-token/) }]);

    const res = await call(`${API}/deleted/sh.example/guide/restore`, { method: "POST", headers: bearer });
    expect(res.status).toBe(201);
    expect(((await res.json()) as { link: LinkDTO }).link).toMatchObject({ notes: "keep me", tags: ["a"], createdAt });
    expect((await kv("guide"))?.u).toBe("https://example.com/one");
    expect(await deleted()).toEqual([]);
    expect((await history("guide")).map((v) => v.action)).toEqual(["restore", "delete", "create"]);
    expect((await call(`${API}/deleted/sh.example/guide/restore`, { method: "POST", headers: bearer })).status).toBe(409);
  });

  it("aren't listed once the slug is used again", async () => {
    await create("guide");
    await call(`${API}/links/sh.example/guide`, { method: "DELETE", headers: bearer });
    await create("guide", { target: "https://example.com/new" });
    expect(await deleted()).toEqual([]);
    expect((await call(`${API}/deleted/sh.example/guide/restore`, { method: "POST", headers: bearer })).status).toBe(409);
  });
});

/** A link deleted `at`, as the history keeps it, without going through the API. */
const deletedStmt = (slug: string, at: number) =>
  env.DB.prepare("INSERT INTO link_versions (domain, slug, at, action, actor, snapshot) VALUES ('sh.example', ?1, ?2, 'delete', 'api-token', ?3)").bind(
    slug,
    at,
    JSON.stringify({ target: `https://example.com/${slug}`, active: 1, expires_at: null, utm: 0, utm_template: null, pass_query: 0, title: null, tags: "", notes: "", broken: 0, replacement: null, source: "native", imported_clicks: null, created_at: at - 10 }),
  );

describe("more deleted links than one page", () => {
  const total = DELETED_PAGE + 5;
  const slugs = Array.from({ length: total }, (_, i) => `gone-${String(i).padStart(3, "0")}`);
  const page = async (query = "") => (await (await call(`${API}/deleted${query}`, { headers: bearer })).json()) as DeletedLinksDTO;

  beforeEach(async () => {
    const at = nowSec() - 3600;
    await env.DB.batch(slugs.map((s, i) => deletedStmt(s, at + i)));
  });

  it("lists them all, a page at a time, newest first", async () => {
    const first = await page();
    expect(first.links).toHaveLength(DELETED_PAGE);
    expect(first.links[0]!.slug).toBe(slugs.at(-1));
    expect(first.next).not.toBeNull();
    const second = await page(`?before=${first.next}`);
    expect(second.links.map((l) => l.slug)).toEqual(slugs.slice(0, 5).reverse());
    expect(second.next).toBeNull();
    expect(new Set([...first.links, ...second.links].map((l) => l.slug)).size).toBe(total);
    expect((await call(`${API}/deleted?before=x`, { headers: bearer })).status).toBe(400);
  });

  it("brings back the oldest one, whatever was deleted after it", async () => {
    const res = await call(`${API}/deleted/sh.example/${slugs[0]}/restore`, { method: "POST", headers: bearer });
    expect(res.status).toBe(201);
    expect(await kv(slugs[0]!)).toMatchObject({ u: `https://example.com/${slugs[0]}`, a: 1 });
  });
});

describe("retention", () => {
  const DAY = 86400;
  const policy = (p: HistoryPolicy) => env.DB.prepare("INSERT INTO settings (key, value) VALUES ('history_policy', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value").bind(JSON.stringify(p)).run();
  const age = (days: number) => env.DB.prepare("UPDATE link_versions SET at = ?").bind(nowSec() - days * DAY).run();
  const counts = async () => (await env.DB.prepare("SELECT slug, COUNT(*) AS n FROM link_versions GROUP BY slug ORDER BY slug").all()).results;

  /** "guide" with two versions, and "gone", created and deleted. */
  async function both() {
    await create("guide");
    await patch("guide", { title: "Second" });
    await create("gone");
    await call(`${API}/links/sh.example/gone`, { method: "DELETE", headers: bearer });
  }

  it("drops old versions but keeps each link's latest, and forgets long-deleted links", async () => {
    await both();
    await age(366);
    await pruneHistory(env.DB);
    expect((await history("guide")).map((v) => v.action)).toEqual(["update"]);
    expect(await history("gone")).toEqual([]);
  });

  it("uses 90 days for deleted links and a year for versions until someone chooses", async () => {
    await both();
    await age(91);
    expect(await deleted()).toEqual([]);
    await pruneHistory(env.DB);
    expect(await counts()).toEqual([{ slug: "guide", n: 2 }]);
  });

  it("keeps everything when both are set to forever", async () => {
    await both();
    await policy({ deletedDays: null, versionDays: null });
    await age(5000);
    await pruneHistory(env.DB);
    expect(await counts()).toEqual([
      { slug: "gone", n: 2 },
      { slug: "guide", n: 2 },
    ]);
    expect((await deleted()).map((d) => d.slug)).toEqual(["gone"]);
    expect((await call(`${API}/deleted/sh.example/gone/restore`, { method: "POST", headers: bearer })).status).toBe(201);
  });

  it("follows each choice on its own", async () => {
    await both();
    await policy({ deletedDays: 30, versionDays: null });
    await age(31);
    await pruneHistory(env.DB);
    expect(await counts()).toEqual([{ slug: "guide", n: 2 }]);
  });

  it("deletes nothing while the saved choice can't be read", async () => {
    await both();
    await env.DB.prepare("INSERT INTO settings (key, value) VALUES ('history_policy', '{broken')").run();
    await age(5000);
    await pruneHistory(env.DB);
    expect((await counts()).map((r) => r.n)).toEqual([2, 2]);
    expect(parseHistoryPolicy(null)).toEqual(DEFAULT_HISTORY_POLICY);
    for (const raw of ["null", "5", "{}", '{"deletedDays":0,"versionDays":-1}', '{"deletedDays":"90"}']) expect(parseHistoryPolicy(raw), raw).toEqual({ deletedDays: null, versionDays: null });
  });

  it("is chosen by admins in the admin, and everyone is told how long they have", async () => {
    const choice: HistoryPolicy = { deletedDays: 180, versionDays: null };
    await addUser("manager@example.com", "manager", ["settings.manage", "links.delete"]);
    expect((await adminCall("manager@example.com", "/settings/history", { method: "PUT", body: choice })).status).toBe(403);
    expect((await call(`${API}/settings/history`, { ...json(choice), method: "PUT" })).status).toBe(403);

    expect((await adminCall("", "/settings/history", { method: "PUT", body: { deletedDays: 7, versionDays: null } })).status).toBe(400);
    expect((await adminCall("", "/settings/history", { method: "PUT", body: { deletedDays: 180 } })).status).toBe(400);
    expect(await (await adminCall("", "/settings/history", { method: "PUT", body: choice })).json()).toEqual({ history: choice });
    expect(((await (await adminCall("", "/settings")).json()) as SettingsDTO).history).toEqual(choice);
    expect(((await (await adminCall("manager@example.com", "/me")).json()) as MeDTO).workspace.deletedDays).toBe(180);
    expect(((await (await call(`${API}/deleted`, { headers: bearer })).json()) as DeletedLinksDTO).keepDays).toBe(180);
  });

  it("says the time in words", () => {
    expect([30, 365, 730].map(daysText)).toEqual(["30 days", "1 year", "2 years"]);
    expect([restorableFor(90), restorableFor(null)]).toEqual(["for 90 days", "at any time"]);
  });
});
