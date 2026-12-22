// The website script as visitors get it: src/tracker/tracker.js, minified. The
// build saves it as a static file (vite.config.ts), so loading it doesn't run
// the Worker.

import { readFileSync } from "node:fs";
import { minify } from "vite";

/** Older browsers load it too. Any that has the fetch and URL the script needs also knows ES2015. */
const SYNTAX = "es2015";

export async function minifiedTracker(): Promise<string> {
  const source = readFileSync(new URL("../src/tracker/tracker.js", import.meta.url), "utf8");
  const { code, errors } = await minify("tracker.js", source, { compress: { target: SYNTAX }, mangle: true, codegen: { removeWhitespace: true, legalComments: "none" } });
  if (errors.length) throw new Error(`tracker.js can't be minified: ${errors.map((e) => e.message).join("; ")}`);
  return `/*! Shorthop website analytics. Documented in src/tracker/tracker.js */\n${code}\n`;
}
