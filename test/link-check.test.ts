import { createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BACKUP_OK_INTERVAL, DOWN_AFTER_FAILS, everyText, isFetchableUrl, MAX_HOPS, nextRecord, OK_INTERVAL, okIntervalFor, spreadByHost, type CheckOutcome } from "../src/shared/link-check";
import type { LinkChecksDTO, LinkListItem, TargetCheckDTO } from "../src/shared/types";
import { isCleanupRun, isRevenueRun, isTrackingRun, isWebRollupRun, pruneSaltsAndBudget, systemHealth } from "../src/worker/health";
import worker from "../src/worker/index";
import { checkUrl, getCheckState, notifyChanges, pruneChecks, runLinkChecks, syncBackups } from "../src/worker/link-check";
import type { KvLink } from "../src/worker/db";
import { API, bearer, call, enableChecks, json, ORIGIN, resetData } from "./helpers";

/** Now, unless that's the half-hourly cron's 02:00 cleanup, 02:30 website rollup or 03:00 revenue slot (UTC): then two hours earlier, so the run checks destinations. */
const checksRunTime = () => {
  const now = new Date();
  return isCleanupRun(now) || isWebRollupRun(now) || isRevenueRun(now) || isTrackingRun(now) ? Date.now() - 2 * 3600_000 : Date.now();
};

type Route = (url: string, init: RequestInit) => Response | Promise<Response>;
let routes: Record<string, Route>;
let fetchMock: ReturnType<typeof vi.fn>;
/** Requests made to sites, as "METHOD url" (email API calls excluded). */
const visited = () =>
  fetchMock.mock.calls
    .map(([u, init]) => `${(init as RequestInit | undefined)?.method ?? "GET"} ${String(u)}`)
    .filter((c) => !c.includes("api.resend.com"));
const emails = () =>
  fetchMock.mock.calls
    .filter(([u]) => String(u).includes("api.resend.com"))
    .map(([, init]) => JSON.parse((init as RequestInit).body as string) as { subject: string; text: string });

beforeEach(async () => {
  await resetData();
  routes = {};
  fetchMock = vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = String(input);
    if (url.startsWith("https://api.resend.com")) return new Response(JSON.stringify({ id: "msg" }), { status: 200 });
    const route = routes[url];
    if (!route) throw new TypeError(`unexpected fetch ${url}`);
    return route(url, init);
  });
  vi.spyOn(globalThis, "fetch").mockImplementation(fetchMock as unknown as typeof fetch);
});
afterEach(() => vi.restoreAllMocks());

// Response() only takes 200–599, but real servers send others (LinkedIn's 999).
const status = (code: number, headers: Record<string, string> = {}) => () =>
  code > 599 ? ({ status: code, headers: new Headers(headers), body: null } as unknown as Response) : new Response(null, { status: code, headers });
const redirect = (location: string, code = 301) => status(code, { Location: location });
/** HEAD answers `head`, GET answers `get`. */
const byMethod = (head: number, get: number): Route => (_u, init) => new Response(null, { status: init.method === "HEAD" ? head : get });

const mailEnv = { ...env, DIGEST_PROVIDER: "resend", DIGEST_API_KEY: "re_key" } as unknown as Env;

/** A link with its destination check on (it's off unless asked for). */
async function createLink(slug: string, target: string, extra: Record<string, unknown> = {}) {
  const res = await call(`${API}/links`, json({ slug, target, monitor: true, ...extra }));
  expect(res.status).toBe(201);
}
/** Makes every stored check due again, as if time had passed. */
const makeDue = () => env.DB.prepare("UPDATE target_checks SET next_at = 0").run();
const row = (target: string) => env.DB.prepare("SELECT * FROM target_checks WHERE target = ?").bind(target).first<Record<string, unknown>>();

describe("outbound URL safety", () => {
  it.each([
    ["https://example.com/a", true],
    ["http://example.com:8080/", true],
    ["https://example.com:22/", false],
    ["ftp://example.com/", false],
    ["https://user:pw@example.com/", false],
    ["http://localhost/", false],
    ["http://intranet/", false],
    ["http://printer.local/", false],
    ["http://127.0.0.1/", false],
    ["http://2130706433/", false],
    ["http://10.1.2.3/", false],
    ["http://172.20.0.1/", false],
    ["http://192.168.1.1/", false],
    ["http://169.254.169.254/latest/meta-data", false],
    ["http://100.64.0.1/", false],
    ["http://8.8.8.8/", true],
    ["http://[::1]/", false],
    ["http://[fd00::1]/", false],
    ["http://[fe80::1]/", false],
    ["http://[::ffff:127.0.0.1]/", false],
    ["http://[::127.0.0.1]/", false],
    ["http://[::a9fe:a9fe]/", false],
    ["http://[64:ff9b::10.0.0.1]/", false],
    ["http://[64:ff9b::8.8.8.8]/", true],
    ["http://[2002:7f00:1::]/", false],
    ["http://[2002:808:808::1]/", true],
    ["http://[2001:0:4136:e378::1]/", false],
    ["http://[0:0:0:0:0:ffff:a00:1]/", false],
    ["http://[2606:4700::1111]/", true],
    ["http://localhost../", false],
    ["http://127.0.0.1../", false],
    ["http://router.localdomain/", false],
    ["http://[::ffff:0:7f00:1]/", false],
    ["http://[::ffff:0:808:808]/", true],
    ["http://[fec0::1]/", false],
    ["http://[100::1]/", false],
  ])("%s → %s", (url, ok) => {
    expect(isFetchableUrl(new URL(url))).toBe(ok);
  });
});

describe("status model", () => {
  const fail: CheckOutcome = { kind: "fail", httpStatus: 404, problem: "not_found", finalUrl: null, hops: 0, ms: 5 };
  const ok: CheckOutcome = { kind: "ok", httpStatus: 200, problem: null, finalUrl: null, hops: 0, ms: 5 };

  it("needs repeated failures before a destination counts as not working", () => {
    let rec = nextRecord(null, fail, 1000);
    expect(rec).toMatchObject({ status: "warning", fails: 1, since: 1000 });
    expect(rec.nextAt - 1000).toBe(3600);
    for (let i = 2; i <= DOWN_AFTER_FAILS; i++) rec = nextRecord(rec, fail, 1000 * i);
    expect(rec).toMatchObject({ status: "down", fails: DOWN_AFTER_FAILS, since: 1000 * DOWN_AFTER_FAILS, lastOkAt: null });
    const again = nextRecord({ ...rec, notified: true }, fail, 9000);
    expect(again).toMatchObject({ status: "down", since: rec.since, notified: true });
  });

  it("recovers on one success and never escalates sites that refuse checks", () => {
    const down = { status: "down" as const, fails: 4, since: 1, lastOkAt: null, notified: true };
    expect(nextRecord(down, ok, 50)).toMatchObject({ status: "ok", fails: 0, since: 50, lastOkAt: 50, notified: false });
    const blocked: CheckOutcome = { ...fail, kind: "blocked", httpStatus: 403, problem: "refused" };
    expect(nextRecord(nextRecord(null, blocked, 1), blocked, 2)).toMatchObject({ status: "blocked", fails: 0, since: 1 });
  });
});

