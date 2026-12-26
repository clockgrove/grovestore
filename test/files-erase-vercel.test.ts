import assert from "node:assert/strict";
import { test } from "node:test";
import { openBlobStore, openFiles } from "../src/index.ts";
import { recordsOf } from "../src/blob-store-core.ts";
import { vercelStub } from "./helpers/vercel-stub.ts";

test("zero skips stale Vercel markers but still respects a live one", async (t) => {
  const stub = await vercelStub(t);
  const store = await openBlobStore("vercel-blob://abc123/media", {
    credentialSources: [
      {
        name: "vercel",
        async resolve() {
          return { kind: "bearer", token: stub.token };
        },
      },
    ],
  });
  const files = openFiles(store);
  const records = recordsOf(store);
  assert.ok(records);
  const first = await files.put("same bytes", { name: "first" });
  const second = await files.put("same bytes", { name: "second" });
  const prefix = `hashes/${first.hash}/`;
  // Replay a stale SDK listing. Direct reads still reach the stubbed private store.
  const before = await records.list(prefix);
  assert.equal(before.keys.length, 2);
  const list = records.list.bind(records);
  records.list = (key, options) => (key === prefix ? Promise.resolve(before) : list(key, options));
  const immediate = { keepWrittenWithinMs: 0 };
  assert.deepEqual(await files.erase(first.id, immediate), { removed: true, fileDeleted: false });
  assert.equal(await store.has(first.hash), true);
  assert.deepEqual(await files.erase(second.id, immediate), { removed: true, fileDeleted: true });
  assert.equal(await store.has(first.hash), false);
});
