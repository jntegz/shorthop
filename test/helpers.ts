import { createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import { resetDaySaltCache } from "../src/worker/analytics";
import { resetApiFailureBudget } from "../src/worker/auth";
import type { KvLink } from "../src/worker/db";
import { resetDeadLinkCache } from "../src/worker/dead-link";
import worker from "../src/worker/index";
import { resetMissPolicyCache } from "../src/worker/misses";
import { resetNotFoundCache } from "../src/worker/not-found";
import { resetSlugRecoveryCache } from "../src/worker/redirect";
import { resetClaimLimits } from "../src/worker/revenue/match";
import { resetSiteCaches } from "../src/worker/web/sites";
import { resetClickTokenUse } from "../src/worker/web/token";

export const ORIGIN = "https://sh.example";
export const API = `${ORIGIN}/api`;
/** The legacy API_TOKEN secret, as vitest.config.ts binds it. */
export const API_TOKEN = "test-api-token-0123456789abcdef";
export const bearer = { Authorization: `Bearer ${API_TOKEN}` };

/** Personal keys only work where people can sign in (apiShut in src/worker/auth.ts): requests with one get Access settings unless a test sets its own. */
const ACCESS_SET = { ACCESS_TEAM_DOMAIN: "team.cloudflareaccess.com", ACCESS_AUD: "aud-tag-123" } as Partial<Env>;

/** Calls the Worker and waits for its background work (analytics) to finish. */
export async function call(input: string | Request, init?: RequestInit, envOverride: Partial<Env> = {}): Promise<Response> {
  const request = typeof input === "string" ? new Request(input, init) : input;
  const ctx = createExecutionContext();
  const withKey = /^Bearer shp_/.test(request.headers.get("Authorization") ?? "") ? ACCESS_SET : {};
  const res = await worker.fetch(request as Parameters<typeof worker.fetch>[0], { ...env, ...withKey, ...envOverride }, ctx);
  await waitOnExecutionContext(ctx);
  return res;
}

export function captureClicks() {
  const points: AnalyticsEngineDataPoint[] = [];
  const CLICKS = { writeDataPoint: (p?: AnalyticsEngineDataPoint) => void (p && points.push(p)) } as AnalyticsEngineDataset;
  return { points, CLICKS };
}

export async function putLink(slug: string, link: Partial<KvLink> & { u: string }, domain = "sh.example"): Promise<void> {
  await env.LINKS.put(`${domain}/${slug}`, JSON.stringify({ a: 1, e: null, utm: 0, qp: 0, ...link }));
}

/** Ends the waits between tests of a webhook, resends, connection checks and imports (claimSlot), as a few seconds would. */
export const skipWaits = () => env.DB.prepare("DELETE FROM settings WHERE key LIKE 'send_at:%'").run();

export function json(body: unknown, headers: Record<string, string> = {}): RequestInit {
  return { method: "POST", headers: { "Content-Type": "application/json", ...bearer, ...headers }, body: JSON.stringify(body) };
}

/** Turns automatic destination checks on (they're off until someone activates them). */
export async function enableChecks(everyHours = 24): Promise<void> {
  const res = await call(`${API}/checks/settings`, { ...json({ enabled: true, everyHours }), method: "PUT" });
  if (!res.ok) throw new Error(`enableChecks: HTTP ${res.status}`);
}

/** Clears D1 rows, settings state and KV between tests (storage is shared per file). */
export async function resetData(): Promise<void> {
  resetApiFailureBudget();
  resetMissPolicyCache();
  resetNotFoundCache();
  resetDaySaltCache();
  resetDeadLinkCache();
  resetSiteCaches();
  resetSlugRecoveryCache();
  resetClaimLimits();
  resetClickTokenUse();
  await env.DB.batch([
    env.DB.prepare("DELETE FROM links"),
    env.DB.prepare("DELETE FROM target_checks"),
    env.DB.prepare("DELETE FROM link_versions"),
    env.DB.prepare("DELETE FROM preview_images"),
    env.DB.prepare("DELETE FROM files"),
    env.DB.prepare("DELETE FROM utm_presets"),
    env.DB.prepare("DELETE FROM webhook_deliveries"),
    env.DB.prepare("DELETE FROM webhooks"),
    env.DB.prepare("DELETE FROM link_milestones"),
    env.DB.prepare("DELETE FROM daily_stats"),
    env.DB.prepare("DELETE FROM daily_dims"),
    env.DB.prepare("DELETE FROM auth_failures"),
    env.DB.prepare("DELETE FROM login_events"),
    env.DB.prepare("DELETE FROM auth_factors"),
    env.DB.prepare("DELETE FROM recovery_codes"),
    env.DB.prepare("DELETE FROM auth_challenges"),
    env.DB.prepare("DELETE FROM api_keys"),
    env.DB.prepare("DELETE FROM users"),
    env.DB.prepare("DELETE FROM sites"),
    env.DB.prepare("DELETE FROM web_sessions"),
    env.DB.prepare("DELETE FROM web_visitors"),
    env.DB.prepare("DELETE FROM payment_connections"),
    env.DB.prepare("DELETE FROM payment_events"),
    env.DB.prepare("DELETE FROM payments"),
    env.DB.prepare("DELETE FROM payment_claims"),
    env.DB.prepare("DELETE FROM payment_anomalies"),
    env.DB.prepare("DELETE FROM subscriptions"),
    env.DB.prepare("DELETE FROM fx_rates"),
    env.DB.prepare("DELETE FROM funnels"),
    env.DB.prepare("DELETE FROM privacy_requests"),
    env.DB.prepare("DELETE FROM erasure_ledger"),
    env.DB.prepare("DELETE FROM stat_shares"),
    env.DB.prepare("DELETE FROM settings WHERE key != 'default_utm'"),
    env.DB.prepare(
      "UPDATE settings SET value = 'utm_source={domain}&utm_medium=shortlink&utm_campaign={slug}' WHERE key = 'default_utm'",
    ),
  ]);
  const { keys } = await env.LINKS.list();
  await Promise.all(keys.map((k) => env.LINKS.delete(k.name)));
}
