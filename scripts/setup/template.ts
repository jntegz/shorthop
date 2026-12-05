// The Wrangler config, rendered from one description. The setup wizard writes
// wrangler.jsonc with it; wrangler.example.jsonc is the same template with
// placeholder values (a test keeps the two in step).

import { existsSync, readFileSync } from "node:fs";
import { applyEdits, modify, parse, printParseErrorCode, type JSONPath, type ParseError } from "jsonc-parser";
import { parse as parseToml } from "smol-toml";
import { CHECKS_CRON, DIGEST_CRON, ROLLUP_CRON } from "../../src/shared/schedule";
import { DIGEST_PROVIDERS as PROVIDERS, type DigestProvider } from "../../src/shared/types";

export const CONFIG_FILE = "wrangler.jsonc";
export const EXAMPLE_FILE = "wrangler.example.jsonc";
/**
 * The Deploy to Cloudflare button's config. TOML on purpose: Wrangler and the
 * Vite plugin prefer wrangler.jsonc, so a config written by `npm run setup`
 * always wins locally, and the button only ever sees this one.
 */
export const BUTTON_FILE = "wrangler.toml";

export type Provider = DigestProvider;
export type AuthMode = "access+password" | "password";
export type Plan = "free" | "paid";
export type TokenScope = "create" | "full";

export interface SetupConfig {
  workerName: string;
  /** Empty in the example: Wrangler then asks or uses the only account. */
  accountId: string;
  /** Primary first. */
  shortDomains: string[];
  /** Empty means the primary short domain hosts the admin. */
  adminHost: string;
  fallbackUrl: string;
  authMode: AuthMode;
  accessTeamDomain: string;
  accessAud: string;
  adminEmail: string;
  /** Null until the namespace exists (the example has none). */
  kvId: string | null;
  d1Name: string;
  d1Id: string | null;
  aeDataset: string;
  /** The website analytics dataset (the WEB binding). */
  webDataset: string;
  plan: Plan;
  /** What API_TOKEN may do; only "full" lets it change and delete. */
  tokenScope: TokenScope;
  /** How far Strict-Transport-Security reaches: this host, or its subdomains too (src/worker/hsts.ts). */
  hsts: "host" | "subdomains";
  digestProvider: Provider;
  digestFrom: string;
  digestTo: string;
  mailgunDomain: string;
  mailgunRegion: "us" | "eu";
  /** Custom email API only, optional: auth header and JSON body template. Empty uses the defaults. */
  customAuth: string;
  customBody: string;
}

/** The committed example: placeholder values, no account or resource ids. */
export const EXAMPLE_CONFIG: SetupConfig = {
  workerName: "shorthop",
  accountId: "",
  shortDomains: ["sh.example"],
  adminHost: "",
  fallbackUrl: "https://example.com",
  authMode: "access+password",
  accessTeamDomain: "",
  accessAud: "",
  adminEmail: "owner@example.com",
  kvId: null,
  d1Name: "shorthop",
  d1Id: null,
  aeDataset: "shorthop_clicks",
  webDataset: "shorthop_web",
  plan: "free",
  tokenScope: "create",
  hsts: "host",
  digestProvider: "cloudflare",
  digestFrom: "digest@sh.example",
  digestTo: "owner@example.com",
  mailgunDomain: "",
  mailgunRegion: "us",
  customAuth: "",
  customBody: "",
};

/**
 * The website dataset for a config from before websites: next to its click
 * dataset ("links_clicks" → "links_web"), as a fresh install names them.
 */
export function webDatasetFor(aeDataset: string): string {
  return aeDataset.endsWith("_clicks") ? `${aeDataset.slice(0, -"_clicks".length)}_web` : `${aeDataset}_web`;
}

/** Every hostname the Worker needs a custom domain for. */
export function routeHosts(c: SetupConfig): string[] {
  return [...new Set([...c.shortDomains, ...(c.adminHost ? [c.adminHost] : [])])];
}

const j = (v: unknown) => JSON.stringify(v);

