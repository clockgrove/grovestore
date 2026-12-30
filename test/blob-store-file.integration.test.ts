import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { StoreRegistry } from "../src/blob-store.ts";
import { fileAdapter } from "../src/blob-store-file.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";
import { assertFlatMemory, measureRoundTrip, SIZES } from "./helpers/memory.ts";

test("memory stays flat as the object doubles", async (t) => {
  const dir = await tempDir("blob-memory");
  t.after(() => cleanup(dir));
  const store = await new StoreRegistry({ builtIns: false })
    .registerAdapter(fileAdapter)
    .open(pathToFileURL(join(dir, "store")).href);
  const peaks: number[] = [];
  for (const size of SIZES) {
    const { hash, peak } = await measureRoundTrip(store, size, dir);
    peaks.push(peak);
    assert.equal(await store.remove?.(hash), true);
  }
  assertFlatMemory(SIZES, peaks);
});
