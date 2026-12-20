import assert from "node:assert/strict";
import { test } from "node:test";

test("the package entry loads", async () => {
  assert.deepEqual(Object.keys(await import("../src/index.ts")), []);
});