export function renderConfig(c: SetupConfig): string {
  const routes = routeHosts(c)
    .map((h) => `    { "pattern": ${j(h)}, "custom_domain": true }`)
    .join(",\n");
  const kv = c.kvId ? `{ "binding": "LINKS", "id": ${j(c.kvId)} }` : `{ "binding": "LINKS" }`;
  const d1Id = c.d1Id ? `\n      "database_id": ${j(c.d1Id)},` : "";
  const sendEmail =
    c.digestProvider === "cloudflare"
      ? `
  "send_email": [
    {
      "name": "DIGEST",
      // Cloudflare Email Service can only ever send the digest to this address.
      "destination_address": ${j(c.digestTo)},
      "allowed_sender_addresses": [${j(c.digestFrom)}]
    }
    // Optional: lets the "cloudflare" provider email invite and reset links to
    // the people in Settings → People. Needs Email Sending on Workers Paid
    // (docs/SETUP.md#people). Uncomment and use your sender address:
    // , { "name": "PEOPLE_MAIL", "allowed_sender_addresses": ["you@your-domain"] }
  ],
`
      : "";
  const mailgun =
    c.digestProvider === "mailgun"
      ? `
    "DIGEST_MAILGUN_DOMAIN": ${j(c.mailgunDomain)},
    "DIGEST_MAILGUN_REGION": ${j(c.mailgunRegion)},`
      : "";
  const custom =
    (c.customAuth ? `\n    "DIGEST_CUSTOM_AUTH": ${j(c.customAuth)},` : "") + (c.customBody ? `\n    "DIGEST_CUSTOM_BODY": ${j(c.customBody)},` : "");
  const account = c.accountId ? `\n  "account_id": ${j(c.accountId)},` : "";

  return `// Generated by \`npm run setup\` (scripts/setup/template.ts). Re-run the setup to
// change it, or edit it by hand: the setup reads it back. Secrets are never here.
{
  "$schema": "node_modules/wrangler/config-schema.json",
  "name": ${j(c.workerName)},${account}
  "main": "src/worker/index.ts",
  "compatibility_date": "2026-10-19",
  // global_fetch_strictly_public: the Worker's own fetches (link checks, previews,
  // webhooks) to hostnames in its zone go through Cloudflare like any visitor's,
  // so Access and WAF rules apply to them too.
  "compatibility_flags": ["nodejs_compat", "global_fetch_strictly_public"],
  "workers_dev": false,
  "preview_urls": false,
  // One custom domain per short domain, plus ADMIN_HOST. Each must be in a zone
  // in this Cloudflare account, with no DNS record of its own on the hostname.
  "routes": [
${routes}
  ],

  "assets": {
    "binding": "ASSETS",
    // No SPA fallback and no HTML auto-handling: every unknown path must reach
    // the Worker so it can be treated as a slug. Only exact files bypass it.
    "html_handling": "none",
    "not_found_handling": "none",
    // The admin shell goes through the Worker (auth check + CSP); its hashed
    // JS/CSS bundles are served straight from the asset store.
    "run_worker_first": ["/_admin/*", "!/_admin/assets/*"]
  },

  "kv_namespaces": [${kv}],
  "d1_databases": [
    {
      "binding": "DB",
      "database_name": ${j(c.d1Name)},${d1Id}
      "migrations_dir": "migrations"
    }
  ],
  "analytics_engine_datasets": [
    { "binding": "CLICKS", "dataset": ${j(c.aeDataset)} },
    // Website analytics events from /_t/script.js (src/worker/web/collect.ts).
    { "binding": "WEB", "dataset": ${j(c.webDataset)} }
  ],
  "ratelimits": [
    // Failed API-token attempts per client IP.
    { "name": "AUTH_LIMITER", "namespace_id": "1001", "simple": { "limit": 10, "period": 60 } },
    // Admin password attempts per client network (a burst brake; the lockout
    // that counts is kept in D1).
    { "name": "LOGIN_LIMITER", "namespace_id": "1002", "simple": { "limit": 5, "period": 60 } },
    // Password attempts on a protected short link, per client network and link.
    { "name": "LINK_PASSWORD_LIMITER", "namespace_id": "1003", "simple": { "limit": 10, "period": 60 } },
    // Shared statistics pages and payment webhooks, per client network.
    { "name": "PUBLIC_LIMITER", "namespace_id": "1004", "simple": { "limit": 120, "period": 60 } },
    // Website analytics events per client network, all sites together (a page sends a
    // few per view; this only stops floods of made-up traffic).
    { "name": "COLLECT_LIMITER", "namespace_id": "1005", "simple": { "limit": 300, "period": 60 } },
    // Code Mode runs (POST /api/mcp/code) per key or signed-in person.
    { "name": "CODE_LIMITER", "namespace_id": "1006", "simple": { "limit": 30, "period": 60 } }
  ],

  // Optional, Workers Paid only: Code Mode (/api/mcp/code, src/worker/mcp-code.ts)
  // runs an AI assistant's JavaScript in a sandbox without internet, which can
  // only call this API with the caller's own key. Uncomment, then deploy.
  // Without it, /api/mcp/code says so and the standard /api/mcp works as before.
  // "worker_loaders": [{ "binding": "LOADER" }],
  // Optional: Workers AI suggests slugs and tags and writes social previews in the
  // link form (src/worker/ai.ts), and can open the weekly digest with a short
  // summary (off until you turn it on in Settings). 10,000 neurons a day are free
  // on every plan; a suggestion uses a few. Uncomment to turn it on.
  // "ai": { "binding": "AI" },
  // Optional: a weekly backup to R2 (src/worker/backup.ts), Sundays from 04:00 UTC,
  // keeping the newest eight. Create the bucket first:
  // npx wrangler r2 bucket create shorthop-backups
  // "r2_buckets": [{ "binding": "BACKUPS", "bucket_name": "shorthop-backups" }],
  // Optional: links that serve an uploaded file, such as a PDF (src/worker/files.ts).
  // Create a bucket (npx wrangler r2 bucket create shorthop-files) and add it to
  // the list above: { "binding": "FILES", "bucket_name": "shorthop-files" }
  // Exact click limits: one counter per capped link, used only by links with a
  // limit (src/worker/click-cap.ts). SQLite-backed, so it works on the Free plan.
  "durable_objects": {
    "bindings": [{ "name": "CLICK_CAPS", "class_name": "ClickCap" }]
  },
  "migrations": [{ "tag": "v1", "new_sqlite_classes": ["ClickCap"] }],
${sendEmail}
  "triggers": {
    // Hourly at :15 (daily rollups at 01:15 UTC, website alerts the other hours),
    // weekly digest Mondays 07:00 UTC, destination checks every 30 minutes; the
    // 02:00 and 03:00 UTC ones do the cleanup and the revenue work instead
    // (src/shared/schedule.ts).
    "crons": [${j(ROLLUP_CRON)}, ${j(DIGEST_CRON)}, ${j(CHECKS_CRON)}]
  },

  "vars": {
    // "access+password" (or empty): Cloudflare Access in front of the admin
    // password. "password": the password alone. Anything else locks the admin.
    "ADMIN_AUTH": ${j(c.authMode)},
    // Cloudflare Access team domain ("yourteam.cloudflareaccess.com") and the
    // application's AUD tag. With Access on, the admin fails closed while empty.
    "ACCESS_TEAM_DOMAIN": ${j(c.accessTeamDomain)},
    "ACCESS_AUD": ${j(c.accessAud)},
    // The only Access identity allowed into the admin, comma-separated for more.
    "ADMIN_EMAIL": ${j(c.adminEmail)},
    // Needed to query Analytics Engine over its SQL API (with CF_ANALYTICS_TOKEN).
    "CF_ACCOUNT_ID": ${j(c.accountId)},
    // Short domains, comma-separated, primary first. New links default to the
    // primary; it also hosts the admin and the API unless ADMIN_HOST is set.
    "SHORT_DOMAINS": ${j(c.shortDomains.join(","))},
    // Optional separate host for the admin and the API (no short links there).
    "ADMIN_HOST": ${j(c.adminHost)},
    // Where "/" goes, and clicks when the link store can't be read. Referrals from its host count as "site".
    "FALLBACK_URL": ${j(c.fallbackUrl)},
    "KV_CACHE_TTL": "60",
    // The Analytics Engine dataset above (letters, digits and _ only).
    "AE_DATASET": ${j(c.aeDataset)},
    "AE_WEB_DATASET": ${j(c.webDataset)},
    // "free" or "paid". Sizes bulk work (republish pages, import batches, checks
    // per run) to the plan's subrequest limit, and System status checks the
    // password hash cost against it. Say "free" unless you pay for Workers.
    "WORKERS_PLAN": ${j(c.plan)},
    // What the API token may do: "create" reads links and statistics, creates
    // links and imports new ones; "full" does everything an owner can.
    "API_TOKEN_SCOPE": ${j(c.tokenScope)},
    // "off": the workers.dev address no longer serves the admin and the API once
    // SHORT_DOMAINS is set (with no domain yet it always does). Empty keeps it as
    // a way in when your domain breaks. Only matters with workers_dev on.
    "WORKERS_DEV_ADMIN": "off",
    // "host": browsers use HTTPS for each domain above. "subdomains": for their
    // subdomains too; only when every one of them serves HTTPS, since browsers
    // keep it for a year.
    "HSTS": ${j(c.hsts)},
    // Optional, with the AI binding above: the ID of an AI Gateway on this account.
    // Workers AI requests then go through it: a repeated suggestion comes from its
    // cache, and it shows their use (docs/CLOUDFLARE-FREE-TIER.md).
    // "AI_GATEWAY_ID": "shorthop",
    // Digest and alert delivery: ${PROVIDERS.join(", ")}.
    // Settings → Weekly digest → Set up email overrides the provider and sender
    // without a deploy. API keys and URLs are secrets (docs/SETUP.md#email).
    "DIGEST_PROVIDER": ${j(c.digestProvider)},
    "DIGEST_FROM": ${j(c.digestFrom)},
    // The only recipient.
    "DIGEST_TO": ${j(c.digestTo)},${mailgun}${custom}
    // Set to "1" only in .dev.vars. Honored solely on localhost/127.0.0.1.
    "DEV_AUTH_BYPASS": "",
    // With DEV_AUTH_BYPASS only: act as this person (a row in Settings → People)
    // to try their view locally. Empty means an owner.
    "DEV_AUTH_EMAIL": ""
  },

  "secrets": {
    // Set by \`npm run setup\`. VISITOR_SALT: mixed into the visitor hash.
    // ADMIN_PASSWORD_HASH: the owners' password, a PBKDF2 hash. SESSION_SECRET:
    // signs admin sessions. To log everyone out use Settings → Security → Log out
    // everyone, not a new SESSION_SECRET: without ENCRYPTION_KEY it also encrypts
    // authenticator-app secrets and the stored webhook, share and payment
    // secrets, which a new value makes unreadable. ENCRYPTION_KEY (optional,
    // recommended) encrypts them instead.
    // Optional, not listed: CF_ANALYTICS_TOKEN, the digest provider's keys,
    // API_TOKEN (a Bearer token for /api from before personal API keys) and
    // TURNSTILE_SECRET (the optional bot check, Settings → Access & security).
    // wrangler dev ignores them in .dev.vars.
    "required": ["VISITOR_SALT", "ADMIN_PASSWORD_HASH", "SESSION_SECRET"]
  },

  // The Worker's own log lines stay (errors, job results). Cloudflare's record of
  // every request and sampled traces are off: they carry full addresses, and some
  // of Shorthop's addresses hold secrets (share, invite and reset links, payment
  // webhooks). To debug a problem, turn them on for a while in the dashboard.
  "observability": {
    "enabled": true,
    "logs": { "enabled": true, "head_sampling_rate": 1, "invocation_logs": false },
    "traces": { "enabled": false }
  }
}
`;
}

