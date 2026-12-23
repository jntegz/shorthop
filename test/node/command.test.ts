// src/client/lib/command.ts: what Enter opens in the command bar while a link search is still on its way.

import assert from "node:assert/strict";
import { test } from "node:test";
import { commandItems } from "../../src/client/lib/command";

const pages = [{ label: "Analytics" }, { label: "All links" }, { label: "Settings" }];
const labels = (items: { label: string }[]) => items.map((i) => i.label);

test("pages follow the text as typed, before any link was searched", () => {
  assert.deepEqual(labels(commandItems("settings", pages, [], "")), ["Settings"]);
  assert.deepEqual(labels(commandItems("  ", pages, [{ label: "old" }], "")), ["Analytics", "All links", "Settings"]);
});

test("links of an earlier search stay only where they match", () => {
  const found = [{ label: "sh.example/set-list" }, { label: "sh.example/talk", hint: "Settings talk" }, { label: "sh.example/sea" }];
  assert.deepEqual(labels(commandItems("Settings", pages, found, "")), ["sh.example/talk", "Settings"]);
  assert.deepEqual(labels(commandItems("Settings", pages, found, "se")), ["sh.example/talk", "Settings"]);
});

test("links found for this text are all shown, whatever they matched by", () => {
  assert.deepEqual(labels(commandItems("Promo", pages, [{ label: "sh.example/x" }], "promo")), ["sh.example/x"]);
});
