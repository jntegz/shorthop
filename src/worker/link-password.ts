// Password-protected links: hashing (PBKDF2, like the admin login but lighter),
// the signed cookie that remembers a correct password for one link, and the
// password form's POST.

import { derivePassword, hashPassword, parsePasswordHash, toBase64Url } from "../shared/password";
import {
  LINK_ACCESS_HOURS,
  LINK_PASSWORD_BRAKE_TOTAL,
  LINK_PASSWORD_ITERATIONS,
  LINK_PASSWORD_LOCK_MAX_SEC,
  LINK_PASSWORD_MAX,
  LINK_PASSWORD_MAX_FAILS,
  LINK_PASSWORD_NETWORK_MAX_FAILS,
  LINK_PASSWORD_WINDOW_SEC,
} from "../shared/protection";
import { readCapped } from "./body";
import { nowSec } from "./db";
import { chargeAttempt, clearFailuresStmt, ipBucket, limiterKey, lock, type AttemptState } from "./session";

const COOKIE = "sh_access";

export function hashLinkPassword(env: Pick<Env, "WORKERS_PLAN">, password: string): Promise<string> {
  return hashPassword(password, LINK_PASSWORD_ITERATIONS[env.WORKERS_PLAN === "paid" ? "paid" : "free"]);
}

export function equal(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i]! ^ b[i]!;
  return diff === 0;
}

export async function checkLinkPassword(password: string, stored: string): Promise<boolean> {
  const h = parsePasswordHash(stored);
  if (!h || password.length > LINK_PASSWORD_MAX) return false;
  return equal(await derivePassword(password, h.salt, h.iterations), h.hash);
}

export async function hmac(secret: string, message: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return toBase64Url(new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(message))));
}

/**
 * The access cookie's signature covers the link and the stored hash, so
 * changing the password (or SESSION_SECRET) ends every remembered access.
 */
function signed(env: Env, domain: string, slug: string, hash: string, exp: number): Promise<string> {
  return hmac(env.SESSION_SECRET, `link-access|${domain}/${slug}|${hash}|${exp}`);
}

/** Cookie path: this link only ("/guide" doesn't match "/guide2"). */
const cookiePath = (slug: string) => `/${encodeURIComponent(slug)}`;

/** `path`: another one to send it to, for a file link's own address (src/worker/file-response.ts). */
export async function accessCookie(env: Env, domain: string, slug: string, hash: string, now = Date.now(), path = cookiePath(slug)): Promise<string> {
  const exp = Math.floor(now / 1000) + LINK_ACCESS_HOURS * 3600;
  const value = `${exp}.${await signed(env, domain, slug, hash, exp)}`;
  return `${COOKIE}=${value}; Path=${path}; Max-Age=${LINK_ACCESS_HOURS * 3600}; HttpOnly; Secure; SameSite=Lax`;
}

export async function hasAccess(request: Request, env: Env, domain: string, slug: string, hash: string): Promise<boolean> {
  const raw = request.headers.get("Cookie") ?? "";
  for (const part of raw.split(/;\s*/)) {
    if (!part.startsWith(`${COOKIE}=`)) continue;
    const [expText, sig] = part.slice(COOKIE.length + 1).split(".");
    const exp = Number(expText);
    if (!sig || !Number.isInteger(exp) || exp * 1000 < Date.now()) continue;
    const expected = await signed(env, domain, slug, hash, exp);
    if (equal(new TextEncoder().encode(sig), new TextEncoder().encode(expected))) return true;
  }
  return false;
}

export type PasswordAttempt = { ok: true; cookie: string } | { ok: false; reason: "wrong" | "limited" | "bad_request" };

/** Handles the password form: rate limit, size limit, then the check. */
export async function tryPassword(request: Request, env: Env, domain: string, slug: string, hash: string): Promise<PasswordAttempt> {
  const attempt = await checkPasswordForm(request, env, { limitKey: `${domain}/${slug}`, lockKey: `link:${domain}/${slug}`, hash });
  return attempt.ok ? { ok: true, cookie: await accessCookie(env, domain, slug, hash) } : attempt;
}

/** The auth_failures key of one network's attempts at `lockKey`: a keyed hash, so no IP address is stored. */
async function networkKey(env: Env, lockKey: string, ip: string | null): Promise<string> {
  return `${lockKey}|${(await hmac(env.SESSION_SECRET, `link-net|${ipBucket(ip ?? "unknown")}`)).slice(0, 22)}`;
}

/**
 * A password form's POST for anything protected by a link-style password:
 * the per-network limiter keyed by `limitKey`, then the D1 locks: the
 * network's own, and the link's brake across all networks under `lockKey`
 * (which holds back networks that have guessed wrong, and caps the others
 * together at LINK_PASSWORD_BRAKE_TOTAL), then the check.
 */
