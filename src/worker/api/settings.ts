import { Hono } from "hono";
import { z } from "zod";
import { HOSTNAME_RE } from "../../shared/domains";
import { NOT_FOUND_IMAGE_MAX_BYTES } from "../../shared/not-found";
import { can } from "../../shared/permissions";
import { deadLinkSchema, digestSettingsSchema, historySettingsSchema, mailSettingsSchema, notFoundSchema, purgeDomainSchema, settingsSchema, turnstileSchema, twoFactorRuleSchema } from "../../shared/schemas";
import { validateUtmTemplate } from "../../shared/target";
import type { MailSetupDTO, PurgeDomainDTO, SettingsDTO, TurnstileDTO } from "../../shared/types";
import { aeAvailable } from "../ae";
import { readCapped } from "../body";
import { accessConfigured, adminAuthMode, fullTokenScope, seesMisses } from "../auth";
import { claimSlot, getDefaultUtm, getSetting, nowSec, setSettingStmt, statsSince } from "../db";
import { historyPolicy, saveHistoryPolicy } from "../history";
import { getDeadLinkPage, saveDeadLinkSettings } from "../dead-link";
import { aiAvailable } from "../ai";
import { digestData, renderDigest, runDigest } from "../digest";
import { DIGEST_AI_KEY, digestAiOn, digestLines } from "../digest-ai";
import { autoClearDemo, clearDemo, demoStatus } from "../demo";
import { checkDomain } from "../dns-check";
import { purgeDomain } from "../domain-purge";
import { configuredAdminHost, configuredDomains, domainsOf } from "../domains";
import { checkAndAlert, forgetJob, recordJob, systemHealth, trackedRollup } from "../health";
import { validate, type AppEnv } from "../hono";
import { applyMailSettings, mailerStatus, mailProviders, mailSettings, mailSettingsKey, providerName } from "../mailer";
import { deleteNotFoundImage, getNotFoundPage, notFoundImage, saveNotFoundImage, saveNotFoundSettings, sniffImageType } from "../not-found";
import { pendingRollup } from "../rollup";
import { clearSessionCookie, loginConfig, revokeAllSessions, securitySummary } from "../session";
import { saveTurnstileStmt, turnstileSecret, turnstileSettings } from "../turnstile";
import { peopleWithoutTwoFactor, setTwoFactorRequiredStmt, twoFactorRequired } from "../two-factor";
import { TOO_MANY_UPLOADS, withinLimit } from "./previews";

/** The two-factor rule for Settings → Security, and who doesn't have it yet. */
async function twoFactorRule(env: Env): Promise<{ require2fa: boolean; peopleWithout2fa: number }> {
  const [require2fa, peopleWithout2fa] = await Promise.all([twoFactorRequired(env.DB), peopleWithoutTwoFactor(env)]);
  return { require2fa, peopleWithout2fa };
}
import { appVersion } from "../version";

const DIGEST_TEST_KEY = "digest_test_at";
const DIGEST_TEST_INTERVAL_SEC = 60;
const TEST_ALERT_KEY = "health_test_alert_at";
const ROLLUP_KEY = "rollup_manual_at";

/**
 * The System status checks a key or the API token gets the details of: whether
 * the service is running, nothing about sign-in, secrets, email, payments or
 * backups. A list, so a new check stays private until it is added here.
 */
export const KEY_CHECK_DETAILS: ReadonlySet<string> = new Set(["kv", "d1", "ae", "rollup", "links", "collect", "domains", "fallback"]);
/** What even an API token with API_TOKEN_SCOPE="full" doesn't get the details of: how sign-in, secrets and email are set up. */
const SESSION_CHECK_DETAILS: ReadonlySet<string> = new Set(["security", "password", "secrets", "digest", "alert", "devbypass", "workersdev", "webhookkeys"]);

