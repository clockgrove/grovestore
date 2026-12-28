import assert from "node:assert/strict";
import { type FileHandle, open } from "node:fs/promises";
import { test, type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import { fileAdapter } from "../src/blob-store-file.ts";
import { StoreError, StoreRegistry } from "../src/blob-store.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";

async function fixture(t: TestContext) {
  const dir = await tempDir("file-range-");
  t.after(() => cleanup(dir));
  const store = await new StoreRegistry({ builtIns: false })
    .registerAdapter(fileAdapter)
    .open(pathToFileURL(dir).href);
  const hash = await store.put(new TextEncoder().encode("0123456789"));
  return { store, hash };
}

test("an oversized range reads from the offset to EOF", async (t) => {
  const { store, hash } = await fixture(t);
  const stream = await store.getRangeUnverified!(hash, {
    offset: 4,
    length: Number.MAX_SAFE_INTEGER,
  });
  assert.equal(await new Response(stream).text(), "456789");
});

for (const kind of ["range", "full"]) {
  test(`a failed ${kind} read closes the opened file`, async (t) => {
    const { store, hash } = await fixture(t);
    const probe = await open(import.meta.filename, "r");
    const prototype = Object.getPrototypeOf(probe);
    await probe.close();
    let opened: FileHandle | undefined;
    t.after(async () => {
      await opened?.close();
    });
    const failure = new Error("stream setup failed");
    t.mock.method(prototype, "createReadStream", function (this: FileHandle) {
      opened = this;
      throw failure;
    });
    await assert.rejects(
      kind === "range" ? store.getRangeUnverified!(hash, { offset: 4 }) : store.getStream(hash),
      (error) => error instanceof StoreError && error.cause === failure,
    );
    assert.ok(opened);
    assert.equal(opened.fd, -1);
  });
}