describe("guardrails for large collections", () => {
  it("stretches the interval only when the schedule can't keep up", () => {
    expect(okIntervalFor(100, 1200)).toBe(OK_INTERVAL); // 24 hours
    expect(okIntervalFor(900, 1200)).toBe(OK_INTERVAL);
    expect(okIntervalFor(1000, 1200)).toBe(27 * 3600); // a little over a day, with room for retries
    expect(okIntervalFor(5000, 1200)).toBe(134 * 3600);
    // The chosen frequency is the floor; capacity can only stretch it.
    expect(okIntervalFor(100, 1200, 168 * 3600)).toBe(168 * 3600);
    expect(okIntervalFor(1000, 1200, 24 * 3600)).toBe(27 * 3600);
    expect(okIntervalFor(10, 1200, 3600)).toBe(3600);
    const ok: CheckOutcome = { kind: "ok", httpStatus: 200, problem: null, finalUrl: null, hops: 0, ms: 5 };
    expect(nextRecord(null, ok, 0, 27 * 3600).nextAt).toBe(27 * 3600);
  });

  it("checks at most a couple of pages of one site per run", () => {
    const items = ["https://a.com/1", "https://www.a.com/2", "https://a.com/3", "https://b.com/1", "https://a.com/4", "https://c.com/"].map((target) => ({ target }));
    expect(spreadByHost(items, 10, 2).map((i) => i.target)).toEqual(["https://a.com/1", "https://www.a.com/2", "https://b.com/1", "https://c.com/"]);
    expect(spreadByHost(items, 2, 2)).toHaveLength(2);
  });
});

describe("checking one destination", () => {
  const T = "https://site.example/page";
  const check = (budget = { left: 40 }) => checkUrl(T, budget);

  it("accepts a plain 200 with a single HEAD request", async () => {
    routes[T] = status(200);
    const budget = { left: 40 };
    expect(await check(budget)).toMatchObject({ kind: "ok", httpStatus: 200, hops: 0, finalUrl: null });
    expect(visited()).toEqual([`HEAD ${T}`]);
    expect(budget.left).toBe(39);
  });

  it("retries with GET when HEAD isn't supported", async () => {
    routes[T] = byMethod(405, 200);
    expect(await check()).toMatchObject({ kind: "ok", httpStatus: 200 });
    expect(visited()).toEqual([`HEAD ${T}`, `GET ${T}`]);
  });

  it.each([
    [404, "fail", "not_found"],
    [410, "fail", "gone"],
    [500, "fail", "server_error"],
    [400, "fail", "client_error"],
    [530, "fail", "dns"],
    [526, "fail", "tls"],
    [403, "blocked", "refused"],
    [429, "blocked", "refused"],
    [999, "blocked", "refused"],
  ])("HTTP %i is %s (%s)", async (code, kind, problem) => {
    routes[T] = status(code);
    expect(await check()).toMatchObject({ kind, problem, httpStatus: code });
  });

  it("treats a Cloudflare challenge as a site refusing checks", async () => {
    routes[T] = status(503, { "cf-mitigated": "challenge" });
    expect(await check()).toMatchObject({ kind: "blocked", problem: "refused" });
  });

  it("follows relative redirects and reports where they end", async () => {
    routes[T] = redirect("/new");
    routes["https://site.example/new"] = status(200);
    expect(await check()).toMatchObject({ kind: "ok", hops: 1, finalUrl: "https://site.example/new" });
  });

  it("never follows a redirect to a private address", async () => {
    routes[T] = redirect("http://169.254.169.254/latest/meta-data");
    expect(await check()).toMatchObject({ kind: "fail", problem: "unsafe_redirect", hops: 1 });
    expect(visited()).toEqual([`HEAD ${T}`]);
  });

  it("gives up after too many redirects", async () => {
    routes[T] = redirect(T);
    expect(await check()).toMatchObject({ kind: "fail", problem: "too_many_redirects", hops: MAX_HOPS });
    expect(visited()).toHaveLength(MAX_HOPS + 1);
  });

  it("names network errors and timeouts", async () => {
    routes[T] = () => {
      throw new TypeError("Network connection lost.");
    };
    expect(await check()).toMatchObject({ kind: "fail", problem: "network", httpStatus: null });
    routes[T] = () => {
      throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
    };
    expect(await check()).toMatchObject({ kind: "fail", problem: "timeout" });
  });

  it("stops without a verdict when the budget runs out", async () => {
    routes[T] = redirect("/next");
    routes["https://site.example/next"] = status(200);
    expect(await check({ left: 1 })).toBeNull();
  });
});

describe("frequency wording", () => {
  it("says how often in words", () => {
    expect([1, 12, 24, 48, 72, 168, 336].map(everyText)).toEqual(["every hour", "every 12 hours", "once a day", "every 2 days", "every 3 days", "once a week", "every 14 days"]);
  });
});