export async function checkPasswordForm(
  request: Request,
  env: Env,
  { limitKey, lockKey, hash }: { limitKey: string; lockKey: string; hash: string },
): Promise<{ ok: true } | { ok: false; reason: "wrong" | "limited" | "bad_request" }> {
  // Only the page's own form: another site could otherwise post from a visitor's browser
  // (form posts need no CORS) and use up their network's tries and lock them out.
  const fetchSite = request.headers.get("Sec-Fetch-Site");
  if (fetchSite && fetchSite !== "same-origin" && fetchSite !== "none") return { ok: false, reason: "bad_request" };
  // "null" is what browsers send from a page with a no-referrer policy, its own form included; there Sec-Fetch-Site,
  // which no page can set, has to vouch for it. The password pages send same-origin, so others get the real Origin.
  const origin = request.headers.get("Origin");
  if (origin && origin !== new URL(request.url).origin && !(origin === "null" && fetchSite === "same-origin")) return { ok: false, reason: "bad_request" };
  const ip = request.headers.get("CF-Connecting-IP");
  if (ip) {
    try {
      const { success } = await env.LINK_PASSWORD_LIMITER.limit({ key: `${await limiterKey(env, "pw", ip)}:${limitKey}` });
      if (!success) return { ok: false, reason: "limited" };
    } catch (err) {
      console.error(JSON.stringify({ message: "link password limiter failed", error: String(err) }));
    }
  }
  const raw = await readCapped(request, 4096).catch(() => null);
  if (!raw) return { ok: false, reason: "bad_request" };
  let password = "";
  try {
    const form = await new Request(request.url, { method: "POST", headers: request.headers, body: raw }).formData();
    password = String(form.get("password") ?? "");
  } catch {
    return { ok: false, reason: "bad_request" };
  }
  if (!password) return { ok: false, reason: "wrong" };

  const netKey = await networkKey(env, lockKey, ip);
  const brakedKey = `${lockKey}|braked`;
  const now = nowSec();
  let state;
  let braked = false;
  /** The link's own count across networks, when its brake is off. */
  let linkState: AttemptState | null = null;
  try {
    // One read first: what would be refused anyway costs no D1 write, so hammering a lock or a brake adds nothing.
    const { results } = await env.DB.prepare("SELECT key, fails, window_start, locked_until FROM auth_failures WHERE key IN (?1, ?2, ?3)")
      .bind(netKey, lockKey, brakedKey)
      .all<{ key: string; fails: number; window_start: number; locked_until: number }>();
    const row = (key: string) => results.find((r) => r.key === key);
    const failsNow = (key: string) => {
      const r = row(key);
      return r && now - r.window_start <= LINK_PASSWORD_WINDOW_SEC ? r.fails : 0;
    };
    if ((row(netKey)?.locked_until ?? 0) > now) return { ok: false, reason: "limited" };
    // The link's brake: on after many failures from anywhere. Networks that already guessed wrong wait;
    // the others share one budget, so many networks can't add up to many guesses.
    braked = (row(lockKey)?.locked_until ?? 0) > now;
    if (braked && (failsNow(netKey) >= 1 || failsNow(brakedKey) >= LINK_PASSWORD_BRAKE_TOTAL)) return { ok: false, reason: "limited" };

    // The network's attempt is counted before the check (D1 is strongly
    // consistent), so parallel guesses from one network still hit its lock.
    state = await chargeAttempt(env.DB, netKey, now, LINK_PASSWORD_WINDOW_SEC);
    if (state.lockedUntil > now) return { ok: false, reason: "limited" };
    if (state.fails > LINK_PASSWORD_NETWORK_MAX_FAILS) {
      await lock(env.DB, netKey, now, state.lockouts, LINK_PASSWORD_LOCK_MAX_SEC);
      return { ok: false, reason: "limited" };
    }
    if (braked) {
      if (state.fails > 1) return { ok: false, reason: "limited" };
      const all = await chargeAttempt(env.DB, brakedKey, now, LINK_PASSWORD_WINDOW_SEC);
      if (all.fails > LINK_PASSWORD_BRAKE_TOTAL) return { ok: false, reason: "limited" };
    } else {
      // The link's count too, before the check: a burst from many networks that all read
      // "no brake" above would otherwise each get a guess before the brake is written.
      linkState = await chargeAttempt(env.DB, lockKey, now, LINK_PASSWORD_WINDOW_SEC);
      if (linkState.lockedUntil > now) return { ok: false, reason: "limited" };
      if (linkState.fails > LINK_PASSWORD_MAX_FAILS) {
        await lock(env.DB, lockKey, now, linkState.lockouts, LINK_PASSWORD_LOCK_MAX_SEC);
        return { ok: false, reason: "limited" };
      }
    }
  } catch (err) {
    console.error(JSON.stringify({ message: "link password counter failed", key: lockKey, error: String(err) }));
    return { ok: false, reason: "bad_request" };
  }

  if (!(await checkLinkPassword(password, hash))) {
    try {
      if (state.fails >= LINK_PASSWORD_NETWORK_MAX_FAILS) await lock(env.DB, netKey, now, state.lockouts, LINK_PASSWORD_LOCK_MAX_SEC);
      if (linkState && linkState.fails >= LINK_PASSWORD_MAX_FAILS) await lock(env.DB, lockKey, now, linkState.lockouts, LINK_PASSWORD_LOCK_MAX_SEC);
    } catch (err) {
      console.error(JSON.stringify({ message: "link password counter failed", key: lockKey, error: String(err) }));
    }
    return { ok: false, reason: "wrong" };
  }
  // A brake stays until it runs out: one correct password doesn't reopen the door to whoever is guessing.
  await env.DB.batch([clearFailuresStmt(env.DB, netKey), ...(braked ? [] : [clearFailuresStmt(env.DB, lockKey)])]).catch(() => undefined);
  return { ok: true };
}
