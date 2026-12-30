import assert from "node:assert/strict";
import { test } from "node:test";
import { bundleEntry } from "./helpers/bundle.ts";

test("the browser client and state each build without imports or third-party bundles", async () => {
  for (const entry of ["src/browser.ts", "src/browser-state.ts"]) {
    const { externals, packages } = await bundleEntry(entry);
    assert.deepEqual(externals, [], `${entry} imports`);
    assert.deepEqual(packages, [], `${entry} bundles`);
  }
});
