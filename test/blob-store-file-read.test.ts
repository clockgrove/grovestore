import assert from "node:assert/strict";
import { type FileHandle, open } from "node:fs/promises";
import { test, type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import { fileAdapter } from "../src/blob-store-file.ts";
import { StoreError, StoreRegistry } from "../src/blob-store.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";

async function fixture(t: TestContext) {
  const dir = await tempDir("file-read");
  t.after(async () => {
    await cleanup(dir);
  });
  const store = await new StoreRegistry({ builtIns: false })
    .registerAdapter(fileAdapter)
    .open(pathToFileURL(dir).href);
  const hash = await store.put(new TextEncoder().encode("0123456789"));
  return { store, hash };
}

test("an oversized range reads from the offset through EOF", async (t) => {
  const { store, hash } = await fixture(t);
  const stream = await store.getRangeUnverified!(hash, {
    offset: 4,
    length: Number.MAX_SAFE_INTEGER,
  });
  assert.equal(await new Response(stream).text(), "456789");
});

for (const method of ["getStream", "getRangeUnverified"] as const) {
  test(`${method} closes its handle when stream creation fails`, async (t) => {
    const { store, hash } = await fixture(t);
    const probe = await open(import.meta.filename);
    const prototype = Object.getPrototypeOf(probe);
    await probe.close();
    let handle: FileHandle | undefined;
    t.mock.method(prototype, "createReadStream", function (this: FileHandle) {
      handle = this;
      throw new Error("stream creation failed");
    });
    try {
      await assert.rejects(
        method === "getStream"
          ? store.getStream(hash)
          : store.getRangeUnverified!(hash, { offset: 4 }),
        (error: unknown) => error instanceof StoreError && error.kind === "unavailable",
      );
      assert.ok(handle);
      assert.equal(handle.fd, -1);
    } finally {
      await handle?.close();
    }
  });
}
