import assert from "node:assert/strict";
import { test } from "node:test";
import { openBlobStore, openFiles } from "../src/core.ts";
import { recordsOf } from "../src/blob-store-core.ts";

const bytes = new TextEncoder().encode("same bytes");
const immediate = { keepWrittenWithinMs: 0 };

async function setup() {
  const store = await openBlobStore("memory:");
  const records = recordsOf(store);
  assert.ok(records);
  const files = openFiles(store);
  const entry = await files.put(bytes, { name: "first" });
  return { store, records, files, entry };
}

test("zero deletes an unshared file with a future store timestamp", async (t) => {
  const { store, files, entry } = await setup();
  const { modifiedAt } = await store.stat(entry.hash);
  assert.ok(modifiedAt);
  t.mock.method(Date, "now", () => modifiedAt - 60_000);
  assert.deepEqual(await files.erase(entry.id, immediate), { removed: true, fileDeleted: true });
  assert.equal(await store.has(entry.hash), false);
});

for (const delay of [1000, 0]) {
  test(
    delay ? "zero keeps a later rewrite" : "zero keeps a new generation in the same millisecond",
    async (t) => {
      let now = Date.now();
      t.mock.method(Date, "now", () => now);
      const { store, files, records, entry } = await setup();
      const put = records.put.bind(records);
      records.put = async (key, body, options) => {
        await put(key, body, options);
        if (key.startsWith("removing/")) {
          now += delay;
          await store.put(bytes);
        }
      };
      assert.deepEqual(await files.erase(entry.id, immediate), {
        removed: true,
        fileDeleted: false,
      });
      assert.equal(await store.has(entry.hash), true);
    },
  );
}

test("positive windows protect recent writes through erase and sweep until the cutoff", async (t) => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const { store, files, entry } = await setup();
  const options = { keepWrittenWithinMs: 100, delete: true };
  const sweep = async () => {
    const findings = [];
    for await (const finding of files.sweep(options)) findings.push(finding);
    return findings;
  };
  now += 99;
  assert.deepEqual(await files.erase(entry.id, options), { removed: true, fileDeleted: false });
  assert.deepEqual(await sweep(), []);
  assert.equal(await store.has(entry.hash), true);
  now++;
  assert.deepEqual(await sweep(), [
    {
      kind: "unused",
      hash: entry.hash,
      size: bytes.length,
      writtenAt: new Date(now - 100),
      deleted: true,
    },
  ]);
  assert.equal(await store.has(entry.hash), false);
});