export const settingsApi = new Hono<AppEnv>()
  .get("/", async (c) => {
    // Sample data goes once a real domain is configured (the daily cron checks too).
    await autoClearDemo(c.env);
    // Login activity is for admins in the admin, not for a key or token that may sit in a script or on a phone.
    const actor = c.get("actor");
    const admin = actor.role === "admin" && actor.via === "session";
    const [defaultUtm, lastRolled, rollupPending, lastDigestWeek, security, perDomain, demo, since, digestAi, history] = await Promise.all([
      getDefaultUtm(c.env.DB),
      getSetting(c.env.DB, "last_rolled"),
      pendingRollup(c.env),
      getSetting(c.env.DB, "last_digest_week"),
      admin ? Promise.all([securitySummary(c.env.DB, nowSec()), twoFactorRule(c.env)]).then(([summary, rule]) => ({ ...summary, ...rule })) : null,
      c.env.DB.prepare("SELECT domain, COUNT(*) AS n FROM links GROUP BY domain").all<{ domain: string; n: number }>(),
      demoStatus(c.env.DB),
      statsSince(c.env.DB),
      digestAiOn(c.env),
      historyPolicy(c.env.DB),
    ]);
    const list = configuredDomains(c.env);
    const digest = mailerStatus(applyMailSettings(c.env, await mailSettings(c.env.DB)));
    const settings: SettingsDTO = {
      defaultUtm,
      statsSince: since,
      domains: list,
      primaryDomain: list[0] ?? "",
      adminHost: configuredAdminHost(c.env),
      linksPerDomain: Object.fromEntries(perDomain.results.map((r) => [r.domain, r.n])),
      demo,
      aeAvailable: aeAvailable(c.env),
      lastRolled,
      rollupPending,
      lastDigestWeek,
      digestAi,
      history,
      digestTo: admin ? c.env.DIGEST_TO : null,
      digestProvider: providerName(digest.provider),
      // It names the secrets that are missing: not for a key or token (like /settings/mail).
      digestProblem: actor.via === "session" ? digest.problem : null,
      security: security && {
        email: actor.email,
        mode: adminAuthMode(c.env) ?? "access+password",
        accessConfigured: accessConfigured(c.env),
        passwordConfigured: loginConfig(c.env) !== null,
        sessionExpiresAt: c.get("sessionExp") ?? null,
        ...security,
      },
    };
    return c.json(settings);
  })

  .put("/", validate("json", settingsSchema), async (c) => {
    const { defaultUtm } = c.req.valid("json");
    const err = validateUtmTemplate(defaultUtm);
    if (err) return c.json({ error: err }, 400);
    await setSettingStmt(c.env.DB, "default_utm", defaultUtm).run();
    // Links using the default template need republishing: the client follows
    // up with /resync so each call stays small.
    return c.json({ defaultUtm, resyncRequired: true });
  })

  .get("/not-found", async (c) => c.json({ page: await getNotFoundPage(c.env), fallbackUrl: c.env.FALLBACK_URL }))

  .put("/not-found", validate("json", notFoundSchema), async (c) => {
    const settings = c.req.valid("json");
    await saveNotFoundSettings(c.env, settings);
    return c.json({ settings });
  })

  .get("/not-found/image", async (c) => {
    const img = await notFoundImage(c.env, true);
    if (!img) return c.json({ error: "No image" }, 404);
    return c.body(img.bytes, 200, { "Content-Type": img.type });
  })

  .put("/not-found/image", async (c) => {
    // A KV write, as preview images are, on the same budget.
    if (!(await withinLimit(c.env, `upload:${c.get("identity")}`))) return c.json({ error: TOO_MANY_UPLOADS }, 429);
    // Refuse oversized uploads without buffering them (the form adds a little to the file).
    const raw = await readCapped(c.req.raw, NOT_FOUND_IMAGE_MAX_BYTES + 16 * 1024);
    if (!raw) return c.json({ error: "The image must be 512 KB or smaller" }, 413);
    const body = await new Request(c.req.url, { method: "PUT", headers: c.req.raw.headers, body: raw }).formData().then((f) => Object.fromEntries(f));
    const file = body.file;
    if (!(file instanceof File)) return c.json({ error: "Choose an image file" }, 400);
    if (file.size > NOT_FOUND_IMAGE_MAX_BYTES) return c.json({ error: "The image must be 512 KB or smaller" }, 400);
    const bytes = await file.arrayBuffer();
    const type = sniffImageType(new Uint8Array(bytes));
    if (!type) return c.json({ error: "Use a PNG, JPEG, GIF or WebP image" }, 400);
    return c.json({ image: await saveNotFoundImage(c.env, bytes, type) });
  })

  .delete("/not-found/image", async (c) => {
    await deleteNotFoundImage(c.env);
    console.log(JSON.stringify({ message: "not-found image deleted", by: c.get("identity") }));
    return c.json({ image: null });
  })

  .get("/dead-link", async (c) => {
    const [page, notFound] = await Promise.all([getDeadLinkPage(c.env), getNotFoundPage(c.env)]);
    // Where visitors go when the redirect URL is left empty.
    return c.json({ page, defaultRedirectUrl: notFound.buttonUrl || c.env.FALLBACK_URL });
  })

  .put("/dead-link", validate("json", deadLinkSchema), async (c) => {
    const page = c.req.valid("json");
    await saveDeadLinkSettings(c.env, page);
    return c.json({ page });
  })

  .post("/rollup", async (c) => {
    // Each run reads Analytics Engine and writes D1, and keys may call this: one a minute.
    const wait = await claimSlot(c.env.DB, ROLLUP_KEY, 60);
    if (wait !== null) return c.json({ error: `The rollup ran less than a minute ago. Try again in ${wait} seconds.` }, 429);
    return c.json(await trackedRollup(c.env));
  })

  .get("/health", async (c) => {
    const health = await systemHealth(c.env);
    const { via } = c.get("actor");
    if (via === "session") return c.json(health);
    // A key or the default token sees every check's status, but only the listed checks' details, and no error text (it can quote anything).
    const full = via === "token" && fullTokenScope(c.env);
    const open = (ch: (typeof health.checks)[number]) => (full ? !SESSION_CHECK_DETAILS.has(ch.id) : KEY_CHECK_DETAILS.has(ch.id) && ch.status !== "error");
    const checks = health.checks.map((ch) => (open(ch) ? ch : { ...ch, detail: "Open System status in the admin for the details.", fix: undefined, docs: undefined }));
    return c.json({ ...health, checks, alertsTo: null, lastAlert: full ? health.lastAlert : null });
  })

  .get("/version", async (c) => c.json(await appVersion(c.env)))

  .post("/health/test-alert", async (c) => {
    // One test a minute, as for the digest: each sends a real email, and keys may call this.
    const wait = await claimSlot(c.env.DB, TEST_ALERT_KEY, 60);
    if (wait !== null) return c.json({ error: `A test was sent less than a minute ago. Try again in ${wait} seconds.` }, 429);
    return c.json(await checkAndAlert(c.env, new Date(), true));
  })

  // How long deleted links and earlier versions are kept. What a shorter time no longer covers goes at the next daily cleanup.
  .put("/history", validate("json", historySettingsSchema), async (c) => {
    const history = c.req.valid("json");
    await saveHistoryPolicy(c.env.DB, history);
    console.log(JSON.stringify({ message: "link history settings changed", ...history, by: c.get("identity") }));
    return c.json({ history });
  })

  // Whether the digest opens with lines written by Workers AI (src/worker/digest-ai.ts).
  .put("/digest", validate("json", digestSettingsSchema), async (c) => {
    const { aiSummary } = c.req.valid("json");
    if (aiSummary && !aiAvailable(c.env)) return c.json({ error: "Workers AI isn't set up: add the AI binding (docs/CLOUDFLARE-FREE-TIER.md)." }, 501);
    await setSettingStmt(c.env.DB, DIGEST_AI_KEY, aiSummary ? "1" : "0").run();
    console.log(JSON.stringify({ message: aiSummary ? "digest AI summary on" : "digest AI summary off", by: c.get("identity") }));
    return c.json({ aiSummary });
  })

  .get("/digest/preview", async (c) => {
    // The digest lists each website's revenue, missed visits and broken destinations:
    // each part only for people who may see it elsewhere in the admin.
    const actor = c.get("actor");
    const raw = await digestData(c.env);
    const data = {
      ...raw,
      websites: can(actor, "revenue.view") ? raw.websites : [],
      misses: seesMisses(actor, c.env) ? raw.misses : [],
      notWorking: can(actor, "health.manage") ? raw.notWorking : [],
    };
    const { primary } = domainsOf(c.env);
    // Written from what this person may see, so it can differ from the email's. On the same budget as the link form's suggestions.
    const lines = (await digestAiOn(c.env)) && (await withinLimit(c.env, `ai:${c.get("identity")}`)) ? await digestLines(c.env, data, primary) : [];
    return c.json({ ...renderDigest(data, new URL(c.req.url).origin, primary, lines), week: data.week });
  })

  .post("/digest/test", async (c) => {
    // One test a minute: each sends real email (and runs the rollup), and the API token may call this.
    const wait = await claimSlot(c.env.DB, DIGEST_TEST_KEY, DIGEST_TEST_INTERVAL_SEC);
    if (wait !== null) return c.json({ error: `A test was sent less than a minute ago. Try again in ${wait} seconds.` }, 429);
    const result = await runDigest(c.env, new Date(), true);
    // A test that went through shows the email works again; the next Monday's run records itself.
    if (result.status === "sent") await recordJob(c.env.DB, "digest", true);
    // The reason can name a missing secret: for people in the admin only.
    if (c.get("actor").via !== "session" && "reason" in result) return c.json({ ...result, reason: "Open System status in the admin for the details." });
    return c.json(result);
  })

  .get("/mail", async (c) => {
    // Which secrets are set and the recipient: admin sessions only (its rule in src/worker/permissions.ts).
    const saved = await mailSettings(c.env.DB);
    const env = applyMailSettings(c.env, saved);
    const e = env as unknown as Record<string, string | undefined>;
    const setup: MailSetupDTO = {
      provider: mailerStatus(env).provider,
      from: env.DIGEST_FROM ?? "",
      to: env.DIGEST_TO,
      mailgunDomain: e.DIGEST_MAILGUN_DOMAIN ?? "",
      mailgunRegion: e.DIGEST_MAILGUN_REGION === "eu" ? "eu" : "us",
      customized: saved !== null,
      defaults: { provider: mailerStatus(c.env).provider, from: c.env.DIGEST_FROM ?? "" },
      providers: mailProviders(env),
    };
    return c.json(setup);
  })

  // Picks a provider and sender. Keys, URLs and the recipient stay in Wrangler config.
  .put("/mail", validate("json", mailSettingsSchema), async (c) => {
    const settings = c.req.valid("json");
    await setSettingStmt(c.env.DB, mailSettingsKey, JSON.stringify(settings)).run();
    // Failures recorded with the old setup don't say anything about the new one.
    await forgetJob(c.env.DB, "digest", "alert");
    console.log(JSON.stringify({ message: "mail settings changed", provider: settings.provider, by: c.get("identity") }));
    return c.json({ settings, problem: mailerStatus(applyMailSettings(c.env, settings)).problem });
  })

  .delete("/mail", async (c) => {
    await c.env.DB.prepare("DELETE FROM settings WHERE key = ?").bind(mailSettingsKey).run();
    await forgetJob(c.env.DB, "digest", "alert");
    console.log(JSON.stringify({ message: "mail settings reset", by: c.get("identity") }));
    return c.json({ reset: true });
  })

  .get(
    "/domains/check",
    validate("query", z.object({ domain: z.string().trim().toLowerCase().regex(HOSTNAME_RE, "Enter a domain such as links.example.com") })),
    async (c) => {
      // Each check makes DNS and HTTPS requests: per person, on the public limiter's budget.
      try {
        const { success } = await c.env.PUBLIC_LIMITER.limit({ key: `domain-check:${c.get("identity")}` });
        if (!success) return c.json({ error: "Too many domain checks in a minute. Try again shortly." }, 429);
      } catch (err) {
        console.error(JSON.stringify({ message: "domain check rate limiter failed", error: String(err) }));
      }
      return c.json(await checkDomain(c.env, c.req.valid("query").domain));
    },
  )

  .post("/domains/purge", validate("json", purgeDomainSchema), async (c) => {
    // Admin sessions only, like revoking sessions (its rule in src/worker/permissions.ts): a leaked key must not wipe a domain.
    const { domain } = c.req.valid("json");
    const result = await purgeDomain(c.env, domain);
    if (result.done) console.log(JSON.stringify({ message: "domain data deleted", domain, email: c.get("identity") }));
    return c.json({ domain, ...result } satisfies PurgeDomainDTO);
  })

  .delete("/demo", async (c) => {
    const removed = await clearDemo(c.env);
    console.log(JSON.stringify({ message: "sample data removed", by: c.get("identity") }));
    return c.json({ removed });
  })

  .post("/sessions/revoke", async (c) => {
    // Signed-in admins only (the rule says so too): no API key or token may lock everyone out.
    const actor = c.get("actor");
    if (actor.via !== "session") return c.json({ error: "Not available with an API key" }, 403);
    await revokeAllSessions(c.env.DB);
    console.log(JSON.stringify({ message: "admin sessions revoked", email: actor.email }));
    c.header("Set-Cookie", clearSessionCookie());
    return c.json({ revoked: true });
  })

  // "Require two-factor sign-in for everyone". Nobody is signed out at once: a session
  // without a method ends at its next request, and they set it up at their next login.
  .put("/two-factor", validate("json", twoFactorRuleSchema), async (c) => {
    const { required } = c.req.valid("json");
    if (required && !loginConfig(c.env)) return c.json({ error: "Two-factor sign-in needs the admin password login first." }, 400);
    // Sessions without a method end as soon as it's on: this one too, so it comes first.
    if (required && !(await c.env.DB.prepare("SELECT 1 FROM auth_factors WHERE email = ?").bind(c.get("actor").email).first())) {
      return c.json({ error: "Set up two-factor sign-in for yourself first (Settings → Access & security → Two-factor sign-in), then require it.", code: "own_2fa_missing" }, 409);
    }
    await setTwoFactorRequiredStmt(c.env.DB, required).run();
    console.log(JSON.stringify({ message: required ? "two-factor sign-in required" : "two-factor sign-in optional", by: c.get("identity") }));
    return c.json(await twoFactorRule(c.env));
  })

  // The optional Turnstile bot check. Saving a site key keeps it off: it turns
  // on only on /_admin/bot-check, after a check passes with it and the secret.
  .get("/turnstile", async (c) => {
    const s = await turnstileSettings(c.env.DB);
    const dto: TurnstileDTO = { ...s, secretSet: Boolean(turnstileSecret(c.env)), hostname: new URL(c.req.url).hostname };
    return c.json(dto);
  })

  .put("/turnstile", validate("json", turnstileSchema), async (c) => {
    const { siteKey } = c.req.valid("json");
    await saveTurnstileStmt(c.env.DB, { enabled: false, siteKey }).run();
    console.log(JSON.stringify({ message: "bot check site key saved", by: c.get("identity") }));
    const dto: TurnstileDTO = { enabled: false, siteKey, secretSet: Boolean(turnstileSecret(c.env)), hostname: new URL(c.req.url).hostname };
    return c.json(dto);
  })

  .delete("/turnstile", async (c) => {
    const s = await turnstileSettings(c.env.DB);
    await saveTurnstileStmt(c.env.DB, { enabled: false, siteKey: s.siteKey }).run();
    console.log(JSON.stringify({ message: "bot check turned off", by: c.get("identity") }));
    const dto: TurnstileDTO = { enabled: false, siteKey: s.siteKey, secretSet: Boolean(turnstileSecret(c.env)), hostname: new URL(c.req.url).hostname };
    return c.json(dto);
  });
