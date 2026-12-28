import assert from "node:assert/strict";
import { it } from "node:test";
import { createFallbackAdapter, openBlobStore } from "../src/core.ts";
import { sha256Hex } from "../src/sha256.ts";

// Import only the filesystem-free entry point in this test process.
for (const write of ["all", "first"] as const) {
  it(`replays an accepted fallback stream from the main store without files with write ${write}`, async (t) => {
    const main = await openBlobStore("memory:");
    const stores = [main, await openBlobStore("memory:"), await openBlobStore("memory:")];
    const reads = t.mock.method(main, "getStream");
    const store = await openBlobStore("fallback:", {
      adapters: [createFallbackAdapter({ stores, write })],
    });
    const bytes = new TextEncoder().encode("accepted");
    const hash = sha256Hex(bytes);
    assert.equal(
      await store.putStream(hash, new Blob([bytes]).stream(), { size: bytes.length }),
      hash,
    );
    assert.deepEqual(
      reads.mock.calls.map(({ arguments: args }) => args[0]),
      [hash, hash],
    );
    for (const child of stores) assert.deepEqual(await child.get(hash), bytes);
  });
}
