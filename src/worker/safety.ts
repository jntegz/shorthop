// Is a destination known to be malware or phishing? Asks Cloudflare's security
// resolver (1.1.1.2) over DNS-over-HTTPS: it answers 0.0.0.0, with extended
// error 16 ("Censored"), for hosts it blocks. Fails open: a slow or failing
// lookup never stops a link from being saved or opened. It is not an answer
// either: the destination counts as "unknown" and is looked up again later
// (checkUnsafeBacklog in src/worker/health.ts).

import { parseRouting } from "../shared/routing";
import { bioUrls, parseBio } from "../shared/bio";
import { planLimits } from "./plan";

const SECURITY_DOH = "https://security.cloudflare-dns.com/dns-query";

/** Hosts already looked up in this isolate, for a few minutes. */
const cache = new Map<string, { flagged: boolean; at: number }>();
const CACHE_MS = 10 * 60_000;

/** "unknown": the lookup failed or timed out, so nothing was learned. */
export type Safety = "clean" | "flagged" | "unknown";

/** False when there is nothing to look up: a bare name or an IP address. */
function isPublicName(name: string): boolean {
  return name.includes(".") && !/^[\d.]+$/.test(name) && !name.includes(":");
}

export async function hostSafety(host: string, fetcher: typeof fetch = fetch): Promise<Safety> {
  const name = host.toLowerCase().replace(/\.$/, "");
  if (!isPublicName(name)) return "clean";
  const hit = cache.get(name);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.flagged ? "flagged" : "clean";
  try {
    const res = await fetcher(`${SECURITY_DOH}?name=${encodeURIComponent(name)}&type=A`, { headers: { Accept: "application/dns-json" }, signal: AbortSignal.timeout(2_000) });
    if (!res.ok) return "unknown";
    const body = (await res.json()) as { Answer?: { type: number; data: string }[]; Comment?: string[] };
    const flagged = (body.Answer ?? []).some((a) => a.type === 1 && a.data === "0.0.0.0") || (body.Comment ?? []).some((c) => /EDE\(16\)/.test(c));
    if (cache.size > 2000) cache.clear();
    cache.set(name, { flagged, at: Date.now() });
    return flagged ? "flagged" : "clean";
  } catch {
    return "unknown";
  }
}

/**
 * A link's destinations: its target, every enabled routing variant, a bio
 * page's own buttons and social links, and its backup, each a URL a visitor
 * can be sent to (a button that is one of your links is checked as that link).
 */
export function destinationsOf(target: string, routing: string | null | undefined, backup?: string | null, bio?: string | null): string[] {
  const rules = parseRouting(routing)?.rules.filter((r) => r.enabled) ?? [];
  return [target, ...rules.flatMap((r) => r.variants.map((v) => v.url)), ...bioUrls(parseBio(bio)), ...(backup ? [backup] : [])];
}

/** The hosts of these URLs, each once, spelled as hostSafety looks them up. */
export function hostsOf(urls: readonly string[]): string[] {
  const hosts = urls.map((u) => { try { return new URL(u).hostname.toLowerCase().replace(/\.$/, ""); } catch { return ""; } });
  return [...new Set(hosts.filter(Boolean))];
}

/** An answer that costs no lookup: not a public host name, or looked up in this isolate a moment ago. */
function knownSafety(name: string): Safety | null {
  if (!isPublicName(name)) return "clean";
  const hit = cache.get(name);
  return hit && Date.now() - hit.at < CACHE_MS ? (hit.flagged ? "flagged" : "clean") : null;
}

const LATER = Symbol("safety lookups later");

/**
 * The env for a request whose destinations are looked up later, by the
 * backlog (checkUnsafeBacklog in src/worker/health.ts), and not while it
 * runs. For links written by an assistant's code (src/worker/mcp-code.ts): a
 * lookup tells a host name's own DNS server about it, so code could otherwise
 * send data out in made-up names and delete the links again in the same run.
 */
export const lookupsLater = (env: Env): Env => ({ ...env, [LATER]: true }) as Env;

