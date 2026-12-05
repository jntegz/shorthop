// GET /_f/<slug>/<signature>/<name>: the file behind a short link, from R2.
// The link itself is read again for every request (its cached KV record), so
// turning it off, replacing the file or letting it expire ends the addresses
// already given out.

import { FILE_PATH, opensInBrowser } from "../shared/files";
import { isRoutableSlug } from "../shared/slug";
import { kvKey, type KvLink } from "./db";
import { checkFileToken, justClicked, objectKey, type KvFile } from "./files";
import { hasAccess } from "./link-password";
import { notFoundResponse } from "./not-found";
import { unavailablePage, unsafePage } from "./protection-pages";
import { readLink, redirectTo } from "./redirect";

/** The one range asked for, "unsatisfiable", or null for the whole file (none, several, or not understood). */
export function parseRange(header: string | null, size: number): { offset: number; length: number } | "unsatisfiable" | null {
  const m = /^bytes=(\d{0,15})-(\d{0,15})$/.exec(header?.trim() ?? "");
  if (!m || (!m[1] && !m[2])) return null;
  if (!m[1]) {
    const last = Math.min(Number(m[2]), size);
    return last > 0 ? { offset: size - last, length: last } : "unsatisfiable";
  }
  const start = Number(m[1]);
  const end = m[2] ? Math.min(Number(m[2]), size - 1) : size - 1;
  if (m[2] && Number(m[2]) < start) return null;
  return start < size ? { offset: start, length: end - start + 1 } : "unsatisfiable";
}

/** RFC 6266: a plain name for old clients, the real one encoded. */
export function contentDisposition(name: string, inline: boolean): string {
  const plain = name.replace(/[^\x20-\x7e]|["\\%]/g, "_");
  const encoded = encodeURIComponent(name).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return `${inline ? "inline" : "attachment"}; filename="${plain}"; filename*=UTF-8''${encoded}`;
}

/**
 * The short domain can also be the admin's, so an uploaded file must never act
 * as a page of it: only types that can't run anything open in the browser, the
 * type is never guessed from the content, and the rest is saved and sandboxed.
 */
function headersFor(file: KvFile, restricted: boolean): Headers {
  const inline = !file.d && opensInBrowser(file.t);
  const headers = new Headers({
    "Content-Type": file.t,
    "Content-Disposition": contentDisposition(file.n, inline),
    "Accept-Ranges": "bytes",
    // A key's bytes never change.
    ETag: `"${file.k}"`,
    "Cache-Control": restricted ? "private, no-store" : "private, no-cache",
    "X-Content-Type-Options": "nosniff",
    "X-Robots-Tag": "noindex",
    "Referrer-Policy": "no-referrer",
  });
  // Chrome's own PDF viewer doesn't start under a policy like these; a PDF's scripts never reach the page's origin.
  if (!inline) headers.set("Content-Security-Policy", "default-src 'none'; sandbox");
  else if (file.t !== "application/pdf") headers.set("Content-Security-Policy", "default-src 'none'; img-src 'self'; media-src 'self'; style-src 'unsafe-inline'");
  return headers;
}

export async function serveFile(request: Request, env: Env, url: URL, domain: string): Promise<Response> {
  if (request.method !== "GET" && request.method !== "HEAD") return new Response("Method not allowed", { status: 405, headers: { Allow: "GET, HEAD" } });
  const [rawSlug = "", token = ""] = url.pathname.slice(FILE_PATH.length).split("/");
  let slug: string;
  try {
    slug = decodeURIComponent(rawSlug);
  } catch {
    return notFoundResponse(env, domain, null);
  }
  if (!isRoutableSlug(slug)) return notFoundResponse(env, domain, null);

  let link: KvLink | null;
  try {
    link = await readLink(env, kvKey(domain, slug));
  } catch (err) {
    console.error(JSON.stringify({ message: "kv read failed", domain, slug, error: String(err) }));
    return unavailablePage(env, domain, slug);
  }
  // Back to the short link, as a new visit. Not for a part of the file: a player or PDF viewer still reading would be
  // counted again for every part, and could be handed another file's bytes. It stops, and opening the link again goes on.
  const shortLink = () =>
    request.headers.has("Range")
      ? new Response("This address has expired. Open the short link again.", { status: 410, headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store", "X-Robots-Tag": "noindex" } })
      : redirectTo(`${url.origin}/${encodeURIComponent(slug)}`);
  // Off, expired, retired, deleted or an ordinary link by now: its own page says so. Not straight after the
  // click, though: another location may still send visitors here, and going back and forth would use up clicks.
  if (!link?.f || link.a !== 1 || link.b === 1 || (link.e !== null && link.e * 1000 <= Date.now())) return justClicked(token) ? unavailablePage(env, domain, slug) : shortLink();
  if (!env.FILES || !env.SESSION_SECRET) return unavailablePage(env, domain, slug);
  const file = link.f;
  const unlocked = Boolean(link.pw) && (await hasAccess(request, env, domain, slug, link.pw!));
  const verdict = await checkFileToken(env, domain, slug, { ...link, f: file }, token, unlocked);
  if (verdict === "old") return shortLink();
  if (verdict === "bad") return unavailablePage(env, domain, slug);

  const headers = headersFor(file, Boolean(link.pw || link.mc));
  const etag = headers.get("ETag")!;
  const known = request.headers.get("If-None-Match");
  if (known && (known.trim() === "*" || known.split(",").some((t) => t.trim().replace(/^W\//, "") === etag))) {
    headers.delete("Content-Type");
    headers.delete("Content-Disposition");
    return new Response(null, { status: 304, headers });
  }
  const ifRange = request.headers.get("If-Range");
  const range = request.method === "GET" && (!ifRange || ifRange.trim() === etag) ? parseRange(request.headers.get("Range"), file.s) : null;
  if (range === "unsatisfiable") return new Response(null, { status: 416, headers: { "Content-Range": `bytes */${file.s}`, "Cache-Control": "no-store" } });
  headers.set("Content-Length", String(range ? range.length : file.s));
  if (request.method === "HEAD") return new Response(null, { headers });

  let object: R2ObjectBody | null;
  try {
    object = await env.FILES.get(objectKey(file.k), range ? { range } : undefined);
  } catch (err) {
    console.error(JSON.stringify({ message: "file read failed", domain, slug, error: String(err) }));
    return unavailablePage(env, domain, slug);
  }
  if (!object) {
    // Deleted in the bucket, or another bucket is bound now: the link's fallback address.
    console.error(JSON.stringify({ message: "file missing from R2", domain, slug }));
    return link.w === 1 ? unsafePage(env, domain, slug, link.u) : redirectTo(link.u);
  }
  if (range) headers.set("Content-Range", `bytes ${range.offset}-${range.offset + range.length - 1}/${file.s}`);
  return new Response(object.body, { status: range ? 206 : 200, headers });
}
