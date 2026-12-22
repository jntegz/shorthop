import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { MFA_COOKIE, PASSKEY_COOKIE, SESSION_COOKIE } from "../src/shared/login-policy";
import { hashPassword } from "../src/shared/password";
import { nowSec } from "../src/worker/db";
import { loginOptions, registrationOptions, relyingParty, verifyLogin, verifyRegistration } from "../src/worker/passkeys";
import { passkeyKey } from "../src/worker/login";
import { getEpoch, ipHash, issueSessionCookie, loginConfig } from "../src/worker/session";
import { OWNER_EPOCH } from "../src/worker/users";
import { api, cookies, form, jwtFor, LOGIN_ENV, loginJson, OWNER, page, PASSWORD, PERSON, run, useAccess } from "./access";
import { call, ORIGIN } from "./helpers";
import { addUser } from "./people";
import { softPasskey, type SoftPasskey } from "./webauthn";

useAccess();

const RP = relyingParty(`${ORIGIN}/_admin/login`);

/** A fresh owner session (signed in just now). */
async function ownerSession(): Promise<string> {
  const cfg = loginConfig({ ...env, ...LOGIN_ENV } as Env)!;
  const { cookie } = await issueSessionCookie(cfg, OWNER, { global: await getEpoch(env.DB), user: OWNER_EPOCH }, nowSec());
  return cookie.split(";")[0]!;
}

/** Adds a passkey for `email` straight through the module (no session needed). */
async function addPasskey(email: string): Promise<SoftPasskey> {
  const key = await softPasskey();
  const options = (await registrationOptions(env.DB, email, RP, nowSec()))!;
  const res = await verifyRegistration(env.DB, email, (await key.register(options, ORIGIN)) as never, "Test key", RP, nowSec());
  expect(res.ok).toBe(true);
  return key;
}

/** Asks for a passkey sign-in: the options, and the cookie the browser keeps with them. */
async function passkeyStart(jwt: string, as: (r: Request) => Request = (r) => r) {
  const start = await run(as(loginJson("/_admin/login/passkey/options", jwt, {})));
  expect(start.status).toBe(200);
  const { options } = (await start.json()) as { options: { challenge: string; rpId: string } };
  return { options, cookie: cookies(start)[PASSKEY_COOKIE]! };
}

/** Signs in with the passkey over HTTP, as the login page's script does. */
async function passkeyLogin(jwt: string, key: SoftPasskey, opts: { counter?: number; userVerified?: boolean; next?: string } = {}) {
  const { options, cookie } = await passkeyStart(jwt);
  const response = await key.signIn(options, ORIGIN, opts);
  return { response, cookie, res: await run(loginJson("/_admin/login/passkey", jwt, { response, next: opts.next ?? "/_admin/links" }, cookie)) };
}

describe("adding a passkey in Settings", () => {
  it("registers one with recovery codes when it's the first method", async () => {
    const jwt = await jwtFor(OWNER);
    const session = await ownerSession();
    const start = await run(api("/me/passkeys/options", jwt, session, { method: "POST" }));
    expect(start.status).toBe(200);
    const { options } = (await start.json()) as { options: { challenge: string; rp: { id: string }; authenticatorSelection: unknown } };
    expect(options.rp.id).toBe(new URL(ORIGIN).hostname);
    expect(options.authenticatorSelection).toMatchObject({ userVerification: "required" });

    const key = await softPasskey();
    const saved = await run(api("/me/passkeys", jwt, session, { body: { response: await key.register(options, ORIGIN), name: "MacBook" } }));
    expect(saved.status).toBe(200);
    const body = (await saved.json()) as { recoveryCodes: string[]; twoFactor: { factors: { kind: string; name: string }[] } };
    expect(body.twoFactor.factors).toEqual([expect.objectContaining({ kind: "passkey", name: "MacBook" })]);
    expect(body.recoveryCodes).toHaveLength(10);
    expect(cookies(saved)[SESSION_COOKIE]).toBeTruthy();

    // The same answer can't be used again: the challenge is gone.
    const again = await run(api("/me/passkeys", jwt, cookies(saved)[SESSION_COOKIE]!, { body: { response: await key.register(options, ORIGIN) } }));
    expect(again.status).toBe(400);
  });

  it("refuses an answer made for another site", async () => {
    const jwt = await jwtFor(OWNER);
    const session = await ownerSession();
    const { options } = (await (await run(api("/me/passkeys/options", jwt, session, { method: "POST" }))).json()) as { options: { challenge: string; rp: { id: string } } };
    const key = await softPasskey();
    const phished = await key.register({ ...options, rp: { id: "evil.example" } }, "https://evil.example");
    expect((await run(api("/me/passkeys", jwt, session, { body: { response: phished } }))).status).toBe(400);
  });
});

