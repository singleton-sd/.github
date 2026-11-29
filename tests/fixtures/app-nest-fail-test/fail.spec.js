import assert from "node:assert/strict";
import test from "node:test";

test("fixture is expected to fail", () => {
  assert.equal(1, 0);
});
