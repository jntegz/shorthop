// src/client/lib/idle.ts: the admin stops refreshing itself when nobody uses it,
// and goes on once someone is back, with TanStack Query's own timers.

import assert from "node:assert/strict";
import { after, before, mock, test } from "node:test";

const MIN = 60_000;
const page = Object.assign(new EventTarget(), { visibilityState: "visible" });
const browser = new EventTarget();
let polls = 0;
let stop = () => {};

/** Lets answers arrive: the timers here are mocked, promises aren't. */
const settle = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
};
const pass = async (minutes: number) => {
  for (let i = 0; i < minutes * 6; i++) {
    mock.timers.tick(10_000);
    await settle();
  }
};
/** Polls made while `minutes` pass. */
const during = async (minutes: number) => {
  const n = polls;
  await pass(minutes);
  return polls - n;
};

before(async () => {
  mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: Date.UTC(2026, 0, 1) });
  Object.assign(globalThis, { window: browser, document: page });
  const { QueryClient, QueryObserver } = await import("@tanstack/react-query");
  const { pauseWhenIdle } = await import("../../src/client/lib/idle");
  pauseWhenIdle();
  const client = new QueryClient({ defaultOptions: { queries: { staleTime: 30_000 } } });
  client.mount();
  const off = new QueryObserver(client, { queryKey: ["stats"], queryFn: () => ++polls, refetchInterval: MIN }).subscribe(() => {});
  stop = () => (off(), client.unmount(), client.clear());
  await settle();
});
after(() => {
  stop();
  mock.timers.reset();
});

test("refreshes every minute while the page is in use, and stops after ten without a touch", async () => {
  assert.equal(await during(5), 5);
  browser.dispatchEvent(new Event("keydown"));
  assert.equal(await during(9), 9);
  await pass(1);
  assert.equal(await during(60), 0);
});

test("refreshes at once on coming back, then every minute again", async () => {
  const n = polls;
  browser.dispatchEvent(new Event("pointerdown"));
  await settle();
  assert.equal(polls - n, 1);
  assert.ok((await during(5)) >= 4);
});

test("goes on also when someone is back before the last answer is stale", async () => {
  browser.dispatchEvent(new Event("pointerdown"));
  // Idle from ten minutes on; back ten seconds later, with data under a minute old.
  await pass(10);
  mock.timers.tick(10_000);
  await settle();
  browser.dispatchEvent(new Event("pointerdown"));
  await settle();
  assert.ok((await during(5)) >= 4);
});

test("a hidden tab doesn't refresh, and doesn't count as used", async () => {
  page.visibilityState = "hidden";
  page.dispatchEvent(new Event("visibilitychange"));
  assert.equal(await during(20), 0);
  page.visibilityState = "visible";
  page.dispatchEvent(new Event("visibilitychange"));
  await settle();
  assert.ok((await during(5)) >= 4);
});
