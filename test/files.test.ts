import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanFileName, fileSize, fileType, GB, opensInBrowser, type LinkFile } from "../src/shared/files";
import { targetAfterSwitch, warnsVisitors } from "../src/shared/link-type";
import type { FilesDTO, ImportResult, LinkDTO, SystemHealthDTO, VersionDTO } from "../src/shared/types";
import { contentDisposition, parseRange } from "../src/worker/file-response";
import { purgeDomain } from "../src/worker/domain-purge";
import { fileLocation, freeFiles, pruneFiles } from "../src/worker/files";
import { pruneHistory } from "../src/worker/history";
import { nowSec } from "../src/worker/db";
import worker from "../src/worker/index";
import { API, API_TOKEN, bearer, call, captureClicks, json, ORIGIN, resetData } from "./helpers";
import { addKey, addUser, adminCall } from "./people";

const PERSON = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36";
const LINKEDIN = "LinkedInBot/1.0 (compatible; Mozilla/5.0; Apache-HttpClient +http://www.linkedin.com)";
const PDF = new TextEncoder().encode("%PDF-1.7 the pitch deck, forty-four bytes long");

beforeEach(async () => {
  await resetData();
  const { objects } = await env.FILES!.list();
  if (objects.length) await env.FILES!.delete(objects.map((o) => o.key));
});

afterEach(() => vi.restoreAllMocks());

const post = (name: string, bytes: Uint8Array = PDF, headers: Record<string, string> = {}, extra: Partial<Env> = {}) =>
  call(`${API}/files?name=${encodeURIComponent(name)}`, { method: "POST", headers: { ...bearer, "Content-Length": String(bytes.byteLength), ...headers }, body: bytes }, extra);
const upload = async (name = "deck.pdf", bytes: Uint8Array = PDF) => {
  const res = await post(name, bytes);
  expect(res.status).toBe(201);
  return ((await res.json()) as { file: Omit<LinkFile, "download"> }).file;
};
const create = async (body: Record<string, unknown>) => {
  const res = await call(`${API}/links`, json({ slug: "deck", ...body }));
  expect(res.status, await res.clone().text()).toBe(201);
  return ((await res.json()) as { link: LinkDTO }).link;
};
const patch = (body: unknown, slug = "deck") => call(`${API}/links/sh.example/${slug}`, { ...json(body), method: "PATCH" });
const get = (url: string, headers: Record<string, string> = {}, extra: Partial<Env> = {}, method = "GET") => call(new Request(url, { method, headers: { "User-Agent": PERSON, ...headers } }), undefined, extra);
const click = async (slug = "deck", headers: Record<string, string> = {}) => (await get(`${ORIGIN}/${slug}`, headers)).headers.get("Location")!;
const remove = (slug = "deck") => call(`${API}/links/sh.example/${slug}`, { method: "DELETE", headers: bearer });
const stored = async () => (await env.FILES!.list()).objects.map((o) => o.key);

describe("file names and types", () => {
  it("keeps names safe for a path, a header and a file system", () => {
    expect(cleanFileName("C:\\fakepath\\Pitch deck.pdf")).toBe("Pitch deck.pdf");
    expect(cleanFileName("../../etc/passwd")).toBe("passwd");
    expect(cleanFileName('a\r\nb"c<d>.pdf')).toBe("ab-c-d-.pdf");
    // A right-to-left override would show "invoiceexe.pdf".
    expect(cleanFileName("invoice\u202Efdp.exe")).toBe("invoicefdp.exe");
    expect(cleanFileName("Životopis – Eva.pdf")).toBe("Životopis – Eva.pdf");
    expect(cleanFileName(" .. ")).toBeNull();
    const long = cleanFileName(`${"x".repeat(300)}.docx`)!;
    expect(long).toHaveLength(120);
    expect(long.endsWith(".docx")).toBe(true);
  });

  it("opens only types that can't run anything, by extension", () => {
    for (const n of ["a.pdf", "a.PNG", "a.jpeg", "a.mp4", "a.txt"]) expect(opensInBrowser(fileType(n)), n).toBe(true);
    for (const n of ["a.html", "a.htm", "a.svg", "a.xml", "a.xhtml", "a.js", "a.mhtml", "a.docx", "a.exe", "a", "a.constructor", "a.pdf.html"]) expect(opensInBrowser(fileType(n)), n).toBe(false);
    expect(fileType("a.svg")).toBe("application/octet-stream");
    expect(fileSize(1)).toBe("1 byte");
    expect(fileSize(2.4 * 1024 * 1024)).toBe("2.4 MB");
    expect(fileSize(8 * GB)).toBe("8 GB");
  });

  it("reads one range and ignores what it doesn't understand", () => {
    expect(parseRange("bytes=0-3", 10)).toEqual({ offset: 0, length: 4 });
    expect(parseRange("bytes=4-", 10)).toEqual({ offset: 4, length: 6 });
    expect(parseRange("bytes=-3", 10)).toEqual({ offset: 7, length: 3 });
    expect(parseRange("bytes=-30", 10)).toEqual({ offset: 0, length: 10 });
    expect(parseRange("bytes=5-500", 10)).toEqual({ offset: 5, length: 5 });
    expect(parseRange("bytes=10-", 10)).toBe("unsatisfiable");
    expect(parseRange("bytes=-0", 10)).toBe("unsatisfiable");
    for (const h of [null, "", "bytes=-", "bytes=0-1,3-4", "bytes=5-2", "items=0-1", "bytes=a-b"]) expect(parseRange(h, 10), String(h)).toBeNull();
    expect(contentDisposition("Životopis \"1\".pdf", true)).toBe(`inline; filename="_ivotopis _1_.pdf"; filename*=UTF-8''%C5%BDivotopis%20%221%22.pdf`);
  });
});