/** Hosts this request may look up right away: the plan's share, or none (lookupsLater). Known answers are used either way. */
export const lookupsNow = (env: Env): number => (LATER in env ? 0 : planLimits(env).inlineLookups);

/** "pending": some host was left for a later run, because this one's lookups were used up. */
export type Verdict = Safety | "pending";

/**
 * Several links' destinations at once, with at most `max` lookups between
 * them: each host is looked up once however many links use it, and links are
 * served in the order given. A link is flagged when any of its hosts is,
 * otherwise unknown when a lookup failed, otherwise pending when a host was
 * not reached. `looked` has the answer of each host looked up now; `clean`
 * names hosts an earlier run found clean. SAFETY_DNS = "off" turns lookups
 * off (tests, air-gapped setups): everything counts as clean.
 */
export async function safetyOfEach(
  env: Env,
  links: readonly (readonly string[])[],
  max: number,
  clean?: ReadonlySet<string>,
): Promise<{ verdicts: Verdict[]; looked: Map<string, Safety> }> {
  if ((env as { SAFETY_DNS?: string }).SAFETY_DNS === "off") return { verdicts: links.map(() => "clean"), looked: new Map() };
  const hosts = links.map(hostsOf);
  const answers = new Map<string, Safety>();
  const wanted: string[] = [];
  for (const host of new Set(hosts.flat())) {
    const known = clean?.has(host) ? "clean" : knownSafety(host);
    if (known) answers.set(host, known);
    else if (wanted.length < max) wanted.push(host);
  }
  const looked = new Map<string, Safety>();
  await Promise.all(wanted.map(async (h) => void looked.set(h, await hostSafety(h))));
  for (const [h, s] of looked) answers.set(h, s);
  const verdicts = hosts.map((list): Verdict => {
    const found = list.map((h) => answers.get(h));
    return found.includes("flagged") ? "flagged" : found.includes("unknown") ? "unknown" : found.includes(undefined) ? "pending" : "clean";
  });
  return { verdicts, looked };
}

/**
 * One link's destinations together (see safetyOfEach). With more hosts than
 * `max` lookups, the answer is unknown unless one looked up is flagged: the
 * cron's backlog finishes the rest.
 */
export async function safetyOf(env: Env, urls: readonly string[], max = Number.POSITIVE_INFINITY): Promise<Safety> {
  const verdict = (await safetyOfEach(env, [urls], max)).verdicts[0] ?? "clean";
  return verdict === "pending" ? "unknown" : verdict;
}

export const UNSAFE_NONE = 0;
export const UNSAFE_FLAGGED = 1;
export const UNSAFE_TRUSTED = 2;
/** Only the backup destination is flagged: visitors are warned only when they're sent to it. */
export const UNSAFE_BACKUP = 3;

/**
 * A link's destinations as looked up: those visitors go to now (the target and
 * every enabled routing variant), then its backup by itself, if it has one. A
 * flagged backup mustn't put a warning in front of a destination that's fine.
 */
export function destinationGroups(target: string, routing: string | null | undefined, backup?: string | null, bio?: string | null): string[][] {
  return [destinationsOf(target, routing, null, bio), ...(backup ? [[backup]] : [])];
}

/**
 * The flag a link gets from the verdicts of its destinationGroups (`backup`
 * null when it has none), and whether that is an answer: false leaves unsafe_at
 * empty for the backlog to look again. A flagged destination in use is an
 * answer even with other hosts not looked up, as safetyOf has it.
 */
export function unsafeFrom(main: Verdict | undefined, backup: Verdict | null | undefined): { unsafe: number; known: boolean } {
  const answered = (v: Verdict | null | undefined) => v === null || v === "clean" || v === "flagged";
  if (main === "flagged") return { unsafe: UNSAFE_FLAGGED, known: true };
  return { unsafe: backup === "flagged" ? UNSAFE_BACKUP : UNSAFE_NONE, known: answered(main) && answered(backup) };
}
