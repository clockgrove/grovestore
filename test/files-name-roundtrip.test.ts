import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import { recordsOf } from "../src/blob-store-core.ts";
import { fileAdapter } from "../src/blob-store-file.ts";
import { openBlobStore, openFiles } from "../src/core.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";

const bytes = new TextEncoder().encode("live");

async function all<T>(items: AsyncIterable<T>) {
  const out: T[] = [];
  for await (const item of items) out.push(item);
  return out;
}

for (const scheme of ["memory", "file"]) {
  async function open(t: TestContext) {
    if (scheme === "memory") return openBlobStore("memory:");
    const dir = await tempDir("file-names");
    t.after(() => cleanup(dir));
    return openBlobStore(pathToFileURL(dir).href, { adapters: [fileAdapter] });
  }

  test(`${scheme} file operations preserve U+FEFF at the start of any part`, async (t) => {
    const store = await open(t);
    const files = openFiles(store);
    for (const name of ["\uFEFFa/b/c", "a/\uFEFFb/c", "a/b/\uFEFFc", "\uFEFF"]) {
      const entry = await files.put(bytes, { name });
      assert.deepEqual(await files.latest(name), entry);
      assert.deepEqual(await all(files.find({ prefix: name })), [entry]);
      assert.deepEqual(await all(files.withHash(entry.hash)), [
        { id: entry.id, hash: entry.hash, name },
      ]);
      assert.deepEqual(await files.get(entry.id), entry);
      assert.equal(await files.remove(entry.id), true);
      assert.equal(await files.latest(name), undefined);

      await files.put(bytes, { name });
      assert.equal(await files.removeName(name), 1);
      assert.equal(await files.latest(name), undefined);

      const last = await files.put(bytes, { name });
      assert.deepEqual(await files.erase(last.id, { keepWrittenWithinMs: 0 }), {
        removed: true,
        fileDeleted: true,
      });
      assert.equal(await store.has(entry.hash), false);
    }
  });

  test(`${scheme} deleting sweep keeps bytes referenced through U+FEFF`, async (t) => {
    const store = await open(t);
    const files = openFiles(store);
    const entry = await files.put(bytes, { name: "a/\uFEFFb/\uFEFFc" });
    const unused = await store.put(new TextEncoder().encode("unused"));
    const later = Date.now() + 2 * 86_400_000;
    t.mock.method(Date, "now", () => later);
    await all(files.sweep({ delete: true }));
    assert.equal(await store.has(unused), false);
    assert.deepEqual(await store.get(entry.hash), bytes);
  });

  test(`${scheme} names round trip through IDs or fail before storage`, async (t) => {
    const store = await open(t);
    const files = openFiles(store);
    for (const name of ["\ud800", "a/\udfff", "a\0b"]) {
      await assert.rejects(files.put(bytes, { name }), { kind: "invalid_input" });
    }
    assert.ok(store.list);
    assert.deepEqual(await all(store.list()), []);
    const records = recordsOf(store);
    assert.ok(records);
    assert.deepEqual((await records.list("")).keys, []);

    for (const name of ["a", "aux/x.", ".x/~ef~bb~bf", "😀/e\u0301", "\uFFFD", "\uFEFF\uFEFFa"]) {
      const entry = await files.put(bytes, { name });
      assert.equal((await files.get(entry.id)).name, name);
    }
  });
}
