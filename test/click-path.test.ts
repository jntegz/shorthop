import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../src/worker/index";
import { accessCookie } from "../src/worker/link-password";
import { resetGeneratedSecretsCache, withGeneratedSecrets } from "../src/worker/secrets";
import { resetSiteCaches } from "../src/worker/web/sites";
import { API, call, captureClicks, json, ORIGIN, putLink, resetData } from "./helpers";

beforeEach(resetData);

const CHROME = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36";
const get = (path: string, headers: Record<string, string> = {}) => new Request(`${ORIGIN}${path}`, { headers: { "User-Agent": CHROME, ...headers } });
const create = (body: Record<string, unknown>) => call(`${API}/links`, json(body));

describe("near-miss slugs", () => {
  beforeEach(async () => {
    expect((await create({ slug: "Talk26", target: "https://example.com/talk" })).status).toBe(201);
    expect((await create({ slug: "guide", target: "https://example.com/guide" })).status).toBe(201);
  });

  it("sends a slug that differs only by case to the link's own address, keeping the query", async () => {
    const { points, CLICKS } = captureClicks();
    const res = await call(get("/talk26?s=nl&x=1"), undefined, { CLICKS });
    expect(res.status).toBe(302);
    expect(res.headers.get("Location")).toBe(`${ORIGIN}/Talk26?s=nl&x=1`);
    expect((await call(get("/GUIDE"), undefined, { CLICKS })).headers.get("Location")).toBe(`${ORIGIN}/guide`);
    // Nothing is recorded for the recovery itself: the link's own address counts the click.
    expect(points).toEqual([]);
    expect((await call(get("/Talk26?s=nl"), undefined, { CLICKS })).headers.get("Location")).toBe("https://example.com/talk");
    expect(points.map((p) => [p.indexes?.[0], p.blobs?.[0]])).toEqual([["Talk26", "click"]]);
  });

  it("drops the punctuation a pasted link picks up", async () => {
    for (const path of ["/guide.", "/guide)", "/guide%22", "/guide).", "/guide,", "/guide!", "/guide%5D", "/guide'"]) {
      const res = await call(get(path));
      expect(res.status, path).toBe(302);
      expect(res.headers.get("Location"), path).toBe(`${ORIGIN}/guide`);
    }
    // Both at once: punctuation and case.
    expect((await call(get("/TALK26)."))).headers.get("Location")).toBe(`${ORIGIN}/Talk26`);
  });

  it("chooses neither when two links differ only by case, and logs the miss as before", async () => {
    expect((await create({ slug: "Guide", target: "https://example.com/other" })).status).toBe(201);
    const { points, CLICKS } = captureClicks();
    const res = await call(get("/GUIDE"), undefined, { CLICKS });
    expect(res.status).toBe(404);
    expect(points.map((p) => [p.indexes?.[0], p.blobs?.[0]])).toEqual([["GUIDE", "miss"]]);
    // Each of the two still answers at its own address.
    expect((await call(get("/Guide"))).headers.get("Location")).toBe("https://example.com/other");
  });

  it("leaves unknown slugs, scanner paths and other methods alone", async () => {
    const { points, CLICKS } = captureClicks();
    expect((await call(get("/nothing-here"), undefined, { CLICKS })).status).toBe(404);
    expect(points.map((p) => [p.indexes?.[0], p.blobs?.[0]])).toEqual([["nothing-here", "miss"]]);
    // A scanner path is never looked up in D1, even when a link matches apart from case.
    await env.DB.prepare("UPDATE links SET slug = 'WP-Login' WHERE slug = 'Talk26'").run();
    expect((await call(get("/wp-login"))).status).toBe(404);
    expect((await call(new Request(`${ORIGIN}/GUIDE`, { method: "POST" }))).status).toBe(405);
  });

  it("doesn't loop when the database has a link that KV doesn't", async () => {
    await env.LINKS.delete("sh.example/guide");
    expect((await call(get("/guide"))).status).toBe(404);
    expect((await call(get("/guide."))).status).toBe(404);
  });

  it("on a domain with only lower-case slugs, recovers by KV and doesn't ask D1 for each miss", async () => {
    await env.DB.prepare("DELETE FROM links WHERE slug = 'Talk26'").run();
    await env.LINKS.delete("sh.example/Talk26");
    const asked: string[] = [];
    const DB = new Proxy(env.DB, {
      get(target, key) {
        if (key === "prepare")
          return (sql: string) => {
            asked.push(sql);
            return target.prepare(sql);
          };
        const value = Reflect.get(target, key) as unknown;
        return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
      },
    });
    expect((await call(get("/GUIDE"), undefined, { DB })).headers.get("Location")).toBe(`${ORIGIN}/guide`);
    for (const path of ["/nothing-here", "/abc123", "/Nothing"]) expect((await call(get(path), undefined, { DB })).status, path).toBe(404);
    // One read for the domain, cached; no lookup per miss.
    expect(asked.filter((sql) => sql.includes("FROM links"))).toEqual([expect.stringContaining("links_mixed_case")]);
  });

  it("finds the match through the index, not a scan", async () => {
    const { results } = await env.DB.prepare("EXPLAIN QUERY PLAN SELECT slug FROM links WHERE domain = ?1 AND slug = ?2 COLLATE NOCASE LIMIT 2").bind("sh.example", "guide").all<{ detail: string }>();
    expect(results.map((r) => r.detail).join(" ")).toMatch(/SEARCH links USING (COVERING )?INDEX links_slug_nocase/);
  });
});

