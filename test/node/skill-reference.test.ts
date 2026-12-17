// The Agent Skills package's API reference is generated from the server's own
// catalog: an edit made by hand is lost the next time it is generated, and a
// new endpoint missing from it goes unnoticed, so the file must match.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { REFERENCE_FILE, skillReference } from "../../scripts/skill-reference";

describe("skills/shorthop/references/api.md", () => {
  it("is what scripts/skill-reference.ts writes (run it after changing an endpoint)", () => {
    assert.equal(readFileSync(REFERENCE_FILE, "utf8"), skillReference());
  });
});