type Raw = Record<string, unknown>;
const obj = (v: unknown): Raw => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Raw) : {});
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const str = (v: unknown, fallback = ""): string => (typeof v === "string" ? v : fallback);

export function parseJsonc(text: string, file: string): Raw {
  const errors: ParseError[] = [];
  const data = parse(text, errors, { allowTrailingComma: true });
  if (errors.length) throw new Error(`${file}: ${printParseErrorCode(errors[0]!.error)} at offset ${errors[0]!.offset}`);
  return obj(data);
}

/** Reads a config written by renderConfig (or edited by hand) back into its description. */
export function configFromText(text: string, file = CONFIG_FILE): SetupConfig {
  const raw = parseJsonc(text, file);
  const vars = obj(raw.vars);
  const kv = obj(arr(raw.kv_namespaces).map(obj).find((k) => k.binding === "LINKS"));
  const d1 = obj(arr(raw.d1_databases).map(obj).find((d) => d.binding === "DB"));
  const ae = obj(arr(raw.analytics_engine_datasets).map(obj).find((d) => d.binding === "CLICKS"));
  const web = obj(arr(raw.analytics_engine_datasets).map(obj).find((d) => d.binding === "WEB"));
  const provider = str(vars.DIGEST_PROVIDER, "cloudflare").trim().toLowerCase();
  const auth = str(vars.ADMIN_AUTH);
  // Rewriting an unknown value as the default would silently unlock a deliberately locked admin.
  if (!["", "access+password", "password"].includes(auth)) throw new Error(`${file}: ADMIN_AUTH is "${auth}"; use "access+password" or "password".`);
  const aeDataset = str(vars.AE_DATASET) || str(ae.dataset, EXAMPLE_CONFIG.aeDataset);
  return {
    workerName: str(raw.name, EXAMPLE_CONFIG.workerName),
    accountId: str(raw.account_id) || str(vars.CF_ACCOUNT_ID),
    shortDomains: str(vars.SHORT_DOMAINS)
      .split(",")
      .map((d) => d.trim().toLowerCase())
      .filter(Boolean),
    adminHost: str(vars.ADMIN_HOST).trim().toLowerCase(),
    fallbackUrl: str(vars.FALLBACK_URL),
    authMode: auth === "password" ? "password" : "access+password",
    accessTeamDomain: str(vars.ACCESS_TEAM_DOMAIN),
    accessAud: str(vars.ACCESS_AUD),
    adminEmail: str(vars.ADMIN_EMAIL),
    kvId: str(kv.id) || null,
    d1Name: str(d1.database_name, EXAMPLE_CONFIG.d1Name),
    d1Id: str(d1.database_id) || null,
    aeDataset,
    webDataset: str(vars.AE_WEB_DATASET) || str(web.dataset) || webDatasetFor(aeDataset),
    plan: str(vars.WORKERS_PLAN) === "paid" ? "paid" : "free",
    tokenScope: str(vars.API_TOKEN_SCOPE) === "full" ? "full" : "create",
    hsts: str(vars.HSTS) === "subdomains" ? "subdomains" : "host",
    digestProvider: (PROVIDERS as readonly string[]).includes(provider) ? (provider as Provider) : "off",
    digestFrom: str(vars.DIGEST_FROM),
    digestTo: str(vars.DIGEST_TO),
    mailgunDomain: str(vars.DIGEST_MAILGUN_DOMAIN),
    mailgunRegion: str(vars.DIGEST_MAILGUN_REGION) === "eu" ? "eu" : "us",
    customAuth: str(vars.DIGEST_CUSTOM_AUTH),
    // A body written as a JSON object is kept, as a string.
    customBody: typeof vars.DIGEST_CUSTOM_BODY === "object" && vars.DIGEST_CUSTOM_BODY ? JSON.stringify(vars.DIGEST_CUSTOM_BODY) : str(vars.DIGEST_CUSTOM_BODY),
  };
}

