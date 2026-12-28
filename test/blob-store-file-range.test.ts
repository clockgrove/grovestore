import assert from "node:assert/strict";
import { readdirSync, statSync } from "node:fs";
import { mkdir, unlink } from "node:fs/promises";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import { fileAdapter } from "../src/blob-store-file.ts";
import { StoreRegistry } from "../src/blob-store.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";

async function fixture(t: TestContext) {
  const dir = await tempDir("file-range-");
  t.after(() => cleanup(dir));
  const store = await new StoreRegistry({ builtIns: false })
    .registerAdapter(fileAdapter)
    .open(pathToFileURL(dir).href);
  const hash = await store.put(new TextEncoder().encode("0123456789"));
  const backend = await fileAdapter.open(pathToFileURL(dir), {
    fetch,
    credential: async () => undefined,
  });
  return { store, hash, backend, path: join(dir, "sha256", hash) };
}

test("an oversized range reads from the offset to EOF", async (t) => {
  const { store, hash } = await fixture(t);
  const stream = await store.getRangeUnverified!(hash, {
    offset: 4,
    length: Number.MAX_SAFE_INTEGER,
  });
  assert.equal(await new Response(stream).text(), "456789");
});

function assertClosed(path: string) {
  if (process.platform !== "linux") return;
  const { dev, ino } = statSync(path);
  for (const fd of readdirSync("/proc/self/fd")) {
    const file = statSync(join("/proc/self/fd", fd), { throwIfNoEntry: false });
    assert.ok(file?.dev !== dev || file.ino !== ino, `descriptor ${fd} still open for ${path}`);
  }
}

test("the file backend closes an oversized range read", async (t) => {
  const { backend, hash, path } = await fixture(t);
  try {
    const { stream, start } = await backend.getRange!(hash, {
      offset: 4,
      length: Number.MAX_SAFE_INTEGER,
    });
    assert.equal(start, 4);
    assert.equal(await new Response(stream).text(), "456789");
  } finally {
    assertClosed(path);
  }
});

test("the file backend rejects an invalid offset without leaving a descriptor open", async (t) => {
  const { backend, hash, path } = await fixture(t);
  await assert.rejects(backend.getRange!(hash, { offset: -1 }), { code: "ERR_OUT_OF_RANGE" });
  assertClosed(path);
});

for (const kind of ["range", "full"]) {
  test(`a failed ${kind} read closes the opened directory`, {
    skip: process.platform !== "linux",
  }, async (t) => {
    const { backend, hash, path } = await fixture(t);
    await unlink(path);
    await mkdir(path);
    const stream =
      kind === "range"
        ? (await backend.getRange!(hash, { offset: 4 })).stream
        : await backend.getStream!(hash);
    await assert.rejects(new Response(stream).text(), { code: "EISDIR" });
    assertClosed(path);
  });
}