describe("signing in with a passkey", () => {
  it("offers it on the login page with one same-origin script", async () => {
    await addPasskey(OWNER);
    const jwt = await jwtFor(OWNER);
    const res = await run(page("/_admin/login", jwt));
    const html = await res.text();
    expect(html).toContain("Sign in with a passkey");
    expect(html).toContain('<script src="/_admin/login/passkey.js" defer></script>');
    // Exactly that one script may run, not any file on the host.
    expect(res.headers.get("Content-Security-Policy")).toContain(`script-src ${ORIGIN}/_admin/login/passkey.js; connect-src 'self';`);
    expect(res.headers.get("Content-Security-Policy")).not.toContain("script-src 'self'");
    const script = await run(page("/_admin/login/passkey.js", jwt));
    expect(script.headers.get("Content-Type")).toContain("text/javascript");
    expect(await script.text()).toContain("navigator.credentials.get");

    // Without a passkey, the page keeps no scripts at all.
    const other = await run(page("/_admin/login", await jwtFor("someone@example.com")));
    expect(other.headers.get("Content-Security-Policy")).not.toContain("script-src");
  });

  it("signs in with the passkey alone (no password, no code) and records it", async () => {
    const key = await addPasskey(OWNER);
    const jwt = await jwtFor(OWNER);
    const { res } = await passkeyLogin(jwt, key);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ next: "/_admin/links" });
    const set = cookies(res);
    expect(set[MFA_COOKIE]).toBe(`${MFA_COOKIE}=`);
    expect((await run(api("/links", jwt, set[SESSION_COOKIE]!))).status).toBe(200);
    expect(await env.DB.prepare("SELECT ok, method FROM login_events ORDER BY ts DESC LIMIT 1").first()).toEqual({ ok: 1, method: "passkey" });
  });

  it("also finishes the second step after a password", async () => {
    const key = await addPasskey(OWNER);
    const jwt = await jwtFor(OWNER);
    const pw = await run(form("/_admin/login", jwt, { password: PASSWORD }));
    expect(pw.headers.get("Location")).toContain("/_admin/login/2fa");
    const step = await run(page("/_admin/login/2fa", jwt, cookies(pw)[MFA_COOKIE]!));
    expect(await step.text()).toContain("Use a passkey");
    const { res } = await passkeyLogin(jwt, key);
    expect(res.status).toBe(200);
  });

  it("refuses another person's passkey", async () => {
    const owners = await addPasskey(OWNER);
    await addUser(PERSON, "user", [], { password: PASSWORD });
    await addPasskey(PERSON);
    const jwt = await jwtFor(PERSON);
    const { res } = await passkeyLogin(jwt, owners);
    expect(res.status).toBe(401);
    expect(cookies(res)[SESSION_COOKIE]).toBeUndefined();
  });

  it("refuses a counter that goes backwards, an unverified user and a reused answer", async () => {
    const key = await addPasskey(OWNER);
    const jwt = await jwtFor(OWNER);
    expect((await passkeyLogin(jwt, key, { counter: 5 })).res.status).toBe(200);
    expect((await passkeyLogin(jwt, key, { counter: 3 })).res.status).toBe(401);
    expect((await passkeyLogin(jwt, key, { counter: 9, userVerified: false })).res.status).toBe(401);

    const { response, cookie, res } = await passkeyLogin(jwt, key, { counter: 10 });
    expect(res.status).toBe(200);
    expect((await run(loginJson("/_admin/login/passkey", jwt, { response }, cookie))).status).toBe(401);
  });

  it("takes an answer once, also from a passkey without a counter and twice at the same time", async () => {
    const key = await addPasskey(OWNER);
    const jwt = await jwtFor(OWNER);
    const { options, cookie } = await passkeyStart(jwt);
    const response = await key.signIn(options, ORIGIN, { counter: 0 });
    const answer = () => run(loginJson("/_admin/login/passkey", jwt, { response }, cookie));
    const both = await Promise.all([answer(), answer()]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 401]);
    expect((await answer()).status).toBe(401);
  });

  it("isn't disturbed by anyone else asking, and asking writes nothing", async () => {
    const key = await addPasskey(OWNER);
    const jwt = await jwtFor(OWNER);
    const mine = await passkeyStart(jwt);
    const challenges = () => env.DB.prepare("SELECT COUNT(*) AS n FROM auth_challenges").first<{ n: number }>();
    const before = await challenges();
    const theirs = await passkeyStart(jwt);
    expect(await challenges()).toEqual(before);
    // The answer to one challenge doesn't fit another browser's cookie…
    const response = await key.signIn(mine.options, ORIGIN);
    expect((await run(loginJson("/_admin/login/passkey", jwt, { response }, theirs.cookie))).status).toBe(401);
    expect((await run(loginJson("/_admin/login/passkey", jwt, { response }))).status).toBe(401);
    // …and still works with its own.
    expect((await run(loginJson("/_admin/login/passkey", jwt, { response }, mine.cookie))).status).toBe(200);
  });

  it("refuses a challenge that was changed, or given to someone else", async () => {
    const key = await addPasskey(OWNER);
    const jwt = await jwtFor(OWNER);
    const { options, cookie } = await passkeyStart(jwt);
    const other = { ...options, challenge: "A".repeat(options.challenge.length) };
    const forged = cookie.replace(options.challenge, other.challenge);
    expect(forged).not.toBe(cookie);
    expect((await run(loginJson("/_admin/login/passkey", jwt, { response: await key.signIn(other, ORIGIN) }, forged))).status).toBe(401);

    await addUser(PERSON, "user", [], { password: PASSWORD });
    const persons = await addPasskey(PERSON);
    const response = await persons.signIn(options, ORIGIN);
    expect((await run(loginJson("/_admin/login/passkey", await jwtFor(PERSON), { response }, cookie))).status).toBe(401);
  });

  it("locks the network after 5 failures, counting each try before it's checked", async () => {
    const key = await addPasskey(OWNER);
    const jwt = await jwtFor(OWNER);
    for (let i = 0; i < 5; i++) await passkeyLogin(jwt, key, { userVerified: false });
    const locked = await run(loginJson("/_admin/login/passkey/options", jwt, {}));
    expect(locked.status).toBe(429);
    // Even a right answer waits for the lock to lift.
    const netKey = passkeyKey(await ipHash(loginConfig({ ...env, ...LOGIN_ENV } as Env)!, "203.0.113.50"));
    await env.DB.prepare("UPDATE auth_failures SET locked_until = 0 WHERE key = ?").bind(netKey).run();
    const { options, cookie } = await passkeyStart(jwt);
    const response = await key.signIn(options, ORIGIN);
    await env.DB.prepare("UPDATE auth_failures SET locked_until = ? WHERE key = ?").bind(nowSec() + 60, netKey).run();
    expect((await run(loginJson("/_admin/login/passkey", jwt, { response }, cookie))).status).toBe(429);
  });

  it("never locks the person's second step: the passkey pages need no password, so anyone can post to them", async () => {
    const key = await addPasskey(OWNER);
    const jwt = await jwtFor(OWNER);
    for (let i = 0; i < 6; i++) await run(loginJson("/_admin/login/passkey", jwt, { response: { id: "x", rawId: "x", type: "public-key", response: {}, clientExtensionResults: {} } }));
    // Codes and recovery codes stay open: nothing was charged to the person.
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM auth_failures WHERE key = ?").bind(`mfa:${OWNER}`).first<{ n: number }>()).toEqual({ n: 0 });
    // Another network still signs in with the passkey.
    const elsewhere = (r: Request) => {
      const h = new Headers(r.headers);
      h.set("CF-Connecting-IP", "198.51.100.7");
      return new Request(r, { headers: h });
    };
    const { options, cookie } = await passkeyStart(jwt, elsewhere);
    const res = await run(elsewhere(loginJson("/_admin/login/passkey", jwt, { response: await key.signIn(options, ORIGIN), next: "/_admin/links" }, cookie)));
    expect(res.status).toBe(200);
  });

  it("stops working when an admin resets the password", async () => {
    await addUser(PERSON, "user", [], { password: PASSWORD });
    const key = await addPasskey(PERSON);
    const pjwt = await jwtFor(PERSON);
    expect((await passkeyLogin(pjwt, key)).res.status).toBe(200);

    const reset = await run(api(`/users/${encodeURIComponent(PERSON)}/invite`, await jwtFor(OWNER), await ownerSession(), { body: {} }));
    expect(reset.status).toBe(200);
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM auth_factors WHERE email = ?").bind(PERSON).first<{ n: number }>()).toEqual({ n: 0 });
    // Nothing left to offer, and no passkey sign-in before the new password is chosen.
    expect((await run(loginJson("/_admin/login/passkey/options", pjwt, {}))).status).toBe(403);
  });

  it("isn't offered to someone who hasn't chosen a password yet", async () => {
    await addUser(PERSON, "user", [], { inviteToken: "t".repeat(43), inviteExpires: nowSec() + 3600 });
    await addPasskey(PERSON);
    const res = await run(loginJson("/_admin/login/passkey/options", await jwtFor(PERSON), {}));
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "Choose your password from the invite link first." });
  });

  it("only takes same-origin JSON, and only for people who may sign in", async () => {
    await addPasskey(OWNER);
    const jwt = await jwtFor(OWNER);
    const foreign = new Request(`${ORIGIN}/_admin/login/passkey/options`, {
      method: "POST",
      headers: { "Cf-Access-Jwt-Assertion": jwt, Origin: "https://evil.example", "Content-Type": "application/json" },
      body: "{}",
    });
    expect((await run(foreign)).status).toBe(400);
    expect((await run(loginJson("/_admin/login/passkey/options", await jwtFor("stranger@example.com"), {}))).status).toBe(403);
    // Someone without a passkey is told to use the password.
    await addUser(PERSON, "user", [], { password: PASSWORD });
    expect((await run(loginJson("/_admin/login/passkey/options", await jwtFor(PERSON), {}))).status).toBe(404);
  });
});