/** Vars the setup reads into SetupConfig and writes back: the wizard may have just changed them. */
const CONFIG_VARS = new Set([
  "ADMIN_AUTH",
  "ACCESS_TEAM_DOMAIN",
  "ACCESS_AUD",
  "ADMIN_EMAIL",
  "CF_ACCOUNT_ID",
  "SHORT_DOMAINS",
  "ADMIN_HOST",
  "FALLBACK_URL",
  "AE_DATASET",
  "AE_WEB_DATASET",
  "WORKERS_PLAN",
  "API_TOKEN_SCOPE",
  "HSTS",
  "DIGEST_PROVIDER",
  "DIGEST_FROM",
  "DIGEST_TO",
  "DIGEST_MAILGUN_DOMAIN",
  "DIGEST_MAILGUN_REGION",
  "DIGEST_CUSTOM_AUTH",
  "DIGEST_CUSTOM_BODY",
]);
/** Top-level keys renderConfig always writes from SetupConfig, or that this version decides (UPSTREAM_KEYS below). */
const RENDERED_KEYS = new Set(["$schema", "name", "account_id", "workers_dev", "routes", "kv_namespaces", "d1_databases", "analytics_engine_datasets", "send_email", "vars", "secrets"]);

/**
 * A freshly rendered config with what the owner added to their wrangler.jsonc by
 * hand: top-level settings the template only has as comments or not at all (ai,
 * r2_buckets, limits, ...), vars the setup doesn't manage (KV_CACHE_TTL, their own),
 * workers_dev, extra bindings, routes that aren't custom domains, the PEOPLE_MAIL
 * sender, and invocation logs or traces they chose to keep on. Everything else is
 * this version's, comments included.
 */
