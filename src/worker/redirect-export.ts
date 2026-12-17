// Static redirect files: the links that need nothing but a redirect, written as
// nginx, Apache, Caddy or _redirects (Netlify, Cloudflare Pages) rules. A way to
// keep the short links working on another server, without this Worker. What a
// static file can't do (passwords, smart routing, files, visit limits…) is left
// out and counted in the file's header, so nothing goes missing unnoticed.

import type { REDIRECT_FORMATS } from "../shared/schemas";
import { buildLocation, renderUtm } from "../shared/target";
import type { LinkRow } from "./db";

export type RedirectFormat = (typeof REDIRECT_FORMATS)[number];

/** Why a link isn't in the file, in the order they're checked. */
const LEFT_OUT = {
  off: "turned off",
  expired: "expired",
  broken: "marked as no longer working",
  unsafe: "flagged as unsafe (visitors see a warning first)",
  password: "with a password",
  bio: "bio pages",
  file: "opening an uploaded file",
  routing: "with smart routing (a destination per visitor)",
  limit: "with a visit limit",
} as const;
type LeftOut = keyof typeof LEFT_OUT;

export interface StaticRedirect {
  domain: string;
  slug: string;
  /** Where a plain click goes: the destination, with its UTM tags as for a click without a source tag. */
  location: string;
}

export interface RedirectSet {
  links: StaticRedirect[];
  left: Partial<Record<LeftOut, number>>;
  /** Included, but a static file won't stop them at their end date. */
  expiring: number;
  /** Included, but extra ?parameters on the short link aren't passed on. */
  passQuery: number;
  /** Included with their usual destination, though visitors go to the backup right now. */
  onBackup: number;
}

function leftOutReason(r: LinkRow, now: number): LeftOut | null {
  if (r.active !== 1) return "off";
  if (r.expires_at !== null && r.expires_at <= now) return "expired";
  if (r.broken === 1) return "broken";
  if (r.unsafe === 1) return "unsafe";
  if (r.password_hash) return "password";
  if (r.bio) return "bio";
  if (r.file) return "file";
  if (r.routing) return "routing";
  if (r.max_clicks) return "limit";
  return null;
}

/** The links a static file can serve, and a count of the rest by reason. */
export function staticRedirects(rows: readonly LinkRow[], defaultUtm: string, now: number): RedirectSet {
  const set: RedirectSet = { links: [], left: {}, expiring: 0, passQuery: 0, onBackup: 0 };
  for (const r of rows) {
    const reason = leftOutReason(r, now);
    if (reason) {
      set.left[reason] = (set.left[reason] ?? 0) + 1;
      continue;
    }
    const utm = r.utm ? renderUtm(r.utm_template ?? defaultUtm, { slug: r.slug, domain: r.domain, source: "direct" }) : null;
    set.links.push({ domain: r.domain, slug: r.slug, location: buildLocation(r.target, [], utm) });
    if (r.expires_at !== null) set.expiring++;
    if (r.pass_query === 1) set.passQuery++;
    if (r.backup_on === 1) set.onBackup++;
  }
  set.links.sort((a, b) => a.domain.localeCompare(b.domain) || a.slug.localeCompare(b.slug));
  return set;
}

/**
 * A destination that is safe inside every format's quoting: the characters that
 * mean something there (variables, placeholders, quotes, spaces) percent-encoded,
 * which a browser reads as the same address.
 */