describe("link types in the admin", () => {
  it("asks for a destination again when a link goes back to a redirect", () => {
    const main = "https://example.com";
    const empty = { target: "", auto: false };
    const asFile = targetAfterSwitch("file", empty, main);
    expect(asFile).toEqual({ target: main, auto: true });
    expect(targetAfterSwitch("redirect", asFile, main)).toEqual(empty);
    expect(targetAfterSwitch("redirect", targetAfterSwitch("bio", asFile, main), main)).toEqual(empty);
    // What someone typed stays, the main site included.
    for (const target of ["https://example.com/page", main]) {
      const typed = { target, auto: false };
      expect(targetAfterSwitch("redirect", targetAfterSwitch("file", typed, main), main)).toEqual(typed);
    }
    expect(targetAfterSwitch("file", empty, "")).toEqual(empty);
  });

  it("says visitors are warned only where they are", async () => {
    const flagged = { unsafe: "flagged" as const, file: null };
    expect(warnsVisitors(flagged)).toBe(true);
    expect(warnsVisitors({ ...flagged, unsafe: "trusted" })).toBe(false);
    // A flagged backup: only while visitors are sent to it.
    expect(warnsVisitors({ ...flagged, unsafe: "backup", usingBackup: false })).toBe(false);
    expect(warnsVisitors({ ...flagged, unsafe: "backup", usingBackup: true })).toBe(true);
    const { key } = await upload();
    const link = await create({ file: { key } });
    expect(warnsVisitors({ ...link, unsafe: "flagged" })).toBe(false);
    // As the redirect does it.
    await env.DB.prepare("UPDATE links SET unsafe = 1").run();
    await patch({ title: "published again" });
    expect((await env.LINKS.get<{ w?: 1 }>("sh.example/deck", "json"))!.w).toBe(1);
    expect((await get(`${ORIGIN}/deck`)).headers.get("Location")).toContain("/_f/deck/");
  });
});

describe("uploading", () => {
  it("stores the bytes in R2 under a random key, with the type its name says", async () => {
    const file = await upload("Pitch deck.pdf");
    expect(file).toEqual({ key: expect.stringMatching(/^[a-z0-9]{24}$/), name: "Pitch deck.pdf", type: "application/pdf", size: PDF.byteLength });
    const object = await env.FILES!.get(`files/${file.key}`);
    expect(new Uint8Array(await object!.arrayBuffer())).toEqual(PDF);
    expect(object!.httpMetadata?.contentType).toBe("application/octet-stream");
  });

  it("refuses an empty, unsized, oversized or nameless upload before storing anything", async () => {
    expect((await post("a.pdf", new Uint8Array())).status).toBe(400);
    expect((await post("a.pdf", PDF, { "Content-Length": String(96 * 1024 * 1024) })).status).toBe(413);
    expect((await call(`${API}/files?name=a.pdf`, { method: "POST", headers: bearer, body: new ReadableStream({ start: (s) => (s.enqueue(PDF), s.close()) }) })).status).toBe(411);
    expect((await post("///")).status).toBe(400);
    expect((await call(`${API}/files`, { method: "POST", headers: { ...bearer, "Content-Length": "3" }, body: "abc" })).status).toBe(400);
    expect(await stored()).toEqual([]);
  });

  it("takes its row back when the body doesn't match its length", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    expect((await post("a.pdf", PDF, { "Content-Length": String(PDF.byteLength + 5) })).status).toBe(502);
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM files").first()).toEqual({ n: 0 });
    expect(await stored()).toEqual([]);
    vi.restoreAllMocks();
  });

  it("keeps counting an upload whose own cleanup failed, until the daily run deletes it", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const real = env.FILES!;
    const FILES = {
      put: async (...a: unknown[]) => {
        await (real.put as (...x: unknown[]) => Promise<unknown>).apply(real, a);
        throw new Error("response lost");
      },
      delete: () => Promise.reject(new Error("R2 is down")),
    } as unknown as R2Bucket;
    expect((await post("a.pdf", PDF, {}, { FILES })).status).toBe(502);
    expect([(await stored()).length, await env.DB.prepare("SELECT COUNT(*) AS n FROM files").first("n")]).toEqual([1, 1]);
    // Nor can a link be saved with it.
    const key = await env.DB.prepare("SELECT key FROM files").first<string>("key");
    expect((await call(`${API}/links`, json({ slug: "deck", file: { key } }))).status).toBe(400);
    expect(await pruneFiles(env)).toBe(1);
    expect([(await stored()).length, await env.DB.prepare("SELECT COUNT(*) AS n FROM files").first("n")]).toEqual([0, 0]);
  });

  it("deletes the bytes of an upload whose row was freed while it was still arriving", async () => {
    const real = env.FILES!;
    for (const freed of ["DELETE FROM files", "UPDATE files SET deleting = 1"]) {
      const FILES = {
        put: async (...a: unknown[]) => {
          const done = await (real.put as (...x: unknown[]) => Promise<unknown>).apply(real, a);
          // "Free up" ran during a slow upload: the row looked unused for over an hour.
          await env.DB.prepare(freed).run();
          return done;
        },
        delete: real.delete.bind(real),
      } as unknown as R2Bucket;
      const res = await post("slow.pdf", PDF, {}, { FILES });
      expect(res.status, freed).toBe(502);
      expect(((await res.json()) as { error: string }).error).toContain("freed");
      expect(await stored(), freed).toEqual([]);
      await env.DB.prepare("DELETE FROM files").run();
    }
  });

  it("keeps all files together under the workspace's limit", async () => {
    await env.DB.prepare("INSERT INTO files (key, name, type, bytes, created_at, created_by, claimed_at) VALUES ('big', 'a', 'b', ?, 1, 'x', unixepoch())").bind(8 * GB - PDF.byteLength).run();
    await upload();
    const over = await post("one-more.pdf");
    expect(over.status).toBe(413);
    expect(((await over.json()) as { error: string }).error).toContain("8 GB");
    expect((await adminCall("", "/files/settings", { method: "PUT", body: { limitGb: 9 } })).status).toBe(200);
    await upload();
  });

  it("needs a permission to make links, and isn't open to the API token's default scope", async () => {
    await addUser("maker@example.com", "user", ["links.create", "api.use"]);
    await addUser("viewer@example.com", "user", ["stats.view", "api.use"]);
    const maker = await addKey("maker@example.com", ["links.create"]);
    const viewer = await addKey("viewer@example.com", ["stats.view"]);
    expect((await post("a.pdf", PDF, maker.auth)).status).toBe(201);
    expect((await post("a.pdf", PDF, viewer.auth)).status).toBe(403);
    expect((await post("a.pdf", PDF, { Authorization: `Bearer ${API_TOKEN}` }, { API_TOKEN_SCOPE: "create" } as unknown as Partial<Env>)).status).toBe(403);
    expect((await call(`${API}/files`, { headers: maker.auth })).status).toBe(403);
    expect((await call(`${API}/files/free`, { method: "POST", headers: maker.auth })).status).toBe(403);
  });

  it("says so when no bucket is bound, and /me hides it", async () => {
    const without = { FILES: undefined } as Partial<Env>;
    expect((await post("a.pdf", PDF, {}, without)).status).toBe(501);
    const me = async (extra: Partial<Env>) => ((await (await call(`${API}/me`, { headers: bearer }, extra)).json()) as { workspace: { filesAvailable: boolean } }).workspace.filesAvailable;
    expect([await me({}), await me(without)]).toEqual([true, false]);
    const { key } = await upload();
    expect((await call(`${API}/links`, json({ slug: "x", file: { key } }), without)).status).toBe(400);
  });
});