describe("{source} in UTM templates", () => {
  it("uses the referrer, like the recorded click", async () => {
    await putLink("utm", { u: "https://example.com/a", utm: 1, t: "utm_source={source}&utm_campaign={slug}" });
    const { points, CLICKS } = captureClicks();
    const res = await call(get("/utm", { Referer: "https://www.linkedin.com/feed/" }), undefined, { CLICKS });
    const source = new URL(res.headers.get("Location")!).searchParams.get("utm_source");
    expect(source).toBe("li");
    expect(points[0]?.blobs?.[11]).toBe(source);
    expect((await call(get("/utm"))).headers.get("Location")).toBe("https://example.com/a?utm_source=direct&utm_campaign=utm");
    // The shortener's own pages are not a source.
    expect((await call(get("/utm", { Referer: `${ORIGIN}/me` }))).headers.get("Location")).toContain("utm_source=direct");
  });
});

describe("malformed KV records", () => {
  it("falls back to the plain destination when routing rules are malformed", async () => {
    for (const ro of [[{}], [null], ["x"], [{ id: "r", devices: [], countries: [], countryMode: "in", variants: [{ id: "v", weight: 100 }] }], [{ id: "r", devices: [], countries: [], countryMode: "in", variants: "x" }]]) {
      await putLink("routed", { u: "https://example.com/plain", ro: ro as never });
      const res = await call(get("/routed"));
      expect(res.status, JSON.stringify(ro)).toBe(302);
      expect(res.headers.get("Location")).toBe("https://example.com/plain");
    }
  });

  it("falls back to the plain destination when a bio page is malformed, counting one click", async () => {
    for (const bio of ["x", {}, { name: "A", blocks: [null] }, { name: "A", blocks: "x" }]) {
      await putLink("me", { u: "https://example.com/plain", bio: bio as never });
      const { points, CLICKS } = captureClicks();
      const res = await call(get("/me"), undefined, { CLICKS });
      expect(res.status, JSON.stringify(bio)).toBe(302);
      expect(res.headers.get("Location")).toBe("https://example.com/plain");
      expect(points.length).toBe(1);
    }
  });
});