export function safeLocation(url: string): string {
  return url.replace(/[\s"'\\$`{}<>]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0")}`);
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** Slugs on a domain that differ from another only in letter case: servers that match paths without case can't tell them apart. */
function caseClashes(links: readonly StaticRedirect[]): number {
  const seen = new Map<string, number>();
  for (const l of links) {
    const key = `${l.domain}/${l.slug.toLowerCase()}`;
    seen.set(key, (seen.get(key) ?? 0) + 1);
  }
  return [...seen.values()].filter((n) => n > 1).reduce((s, n) => s + n, 0);
}

/** Cloudflare Pages reads at most this many static rules from a _redirects file. */
const PAGES_STATIC_LIMIT = 2000;

/** The header: what the file is, what it leaves out, and how to use it. */
function header(format: RedirectFormat, set: RedirectSet, origin: string, exportedAt: string): string[] {
  const out = [`Short links exported from ${origin} on ${exportedAt.slice(0, 10)}: ${plural(set.links.length, "redirect")}, each a 302 like the original.`];
  const left = (Object.keys(LEFT_OUT) as LeftOut[]).filter((k) => set.left[k]);
  if (left.length) {
    out.push("Left out, because a static file can't do what they need:");
    for (const k of left) out.push(`  ${plural(set.left[k]!, "link")} ${LEFT_OUT[k]}`);
  }
  if (set.expiring) out.push(`${plural(set.expiring, "link has", "links have")} an end date, which this file doesn't keep: remove ${set.expiring === 1 ? "it" : "them"} by hand when the time comes.`);
  if (format === "netlify") out.push("Netlify passes a short link's ?parameters on to the destination in every rule, also for links that don't here; check what your host does.");
  else if (set.passQuery) out.push(`${plural(set.passQuery, "link passes", "links pass")} extra ?parameters on to the destination; these rules drop them.`);
  if (set.onBackup) out.push(`${plural(set.onBackup, "link sends", "links send")} visitors to a backup destination right now, because checks found the usual one down; here ${set.onBackup === 1 ? "it goes" : "they go"} to the usual one.`);
  out.push("Clicks through this file aren't counted, and UTM tags are filled in as for a click without a source tag.");
  if ((format === "caddy" || format === "netlify") && caseClashes(set.links)) {
    out.push(`${plural(caseClashes(set.links), "slug differs", "slugs differ")} from another only in letter case; check that your server tells them apart.`);
  }
  if (format === "netlify" && set.links.length > PAGES_STATIC_LIMIT) out.push(`Cloudflare Pages reads only the first ${PAGES_STATIC_LIMIT} rules of a _redirects file; Netlify has no such limit.`);
  const use: Record<RedirectFormat, string> = {
    nginx: "Paste each domain's lines inside that domain's server { } block, then run nginx -t.",
    apache: "Put each domain's lines in that domain's <VirtualHost> or its .htaccess; they need mod_rewrite. Then run apachectl configtest.",
    caddy: "Each domain is a site block: add it to your Caddyfile (or move its redir lines into the domain's block there), then run caddy validate.",
    netlify: "Save one domain's lines as _redirects at the root of that site (Netlify or Cloudflare Pages).",
  };
  out.push(use[format]);
  return out;
}

const quoted = (s: string) => `"${s.replace(/["\\]/g, (c) => `\\${c}`)}"`;
const regexEscape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/**
 * mod_rewrite reads $ and % in a substitution as back-references: escaped, they
 * stay themselves. (RedirectMatch would re-encode the path, so %20 became %2520.)
 */
const rewriteTarget = (url: string) => `"${safeLocation(url).replace(/[$%]/g, "\\$&")}"`;

/** One domain's rules. */
function rules(format: RedirectFormat, links: readonly StaticRedirect[]): string[] {
  switch (format) {
    case "nginx":
      return links.map((l) => `location = ${quoted(`/${l.slug}`)} { return 302 ${quoted(safeLocation(l.location))}; }`);
    case "apache":
      // ^/? matches in a <VirtualHost> (the path starts with /) and in .htaccess (it doesn't).
      // NE keeps the destination as written, QSD drops the visitor's ?query.
      return ["RewriteEngine On", ...links.map((l) => `RewriteRule "^/?${regexEscape(l.slug)}$" ${rewriteTarget(l.location)} [R=302,L,NE,QSD]`)];
    case "caddy":
      return links.map((l) => `\tredir ${quoted(`/${l.slug}`)} ${quoted(safeLocation(l.location))} 302`);
    case "netlify":
      return links.map((l) => `/${l.slug}  ${safeLocation(l.location)}  302`);
  }
}

/** The whole file: the header as comments, then the rules grouped by domain. */
export function renderRedirects(format: RedirectFormat, set: RedirectSet, origin: string, exportedAt: string): string {
  // One comment line each, whatever they hold: a line break would start a live directive.
  const lines = header(format, set, origin, exportedAt).map((l) => `# ${l.replace(/[\r\n\u2028\u2029]+/g, " ")}`);
  const domains = [...new Set(set.links.map((l) => l.domain))];
  for (const domain of domains) {
    const own = set.links.filter((l) => l.domain === domain);
    lines.push("");
    if (format === "caddy") {
      lines.push(`${domain} {`, ...rules(format, own), "}");
    } else {
      lines.push(`# ${domain}: ${plural(own.length, "link")}`, ...rules(format, own));
    }
  }
  return `${lines.join("\n")}\n`;
}

/** The file name a download gets. */
export function redirectFileName(format: RedirectFormat, date: string): string {
  return format === "netlify" ? "_redirects" : format === "caddy" ? `Caddyfile-redirects-${date}` : `redirects-${date}.${format === "nginx" ? "nginx.conf" : "apache.conf"}`;
}