describe("automatic checking", () => {
  it("is off until activated, while Check now still works", async () => {
    routes["https://a.example/"] = status(200);
    await createLink("one", "https://a.example/");
    const list = (await (await call(`${API}/checks`, { headers: bearer })).json()) as LinkChecksDTO;
    expect(list.settings).toEqual({ enabled: false, notify: true, everyHours: 24, scope: "selected" });
    expect(await runLinkChecks(env)).toMatchObject({ checked: 0, skipped: expect.any(String) });

    const ctx = createExecutionContext();
    await worker.scheduled({ cron: "*/30 * * * *", scheduledTime: checksRunTime(), noRetry() {} } as ScheduledController, env, ctx);
    await waitOnExecutionContext(ctx);
    expect(await row("https://a.example/")).toBeNull();
    expect((await systemHealth(env)).checks.find((c) => c.id === "links")).toMatchObject({ status: "ok", detail: expect.stringContaining("Activate automatic checking") });

    const now = await call(`${API}/checks/links/sh.example/one`, { method: "POST", headers: bearer });
    expect(await now.json()).toMatchObject({ automatic: false, check: { state: "ok" } });
  });

  it("schedules working destinations at the chosen frequency", async () => {
    routes["https://a.example/"] = status(200);
    await createLink("one", "https://a.example/");
    await enableChecks(72);
    await runLinkChecks(env);
    const r = (await row("https://a.example/")) as { next_at: number; checked_at: number };
    expect(r.next_at - r.checked_at).toBeGreaterThanOrEqual(72 * 3600);
    expect(r.next_at - r.checked_at).toBeLessThan(72 * 3600 + 1800);
  });

  it("reschedules working destinations when the frequency changes, but not failing ones", async () => {
    routes["https://a.example/"] = status(200);
    routes["https://b.example/"] = status(404);
    await createLink("one", "https://a.example/");
    await createLink("two", "https://b.example/");
    await enableChecks(168);
    await runLinkChecks(env);
    const warningBefore = (await row("https://b.example/"))!.next_at;

    await enableChecks(24);
    const ok = (await row("https://a.example/")) as { next_at: number; checked_at: number };
    expect(ok.next_at - ok.checked_at).toBeGreaterThanOrEqual(24 * 3600);
    expect(ok.next_at - ok.checked_at).toBeLessThan(24 * 3600 + 1800);
    expect((await row("https://b.example/"))!.next_at).toBe(warningBefore);
  });

  it("validates the frequency and keeps what isn't sent", async () => {
    await enableChecks(72);
    const put = (body: unknown) => call(`${API}/checks/settings`, { ...json(body), method: "PUT" });
    expect((await put({ everyHours: 0 })).status).toBe(400);
    expect((await put({ everyHours: 721 })).status).toBe(400);
    const res = await put({ enabled: true, notify: false });
    expect(await res.json()).toEqual({ settings: { enabled: true, notify: false, everyHours: 72, scope: "selected" } });
    expect((await put({ scope: "some" })).status).toBe(400);
    expect(await (await put({ scope: "all" })).json()).toEqual({ settings: { enabled: true, notify: false, everyHours: 72, scope: "all" } });
  });
});

describe("scheduled runs", () => {
  beforeEach(() => enableChecks());

  it("checks each live destination once and skips links that shouldn't be checked", async () => {
    routes["https://a.example/"] = status(200);
    routes["https://b.example/"] = status(404);
    await createLink("one", "https://a.example/");
    await createLink("two", "https://a.example/");
    await createLink("three", "https://b.example/");
    await createLink("off", "https://c.example/", { active: false });
    await createLink("quiet", "https://d.example/", { monitor: false });
    await createLink("old", "https://e.example/", { expiresAt: 1_000_000 });

    const r = await runLinkChecks(env);
    expect(r).toMatchObject({ checked: 2, remaining: 0 });
    expect(visited().sort()).toEqual(["GET https://b.example/", "HEAD https://a.example/", "HEAD https://b.example/"]);
    expect(await row("https://a.example/")).toMatchObject({ status: "ok", http_status: 200 });
    expect(await row("https://b.example/")).toMatchObject({ status: "warning", problem: "not_found", fails: 1 });

    // Nothing is due again until its time comes.
    fetchMock.mockClear();
    expect(await runLinkChecks(env)).toMatchObject({ checked: 0 });
    expect(visited()).toEqual([]);
  });

  it("emails once when a destination is confirmed down, and again when it works", async () => {
    routes["https://gone.example/"] = status(404);
    await createLink("gone", "https://gone.example/");
    for (let i = 1; i < DOWN_AFTER_FAILS; i++) {
      await runLinkChecks(mailEnv);
      await makeDue();
    }
    expect(emails()).toHaveLength(0);
    const r = await runLinkChecks(mailEnv);
    expect(r.newlyDown).toEqual(["https://gone.example/"]);
    expect(emails()).toHaveLength(1);
    expect(emails()[0]).toMatchObject({ subject: "Shorthop: a link stopped working", text: expect.stringContaining("/gone") });
    expect(emails()[0]!.text).toContain("Page not found (HTTP 404)");
    expect(await row("https://gone.example/")).toMatchObject({ status: "down", notified: 1 });

    await makeDue();
    await runLinkChecks(mailEnv);
    expect(emails()).toHaveLength(1); // still down: not repeated

    routes["https://gone.example/"] = status(200);
    await makeDue();
    await runLinkChecks(mailEnv);
    expect(emails()).toHaveLength(2);
    expect(emails()[1]!.subject).toBe("Shorthop: a link works again");
  });

  it("spreads a site's many links over several runs", async () => {
    for (let i = 0; i < 5; i++) {
      routes[`https://big.example/p${i}`] = status(200);
      await createLink(`big${i}`, `https://big.example/p${i}`);
    }
    routes["https://small.example/"] = status(200);
    await createLink("small", "https://small.example/");
    expect(await runLinkChecks(env)).toMatchObject({ checked: 3 });
    const hosts = visited().map((v) => new URL(v.split(" ")[1]!).host);
    expect(hosts.filter((h) => h === "big.example")).toHaveLength(2);
    expect(hosts).toContain("small.example");
    expect(await runLinkChecks(env)).toMatchObject({ checked: 2 });
  });

  it("does nothing while turned off, and forgets destinations no link uses", async () => {
    routes["https://a.example/"] = status(200);
    await createLink("one", "https://a.example/");
    await call(`${API}/checks/settings`, { ...json({ enabled: false, notify: true }), method: "PUT" });
    expect(await runLinkChecks(env)).toMatchObject({ checked: 0, skipped: expect.any(String) });

    await call(`${API}/checks/settings`, { ...json({ enabled: true, notify: true }), method: "PUT" });
    await runLinkChecks(env);
    expect(await row("https://a.example/")).not.toBeNull();
    await call(`${API}/links/sh.example/one`, { method: "DELETE", headers: bearer });
    // Until the daily cleanup its result stays, but nobody is told that it stopped working.
    await env.DB.prepare("UPDATE target_checks SET status = 'down', notified = 0").run();
    expect(await notifyChanges(env)).toMatchObject({ sent: false, reason: "Nothing new to report" });
    await pruneChecks(env.DB);
    expect(await row("https://a.example/")).toBeNull();
  });

  it("runs from the half-hourly cron and shows in the system status", async () => {
    routes["https://a.example/"] = status(200);
    await createLink("one", "https://a.example/");
    const ctx = createExecutionContext();
    await worker.scheduled({ cron: "*/30 * * * *", scheduledTime: checksRunTime(), noRetry() {} } as ScheduledController, env, ctx);
    await waitOnExecutionContext(ctx);
    expect(await row("https://a.example/")).toMatchObject({ status: "ok" });
    const check = (await systemHealth(env)).checks.find((c) => c.id === "links");
    expect(check).toMatchObject({ status: "ok", detail: expect.stringContaining("Last run") });
  });

  it("checks every link but those set to never be checked when the scope is all links", async () => {
    routes["https://a.example/"] = status(200);
    routes["https://b.example/"] = status(200);
    await createLink("chosen", "https://a.example/");
    await createLink("plain", "https://b.example/", { monitor: false });
    await createLink("never", "https://c.example/", { monitor: false, neverCheck: true });

    expect(await runLinkChecks(env)).toMatchObject({ checked: 1 });
    expect(visited()).toEqual(["HEAD https://a.example/"]);

    fetchMock.mockClear();
    await call(`${API}/checks/settings`, { ...json({ scope: "all" }), method: "PUT" });
    expect(await runLinkChecks(env)).toMatchObject({ checked: 1 });
    expect(visited()).toEqual(["HEAD https://b.example/"]);

    const list = (await (await call(`${API}/checks`, { headers: bearer })).json()) as LinkChecksDTO;
    expect(list.items.map((i) => i.target).sort()).toEqual(["https://a.example/", "https://b.example/"]);
    expect(list.excluded).toBe(1);
    const never = await (await call(`${API}/checks/links/sh.example/never`, { headers: bearer })).json();
    expect(never).toMatchObject({ monitored: false, reason: "This link is set to never be checked.", scope: "all" });
    const plain = await (await call(`${API}/checks/links/sh.example/plain`, { headers: bearer })).json();
    expect(plain).toMatchObject({ monitored: true, scope: "all" });
  });
});