export function keepOwnSettings(rendered: string, ownText: string, file = CONFIG_FILE): string {
  const own = parseJsonc(ownText, file);
  const next = parseJsonc(rendered, file);
  let text = rendered;
  const set = (path: JSONPath, value: unknown) => {
    text = applyEdits(text, modify(text, path, value, { formattingOptions: { insertSpaces: true, tabSize: 2 } }));
  };

  for (const [key, value] of Object.entries(own)) if (!RENDERED_KEYS.has(key) && !UPSTREAM_KEYS.has(key) && !(key in next)) set([key], value);
  if (typeof own.workers_dev === "boolean" && own.workers_dev !== next.workers_dev) set(["workers_dev"], own.workers_dev);

  const nextVars = obj(next.vars);
  for (const [name, value] of Object.entries(obj(own.vars))) if (!CONFIG_VARS.has(name) && JSON.stringify(value) !== JSON.stringify(nextVars[name])) set(["vars", name], value);
  // Someone who turned workers_dev on before this setting existed keeps the admin there, their way in when a domain breaks.
  if (own.workers_dev === true && !("WORKERS_DEV_ADMIN" in obj(own.vars))) set(["vars", "WORKERS_DEV_ADMIN"], "");

  // Binding lists: the template's entries, with fields only the owner's has (preview ids), then their other bindings.
  for (const [list, id] of [["kv_namespaces", "binding"], ["d1_databases", "binding"], ["analytics_engine_datasets", "binding"], ["send_email", "name"]] as const) {
    const mine = arr(own[list]).map(obj);
    const theirs = arr(next[list]).map(obj);
    const merged = theirs.map((e) => ({ ...mine.find((m) => m[id] === e[id]), ...e }));
    // The digest's sender goes with the email provider, which the setup decides.
    merged.push(...mine.filter((m) => !theirs.some((e) => e[id] === m[id]) && m[id] !== "DIGEST"));
    if (merged.length && JSON.stringify(merged) !== JSON.stringify(theirs)) set([list], merged);
  }
  // Custom domains come from SHORT_DOMAINS and ADMIN_HOST, so a removed domain stays removed.
  const ownRoutes = arr(own.routes).filter((r) => obj(r).custom_domain !== true);
  if (ownRoutes.length) set(["routes"], [...arr(next.routes), ...ownRoutes]);

  // A config that already has invocation_logs has seen this choice: what it says about logging is deliberate.
  const logs = obj(obj(own.observability).logs);
  if (logs.invocation_logs === true) set(["observability", "logs", "invocation_logs"], true);
  if ("invocation_logs" in logs && obj(obj(own.observability).traces).enabled === true) set(["observability", "traces", "enabled"], true);
  return text;
}

