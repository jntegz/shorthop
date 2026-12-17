// Writes skills/shorthop/references/api.md from the API catalog (src/worker/openapi.ts),
// so the Agent Skills package lists the same endpoints the server documents.
// Run: npx tsx scripts/skill-reference.ts (test/node/skill-reference.test.ts fails while the file is out of date).

import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { CATALOG } from "../src/worker/openapi";
import { RULES } from "../src/worker/permissions";

export const REFERENCE_FILE = new URL("../skills/shorthop/references/api.md", import.meta.url);

/** The file's text: every catalogued endpoint, grouped by tag, with the permission it needs. */
export function skillReference(): string {
  const groups = new Map<string, string[]>();
  for (const [key, route] of Object.entries(CATALOG)) {
    const rule = RULES[key];
    const need = !rule ? "" : rule.need === "signed-in" ? "any key" : rule.need === "links.read" ? "any permission" : typeof rule.need === "string" ? rule.need : "any" in rule.need ? rule.need.any.join(" or ") : "all" in rule.need ? rule.need.all.join(" and ") : "";
    const line = `| \`${key.replace(/:([a-z]+)/gi, "{$1}")}\` | ${route.summary.replaceAll("|", "\\|")} | ${need} |`;
    groups.set(route.tag, [...(groups.get(route.tag) ?? []), line]);
  }
  return [
    "# Shorthop API reference",
    "",
    "Generated from the server's own catalog (`scripts/skill-reference.ts`). Base URL: `https://<admin host>/api`. Every request: `Authorization: Bearer shp_…`. The full OpenAPI document is at `GET /api/openapi.json`.",
    "",
    ...[...groups].flatMap(([tag, lines]) => [`## ${tag}`, "", "| Endpoint | What it does | Permission |", "|---|---|---|", ...lines, ""]),
  ].join("\n");
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  writeFileSync(REFERENCE_FILE, skillReference());
  console.log(`Wrote ${Object.keys(CATALOG).length} endpoints`);
}
