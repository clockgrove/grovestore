import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { createCacheAdapter } from "../src/blob-store-cache.ts";
import { createFallbackAdapter } from "../src/blob-store-combine.ts";
import { fileAdapter } from "../src/blob-store-file.ts";
import { withStoreFaults } from "../src/blob-store-suite.ts";
import { createTieredAdapter } from "../src/blob-store-tiered.ts";
import { type BlobStore, type StoreAdapter, openBlobStore } from "../src/blob-store.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";

async function collect(listing: AsyncIterable<string>) {
  const hashes = [];
  for await (const hash of listing) hashes.push(hash);
  return hashes;
}

async function checkListing(store: BlobStore, resumes: boolean) {
  assert.equal((await store.describe()).operations.list.resumes, resumes || undefined);
  assert.ok(store.list);
  const hashes = [];
  for (const byte of [1, 2]) hashes.push(await store.put(Uint8Array.of(byte)));
  hashes.sort();
  const later = collect(store.list({ after: hashes[0] }));
  if (resumes) assert.deepEqual(await later, hashes.slice(1));
  else await assert.rejects(later, { kind: "unsupported" });
}

const sequential: StoreAdapter = {
  scheme: "file",
  async open(uri, context) {
    const backend = await fileAdapter.open(uri, context);
    delete backend.resumesList;
    return backend;
  },
};

for (const resumes of [true, false]) {
  for (const name of ["fallback", "tiered", "cache"]) {
    test(`${name} resume reports with ${resumes ? "resumable" : "non-resumable"} children`, async (t) => {
      const dir = await tempDir("combined-resume-");
      t.after(() => cleanup(dir));
      const path = join(dir, "source");
      await writeFile(path, "source");
      const child = (id: string) =>
        resumes
          ? openBlobStore("memory:")
          : openBlobStore(pathToFileURL(join(dir, id)).href, { adapters: [sequential] });
      const first = await child("first");
      const second = await child("second");
      const adapter =
        name === "fallback"
          ? createFallbackAdapter({ stores: [first, second] })
          : name === "tiered"
            ? createTieredAdapter({ first, second, maxFirstBytes: 10 })
            : createCacheAdapter({ origin: first, cache: second, maxBytes: 100 });
      const store = await openBlobStore(`${name}:`, { adapters: [adapter] });
      const { put } = (await store.describe()).operations;
      assert.equal(put.resumes, undefined);
      assert.equal(put.removesParts, undefined);
      await assert.rejects(store.putFile(path, { onResumeToken: assert.fail }), {
        kind: "unsupported",
      });
      await checkListing(store, resumes);
    });
  }
}

test("a recovered origin description cannot enable after on an open cache", async (t) => {
  const dir = await tempDir("cache-resume-");
  t.after(() => cleanup(dir));
  let unavailable = true;
  const adapter = withStoreFaults(fileAdapter, ({ operation }) =>
    unavailable && operation === "describe" ? "unavailable" : undefined,
  );
  const origin = await openBlobStore(pathToFileURL(dir).href, { adapters: [adapter] });
  const store = await openBlobStore("cache:", {
    adapters: [createCacheAdapter({ origin, maxBytes: 100 })],
  });
  unavailable = false;
  assert.equal((await origin.describe()).operations.list.resumes, true);
  await checkListing(store, false);
});