/** wrangler.jsonc when the setup has written one, else the example (for local dev). */
export function localConfig(): { file: string; config: SetupConfig } {
  const file = existsSync(CONFIG_FILE) ? CONFIG_FILE : EXAMPLE_FILE;
  return { file, config: configFromText(readFileSync(file, "utf8"), file) };
}

/** Reserved names that can never be a real deployment's domain. */
export function isPlaceholderHost(host: string): boolean {
  return /\.(example|invalid|test|localhost)$/.test(host);
}

/** Why this config can't be deployed as it is, or an empty list. */
export function deployProblems(c: SetupConfig): string[] {
  const problems: string[] = [];
  if (!c.accountId) problems.push("account_id is missing.");
  if (!c.kvId) problems.push("The LINKS KV namespace has no id (Wrangler would create a new one).");
  if (!c.d1Id) problems.push("The DB database has no database_id (Wrangler would create a new one).");
  if (!c.shortDomains.length) problems.push("SHORT_DOMAINS is empty.");
  const placeholder = routeHosts(c).find(isPlaceholderHost);
  if (placeholder) problems.push(`${placeholder} is a placeholder domain.`);
  return problems;
}

/**
 * Entries this version needs that a wrangler.jsonc written by an older
 * version lacks. `npm run setup -- upgrade` adds them (and applies migrations).
 */
export function outdatedProblems(text: string, file = CONFIG_FILE): string[] {
  const raw = parseJsonc(text, file);
  const crons = arr(obj(raw.triggers).crons);
  const limiters = arr(raw.ratelimits).map((r) => obj(r).name);
  const objects = arr(obj(raw.durable_objects).bindings).map((b) => obj(b).name);
  const datasets = arr(raw.analytics_engine_datasets).map((d) => obj(d).binding);
  const problems: string[] = [];
  if (!crons.includes(ROLLUP_CRON)) problems.push(`The cron "${ROLLUP_CRON}" (hourly: daily rollups and website alerts) is missing from triggers.crons.`);
  if (!crons.includes(CHECKS_CRON)) problems.push(`The cron "${CHECKS_CRON}" (destination checks) is missing from triggers.crons.`);
  if (!crons.includes(DIGEST_CRON)) problems.push(`The cron "${DIGEST_CRON}" (the weekly digest, on Mondays) is missing from triggers.crons.`);
  if (!limiters.includes("LINK_PASSWORD_LIMITER")) problems.push("The LINK_PASSWORD_LIMITER rate limiter (password-protected links) is missing.");
  if (!limiters.includes("PUBLIC_LIMITER")) problems.push("The PUBLIC_LIMITER rate limiter (shared statistics pages and payment webhooks) is missing.");
  if (!limiters.includes("COLLECT_LIMITER")) problems.push("The COLLECT_LIMITER rate limiter (website analytics) is missing.");
  if (!datasets.includes("WEB")) problems.push("The WEB Analytics Engine dataset (website analytics) is missing.");
  if (!objects.includes("CLICK_CAPS")) problems.push("The CLICK_CAPS Durable Object and its migrations entry (click limits) are missing.");
  // Asks for a decision, not a value: true is fine, a config that has never said is the old default (on).
  if (obj(obj(raw.observability).logs).invocation_logs === undefined) problems.push("observability.logs.invocation_logs isn't set, so Cloudflare keeps a log of every request's full address, and those can hold secrets.");
  return problems;
}

/** The branch the Update Shorthop workflow opens its pull request from. */
export const UPDATE_BRANCH_PREFIX = "shorthop-update-";

/**
 * Why this Workers Builds branch must not deploy, or null. A pull request's
 * update branch hasn't been reviewed, and `npm run deploy` applies migrations
 * to the production database.
 */
