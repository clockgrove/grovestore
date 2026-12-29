import assert from "node:assert/strict";
import { it } from "node:test";
import { testArgs } from "../scripts/test.ts";

it("runs only the named files, with options before them", () => {
  assert.deepEqual(testArgs("unit", ["--test-name-pattern=a b", "test/x.test.ts"]), [
    "--test-concurrency=4",
    "--test-name-pattern=a b",
    "test/x.test.ts",
  ]);
  assert.deepEqual(testArgs("all", ["test/x.integration.test.ts", "--test-name-pattern", "a"]), [
    "--test-name-pattern",
    "a",
    "test/x.integration.test.ts",
  ]);
});

it("runs the whole set when no file is named", () => {
  assert.deepEqual(testArgs("unit", []), [
    "--test-concurrency=4",
    "test/**/!(*.integration).test.ts",
  ]);
  assert.deepEqual(testArgs("all", ["--test-shard=1/2"]), [
    "--test-shard=1/2",
    "test/**/*.test.ts",
  ]);
});
