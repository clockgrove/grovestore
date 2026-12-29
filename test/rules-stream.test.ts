import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import { openBlobStore, withRules } from "../src/index.ts";
import { sha256Hex } from "../src/sha256.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";

const bytes = new Uint8Array(4000);
const hash = sha256Hex(bytes);

async function checkedStore(t: TestContext, accept = true) {
  const dir = await tempDir("rules-stream");
  t.after(() => cleanup(dir));
  return withRules(await openBlobStore(pathToFileURL(dir).href), { checks: [() => accept] });
}

test("a short checked stream reports both lengths before storage", async (t) => {
  const store = await checkedStore(t);
  await assert.rejects(store.putStream(hash, new Blob([bytes]).stream(), { size: 5000 }), {
    kind: "hash_mismatch",
    details: { hash, actual: hash, size: 5000, actualSize: 4000 },
  });
  assert.equal(await store.has(hash), false);
});

test("an oversized checked stream stops at the first excess chunk", async (t) => {
  const store = await checkedStore(t);
  let pulls = 0;
  let cancelled = false;
  const source = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        pulls++;
        if (pulls > 3) return controller.close();
        controller.enqueue(bytes.slice(0, 1000));
      },
      cancel() {
        cancelled = true;
      },
    },
    { highWaterMark: 0 },
  );
  await assert.rejects(store.putStream(hash, source, { size: 1500 }), { kind: "hash_mismatch" });
  assert.equal(pulls, 2);
  assert.equal(cancelled, true);
  assert.equal(await store.has(hash), false);
  assert.equal(await store.has(sha256Hex(bytes.slice(0, 2000))), false);
});

test("a wrong hash or refused rule leaves no blob or completion report", async (t) => {
  for (const accept of [true, false]) {
    const store = await checkedStore(t, accept);
    const claimed = accept ? sha256Hex(bytes.slice(1)) : hash;
    const progress: number[] = [];
    await assert.rejects(
      store.putStream(claimed, new Blob([bytes]).stream(), {
        size: bytes.length,
        onProgress: (event) => progress.push(event.bytes),
      }),
      { kind: accept ? "hash_mismatch" : "invalid_input" },
    );
    assert.equal(progress.includes(bytes.length), false);
    assert.equal(await store.has(hash), false);
    assert.equal(await store.has(claimed), false);
  }
});