export function buildBranchProblem(branch: string | undefined): string | null {
  if (!branch?.startsWith(UPDATE_BRANCH_PREFIX)) return null;
  return `${branch} is an update waiting for review: merge its pull request to deploy. Nothing was migrated or deployed. To stop these builds, turn off non-production branch builds (docs/SETUP.md#update-button).`;
}

// --- The Deploy to Cloudflare button ---------------------------------------------------------

/**
 * What the button deploys: workers.dev only, the admin password alone (the
 * ADMIN_PASSWORD secret the deploy page asks for), no email. Resource ids are
 * left out: the button creates the KV namespace and the D1 database.
 */
export const BUTTON_CONFIG: SetupConfig = {
  ...EXAMPLE_CONFIG,
  shortDomains: [],
  authMode: "password",
  adminEmail: "",
  digestProvider: "off",
  digestFrom: "",
  digestTo: "",
};

const BUTTON_HEADER = `# The Deploy to Cloudflare button's Wrangler config (see the README).
#
# In shorthop itself this file is generated: edit scripts/setup/template.ts and
# run \`npm run config:example\`. A wrangler.jsonc written by \`npm run setup\`
# wins over it locally.
#
# In your own copy of the repository, this file is yours: edit it on GitHub or
# GitLab and commit, and Workers Builds deploys the change. The button fills in
# the KV and D1 ids when it creates them.
`;

/** Comment lines before a key ("vars.SHORT_DOMAINS"). */
const BUTTON_COMMENTS: Record<string, string[]> = {
  compatibility_flags: [
    "global_fetch_strictly_public: the Worker's own fetches (link checks, previews,",
    "webhooks) to hostnames in its zone go through Cloudflare like any visitor's,",
    "so Access and WAF rules apply to them too.",
  ],
  workers_dev: [
    "Served on shorthop.<your-subdomain>.workers.dev. Once your short domain works, set it",
    "to false: rate-limiting rules in your zone don't cover the workers.dev address.",
  ],
  preview_urls: [
    "",
    "Your short domains: one entry each, for a domain in a zone on this account,",
    "plus SHORT_DOMAINS below (docs/SETUP.md#deploy-button).",
    'routes = [{ pattern = "go.example.com", custom_domain = true }]',
  ],
  "vars.ADMIN_AUTH": ['"password": the ADMIN_PASSWORD secret alone. Cloudflare Access can come later (docs/SETUP.md#access).'],
  "vars.CF_ACCOUNT_ID": ["Your account ID: with the CF_ANALYTICS_TOKEN secret, it makes the stats readable (docs/SETUP.md#analytics)."],
  "vars.SHORT_DOMAINS": ["Short domains, comma-separated, primary first. Each needs a route above. Links can't be created until one is set."],
  "vars.FALLBACK_URL": ['Where "/" goes, and clicks when the link store can\'t be read. Your own site.'],
  "vars.WORKERS_PLAN": ['"free" or "paid": sizes republish pages, import batches and checks per run to the plan\'s limit, and how strongly link passwords are hashed. Say "free" unless you pay for Workers.'],
  "vars.HSTS": ['"host": browsers use HTTPS for your domains. "subdomains": for their subdomains too; only when all of them serve HTTPS (browsers keep it for a year).'],
  "vars.DIGEST_PROVIDER": ["Email is off. Turn it on in the admin: Settings → Statistics & email → Set up email."],
};

const isTable = (v: unknown): v is Raw => typeof v === "object" && v !== null && !Array.isArray(v);

function tomlValue(v: unknown): string {
  if (typeof v === "string") return JSON.stringify(v);
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  if (Array.isArray(v)) return `[${v.map(tomlValue).join(", ")}]`;
  return `{ ${Object.entries(obj(v))
    .map(([k, x]) => `${k} = ${tomlValue(x)}`)
    .join(", ")} }`;
}

/** TOML for a parsed config: tables for objects, [[arrays]] for top-level lists of objects, inline tables inside those. */
function toToml(root: Raw, comments: Record<string, string[]>): string {
  const out: string[] = [];
  const emit = (path: string[], table: Raw, header: string | null, inline: boolean) => {
    if (header) out.push("", header);
    const nested: [string, unknown][] = [];
    for (const [k, v] of Object.entries(table)) {
      const tableArray = path.length === 0 && Array.isArray(v) && v.length > 0 && v.every(isTable);
      if ((isTable(v) && !inline) || tableArray) {
        nested.push([k, v]);
        continue;
      }
      const key = [...path, k].join(".");
      if (key !== "preview_urls") for (const c of comments[key] ?? []) out.push(c ? `# ${c}` : "#");
      out.push(`${k} = ${tomlValue(v)}`);
      if (key === "preview_urls") for (const c of comments[key] ?? []) out.push(c ? `# ${c}` : "");
    }
    for (const [k, v] of nested) {
      const p = [...path, k];
      if (Array.isArray(v)) for (const item of v) emit(p, obj(item), `[[${p.join(".")}]]`, true);
      else emit(p, obj(v), `[${p.join(".")}]`, path.length > 0);
    }
  };
  emit([], root, null, false);
  return `${out.join("\n")}\n`;
}