describe("checks API", () => {
  beforeEach(() => enableChecks());

  it("lists destinations with their links, and filters the links list by problems", async () => {
    routes["https://a.example/"] = status(200);
    routes["https://b.example/"] = status(500);
    await createLink("one", "https://a.example/");
    await createLink("two", "https://a.example/", { title: "Second" });
    await createLink("three", "https://b.example/");
    await createLink("quiet", "https://d.example/", { monitor: false });
    await runLinkChecks(env);

    const list = (await (await call(`${API}/checks`, { headers: bearer })).json()) as LinkChecksDTO;
    expect(list.settings).toEqual({ enabled: true, notify: true, everyHours: 24, scope: "selected" });
    expect(list.excluded).toBe(1);
    expect(list.lastRun).toBeNull(); // only the cron records a run
    const a = list.items.find((i) => i.target === "https://a.example/")!;
    expect(a).toMatchObject({ state: "ok", httpStatus: 200 });
    expect(a.links.map((l) => l.slug)).toEqual(["one", "two"]);
    expect(list.items.find((i) => i.target === "https://b.example/")).toMatchObject({ state: "warning", problem: "server_error" });

    const failing = (await (await call(`${API}/links?status=failing`, { headers: bearer })).json()) as { links: LinkListItem[] };
    expect(failing.links.map((l) => l.slug)).toEqual(["three"]);
    expect(failing.links[0]!.check).toMatchObject({ state: "warning", problem: "server_error", httpStatus: 500 });
  });

  it("checks one link on demand and explains links that aren't checked", async () => {
    routes["https://a.example/"] = status(200);
    await createLink("one", "https://a.example/");
    const before = (await (await call(`${API}/checks/links/sh.example/one`, { headers: bearer })).json()) as { check: TargetCheckDTO; monitored: boolean };
    expect(before).toMatchObject({ monitored: true, check: { state: "unchecked" } });

    const res = await call(`${API}/checks/links/sh.example/one`, { method: "POST", headers: bearer });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ monitored: true, check: { state: "ok", httpStatus: 200 } });

    await call(`${API}/links/sh.example/one`, { ...json({ monitor: false }), method: "PATCH" });
    const off = await (await call(`${API}/checks/links/sh.example/one`, { headers: bearer })).json();
    expect(off).toMatchObject({ monitored: false, reason: "Checks are turned off for this link." });
    expect((await call(`${API}/checks/links/sh.example/nope`, { headers: bearer })).status).toBe(404);
  });

  it("leaves a new link unchecked unless asked", async () => {
    expect((await call(`${API}/links`, json({ slug: "plain", target: "https://a.example/" }))).status).toBe(201);
    const { link } = (await (await call(`${API}/links/sh.example/plain`, { headers: bearer })).json()) as { link: { monitor: boolean } };
    expect(link.monitor).toBe(false);
    const state = await (await call(`${API}/checks/links/sh.example/plain`, { headers: bearer })).json();
    expect(state).toMatchObject({ monitored: false, reason: "Checks are turned off for this link." });
  });

  it("keeps the check switch and never-check apart", async () => {
    const link = async () =>
      ((await (await call(`${API}/links/sh.example/x`, { headers: bearer })).json()) as { link: { monitor: boolean; neverCheck: boolean } }).link;
    const patch = (body: unknown) => call(`${API}/links/sh.example/x`, { ...json(body), method: "PATCH" });
    await createLink("x", "https://a.example/", { neverCheck: true });
    expect(await link()).toEqual(expect.objectContaining({ monitor: false, neverCheck: true }));
    await patch({ monitor: false });
    expect(await link()).toEqual(expect.objectContaining({ monitor: false, neverCheck: true }));
    await patch({ monitor: true });
    expect(await link()).toEqual(expect.objectContaining({ monitor: true, neverCheck: false }));
    await patch({ neverCheck: true });
    expect(await link()).toEqual(expect.objectContaining({ monitor: false, neverCheck: true }));
    await patch({ neverCheck: false });
    expect(await link()).toEqual(expect.objectContaining({ monitor: false, neverCheck: false }));
  });

  it("lists a refused destination as working once a person confirms it, until a check gets a real answer", async () => {
    const target = "https://wall.example/";
    const confirm = (confirmed: boolean, t = target) => call(`${API}/checks/confirmed`, { ...json({ target: t, confirmed }), method: "PUT" });
    const item = async () => ((await (await call(`${API}/checks`, { headers: bearer })).json()) as LinkChecksDTO).items.find((i) => i.target === target)!;
    routes[target] = status(403);
    routes["https://a.example/"] = status(200);
    await createLink("wall", target);
    await createLink("fine", "https://a.example/");
    await runLinkChecks(env);
    expect(await item()).toMatchObject({ state: "blocked", confirmedAt: null });

    // Only a destination that refuses checks can be confirmed.
    expect((await confirm(true, "https://a.example/")).status).toBe(409);
    expect((await confirm(true, "https://nowhere.example/")).status).toBe(409);

    expect((await confirm(true)).status).toBe(200);
    expect(await item()).toMatchObject({ state: "ok", httpStatus: 403, problem: "refused", confirmedAt: expect.any(Number) });
    // The links list says the same as Link health.
    const listed = async () => ((await (await call(`${API}/links`, { headers: bearer })).json()) as { links: LinkListItem[] }).links.find((l) => l.slug === "wall")!.check;
    expect(await listed()).toMatchObject({ state: "ok" });
    expect((await confirm(false)).status).toBe(200);
    expect(await item()).toMatchObject({ state: "blocked", confirmedAt: null });
    expect(await listed()).toMatchObject({ state: "blocked" });

    // Still refused on the next check: the confirmation stays.
    await confirm(true);
    await makeDue();
    await runLinkChecks(env);
    expect(await item()).toMatchObject({ state: "ok", confirmedAt: expect.any(Number) });

    // A real failure replaces it and escalates as usual.
    routes[target] = status(404);
    await makeDue();
    await runLinkChecks(env);
    expect(await item()).toMatchObject({ state: "warning", problem: "not_found", confirmedAt: null });
    let last = { newlyDown: [] as string[] };
    for (let i = 1; i < DOWN_AFTER_FAILS; i++) {
      await makeDue();
      last = await runLinkChecks(env);
    }
    expect(last.newlyDown).toEqual([target]);

    // Refused again later: it needs confirming again.
    routes[target] = status(403);
    await makeDue();
    await runLinkChecks(env);
    expect(await item()).toMatchObject({ state: "blocked", confirmedAt: null });

    // A check that loads the page ends a confirmation too.
    await confirm(true);
    routes[target] = status(200);
    await makeDue();
    await runLinkChecks(env);
    expect(await item()).toMatchObject({ state: "ok", httpStatus: 200, confirmedAt: null });
    expect((await row(target))!.confirmed_at).toBeNull();
  });

  it("rechecks problems on request", async () => {
    routes["https://b.example/"] = status(404);
    await createLink("three", "https://b.example/");
    await runLinkChecks(env);
    fetchMock.mockClear();
    routes["https://b.example/"] = status(200);
    const res = await call(`${API}/checks/recheck`, { method: "POST", headers: bearer });
    expect(await res.json()).toEqual({ checked: 1, remaining: 0 });
    expect(await row("https://b.example/")).toMatchObject({ status: "ok" });
  });
});

