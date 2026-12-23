import assert from "node:assert/strict";
import test from "node:test";
import { keepSelectionData } from "../src/lib/keepSelectionData.ts";

test("keepSelectionData keeps a result only for the same selection", () => {
  const previous = { cost: 1 };
  const query = { queryKey: ["usage", "dashboard", { page: 1 }, "claude"] };
  assert.equal(keepSelectionData("claude")(previous, query), previous);
  assert.equal(keepSelectionData("codex")(previous, query), undefined);
  assert.equal(keepSelectionData("codex")(undefined, undefined), undefined);
});