describe("bio page caching", () => {
  const bio = { name: "Ada Example", text: "", theme: "auto", accent: "#6554c0", avatarKey: null, blocks: [{ label: "Website", url: "https://example.com/" }] };
  const submit = (password: string) =>
    call(new Request(`${ORIGIN}/me`, { method: "POST", headers: { "User-Agent": CHROME, "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ password }) }));

  it("lets browsers cache an open page briefly", async () => {
    expect((await create({ slug: "me", target: "https://example.com/", bio })).status).toBe(201);
    const page = await call(get("/me"));
    expect(page.headers.get("Cache-Control")).toBe("public, max-age=60");
    expect(page.headers.get("X-Robots-Tag")).toBe("all");
  });

  it("never lets a password-protected page be stored", async () => {
    expect((await create({ slug: "me", target: "https://example.com/", bio, password: "open sesame" })).status).toBe(201);
    const cookie = (await submit("open sesame")).headers.get("Set-Cookie")!.split(";")[0]!;
    const page = await call(get("/me", { Cookie: cookie }));
    expect(await page.text()).toContain("Ada Example");
    expect(page.headers.get("Cache-Control")).toBe("private, no-store");
    expect(page.headers.get("X-Robots-Tag")).toBe("noindex");
  });

  it("never lets a click-limited page be stored", async () => {
    expect((await create({ slug: "me", target: "https://example.com/", bio, maxClicks: 1 })).status).toBe(201);
    const page = await call(get("/me"));
    expect(page.status).toBe(200);
    expect(page.headers.get("Cache-Control")).toBe("private, no-store");
    expect((await call(get("/me"))).status).toBe(410);
  });
});

describe("destinations without a scheme", () => {
  it("saves example.com/page as https://example.com/page", async () => {
    const res = await create({ slug: "bare", target: "example.com/page" });
    expect(res.status).toBe(201);
    expect(((await res.json()) as { link: { target: string } }).link.target).toBe("https://example.com/page");
    expect((await call(get("/bare"))).headers.get("Location")).toBe("https://example.com/page");
    const bad = await create({ slug: "bad", target: "mailto:me@example.com" });
    expect(bad.status).toBe(400);
    expect(JSON.stringify(await bad.json())).toContain("Destination must start with https://.");
  });
});

describe("a click doesn't wait for the database", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    resetSiteCaches();
    resetGeneratedSecretsCache();
  });

  /** D1 that answers nothing until `release`, then fails. */
  function hanging() {
    let release = () => {};
    const never = new Promise<never>((_, reject) => (release = () => reject(new Error("D1 is down"))));
    never.catch(() => undefined);
    const stmt: Record<string, unknown> = { all: () => never, first: () => never, run: () => never };
    stmt.bind = () => stmt;
    return { DB: { prepare: () => stmt, batch: () => never } as unknown as D1Database, release: () => release() };
  }

  /** The answer to a click while D1 hangs, and how long it took. */
  async function clickWhileHanging() {
    const { DB, release } = hanging();
    const started = performance.now();
    // What runs after the answer needs D1 to end, one way or the other.
    const timer = setTimeout(release, 1500);
    const res = await worker.fetch(get("/promo") as Parameters<typeof worker.fetch>[0], { ...env, DB, CLICKS: captureClicks().CLICKS } as Env, { waitUntil: (p: Promise<unknown>) => void p.catch(() => undefined), passThroughOnException() {} } as unknown as ExecutionContext);
    const ms = performance.now() - started;
    clearTimeout(timer);
    release();
    return { res, ms };
  }

  const tagged = (res: Response) => new URL(res.headers.get("Location")!).searchParams.has("sh_c");

  beforeEach(async () => {
    expect((await call(`${API}/sites`, json({ name: "Shop", domains: ["example.com"] }))).status).toBe(201);
    await putLink("promo", { u: "https://example.com/offer" });
    resetSiteCaches();
  });

  it("uses the websites it knows, however old, and reads them again afterwards", async () => {
    expect(tagged(await call(get("/promo")))).toBe(true);
    const real = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => real + 3600_000);
    const { res, ms } = await clickWhileHanging();
    expect(res.status).toBe(302);
    expect(tagged(res)).toBe(true);
    expect(ms).toBeLessThan(400);
  });

  it("doesn't act on a list from hours ago when D1 answers", async () => {
    expect(tagged(await call(get("/promo")))).toBe(true);
    // Changed by another isolate, so this one's list isn't reset.
    await env.DB.prepare("UPDATE sites SET tag_links = 0").run();
    const real = Date.now();
    const clock = vi.spyOn(Date, "now").mockImplementation(() => real + 90_000);
    // A little old: used once more, and read again behind the answer.
    expect(tagged(await call(get("/promo")))).toBe(true);
    await env.DB.prepare("UPDATE sites SET tag_links = 1").run();
    clock.mockImplementation(() => real + 3600_000);
    expect(tagged(await call(get("/promo")))).toBe(true);
    await env.DB.prepare("UPDATE sites SET tag_links = 0").run();
    clock.mockImplementation(() => real + 2 * 3600_000);
    expect(tagged(await call(get("/promo")))).toBe(false);
  });

  it("goes on without them when it knows none, and has them again once D1 answers", async () => {
    const { res, ms } = await clickWhileHanging();
    expect(res.status).toBe(302);
    expect(res.headers.get("Location")).toBe("https://example.com/offer");
    expect(ms).toBeLessThan(1400);
    // The next click doesn't wait at all: D1 is tried again in the background.
    const next = await clickWhileHanging();
    expect(next.res.status).toBe(302);
    expect(next.ms).toBeLessThan(400);
    const real = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => real + 10_000);
    await call(get("/promo"));
    expect(tagged(await call(get("/promo")))).toBe(true);
  });

  it("sees a website added or changed here at once", async () => {
    expect(tagged(await call(get("/promo")))).toBe(true);
    const { results } = await env.DB.prepare("SELECT id FROM sites").all<{ id: string }>();
    expect((await call(`${API}/sites/${results[0]!.id}`, { ...json({ tagLinks: false }), method: "PATCH" })).status).toBe(200);
    expect(tagged(await call(get("/promo")))).toBe(false);
  });

  it("reads generated secrets without writing, and goes on without them while D1 is down", async () => {
    const bare = { ...env, SESSION_SECRET: "", VISITOR_SALT: "" } as Env;
    resetGeneratedSecretsCache();
    const first = await withGeneratedSecrets(bare);
    expect(first.SESSION_SECRET).toMatch(/^[\w-]{40,}$/);
    resetGeneratedSecretsCache();
    const batch = vi.spyOn(env.DB, "batch");
    expect((await withGeneratedSecrets(bare)).SESSION_SECRET).toBe(first.SESSION_SECRET);
    expect(batch).not.toHaveBeenCalled();

    resetGeneratedSecretsCache();
    const { DB, release } = hanging();
    const brief = { waitUntil: () => undefined };
    expect((await withGeneratedSecrets({ ...bare, DB }, brief)).SESSION_SECRET).toBe("");
    const started = performance.now();
    expect((await withGeneratedSecrets({ ...bare, DB }, brief)).SESSION_SECRET).toBe("");
    expect(performance.now() - started).toBeLessThan(400);
    // Only clicks go on without them: the rest reads them at once.
    expect((await withGeneratedSecrets(bare)).SESSION_SECRET).toBe(first.SESSION_SECRET);
    resetGeneratedSecretsCache();
    release();
    // Read again a little later.
    const real = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => real + 10_000);
    expect((await withGeneratedSecrets(bare)).SESSION_SECRET).toBe(first.SESSION_SECRET);
  });

  /** An install from the Deploy to Cloudflare button whose first answer from D1 takes `ms`. */
  function lateSecrets(ms: number) {
    resetGeneratedSecretsCache();
    let first = true;
    const prepare = (sql: string) => {
      const stmt = env.DB.prepare(sql);
      if (!first) return stmt;
      first = false;
      return { bind: (...v: unknown[]) => ({ all: async () => (await new Promise((r) => setTimeout(r, ms)), stmt.bind(...v).all()) }) };
    };
    const behind: Promise<unknown>[] = [];
    const ctx = { waitUntil: (p: Promise<unknown>) => void behind.push(p.catch(() => undefined)), passThroughOnException() {} } as unknown as ExecutionContext;
    const bare = { ...env, SESSION_SECRET: "", VISITOR_SALT: "", DB: { prepare, batch: (s: D1PreparedStatement[]) => env.DB.batch(s) } as unknown as D1Database, CLICKS: captureClicks().CLICKS } as Env;
    const open = (path: string, headers?: Record<string, string>) => worker.fetch(get(path, headers) as Parameters<typeof worker.fetch>[0], bare, ctx);
    return { open, behind };
  }

  it("lets a click go on without late secrets, and has them for the next one", async () => {
    await withGeneratedSecrets({ ...env, SESSION_SECRET: "", VISITOR_SALT: "" } as Env);
    const { open, behind } = lateSecrets(1300);
    const started = performance.now();
    const res = await open("/promo");
    expect(performance.now() - started).toBeLessThan(1250);
    expect(res.headers.get("Location")).toBe("https://example.com/offer");
    while (behind.length) await behind.pop();
    expect(tagged(await open("/promo"))).toBe(true);
  });

  it("shows public images without waiting for late secrets", async () => {
    for (const path of ["/_p/promo.gif", "/_404"]) {
      const started = performance.now();
      const res = await lateSecrets(1600).open(path);
      await res.arrayBuffer();
      expect(performance.now() - started, path).toBeLessThan(1500);
    }
  });

  it("waits for late secrets where nothing works without them", async () => {
    await putLink("locked", { u: "https://example.com/secret", pw: "pbkdf2$1$x$y" });
    // A protected link asks for its password instead of saying it is unavailable.
    expect((await lateSecrets(1100).open("/locked")).status).toBe(200);
    // Unlocked, it still brings the visit's reference to a tracked website.
    await putLink("doc", { u: "https://example.com/doc", pw: "pbkdf2$1$x$y" });
    const secret = (await withGeneratedSecrets({ ...env, SESSION_SECRET: "", VISITOR_SALT: "" } as Env)).SESSION_SECRET;
    const cookie = (await accessCookie({ ...env, SESSION_SECRET: secret } as Env, new URL(ORIGIN).hostname, "doc", "pbkdf2$1$x$y")).split(";")[0]!;
    resetSiteCaches();
    const unlocked = await lateSecrets(1100).open("/doc", { Cookie: cookie });
    expect(unlocked.status).toBe(302);
    expect(tagged(unlocked)).toBe(true);
    // The admin's sign-in page too.
    expect((await lateSecrets(1100).open("/_admin/login")).status).not.toBe(503);
  });
});