describe("a link that serves a file", () => {
  it("needs no destination, counts the click once and sends the browser to a signed address", async () => {
    const { key } = await upload("Pitch deck.pdf");
    const link = await create({ file: { key } });
    expect(link).toMatchObject({ target: "https://example.com/", file: { key, name: "Pitch deck.pdf", type: "application/pdf", size: PDF.byteLength, download: false } });

    const { points, CLICKS } = captureClicks();
    const res = await get(`${ORIGIN}/deck?s=newsletter`, {}, { CLICKS });
    expect(res.status).toBe(302);
    const location = res.headers.get("Location")!;
    expect(location).toMatch(/^https:\/\/sh\.example\/_f\/deck\/[0-9a-z]{6}\.[\w-]{43}\/Pitch%20deck\.pdf$/);
    expect(points).toHaveLength(1);

    const file = await get(location, {}, { CLICKS });
    expect(file.status).toBe(200);
    expect(new Uint8Array(await file.arrayBuffer())).toEqual(PDF);
    expect(Object.fromEntries(file.headers)).toMatchObject({
      "content-type": "application/pdf",
      "content-disposition": `inline; filename="Pitch deck.pdf"; filename*=UTF-8''Pitch%20deck.pdf`,
      "content-length": String(PDF.byteLength),
      "accept-ranges": "bytes",
      "x-content-type-options": "nosniff",
      "x-robots-tag": "noindex",
    });
    // However often a viewer comes back for more.
    const part = await get(location, { Range: "bytes=5-7" }, { CLICKS });
    expect([part.status, part.headers.get("Content-Range"), await part.text()]).toEqual([206, `bytes 5-7/${PDF.byteLength}`, "1.7"]);
    expect((await get(location, { Range: "bytes=900-" })).status).toBe(416);
    expect((await get(location, { "If-None-Match": file.headers.get("ETag")! })).status).toBe(304);
    // A range of some other version of the file would be spliced wrongly.
    expect((await get(location, { Range: "bytes=5-7", "If-Range": '"another"' })).status).toBe(200);
    const head = await get(location, {}, {}, "HEAD");
    expect([head.status, head.headers.get("Content-Length"), await head.text()]).toEqual([200, String(PDF.byteLength), ""]);
    expect(points).toHaveLength(1);
  });

  it("never lets an upload act as a page of the domain", async () => {
    const { key } = await upload("page.html", new TextEncoder().encode("<script>alert(document.domain)</script>"));
    await create({ file: { key, name: "page.pdf" } });
    const res = await get(await click());
    // The name on the link doesn't change what the file was uploaded as.
    expect(res.headers.get("Content-Type")).toBe("application/octet-stream");
    expect(res.headers.get("Content-Disposition")).toMatch(/^attachment;/);
    expect(res.headers.get("Content-Security-Policy")).toBe("default-src 'none'; sandbox");
    // Not even when the link's record claims a type that renders.
    await env.LINKS.put("sh.example/forged", JSON.stringify({ u: "https://example.com/", a: 1, e: null, utm: 0, qp: 0, f: { k: key, n: "x.html", t: "text/html", s: 39 } }));
    const forged = await get(await click("forged"));
    expect(forged.headers.get("Content-Disposition")).toMatch(/^attachment;/);
  });

  it("is saved instead of opened when the link says so", async () => {
    const { key } = await upload();
    await create({ file: { key, download: true } });
    expect((await get(await click())).headers.get("Content-Disposition")).toMatch(/^attachment;/);
  });

  it("keeps a password in front of the file, on the short link and the signed address", async () => {
    const { key } = await upload();
    await create({ file: { key }, password: "open sesame" });
    expect((await get(`${ORIGIN}/deck`)).status).toBe(200);
    const form = await call(
      new Request(`${ORIGIN}/deck`, { method: "POST", headers: { "User-Agent": PERSON, "CF-Connecting-IP": "198.51.100.7", "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ password: "open sesame" }) }),
    );
    const Cookie = form.headers.get("Set-Cookie")!.split(";")[0]!;
    const location = await click("deck", { Cookie });
    const res = await get(location);
    expect([res.status, res.headers.get("Cache-Control")]).toEqual([200, "private, no-store"]);

    // An address made up, or taken from another link, opens nothing.
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const forged = location.replace(/\.[\w-]{43}\//, `.${"A".repeat(43)}/`);
    expect((await get(forged)).status).toBe(503);
    await create({ slug: "other", file: { key: (await upload("other.pdf")).key }, password: "another one" });
    expect((await get(location.replace("/deck/", "/other/"))).status).toBe(503);
    // Half an hour later, or with a new password, it's back to the form.
    const link = (await env.LINKS.get<{ f: { k: string; n: string; t: string; s: number }; pw: string }>("sh.example/deck", "json"))!;
    const at = (age: number) => fileLocation(env, ORIGIN, "sh.example", "deck", link, nowSec() - age);
    expect((await get(await at(25 * 60))).status).toBe(200);
    expect((await get(await at(31 * 60))).headers.get("Location")).toBe(`${ORIGIN}/deck`);
    const old = await at(300);
    await patch({ password: "a new password" });
    expect((await get(old)).headers.get("Location")).toBe(`${ORIGIN}/deck`);
    vi.restoreAllMocks();
  });

  it("uses one click of a limit per visit, however many requests the file takes", async () => {
    const { key } = await upload();
    await create({ file: { key }, maxClicks: 1 });
    const location = await click();
    for (let i = 0; i < 4; i++) expect((await get(location, { Range: `bytes=${i}-${i}` })).status).toBe(206);
    expect((await get(`${ORIGIN}/deck`)).status).toBe(410);
    // Still the same visit, for as long as a talk or a film.
    expect((await get(location)).status).toBe(200);
    const link = (await env.LINKS.get<{ f: { k: string; n: string; t: string; s: number }; mc: number }>("sh.example/deck", "json"))!;
    const at = (age: number) => fileLocation(env, ORIGIN, "sh.example", "deck", link, nowSec() - age);
    expect((await get(await at(3 * 3600), { Range: "bytes=5-" })).status).toBe(206);
    expect((await get(await at(4 * 3600 + 5))).headers.get("Location")).toBe(`${ORIGIN}/deck`);
  });

  it("never counts a reader again: a part asked for too late is refused, not sent back as a new visit", async () => {
    const { key } = await upload("talk.mp4");
    await create({ file: { key }, maxClicks: 3 });
    await create({ slug: "open", file: { key } });
    const { points, CLICKS } = captureClicks();
    await get(`${ORIGIN}/deck`, {}, { CLICKS });
    for (const [slug, hours] of [["deck", 4], ["open", 12]] as const) {
      const link = (await env.LINKS.get<{ f: { k: string; n: string; t: string; s: number } }>(`sh.example/${slug}`, "json"))!;
      const old = await fileLocation(env, ORIGIN, "sh.example", slug, link, nowSec() - hours * 3600 - 5);
      for (let i = 0; i < 5; i++) {
        const res = await get(old, { Range: `bytes=${i}-` }, { CLICKS });
        expect([res.status, res.headers.get("Location")], slug).toEqual([410, null]);
      }
    }
    expect(points).toHaveLength(1);
    expect(((await (await call(`${API}/links/sh.example/deck/cap`, { headers: bearer })).json()) as { count: number }).count).toBe(1);
  });

  it("lets the browser that entered the password read for hours as one visit, and a copied address for half an hour", async () => {
    const { key } = await upload("talk.mp4");
    await create({ file: { key }, password: "open sesame" });
    const form = await call(
      new Request(`${ORIGIN}/deck`, { method: "POST", headers: { "User-Agent": PERSON, "CF-Connecting-IP": "198.51.100.8", "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ password: "open sesame" }) }),
    );
    const cookies = form.headers.getSetCookie();
    // One for the link, one for its file, and neither for anything else on the domain.
    expect(cookies.map((c) => /Path=([^;]+)/.exec(c)![1])).toEqual(["/deck", "/_f/deck"]);
    for (const c of cookies) expect(c).toMatch(/HttpOnly; Secure; SameSite=Lax$/);
    const [onLink, onFile] = cookies.map((c) => c.split(";")[0]!) as [string, string];

    const { points, CLICKS } = captureClicks();
    expect((await get(`${ORIGIN}/deck`, { Cookie: onLink }, { CLICKS })).status).toBe(302);
    const link = (await env.LINKS.get<{ f: { k: string; n: string; t: string; s: number }; pw: string }>("sh.example/deck", "json"))!;
    const at = (age: number) => fileLocation(env, ORIGIN, "sh.example", "deck", link, nowSec() - age);
    for (const age of [31 * 60, 3 * 3600, 11 * 3600]) expect((await get(await at(age), { Cookie: onFile, Range: "bytes=2-" }, { CLICKS })).status).toBe(206);
    expect(points).toHaveLength(1);
    // Elsewhere, and with a cookie that isn't this link's.
    for (const Cookie of ["", "sh_access=9999999999.AAAA"]) {
      expect((await get(await at(29 * 60), { Cookie })).status).toBe(200);
      expect((await get(await at(31 * 60), { Cookie })).headers.get("Location")).toBe(`${ORIGIN}/deck`);
      expect((await get(await at(31 * 60), { Cookie, Range: "bytes=2-" })).status).toBe(410);
    }
    // A link without a file gets the one cookie it always did.
    await call(`${API}/links`, json({ slug: "plain", target: "https://example.com/private", password: "open sesame" }));
    const plain = await call(new Request(`${ORIGIN}/plain`, { method: "POST", headers: { "User-Agent": PERSON, "CF-Connecting-IP": "198.51.100.9", "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ password: "open sesame" }) }));
    expect(plain.headers.getSetCookie()).toHaveLength(1);
  });

  it("uses no clicks on visitors it can't serve", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { key } = await upload();
    await create({ file: { key }, maxClicks: 2 });
    // A Deploy to Cloudflare install whose generated secret can't be read.
    const broken = { SESSION_SECRET: "", DB: { prepare: () => { throw new Error("D1 is down"); }, batch: () => Promise.reject(new Error("D1 is down")) } } as unknown as Partial<Env>;
    for (let i = 0; i < 3; i++) expect((await get(`${ORIGIN}/deck`, {}, broken)).status).toBe(503);

    // Locations that hold different copies of a link just changed: never back and forth between them.
    const now = JSON.parse((await env.LINKS.get("sh.example/deck"))!) as Record<string, unknown>;
    const before = { ...now, f: undefined };
    let n = 0;
    const LINKS = { get: async () => (n++ % 2 === 0 ? now : before) } as unknown as KVNamespace;
    const there = (await get(`${ORIGIN}/deck`, {}, { LINKS })).headers.get("Location")!;
    expect((await get(there, {}, { LINKS })).status).toBe(503);
    // One of the two clicks is left.
    expect((await get(`${ORIGIN}/deck`)).status).toBe(302);
    expect((await get(`${ORIGIN}/deck`)).status).toBe(410);
  });

  it("ends addresses already given out when the link is turned off, changed or deleted", async () => {
    const { key } = await upload();
    await create({ file: { key } });
    const link = (await env.LINKS.get<{ f: { k: string; n: string; t: string; s: number } }>("sh.example/deck", "json"))!;
    const location = await fileLocation(env, ORIGIN, "sh.example", "deck", link, nowSec() - 300);
    const back = async () => (await get(location)).headers.get("Location");
    expect(await back()).toBeNull();
    await patch({ active: false });
    expect(await back()).toBe(`${ORIGIN}/deck`);
    await patch({ active: true, file: { key: (await upload("v2.pdf")).key } });
    expect(await back()).toBe(`${ORIGIN}/deck`);
    await patch({ file: null });
    expect(await back()).toBe(`${ORIGIN}/deck`);
    expect((await get(`${ORIGIN}/deck`)).headers.get("Location")).toBe("https://example.com/");
    await remove();
    expect(await back()).toBe(`${ORIGIN}/deck`);
    // A cut-off address is as good as the short link; one that can't be a link is nothing.
    expect((await get(`${ORIGIN}/_f/deck/`)).status).toBe(302);
    expect((await get(`${ORIGIN}/_f/..%2fx/y/z`)).status).toBe(404);
    expect((await get(location, {}, {}, "POST")).status).toBe(405);
  });

  it("shows link-preview crawlers the owner's preview, and has a fallback when the file or the bucket is gone", async () => {
    const { key } = await upload();
    await create({ file: { key }, target: "https://example.com/deck-moved", preview: { title: "Our deck", description: "", image: null } });
    expect(await (await get(`${ORIGIN}/deck`, { "User-Agent": LINKEDIN })).text()).toContain("Our deck");
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    expect((await get(`${ORIGIN}/deck`, {}, { FILES: undefined } as Partial<Env>)).headers.get("Location")).toBe("https://example.com/deck-moved");
    const health = (await (await adminCall("", "/settings/health", {}, { FILES: undefined } as Partial<Env>)).json()) as SystemHealthDTO;
    expect(health.checks.find((x) => x.id === "files")).toMatchObject({ status: "error", detail: expect.stringContaining("no FILES bucket") });
    const location = await click();
    await env.FILES!.delete(`files/${key}`);
    expect((await get(location)).headers.get("Location")).toBe("https://example.com/deck-moved");
    // A fallback flagged as malware gets the warning here too.
    await env.LINKS.put("sh.example/deck", JSON.stringify({ ...(await env.LINKS.get<object>("sh.example/deck", "json")), w: 1 }));
    const warned = await get(location);
    expect([warned.headers.get("Location"), (await warned.text()).includes("may not be safe")]).toEqual([null, true]);
  });

  it("has no destination to check, even when its fallback is one another link uses", async () => {
    const { key } = await upload();
    await create({ file: { key }, target: "https://example.com/shared", monitor: true });
    await call(`${API}/links`, json({ slug: "plain", target: "https://example.com/shared", monitor: true }));
    const { results } = await env.DB.prepare("SELECT slug FROM link_destinations").all();
    expect(results).toEqual([{ slug: "plain" }]);
    await env.DB.prepare("INSERT INTO target_checks (target, status, checked_at, since, next_at, fails) VALUES ('https://example.com/shared', 'down', 1, 1, 1, 3)").run();
    const check = async (slug: string) => (await (await adminCall("", `/checks/links/sh.example/${slug}`)).json()) as { check: unknown; monitored: boolean; reason: string | null };
    expect(await check("deck")).toMatchObject({ check: null, monitored: false, reason: expect.stringContaining("uploaded file") });
    expect(await check("plain")).toMatchObject({ check: { state: "down" }, monitored: true });
    const { links } = (await (await adminCall("", "/links")).json()) as { links: { slug: string; check: unknown }[] };
    expect(links.find((l) => l.slug === "deck")!.check).toBeNull();
    // Nor does its fallback count as "already shortened".
    const same = (await (await adminCall("", `/links/by-target?url=${encodeURIComponent("https://example.com/shared")}`)).json()) as { links: { slug: string }[] };
    expect(same.links.map((l) => l.slug)).toEqual(["plain"]);
  });

  it("refuses an unknown upload, and a bio page and a file together", async () => {
    expect((await call(`${API}/links`, json({ slug: "a", file: { key: "a".repeat(24) } }))).status).toBe(400);
    expect((await call(`${API}/links`, json({ slug: "a", file: { key: "../../x" } }))).status).toBe(400);
    const { key } = await upload();
    const bio = { name: "Me", bio: "", theme: "light", accent: "#4c3fa0", blocks: [{ type: "link", id: "a", label: "Site", url: "https://example.com/me" }] };
    expect((await call(`${API}/links`, json({ slug: "a", target: "https://example.com/", file: { key }, bio }))).status).toBe(400);
  });

  it("hides the file of a protected link from people who can't edit links, and from their search", async () => {
    const { key } = await upload("salaries.pdf");
    await create({ file: { key }, password: "open sesame" });
    await addUser("viewer@example.com", "user", ["stats.view"]);
    const link = (await (await adminCall("viewer@example.com", "/links/sh.example/deck")).json()) as { link: LinkDTO };
    expect(link.link.file).toBeNull();
    const history = await (await adminCall("viewer@example.com", "/links/sh.example/deck/history")).text();
    expect(history).not.toContain("salaries");
    const found = async (who: string) => ((await (await adminCall(who, "/links?q=salaries")).json()) as { links: unknown[] }).links.length;
    expect([await found("viewer@example.com"), await found("")]).toEqual([0, 1]);
    expect(((await (await adminCall("", "/links?status=file")).json()) as { links: unknown[] }).links).toHaveLength(1);
  });

  it("stays hidden in the history once the link is deleted, and when its slug is used again", async () => {
    await create({ file: { key: (await upload("offer.pdf")).key }, notes: "for ACME only" });
    await patch({ password: "open sesame" });
    await patch({ password: null });
    await patch({ password: "open sesame" });
    await addUser("maker@example.com", "user", ["links.create"]);
    const history = async (who: string) => ((await (await adminCall(who, "/links/sh.example/deck/history")).json()) as { versions: VersionDTO[] }).versions;
    const hidden = async () => {
      const text = JSON.stringify(await history("maker@example.com"));
      for (const secret of ["offer.pdf", "ACME", "example.com/"]) expect(text).not.toContain(secret);
    };
    await hidden();
    await remove();
    await hidden();
    // Someone who can edit links still sees what it was.
    expect(JSON.stringify(await history(""))).toContain("offer.pdf");
    // Its slug on an open link: that one's history is shown, the old one's isn't.
    await call(`${API}/links`, json({ slug: "deck", target: "https://open.example.org/page" }));
    const [now, ...before] = await history("maker@example.com");
    expect(now!.snapshot.target).toBe("https://open.example.org/page");
    expect(before.map((v) => [v.snapshot.target, v.snapshot.file, v.snapshot.notes])).toEqual(before.map(() => ["", null, ""]));
    expect(before.length).toBeGreaterThanOrEqual(5);
  });

  it("can't be put on a link by someone who only knows its key", async () => {
    const theirs = await upload("offer.pdf");
    await create({ file: { key: theirs.key }, password: "open sesame" });
    await addUser("maker@example.com", "user", ["links.create", "api.use"]);
    await addUser("editor@example.com", "user", ["links.create", "links.edit", "api.use"]);
    const maker = await addKey("maker@example.com", ["links.create"]);
    const editor = await addKey("editor@example.com", ["links.create", "links.edit"]);
    const make = (slug: string, key: string, auth: Record<string, string>) => call(`${API}/links`, json({ slug, file: { key } }, auth));
    expect((await make("stolen", theirs.key, maker.auth)).status).toBe(400);
    const own = ((await (await post("mine.pdf", PDF, maker.auth)).json()) as { file: { key: string } }).file;
    expect((await make("mine", own.key, maker.auth)).status).toBe(201);
    // Editors can open every link anyway.
    expect((await make("again", theirs.key, editor.auth)).status).toBe(201);
    // Nor through an import.
    const rows = [{ slug: "imported", target: "https://example.com/", config: { file: { key: theirs.key, name: "x.pdf", type: "application/pdf", size: 1 } } }];
    await call(`${API}/import`, json({ rows }, maker.auth));
    expect(((await (await call(`${API}/links/sh.example/imported`, { headers: bearer })).json()) as { link: LinkDTO }).link.file).toBeNull();
  });

  it("is shown to AI assistants, and replaced by a new destination they set", async () => {
    await create({ file: { key: (await upload()).key } });
    const tool = async (name: string, args: object) =>
      ((await (await call(`${API}/mcp`, json({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }))).json()) as { result: { isError?: boolean; structuredContent: { links?: Record<string, unknown>[]; link?: LinkDTO } } }).result;
    expect((await tool("list_links", {})).structuredContent.links![0]).toMatchObject({ slug: "deck", file: "deck.pdf" });
    // Other changes leave the file.
    expect((await tool("update_link", { domain: "sh.example", slug: "deck", title: "Deck" })).structuredContent.link!.file).not.toBeNull();
    const moved = await tool("update_link", { domain: "sh.example", slug: "deck", url: "https://example.com/new" });
    expect([moved.isError ?? false, moved.structuredContent.link!.file]).toEqual([false, null]);
    expect((await get(`${ORIGIN}/deck`)).headers.get("Location")).toBe("https://example.com/new");
  });

  it("keeps it from a webhook of someone who can't edit links, and its delivery log", async () => {
    const sent: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => (sent.push(String(init?.body)), new Response("ok")));
    await addUser("settings@example.com", "user", ["settings.manage"]);
    const { id } = (await (await adminCall("settings@example.com", "/webhooks", { body: { url: "https://elsewhere.example.net/x", events: ["link.created"] } })).json()) as { id: number };
    await create({ slug: "open", file: { key: (await upload("menu.pdf")).key } });
    await create({ file: { key: (await upload("offer.pdf")).key }, password: "open sesame" });
    const links = sent.map((s) => (JSON.parse(s) as { data: { link: { target: string; file: string | null } } }).data.link);
    expect(links.map((l) => l.file)).toEqual(["menu.pdf", null]);
    expect(links[1]!.target).toBe("");
    expect(await (await adminCall("settings@example.com", `/webhooks/${id}/deliveries`)).text()).not.toContain("offer");
  });

  it("is found by its name, however long, and whatever is in it", async () => {
    const name = "Quarterly investor update – October 2026 (final_100%, signed).pdf";
    await create({ file: { key: (await upload(name)).key } });
    await create({ slug: "other", file: { key: (await upload("Quarterly.pdf")).key } });
    const found = async (q: string) => ((await (await adminCall("", `/links?q=${encodeURIComponent(q)}`)).json()) as { links: LinkDTO[] }).links.map((l) => l.slug).sort();
    expect(await found(name)).toEqual(["deck"]);
    expect(await found("final_100%")).toEqual(["deck"]);
    expect(await found("QUARTERLY")).toEqual(["deck", "other"]);
    expect((await adminCall("", `/export/links.csv?q=${encodeURIComponent(name)}`)).status).toBe(200);
  });
});

describe("history, imports and cleaning up", () => {
  const age = (days: number) => env.DB.prepare("UPDATE files SET claimed_at = claimed_at - ?").bind(days * 86400).run();
  const versions = async () => ((await (await call(`${API}/links/sh.example/deck/history`, { headers: bearer })).json()) as { versions: VersionDTO[] }).versions;
  const restore = (id: number) => call(`${API}/links/sh.example/deck/history/${id}/restore`, json({}));

  it("restores an earlier file, until someone frees the space", async () => {
    const first = await upload("v1.pdf");
    const second = await upload("v2.pdf");
    await create({ file: { key: first.key } });
    await patch({ file: { key: second.key } });
    const [, v1] = await versions();
    expect((await restore(v1!.id)).status).toBe(200);
    expect((await get(await click())).headers.get("Content-Disposition")).toContain("v1.pdf");
    await patch({ file: { key: second.key } });

    await age(3);
    // The daily cleanup leaves what history can still bring back.
    expect(await pruneFiles(env)).toBe(0);
    expect((await (await adminCall("", "/files")).json()) as FilesDTO).toEqual({ available: true, backups: false, limitGb: 8, files: 2, bytes: 2 * PDF.byteLength, unused: { files: 1, bytes: PDF.byteLength } });
    expect(await (await adminCall("", "/files/free", { method: "POST" })).json()).toEqual({ files: 1, bytes: PDF.byteLength });
    expect(await stored()).toEqual([`files/${second.key}`]);
    const refused = await restore(v1!.id);
    expect(refused.status).toBe(400);
    expect(((await refused.json()) as { error: string }).error).toContain("deleted to free up space");
  });

  it("deletes uploads no link was saved with after a day, in the 03:30 run, and tries again when R2 doesn't answer", async () => {
    const used = await upload("used.pdf");
    const unused = await upload("unused.pdf");
    await create({ file: { key: used.key } });
    expect(await pruneFiles(env)).toBe(0);
    await age(2);
    const broken = { ...env, FILES: { delete: () => Promise.reject(new Error("R2 is down")) } } as unknown as Env;
    await expect(pruneFiles(broken)).rejects.toThrow("R2 is down");
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM files").first()).toEqual({ n: 2 });

    const at = new Date();
    at.setUTCHours(3, 30, 0, 0);
    const waits: Promise<unknown>[] = [];
    await worker.scheduled({ cron: "*/30 * * * *", scheduledTime: at.getTime(), noRetry() {} } as ScheduledController, env, { waitUntil: (p: Promise<unknown>) => void waits.push(p), passThroughOnException() {} } as unknown as ExecutionContext);
    await Promise.all(waits);
    expect(await stored()).toEqual([`files/${used.key}`]);
    expect(await env.FILES!.head(`files/${unused.key}`)).toBeNull();
  });

  it("doesn't delete a file a link is being saved with", async () => {
    const { key } = await upload();
    await age(3);
    const real = globalThis.fetch;
    let freed: unknown;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = new URL(String(input instanceof Request ? input.url : input));
      if (url.hostname !== "security.cloudflare-dns.com") return real(input, init);
      // Someone frees space between the check of the file and the write of the link.
      freed = await freeFiles(env as Env & { FILES: R2Bucket });
      return Response.json({ Status: 0, Answer: [{ name: "x", type: 1, data: "93.184.215.14" }] });
    });
    const res = await call(`${API}/links`, json({ slug: "deck", file: { key }, target: "https://slow.example.org/" }), { SAFETY_DNS: "" } as Partial<Env>);
    expect([res.status, freed]).toEqual([201, { files: 0, bytes: 0 }]);
    expect((await get(await click())).status).toBe(200);
  });

  it("keeps a file for visitors on their way when a link stops using it, however it does", async () => {
    const week = () => age(7);
    const free = async () => ((await (await adminCall("", "/files/free", { method: "POST" })).json()) as { files: number }).files;
    const slugs = ["replaced", "dropped", "deleted", "bulk", "overwritten"];
    for (const slug of slugs) await create({ slug, file: { key: (await upload(`${slug}.pdf`)).key } });
    const cached = (await env.LINKS.get("sh.example/replaced"))!;
    await week();
    await patch({ file: { key: (await upload("v2.pdf")).key } }, "replaced");
    await patch({ file: null }, "dropped");
    await remove("deleted");
    await call(`${API}/links/bulk`, json({ links: [{ domain: "sh.example", slug: "bulk" }], action: "delete" }));
    await call(`${API}/import`, json({ rows: [{ slug: "overwritten", target: "https://example.com/", config: { file: null } }], mode: "overwrite" }));
    expect(await free()).toBe(0);
    // A location that still has the old copy of the link.
    const LINKS = { get: async () => JSON.parse(cached) as unknown } as unknown as KVNamespace;
    const there = (await get(`${ORIGIN}/replaced`, {}, { LINKS })).headers.get("Location")!;
    expect((await get(there, {}, { LINKS })).status).toBe(200);
    await age(1);
    expect(await free()).toBe(slugs.length);
  });

  it("deletes the files of a removed domain", async () => {
    await create({ file: { key: (await upload()).key } });
    expect(await purgeDomain(env, "sh.example")).toMatchObject({ done: true });
    const later = nowSec() + 2 * 86400;
    await pruneHistory(env.DB, later);
    expect(await pruneFiles(env, later)).toBe(1);
    expect(await stored()).toEqual([]);
  });

  it("brings a deleted link back with its file, or turned off when the file is gone", async () => {
    const { key } = await upload();
    await create({ file: { key } });
    await remove();
    await age(3);
    expect(await pruneFiles(env)).toBe(0);
    const undelete = async () => (await (await call(`${API}/deleted/sh.example/deck/restore`, json({}))).json()) as { link: LinkDTO; lostFile: boolean };
    expect(await undelete()).toMatchObject({ lostFile: false, link: { active: true, file: { key } } });
    await remove();
    await age(1);
    await adminCall("", "/files/free", { method: "POST" });
    expect(await undelete()).toMatchObject({ lostFile: true, link: { active: false, file: null } });
  });

  it("imports its own export with the files, and says which ones another workspace lacks", async () => {
    const { key } = await upload();
    await create({ file: { key, name: "Renamed.pdf" } });
    const { links } = (await (await call(`${API}/export/links.json`, { headers: bearer })).json()) as { links: Record<string, unknown>[] };
    const rows = links.map(({ clicks, ...l }) => (void clicks, l));
    const run = async (mode: string) => (await (await call(`${API}/import`, json({ rows, mode }))).json()) as ImportResult;
    const now = async () => ((await (await call(`${API}/links/sh.example/deck`, { headers: bearer })).json()) as { link: LinkDTO }).link.file;

    await remove();
    expect((await run("skip")).rows[0]).toMatchObject({ status: "created" });
    expect(await now()).toMatchObject({ key, name: "Renamed.pdf", type: "application/pdf", size: PDF.byteLength });
    expect((await get(await click())).status).toBe(200);

    // Overwriting with a file this workspace doesn't have leaves the one the link serves.
    const missing = "b".repeat(24);
    (rows[0]!.config as { file: { key: string } }).file.key = missing;
    const kept = (await run("overwrite")).rows[0]!.message!;
    expect(kept).toContain("The link keeps the file it has here, Renamed.pdf.");
    expect(kept).not.toContain("fallback");
    expect(await now()).toMatchObject({ key });
    await remove();
    expect((await run("skip")).rows[0]!.message).toContain("Visitors go to its fallback address");
    expect(await now()).toBeNull();
  });

  it("keeps files out of the file row's claims: type and size come from the upload", async () => {
    const { key } = await upload();
    const config = { file: { key, name: "x.html", type: "text/html", size: 1, download: false } };
    await call(`${API}/import`, json({ rows: [{ slug: "deck", target: "https://example.com/", config }], mode: "skip" }));
    const { link } = (await (await call(`${API}/links/sh.example/deck`, { headers: bearer })).json()) as { link: LinkDTO };
    expect(link.file).toMatchObject({ type: "application/pdf", size: PDF.byteLength });
  });
});
