// Static redirect files (GET /export/redirects): only links a plain server can
// serve, the rest counted in the header, and destinations a server can't misread.

import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { renderRedirects, safeLocation, staticRedirects } from "../src/worker/redirect-export";
import { API, bearer, call, json, resetData } from "./helpers";

beforeEach(resetData);

const create = async (slug: string, target: string, extra: Record<string, unknown> = {}) => {
  const res = await call(`${API}/links`, json({ slug, target, ...extra }));
  expect(res.status, slug).toBe(201);
};
const set = (slug: string, sql: string, ...binds: unknown[]) =>
  env.DB.prepare(`UPDATE links SET ${sql} WHERE domain = 'sh.example' AND slug = ?${binds.length + 1}`)
    .bind(...binds, slug)
    .run();
const exported = async (format: string, query = "") => {
  const res = await call(`${API}/export/redirects?format=${format}${query}`, { headers: bearer });
  expect(res.status).toBe(200);
  return { res, text: await res.text() };
};

/** A link of every kind a static file can't serve, and two it can. */
async function mixedLinks() {
  await create("plain", "https://example.com/a");
  await create("tagged", "https://example.com/b?x=1#top", { utm: true });
  await create("off", "https://example.com/off");
  await set("off", "active = 0");
  await create("old", "https://example.com/old");
  await set("old", "expires_at = 1");
  await create("gone", "https://example.com/gone");
  await set("gone", "broken = 1");
  await create("risky", "https://example.com/risky");
  await set("risky", "unsafe = 1");
  await create("secret", "https://example.com/secret");
  await set("secret", "password_hash = 'x'");
  await create("file", "https://example.com/file");
  await set("file", "file = '{}'");
  await create("split", "https://example.com/split");
  await set("split", "routing = '{}'");
  await create("capped", "https://example.com/capped");
  await set("capped", "max_clicks = 5");
}

describe("static redirect export", () => {
  it("writes only plain links as nginx rules, and counts what it left out", async () => {
    await mixedLinks();
    await set("plain", "expires_at = ?1, pass_query = 1", Math.floor(Date.now() / 1000) + 86_400);
    const { res, text } = await exported("nginx");
    expect(res.headers.get("Content-Type")).toContain("text/plain");
    expect(res.headers.get("Content-Disposition")).toMatch(/filename="redirects-\d{4}-\d{2}-\d{2}\.nginx\.conf"/);

    expect(text).toContain(`location = "/plain" { return 302 "https://example.com/a"; }`);
    // UTM tags as for a click without a source tag, before the fragment.
    expect(text).toContain(`location = "/tagged" { return 302 "https://example.com/b?x=1&utm_source=sh.example&utm_medium=shortlink&utm_campaign=tagged#top"; }`);
    const rules = text.split("\n").filter((l) => l.startsWith("location"));
    expect(rules).toHaveLength(2);
    for (const slug of ["off", "old", "gone", "risky", "secret", "file", "split", "capped"]) expect(text).not.toContain(`"/${slug}"`);

    expect(text).toContain("# Short links exported from");
    expect(text).toContain("2 redirects, each a 302");
    for (const line of [
      "1 link turned off",
      "1 link expired",
      "1 link marked as no longer working",
      "1 link flagged as unsafe",
      "1 link with a password",
      "1 link opening an uploaded file",
      "1 link with smart routing",
      "1 link with a visit limit",
      "1 link has an end date",
      "1 link passes extra ?parameters on to the destination; these rules drop them",
      "inside that domain's server { } block",
    ])
      expect(text, line).toContain(line);
    expect(text).toContain("# sh.example: 2 links");
  });

  it("writes Apache, Caddy and _redirects rules", async () => {
    await create("plain", "https://example.com/a");
    // An imported slug may have a dot, which a regex reads as any character.
    await create("v12", "https://example.com/v");
    await set("v12", "slug = 'v1.2'");

    const apache = (await exported("apache")).text;
    expect(apache).toContain(`# sh.example: 2 links\nRewriteEngine On\nRewriteRule "^/?plain$" "https://example.com/a" [R=302,L,NE,QSD]\n`);
    expect(apache).toContain(`RewriteRule "^/?v1\\.2$" "https://example.com/v" [R=302,L,NE,QSD]`);
    expect(apache).toContain("they need mod_rewrite");

    const caddy = await exported("caddy");
    expect(caddy.text).toContain(`sh.example {\n\tredir "/plain" "https://example.com/a" 302\n\tredir "/v1.2" "https://example.com/v" 302\n}`);
    expect(caddy.res.headers.get("Content-Disposition")).toMatch(/filename="Caddyfile-redirects-/);

    const netlify = await exported("netlify");
    expect(netlify.text).toContain("/plain  https://example.com/a  302\n");
    expect(netlify.res.headers.get("Content-Disposition")).toContain('filename="_redirects"');
    expect(netlify.text).toContain("Netlify passes a short link's ?parameters on");
    // Every line a server reads is a comment, a blank or a rule.
    for (const line of netlify.text.split("\n")) expect(line === "" || line.startsWith("#") || line.startsWith("/"), line).toBe(true);
  });

  it("refuses a format it doesn't know, and narrows to one domain", async () => {
    await create("plain", "https://example.com/a");
    expect((await call(`${API}/export/redirects?format=iis`, { headers: bearer })).status).toBe(400);
    expect((await call(`${API}/export/redirects`, { headers: bearer })).status).toBe(400);
    const other = (await exported("nginx", "&domain=other.example")).text;
    expect(other).toContain("0 redirects");
    expect(other).not.toContain("/plain");
  });

  it("encodes what a server would read as a variable, a quote or the end of a rule", () => {
    expect(safeLocation(`https://example.com/a$host"b\\c d{e}'f\`g<h>`)).toBe("https://example.com/a%24host%22b%5Cc%20d%7Be%7D%27f%60g%3Ch%3E");
    expect(safeLocation("https://example.com/ok?a=1&b=%20")).toBe("https://example.com/ok?a=1&b=%20");
    // mod_rewrite would read %2 and $1 as back-references.
    const one = staticRedirects([{ domain: "sh.example", slug: "x", target: "https://example.com/a%20b?q=$1", active: 1, expires_at: null, utm: 0, utm_template: null, pass_query: 0, broken: 0, routing: null, password_hash: null, max_clicks: null } as never], "", 1000);
    expect(renderRedirects("apache", one, "sh.example", "2026-12-11T00:00:00Z")).toContain(`"https://example.com/a\\%20b?q=\\%241"`);
    expect(renderRedirects("nginx", one, "sh.example", "2026-12-11T00:00:00Z")).toContain(`return 302 "https://example.com/a%20b?q=%241";`);
  });

  it("warns about slugs that differ only in letter case, and a backup in use", () => {
    const row = (slug: string, extra: Record<string, unknown> = {}) =>
      ({ domain: "sh.example", slug, target: `https://example.com/${slug}`, active: 1, expires_at: null, utm: 0, utm_template: null, pass_query: 0, broken: 0, routing: null, password_hash: null, max_clicks: null, ...extra }) as never;
    const links = staticRedirects([row("Promo"), row("promo", { backup_on: 1 }), row("other")], "", 1000);
    const caddy = renderRedirects("caddy", links, "sh.example", "2026-12-11T00:00:00Z");
    expect(caddy).toContain("2 slugs differ from another only in letter case");
    expect(caddy).toContain("1 link sends visitors to a backup destination right now");
    expect(renderRedirects("nginx", links, "sh.example", "2026-12-11T00:00:00Z")).not.toContain("letter case");
  });
});