describe("Check now's waits", () => {
  it("are forgotten a day after someone's last check, by the daily cleanup", async () => {
    const now = Math.floor(Date.now() / 1000);
    await env.DB.batch([
      env.DB.prepare("INSERT INTO settings (key, value) VALUES ('check_now:old@example.com', ?1), ('check_now:ünï@example.com', ?1), ('check_now:new@example.com', ?2), ('checks_recheck_at', ?1)").bind(String(now - 2 * 86400), String(now - 60)),
    ]);
    await pruneSaltsAndBudget(env, new Date(now * 1000));
    const { results } = await env.DB.prepare("SELECT key FROM settings WHERE key LIKE 'check%' ORDER BY key").all<{ key: string }>();
    expect(results.map((r) => r.key)).toEqual(["check_now:new@example.com", "checks_recheck_at"]);
  });
});

describe("backup destinations", () => {
  beforeEach(() => enableChecks());

  const kv = (slug: string) => env.LINKS.get<KvLink>(`sh.example/${slug}`, "json");
  const link = async (slug: string) => ((await (await call(`${API}/links/sh.example/${slug}`, { headers: bearer })).json()) as { link: { backupUrl: string | null; usingBackup: boolean; monitor: boolean } }).link;
  const location = async (slug: string) => (await call(new Request(`${ORIGIN}/${slug}`, { headers: { "User-Agent": "Mozilla/5.0 (Macintosh) AppleWebKit/537.36 Chrome/130.0 Safari/537.36" } }))).headers.get("Location");
  const patch = (slug: string, body: unknown) => call(`${API}/links/sh.example/${slug}`, { ...json(body), method: "PATCH" });
  async function confirmDown() {
    for (let i = 0; i < DOWN_AFTER_FAILS; i++) {
      await runLinkChecks(mailEnv);
      await makeDue();
    }
  }

  it("sends people to the backup while the destination is down, and back once it works", async () => {
    routes["https://shop.example/"] = status(503);
    const res = await call(`${API}/links`, json({ slug: "shop", target: "https://shop.example/", backupUrl: "status.example/shop" }));
    expect(res.status).toBe(201);
    // A backup needs checks, so the link is switched on for them.
    expect(await link("shop")).toMatchObject({ backupUrl: "https://status.example/shop", usingBackup: false, monitor: true });
    expect(await location("shop")).toBe("https://shop.example/");

    await runLinkChecks(mailEnv);
    // A destination a backup depends on is retried within the next run, not an hour later.
    const first = await row("https://shop.example/");
    expect(Number(first!.next_at) - Number(first!.checked_at)).toBeLessThan(30 * 60);
    expect(await link("shop")).toMatchObject({ usingBackup: false });

    await makeDue();
    await confirmDown();
    expect(await row("https://shop.example/")).toMatchObject({ status: "down" });
    expect(await link("shop")).toMatchObject({ usingBackup: true });
    expect((await kv("shop"))?.bk).toBe("https://status.example/shop");
    expect(await location("shop")).toBe("https://status.example/shop");
    expect(emails()[0]!.text).toContain("People are sent to the backup destination of /shop until it works again.");

    routes["https://shop.example/"] = status(200);
    await makeDue();
    await runLinkChecks(mailEnv);
    expect(await link("shop")).toMatchObject({ usingBackup: false });
    expect((await kv("shop"))?.bk).toBeUndefined();
    expect(await location("shop")).toBe("https://shop.example/");
    // Working again: checked at least hourly while it has a backup.
    const ok = await row("https://shop.example/");
    expect(Number(ok!.next_at) - Number(ok!.checked_at)).toBeLessThanOrEqual(BACKUP_OK_INTERVAL + 30 * 60);
  });

  it("uses the backup at once when it's added to a link whose destination is already down", async () => {
    routes["https://gone.example/"] = status(404);
    await createLink("first", "https://gone.example/");
    await confirmDown();
    const res = await call(`${API}/links`, json({ slug: "second", target: "https://gone.example/", backupUrl: "https://home.example/" }));
    expect(res.status).toBe(201);
    expect(await link("second")).toMatchObject({ usingBackup: true });
    expect(await location("second")).toBe("https://home.example/");
    // Removing it sends people to the destination again, and the link stays checked.
    expect((await patch("second", { backupUrl: null })).status).toBe(200);
    expect(await link("second")).toMatchObject({ backupUrl: null, usingBackup: false, monitor: true });
    expect(await location("second")).toBe("https://gone.example/");
  });

  it("ends every backup when automatic checking is turned off", async () => {
    routes["https://down.example/"] = status(500);
    await createLink("down", "https://down.example/", { backupUrl: "https://elsewhere.example/" });
    await confirmDown();
    expect(await link("down")).toMatchObject({ usingBackup: true });
    const res = await call(`${API}/checks/settings`, { ...json({ enabled: false }), method: "PUT" });
    expect(res.status).toBe(200);
    expect(await link("down")).toMatchObject({ usingBackup: false });
    expect(await location("down")).toBe("https://down.example/");
  });

  it("moves with a link through the JSON export, and an older file leaves it alone", async () => {
    await createLink("moved", "https://a.example/", { backupUrl: "https://b.example/" });
    const { links } = (await (await call(`${API}/export/links.json`, { headers: bearer })).json()) as { links: { config: Record<string, unknown> }[] };
    expect(links[0]!.config).toMatchObject({ backupUrl: "https://b.example/", monitor: true });
    const rows = links.map(({ clicks, ...l }: Record<string, unknown>) => (void clicks, l));
    await call(`${API}/links/sh.example/moved`, { method: "DELETE", headers: bearer });
    // monitor left out: a backup still switches checks on.
    delete (rows[0]!.config as Record<string, unknown>).monitor;
    expect(await (await call(`${API}/import`, json({ rows, mode: "skip" }))).json()).toMatchObject({ created: 1 });
    expect(await link("moved")).toMatchObject({ backupUrl: "https://b.example/", monitor: true, usingBackup: false });
    const history = (await (await call(`${API}/links/sh.example/moved/history`, { headers: bearer })).json()) as { versions: { snapshot?: { backup_url?: string } }[] };
    expect(JSON.stringify(history)).toContain("https://b.example/");

    // A file from before backups overwrites the link and keeps its backup.
    delete (rows[0]!.config as Record<string, unknown>).backupUrl;
    expect(await (await call(`${API}/import`, json({ rows, mode: "overwrite" }))).json()).toMatchObject({ updated: 1 });
    expect(await link("moved")).toMatchObject({ backupUrl: "https://b.example/" });
    // One that says "none" removes it; a bad one fails only its row.
    (rows[0]!.config as Record<string, unknown>).backupUrl = null;
    await call(`${API}/import`, json({ rows, mode: "overwrite" }));
    expect(await link("moved")).toMatchObject({ backupUrl: null });
    (rows[0]!.config as Record<string, unknown>).backupUrl = "https://a.example/";
    expect((await (await call(`${API}/import`, json({ rows, mode: "overwrite" }))).json()) as { rows: { message?: string }[] }).toMatchObject({ errors: 1 });
  });

  it("fails an overwrite's backup when the link it keeps couldn't use one", async () => {
    await createLink("kept", "https://a.example/", { monitor: false, neverCheck: true });
    // A hand-made row: a backup, and nothing about checks, a page or a file, so the link keeps "never check".
    const rows = [{ domain: "sh.example", slug: "kept", target: "https://a.example/", config: { backupUrl: "https://b.example/" } }];
    const out = (await (await call(`${API}/import`, json({ rows, mode: "overwrite" }))).json()) as { errors: number; rows: { message?: string }[] };
    expect(out).toMatchObject({ errors: 1 });
    expect(out.rows[0]!.message).toContain("never be checked");
    expect(await link("kept")).toMatchObject({ backupUrl: null });
  });

  it("leaves the backup when an import gives the link a new destination, and drops it from one that became a file", async () => {
    routes["https://old.example/"] = status(500);
    await createLink("swap", "https://old.example/", { backupUrl: "https://spare.example/" });
    await confirmDown();
    expect(await link("swap")).toMatchObject({ usingBackup: true });
    // An overwrite with a working destination: visitors go there at once, the backup stays for next time.
    const rows = [{ domain: "sh.example", slug: "swap", target: "https://new.example/" }];
    expect(await (await call(`${API}/import`, json({ rows, mode: "overwrite" }))).json()).toMatchObject({ updated: 1 });
    expect(await link("swap")).toMatchObject({ backupUrl: "https://spare.example/", usingBackup: false });
    expect(await location("swap")).toBe("https://new.example/");

    const key = "0".repeat(24);
    await env.DB.prepare("INSERT INTO files (key, name, type, bytes, created_at, created_by, claimed_at) VALUES (?, 'a.pdf', 'application/pdf', 1, 1, 'x', 1)").bind(key).run();
    const asFile = [{ ...rows[0], config: { file: { key, name: "a.pdf", type: "application/pdf", size: 1 } } }];
    expect(await (await call(`${API}/import`, json({ rows: asFile, mode: "overwrite" }))).json()).toMatchObject({ updated: 1 });
    expect(await link("swap")).toMatchObject({ backupUrl: null, usingBackup: false });
  });

  const putSettings = async (body: Record<string, unknown>) => expect((await call(`${API}/checks/settings`, { ...json(body), method: "PUT" })).status).toBe(200);
  const pending = () => env.DB.prepare("SELECT value FROM settings WHERE key = 'backup_pending'").first<{ value: string }>();
  /** Down, as the checks found it, while the links had no backup yet: the next syncBackups has them to switch. */
  async function downWithoutSwitch(target: string, ...slugs: string[]) {
    routes[target] = status(500);
    for (const slug of slugs) await createLink(slug, target);
    await confirmDown();
    await env.DB.prepare("UPDATE links SET backup_url = 'https://spare.example/' WHERE slug IN (SELECT value FROM json_each(?))").bind(JSON.stringify(slugs)).run();
  }
  /** env.LINKS with `before` run ahead of each write. */
  function kvWith(before: (key: string) => Promise<void> | void): KVNamespace {
    const real = env.LINKS;
    return new Proxy(real, {
      get(t, p) {
        if (p === "put") return async (key: string, ...rest: unknown[]) => (await before(key), (t.put as (...a: unknown[]) => Promise<void>)(key, ...rest));
        const v = Reflect.get(t, p) as unknown;
        return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(t) : v;
      },
    });
  }

  it("doesn't use a backup on what was found before checking was turned back on", async () => {
    routes["https://late.example/"] = status(500);
    await createLink("late", "https://late.example/", { backupUrl: "https://spare.example/" });
    await confirmDown();
    expect(await link("late")).toMatchObject({ usingBackup: true });
    await putSettings({ enabled: false });
    expect(await link("late")).toMatchObject({ usingBackup: false });

    // On again a month later: the old "down" is still stored, but nothing has checked it since.
    await env.DB.prepare("UPDATE target_checks SET checked_at = checked_at - 30 * 86400").run();
    await putSettings({ enabled: true });
    expect(await link("late")).toMatchObject({ usingBackup: false });
    expect((await patch("late", { title: "Late" })).status).toBe(200);
    expect(await link("late")).toMatchObject({ usingBackup: false });
    await env.DB.prepare("UPDATE target_checks SET next_at = ?").bind(Math.floor(Date.now() / 1000) + 3600).run();
    await runLinkChecks(mailEnv);
    expect(await link("late")).toMatchObject({ usingBackup: false });
    expect(await location("late")).toBe("https://late.example/");

    // A check now finds it still down: then it switches.
    await makeDue();
    await runLinkChecks(mailEnv);
    expect(await link("late")).toMatchObject({ usingBackup: true });
  });

  it("finishes a switch whose save failed, even once the destination works again", async () => {
    await downWithoutSwitch("https://flaky.example/", "flaky");
    // Published, then saving it fails (the third batch: read, note, save).
    let batches = 0;
    const DB = new Proxy(env.DB, {
      get(t, p) {
        if (p === "batch") return (stmts: D1PreparedStatement[]) => (++batches === 3 ? Promise.reject(new Error("D1 is unavailable")) : t.batch(stmts));
        const v = Reflect.get(t, p) as unknown;
        return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(t) : v;
      },
    });
    await expect(syncBackups({ ...env, DB } as Env, await getCheckState(env.DB), 10)).rejects.toThrow("D1 is unavailable");
    expect((await kv("flaky"))?.bk).toBe("https://spare.example/");
    expect(await link("flaky")).toMatchObject({ usingBackup: false });
    expect(JSON.parse((await pending())!.value)).toEqual([["sh.example", "flaky"]]);

    // Fixed before the next run. D1 never said "on the backup", but the note has the run publish what D1 holds.
    routes["https://flaky.example/"] = status(200);
    await makeDue();
    await runLinkChecks(mailEnv);
    expect((await kv("flaky"))?.bk).toBeUndefined();
    expect(await location("flaky")).toBe("https://flaky.example/");
    expect(await pending()).toBeNull();
  });

  it("drops a deleted link a stopped switch left in KV, when no link has a backup any more", async () => {
    // A call that published, then stopped, for the last link with a backup, deleted meanwhile: only its note and its record are left.
    const leftOver = async () => {
      await env.LINKS.put("sh.example/ghost", JSON.stringify({ u: "https://spare.example/" }));
      await env.DB.prepare("INSERT INTO settings (key, value) VALUES ('backup_pending', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value").bind(JSON.stringify([["sh.example", "ghost"]])).run();
    };
    await leftOver();
    await runLinkChecks(mailEnv);
    expect(await kv("ghost")).toBeNull();
    expect(await pending()).toBeNull();

    // With checking turned off too.
    await putSettings({ enabled: false });
    await leftOver();
    expect(await runLinkChecks(mailEnv)).toMatchObject({ skipped: expect.any(String) });
    expect(await kv("ghost")).toBeNull();
    expect(await pending()).toBeNull();
  });

  it("keeps a switch whose KV write failed for the next run", async () => {
    await downWithoutSwitch("https://stuck.example/", "stuck");
    const LINKS = kvWith(() => {
      throw new Error("KV is unavailable");
    });
    expect(await syncBackups({ ...env, LINKS } as Env, await getCheckState(env.DB), 10)).toEqual({ on: [], off: [] });
    expect(await link("stuck")).toMatchObject({ usingBackup: false });
    expect(await pending()).not.toBeNull();
    expect(await syncBackups(env, await getCheckState(env.DB), 10)).toEqual({ on: ["sh.example/stuck"], off: [] });
    expect((await kv("stuck"))?.bk).toBe("https://spare.example/");
    expect(await pending()).toBeNull();
  });

  it("publishes what an edit made meanwhile, and nothing for a link deleted meanwhile", async () => {
    await downWithoutSwitch("https://busy.example/", "busy", "bye");
    // Each is changed between being read and being published, so the switch publishes old data.
    const raced = new Set<string>();
    const LINKS = kvWith(async (key) => {
      if (raced.has(key)) return;
      raced.add(key);
      if (key === "sh.example/busy") expect((await patch("busy", { target: "https://moved.example/" })).status).toBe(200);
      if (key === "sh.example/bye") expect((await call(`${API}/links/sh.example/bye`, { method: "DELETE", headers: bearer })).status).toBe(200);
    });
    routes["https://moved.example/"] = status(200);
    await syncBackups({ ...env, LINKS } as Env, await getCheckState(env.DB), 10);
    expect(await kv("busy")).toMatchObject({ u: "https://moved.example/" });
    expect((await kv("busy"))?.bk).toBeUndefined();
    expect(await link("busy")).toMatchObject({ usingBackup: false });
    expect(await kv("bye")).toBeNull();
    expect(await pending()).toBeNull();
  });

  it("keeps a link that comes back while a switch removes the deleted one's record", async () => {
    const real = env.LINKS;
    /** A link at this address again, just before its old record goes. */
    const again = (slug: string) => {
      let done = false;
      return async (key: string) => {
        if (!done) {
          done = true;
          await env.DB.prepare("INSERT INTO links (domain, slug, target, created_at, updated_at) VALUES ('sh.example', ?1, 'https://again.example/', 1, 1)").bind(slug).run();
          await real.put(key, JSON.stringify({ u: "https://again.example/" }));
        }
        await real.delete(key);
      };
    };
    const kvFor = (slug: string, put: (key: string, value: string) => Promise<void> = real.put.bind(real)) => ({ get: real.get.bind(real), list: real.list.bind(real), put, delete: again(slug) }) as unknown as KVNamespace;

    // Deleted while its switch is being published.
    await downWithoutSwitch("https://busy.example/", "bye");
    let deleted = false;
    const LINKS = kvFor("bye", async (key, value) => {
      if (!deleted) await env.DB.prepare("DELETE FROM links WHERE slug = 'bye'").run();
      deleted = true;
      await real.put(key, value);
    });
    await syncBackups({ ...env, LINKS } as Env, await getCheckState(env.DB), 10);
    expect(await kv("bye")).toMatchObject({ u: "https://again.example/" });

    // Deleted before: only its note and its record are left.
    await env.LINKS.put("sh.example/ghost", JSON.stringify({ u: "https://spare.example/" }));
    await env.DB.prepare("INSERT INTO settings (key, value) VALUES ('backup_pending', ?)").bind(JSON.stringify([["sh.example", "ghost"]])).run();
    await syncBackups({ ...env, LINKS: kvFor("ghost") } as Env, await getCheckState(env.DB), 10);
    expect(await kv("ghost")).toMatchObject({ u: "https://again.example/" });
    expect(await pending()).toBeNull();
  });

  it("keeps a backup an older file doesn't mention working, and drops it when the file turns checks off", async () => {
    await createLink("kept", "https://a.example/", { backupUrl: "https://b.example/" });
    const row = (config: Record<string, unknown>) => [{ domain: "sh.example", slug: "kept", target: "https://a.example/", config }];
    // Checks off in the file: a backup still needs them, so the link stays checked.
    expect(await (await call(`${API}/import`, json({ rows: row({ monitor: false, neverCheck: false }), mode: "overwrite" }))).json()).toMatchObject({ updated: 1 });
    expect(await link("kept")).toMatchObject({ backupUrl: "https://b.example/", monitor: true });
    // Never checked: the backup could never be used, so it goes, and the row says so.
    const res = (await (await call(`${API}/import`, json({ rows: row({ neverCheck: true }), mode: "overwrite" }))).json()) as { updated: number; rows: { message?: string }[] };
    expect(res.updated).toBe(1);
    expect(res.rows[0]!.message).toContain("backup destination was removed");
    expect(await link("kept")).toMatchObject({ backupUrl: null, usingBackup: false });
    // And the link can still be edited.
    expect((await patch("kept", { title: "Still editable" })).status).toBe(200);
  });

  it("uses the backup at once when a down link is turned on in bulk, restored, brought back or imported", async () => {
    routes["https://dead.example/"] = status(500);
    await createLink("dead", "https://dead.example/", { backupUrl: "https://spare.example/" });
    await confirmDown();
    expect(await link("dead")).toMatchObject({ usingBackup: true });
    const bulk = (action: string) => call(`${API}/links/bulk`, json({ links: [{ domain: "sh.example", slug: "dead" }], action }));

    // Turned off and on in bulk, with a check run in between (it takes a link that's off off its backup).
    expect((await bulk("disable")).status).toBe(200);
    expect(await link("dead")).toMatchObject({ usingBackup: false });
    await runLinkChecks(mailEnv);
    expect((await bulk("enable")).status).toBe(200);
    expect(await link("dead")).toMatchObject({ usingBackup: true });
    expect(await location("dead")).toBe("https://spare.example/");

    // Turned off, then an earlier (on) version restored.
    expect((await patch("dead", { active: false })).status).toBe(200);
    expect(await link("dead")).toMatchObject({ usingBackup: false });
    await runLinkChecks(mailEnv);
    const { versions } = (await (await call(`${API}/links/sh.example/dead/history`, { headers: bearer })).json()) as { versions: { id: number; snapshot: { active: number } }[] };
    const on = versions.find((v) => v.snapshot.active === 1)!;
    expect((await call(`${API}/links/sh.example/dead/history/${on.id}/restore`, { method: "POST", headers: bearer })).status).toBe(200);
    expect(await link("dead")).toMatchObject({ usingBackup: true });

    // Deleted and brought back.
    expect((await call(`${API}/links/sh.example/dead`, { method: "DELETE", headers: bearer })).status).toBe(200);
    expect((await call(`${API}/deleted/sh.example/dead/restore`, { method: "POST", headers: bearer })).status).toBe(201);
    expect(await link("dead")).toMatchObject({ usingBackup: true });
    expect((await kv("dead"))?.bk).toBe("https://spare.example/");

    // Turned off and on again by an import.
    const rows = (active: boolean) => [{ domain: "sh.example", slug: "dead", target: "https://dead.example/", config: { active, monitor: true } }];
    await call(`${API}/import`, json({ rows: rows(false), mode: "overwrite" }));
    expect(await link("dead")).toMatchObject({ usingBackup: false });
    await runLinkChecks(mailEnv);
    await call(`${API}/import`, json({ rows: rows(true), mode: "overwrite" }));
    expect(await link("dead")).toMatchObject({ usingBackup: true });
    expect((await kv("dead"))?.bk).toBe("https://spare.example/");
  });

  it("says a link has a backup when only its routed destination fails, so stopping its checks can remove it", async () => {
    routes["https://main.example/"] = status(200);
    routes["https://variant.example/"] = status(500);
    const routing = { rules: [{ id: "r1", name: "", enabled: true, devices: ["ios"], countries: [], countryMode: "in", variants: [{ id: "v0", label: "V0", url: "https://variant.example/", weight: 100 }] }] };
    await createLink("split", "https://main.example/", { backupUrl: "https://spare.example/", routing });
    await runLinkChecks(mailEnv);
    const list = (await (await call(`${API}/checks`, { headers: bearer })).json()) as LinkChecksDTO;
    const failing = list.items.find((i) => i.target === "https://variant.example/")!;
    expect(failing.links).toEqual([expect.objectContaining({ slug: "split", part: "routing", backup: null, hasBackup: true })]);
    expect(list.items.find((i) => i.target === "https://main.example/")!.links).toEqual([expect.objectContaining({ part: "target", backup: "ready", hasBackup: true })]);
    // What "Stop checking" sends for it: refused without removing the backup, accepted with.
    expect((await patch("split", { neverCheck: true })).status).toBe(400);
    expect((await patch("split", { neverCheck: true, backupUrl: null })).status).toBe(200);
  });

  it("refuses a backup it could never use", async () => {
    const create = (body: Record<string, unknown>) => call(`${API}/links`, json({ target: "https://a.example/", ...body }));
    expect(await (await create({ backupUrl: "https://a.example/" })).json()).toMatchObject({ error: expect.stringContaining("different address") });
    expect(await (await create({ backupUrl: "https://b.example/", neverCheck: true })).json()).toMatchObject({ error: expect.stringContaining("never be checked") });
    expect((await create({ backupUrl: "http://b.example/" })).status).toBe(400);
    expect((await create({ backupUrl: `${ORIGIN}/loop` })).status).toBe(400);
    await createLink("keep", "https://a.example/", { backupUrl: "https://b.example/" });
    expect((await patch("keep", { neverCheck: true })).status).toBe(400);
  });
});
