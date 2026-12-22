// What a stranger can make one request cost: signature checks on payment
// webhooks, password guesses sent at the same moment, and page names invented
// to fill the daily rollup.

import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MAX_FAILS } from "../src/shared/login-policy";
import { addDays, dayStartSec, utcDate } from "../src/shared/dates";
import { nowSec } from "../src/worker/db";
import { FREE } from "../src/worker/plan";
import { hmacKey, sign, verifyAny } from "../src/worker/revenue/crypto";
import { getEpoch, issueSessionCookie, loginConfig } from "../src/worker/session";
import { rollupWebEvents, topNames, type Row } from "../src/worker/web/rollup";
import { api, jwtFor, LOGIN_ENV, PASSWORD, PERSON, run, useAccess } from "./access";
import { aePoint, mockAeSql } from "./ae-mock";
import { resetData } from "./helpers";
import { addUser } from "./people";

afterEach(() => vi.restoreAllMocks());

describe("payment webhook signatures", () => {
  it("checks the first few only, however many a header holds", async () => {
    const key = await hmacKey("whsec_test");
    const right = (await sign("whsec_test", "message")) as Uint8Array<ArrayBuffer>;
    const wrong = Array.from({ length: 2_000 }, () => new Uint8Array(32));
    const verify = vi.spyOn(crypto.subtle, "verify");
    expect(await verifyAny(key, "message", [...wrong, right])).toBe(false);
    expect(verify.mock.calls.length).toBeLessThanOrEqual(5);
    // Two while a secret is being changed, with anything that isn't a signature left out.
    expect(await verifyAny(key, "message", [null, new Uint8Array(4), wrong[0]!, right])).toBe(true);
  });
});

describe("changing your password", () => {
  useAccess();

  it("counts guesses sent at the same moment", async () => {
    await addUser(PERSON, "user", [], { password: PASSWORD });
    const cfg = loginConfig({ ...env, ...LOGIN_ENV } as Env)!;
    const user = await env.DB.prepare("SELECT session_epoch FROM users WHERE email = ?").bind(PERSON).first<{ session_epoch: string }>();
    const { cookie } = await issueSessionCookie(cfg, PERSON, { global: await getEpoch(env.DB), user: user!.session_epoch }, nowSec());
    const jwt = await jwtFor(PERSON);
    const guess = (current: string) => run(api("/me/password", jwt, cookie.split(";")[0]!, { body: { current, next: "another-long-password" } }));
    // Counted already, with the lock not written yet: what parallel guesses find.
    await env.DB.prepare("INSERT INTO auth_failures (key, fails, window_start, updated_at) VALUES (?1, ?2, ?3, ?3)").bind(`pw:${PERSON}`, MAX_FAILS, nowSec()).run();
    expect((await guess(PASSWORD)).status).toBe(429);
    expect(await env.DB.prepare("SELECT locked_until > ? AS locked FROM auth_failures WHERE key = ?").bind(nowSec(), `pw:${PERSON}`).first()).toEqual({ locked: 1 });
  });
});

describe("the daily totals of website pages", () => {
  beforeEach(resetData);

  const rows = (site: string, kind: string, n: number): Row[] => Array.from({ length: n }, (_, i) => [site, kind, `/${i}`, n - i, 1, 0]);

  it("keep the most used names of each list, and share the day's rows evenly", () => {
    const busy = rows("a", "pageview", 1_000);
    const small = rows("b", "pageview", 3);
    const kept = topNames([...busy, ...small, ...rows("a", "goal", 2)], 100, 10_000);
    expect(kept.filter((r) => r[0] === "a" && r[1] === "pageview").map((r) => r[2])).toEqual(busy.slice(0, 100).map((r) => r[2]));
    expect(kept.filter((r) => r[0] === "b")).toHaveLength(3);
    expect(kept.filter((r) => r[1] === "goal")).toHaveLength(2);
    expect(topNames([...busy, ...rows("b", "pageview", 1_000)], 500, 300)).toHaveLength(300);
    expect(topNames(small, 500, Number.POSITIVE_INFINITY)).toHaveLength(3);
  });

  it("can't be filled with invented pages on Free", async () => {
    const day = addDays(utcDate(new Date()), -1);
    const at = dayStartSec(day) + 3600;
    await env.DB.prepare("INSERT INTO settings (key, value) VALUES ('web_last_rolled', ?)").bind(addDays(day, -1)).run();
    const view = (path: string, visitor: string) => {
      const blobs = Array.from({ length: 20 }, () => "");
      blobs[0] = "pageview";
      blobs[1] = path;
      blobs[16] = visitor;
      return aePoint({ indexes: ["site1"], blobs, doubles: [] }, at);
    };
    mockAeSql([view("/", "x"), view("/", "y"), ...Array.from({ length: FREE.webRollupNames + 200 }, (_, i) => view(`/made-up-${i}`, "z"))]);
    expect(await rollupWebEvents({ ...env, CF_ACCOUNT_ID: "acc", CF_ANALYTICS_TOKEN: "token", WORKERS_PLAN: "free" } as Env)).toEqual([day]);
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM web_daily_events WHERE day = ?").bind(day).first()).toEqual({ n: FREE.webRollupNames });
    expect(await env.DB.prepare("SELECT events, visitors FROM web_daily_events WHERE day = ? AND name = '/'").bind(day).first()).toEqual({ events: 2, visitors: 2 });
  });
});