/** wrangler.toml for the button, from the same template as every other config. */
export function renderButtonConfig(c: SetupConfig = BUTTON_CONFIG): string {
  const raw = parseJsonc(renderConfig(c), BUTTON_FILE);
  delete raw.$schema;
  // Added by the owner once they have a domain.
  delete raw.routes;
  // The deploy page asks for ADMIN_PASSWORD (.dev.vars.example); the rest is generated in D1.
  delete raw.secrets;
  raw.workers_dev = true;
  // The button's install starts on workers.dev: the admin stays there until the owner says otherwise.
  (raw.vars as Record<string, unknown>).WORKERS_DEV_ADMIN = "";
  return `${BUTTON_HEADER}\n${toToml(raw, BUTTON_COMMENTS)}`;
}

/** Top-level keys the new version decides: its bindings, limits, schedules and runtime. */
const UPSTREAM_KEYS = new Set(["main", "compatibility_date", "compatibility_flags", "preview_urls", "assets", "ratelimits", "durable_objects", "migrations", "triggers", "observability"]);
/** Binding lists merged entry by entry: the owner's ids and names, the new version's shape. */
const BINDING_LISTS: Record<string, string[]> = {
  kv_namespaces: ["id", "preview_id"],
  d1_databases: ["database_id", "database_name", "preview_database_id"],
  analytics_engine_datasets: ["dataset"],
};

/**
 * A copy's wrangler.toml brought up to this version (the Update Shorthop
 * workflow, scripts/setup/update-copy.ts): this version's button config with
 * the owner's values on top. Theirs: name, routes, workers_dev, every var they
 * set, resource ids and dataset names (by binding), and top-level keys this
 * version doesn't have (send_email, account_id). Ours: crons, rate limiters,
 * Durable Objects, assets and everything else.
 */
export function mergeButtonConfig(ownText: string, upstreamText = renderButtonConfig()): string {
  // Through JSON: smol-toml builds null-prototype objects.
  const own = JSON.parse(JSON.stringify(parseToml(ownText))) as Raw;
  const upstream = JSON.parse(JSON.stringify(parseToml(upstreamText))) as Raw;
  // Routes go where the button config's comment about them is.
  const merged: Raw = {};
  for (const [key, value] of Object.entries(upstream)) {
    merged[key] = value;
    if (key === "preview_urls" && own.routes !== undefined) merged.routes = own.routes;
  }
  for (const key of ["name", "workers_dev", "routes"]) if (key in own) merged[key] = own[key];
  for (const [key, value] of Object.entries(own)) if (!(key in merged) && !UPSTREAM_KEYS.has(key)) merged[key] = value;

  const ownVars = obj(own.vars);
  const vars = { ...obj(merged.vars), ...ownVars };
  for (const [list, fields] of Object.entries(BINDING_LISTS)) {
    const ownEntries = arr(own[list]).map(obj);
    const entries = arr(merged[list]).map(obj);
    for (const entry of entries) {
      const mine = ownEntries.find((e) => e.binding === entry.binding);
      for (const f of fields) if (mine && f in mine) entry[f] = mine[f];
    }
    // The owner's extra bindings stay.
    entries.push(...ownEntries.filter((e) => !entries.some((x) => x.binding === e.binding)));
    if (entries.length) merged[list] = entries;
  }
  // A copy from before websites: name the new dataset after its click dataset, as setup does.
  const datasets = arr(merged.analytics_engine_datasets).map(obj);
  const web = datasets.find((d) => d.binding === "WEB");
  if (web && !arr(own.analytics_engine_datasets).some((d) => obj(d).binding === "WEB")) {
    const clicks = str(ownVars.AE_DATASET) || str(datasets.find((d) => d.binding === "CLICKS")?.dataset, EXAMPLE_CONFIG.aeDataset);
    web.dataset = str(ownVars.AE_WEB_DATASET) || webDatasetFor(clicks);
  }
  if (web) vars.AE_WEB_DATASET = str(web.dataset);
  merged.vars = vars;
  // With routes of their own, the commented-out example goes.
  const comments = merged.routes === undefined ? BUTTON_COMMENTS : { ...BUTTON_COMMENTS, preview_urls: BUTTON_COMMENTS.preview_urls!.filter((c) => !c.startsWith("routes = ")) };
  return `${BUTTON_HEADER}\n${toToml(merged, comments)}`;
}