describe("the passkey module", () => {
  it("excludes passkeys already added, and refuses a second copy", async () => {
    const key = await addPasskey(OWNER);
    const options = (await registrationOptions(env.DB, OWNER, RP, nowSec()))!;
    expect(options.excludeCredentials).toEqual([expect.objectContaining({ id: key.id })]);
    const dup = await verifyRegistration(env.DB, OWNER, (await key.register(options, ORIGIN)) as never, "Again", RP, nowSec());
    expect(dup).toEqual({ ok: false, reason: "exists" });
    expect(await loginOptions(env.DB, PERSON, RP)).toBeNull();
    const get = (await loginOptions(env.DB, OWNER, RP))!;
    // An expired challenge doesn't work.
    const challenge = { value: get.challenge, exp: nowSec() + 300 };
    expect(await verifyLogin(env.DB, OWNER, challenge, (await key.signIn(get, ORIGIN)) as never, RP, nowSec() + 3600)).toEqual({ ok: false, reason: "expired" });
  });
});

describe("an owner's passkeys and the owners' password", () => {
  it("are forgotten once ADMIN_PASSWORD_HASH changes, and kept while it doesn't", async () => {
    const key = await addPasskey(OWNER);
    const jwt = await jwtFor(OWNER);
    // The first try with them ties them to the password they work under now.
    expect((await passkeyLogin(jwt, key)).res.status).toBe(200);
    expect((await passkeyLogin(jwt, key)).res.status).toBe(200);
    const count = async () => (await env.DB.prepare("SELECT COUNT(*) AS n FROM auth_factors WHERE email = ? AND kind = 'passkey'").bind(OWNER).first<{ n: number }>())!.n;
    expect(await count()).toBe(1);

    // A new owners' password (the documented response to a stolen session): the passkey added meanwhile stops working.
    const rotated = { ...LOGIN_ENV, ADMIN_PASSWORD_HASH: await hashPassword("another-long-owner-password-2026", 10_000) };
    const start = await call(loginJson("/_admin/login/passkey/options", jwt, {}), undefined, rotated);
    expect(start.status).toBe(404);
    expect(await count()).toBe(0);
  });

  it("are forgotten at the owner's first password sign-in after the change", async () => {
    await addPasskey(OWNER);
    const jwt = await jwtFor(OWNER);
    // Tied to the current password by a passkey offer.
    expect((await run(loginJson("/_admin/login/passkey/options", jwt, {}))).status).toBe(200);
    const next = "another-long-owner-password-2026";
    const rotated = { ...LOGIN_ENV, ADMIN_PASSWORD_HASH: await hashPassword(next, 10_000) };
    const res = await call(form("/_admin/login", jwt, { password: next }), undefined, rotated);
    expect([302, 303]).toContain(res.status);
    expect(await env.DB.prepare("SELECT 1 FROM auth_factors WHERE email = ? AND kind = 'passkey'").bind(OWNER).first()).toBeNull();
  });

  it("keeps no password in the tag it stores", async () => {
    await addPasskey(OWNER);
    expect((await run(loginJson("/_admin/login/passkey/options", await jwtFor(OWNER), {}))).status).toBe(200);
    const tag = (await env.DB.prepare("SELECT value FROM settings WHERE key = ?").bind(`owner_passkeys:${OWNER}`).first<{ value: string }>())!.value;
    expect(tag).toMatch(/^[A-Za-z0-9_-]{40,}$/);
    expect(tag).not.toContain(PASSWORD);
    expect(String(LOGIN_ENV.ADMIN_PASSWORD_HASH)).not.toContain(tag);
  });
});
